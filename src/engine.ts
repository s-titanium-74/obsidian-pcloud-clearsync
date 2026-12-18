import type { Archive } from "./archive";
import { SafeError } from "./errors";
import { checkSignal, excluded, same, validateCombined, validatePath, version } from "./paths";
import type { Plan, Progress, Snapshot, Step, Store, Version } from "./types";

const running = new Set<string>();

function planStep(path: string, local: Version | undefined, remote: Version | undefined,
    previous: Version | undefined, preferLocal: boolean): Step {
    const step = { path, local, remote, conflict: false };
    if (same(local, remote)) return { ...step, action: "skip", reason: "Both sides agree" };
    if (!local || !remote) {
        const existing = local ?? remote;
        if (previous && same(existing, previous)) {
            return { ...step, action: local ? "delete-local" : "delete-remote", reason: "Deleted on the other side; survivor unchanged" };
        }
        return {
            ...step, action: local ? "upload" : "download", conflict: !!previous,
            reason: previous ? "Edit wins over concurrent deletion" : "New file on one side"
        };
    }
    if (previous && same(remote, previous)) return { ...step, action: "upload", reason: "Only local content changed" };
    if (previous && same(local, previous)) return { ...step, action: "download", reason: "Only pCloud content changed" };
    const comparable = local.mtime !== null && remote.mtime !== null &&
        Number.isFinite(local.mtime) && Number.isFinite(remote.mtime) && local.mtime > 0 && remote.mtime > 0 &&
        // pCloud has second-level precision. Treat times in the same second as equal.
        Math.floor(local.mtime / 1000) !== Math.floor(remote.mtime / 1000);
    const localWins = comparable ? local.mtime! > remote.mtime! : preferLocal;
    return {
        ...step, conflict: true, action: localWins ? "upload" : "download",
        reason: comparable ? "Different content; newer modification time wins" : "Different content; configured preference wins"
    };
}

interface Preview {
    plan: Plan;
    baseline: Snapshot;
    preferLocal: boolean;
}

export class Engine {
    private readonly previews = new WeakMap<Plan, Preview>();

    constructor(private readonly local: Store, private readonly remote: Store, private readonly archive: Archive) {}

    private ignores(path: string): boolean {
        validatePath(path);
        const local = this.local as Store & { excludes?: (path: string) => boolean };
        return excluded(path) || !!local.excludes?.(path);
    }

    private async createPlan(preferLocal: boolean, signal: AbortSignal): Promise<Preview> {
        checkSignal(signal);
        const baseline = await this.archive.snapshot();
        const local = await this.local.scan(signal);
        const remote = await this.remote.scan(signal);
        validateCombined(local, remote);
        const paths = new Set([...baseline.keys(), ...local.keys(), ...remote.keys()]);
        const steps = Array.from(paths).sort().filter(path => !this.ignores(path))
            .map(path => planStep(path, local.get(path), remote.get(path), baseline.get(path), preferLocal));
        const changes = steps.filter(step => step.action !== "skip").length;
        const deletions = steps.filter(step => step.action === "delete-local" || step.action === "delete-remote").length;
        checkSignal(signal);
        return {
            baseline, preferLocal,
            plan: {
                scope: this.archive.scope, steps,
                large: changes >= 20 || deletions >= 5 || (deletions >= 2 && deletions >= baseline.size / 4)
            }
        };
    }

    async preview(preferLocal: boolean, signal: AbortSignal): Promise<Plan> {
        if (running.has(this.archive.scope)) throw new SafeError("A sync is already running.");
        running.add(this.archive.scope);
        try {
            const preview = await this.createPlan(preferLocal, signal);
            const plan = JSON.parse(JSON.stringify(preview.plan)) as Plan;
            this.previews.set(plan, preview);
            return plan;
        } finally {
            running.delete(this.archive.scope);
        }
    }

    private async checked(store: Store, path: string, expected: Version | undefined,
        signal: AbortSignal): Promise<Uint8Array | null> {
        checkSignal(signal);
        const data = await store.read(path, signal);
        if (!same(data ? await version(data, null) : undefined, expected)) {
            throw new SafeError("A file changed after planning. Generate a new preview.");
        }
        return data;
    }

    private async execute(step: Step, baseline: Snapshot, signal: AbortSignal): Promise<void> {
        const { path, local, remote, action, reason } = step;
        // The fresh scans already established that skipped paths agree.
        if (action === "skip") {
            if (same(local, baseline.get(path))) return;
            if (local) baseline.set(path, local);
            else baseline.delete(path);
            await this.archive.save(baseline);
            await this.archive.record({ path, time: Date.now(), reason, outcome: action });
            return;
        }
        let backup: string | undefined;
        let result: Version | undefined;
        try {
            const localData = await this.checked(this.local, path, local, signal);
            const remoteData = await this.checked(this.remote, path, remote, signal);
            const targetLocal = action === "download" || action === "delete-local";
            const target = targetLocal ? this.local : this.remote;
            const source = targetLocal ? this.remote : this.local;
            const targetVersion = targetLocal ? local : remote;
            const sourceVersion = targetLocal ? remote : local;
            const targetData = targetLocal ? localData : remoteData;
            const sourceData = targetLocal ? remoteData : localData;
            if (targetData) backup = await this.archive.backup(path, targetData, reason);
            await this.checked(source, path, sourceVersion, signal);
            if (action === "upload" || action === "download") {
                if (!sourceData || !sourceVersion) throw new SafeError("The planned source no longer exists.");
                await target.write(path, sourceData, targetVersion, signal);
                result = sourceVersion;
            } else {
                if (!targetVersion) throw new SafeError("The planned deletion target no longer exists.");
                await target.remove(path, targetVersion, signal);
            }
            await this.checked(target, path, result, signal);
            await this.checked(source, path, result, signal);
        } catch (failure) {
            await this.archive.record({ path, time: Date.now(), reason, outcome: "failed", backup });
            throw failure;
        }
        if (result) baseline.set(path, result);
        else baseline.delete(path);
        // Commit each reconciled file independently so interrupted runs can be retried.
        await this.archive.save(baseline);
        await this.archive.record({ path, time: Date.now(), reason, outcome: action, backup });
    }

    async apply(plan: Plan, confirmLarge: boolean, retentionDays: number, signal: AbortSignal,
        progress: (p: Progress) => void): Promise<void> {
        if (running.has(this.archive.scope)) throw new SafeError("A sync is already running.");
        const preview = this.previews.get(plan);
        if (!preview || plan.scope !== this.archive.scope) throw new SafeError("Generate a fresh sync preview.");
        if (preview.plan.large && !confirmLarge) throw new SafeError("Large sync requires confirmation.");
        running.add(this.archive.scope);
        this.previews.delete(plan);
        try {
            const fresh = await this.createPlan(preview.preferLocal, signal);
            if (JSON.stringify(fresh.plan) !== JSON.stringify(preview.plan)
                || JSON.stringify([...fresh.baseline].sort()) !== JSON.stringify([...preview.baseline].sort())) {
                throw new SafeError("The vault or pCloud changed after planning. Generate a new preview.");
            }
            await this.archive.prune(retentionDays);
            const baseline = new Map(fresh.baseline);
            const total = fresh.plan.steps.length;
            let done = 0;
            for (const step of fresh.plan.steps) {
                checkSignal(signal);
                progress({ done, total, path: step.path });
                await this.execute(step, baseline, signal);
                done++;
            }
            checkSignal(signal);
            progress({ done, total, path: "" });
        } finally {
            running.delete(this.archive.scope);
        }
    }
}
