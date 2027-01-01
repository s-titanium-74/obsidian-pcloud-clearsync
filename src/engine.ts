import type { Archive } from "./archive";
import { DeferredEdit, SafeError } from "./errors";
import { pool, serial } from "./pool";
import { checkSignal, excluded, same, validateCombined, validatePath, version } from "./paths";
import type { Action, Choice, Limits, Plan, Progress, Snapshot, Step, Store, Version } from "./types";

const running = new Set<string>();
const parallelSteps = 3;
const parallelBytes = 24 * 1024 * 1024;
// Repeat a source check that grew older than this while waiting to change a local file.
const staleCheck = 250;
const defaultLimits: Limits = { changeLimit: 20, deleteLimit: 5 };

function safeLimits(limits: Limits): Limits {
    const { changeLimit, deleteLimit } = limits;
    return {
        changeLimit: Number.isSafeInteger(changeLimit) && changeLimit > 0 ? changeLimit : defaultLimits.changeLimit,
        deleteLimit: Number.isSafeInteger(deleteLimit) && deleteLimit > 0 ? deleteLimit : defaultLimits.deleteLimit
    };
}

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

export function selectedAction(step: Step, choice: Choice): Action | "defer" {
    if (step.action === "defer" || choice === "defer") return "defer";
    if (choice === "planned") return step.action;
    if (choice !== "local" && choice !== "remote") throw new SafeError("Invalid sync choice.");
    if (step.action === "skip") return "skip";
    if (choice === "local") {
        if (step.local) return "upload";
        if (step.action === "delete-remote") return step.action;
    } else {
        if (step.remote) return "download";
        if (step.action === "delete-local") return step.action;
    }
    throw new SafeError("A missing file cannot be selected for this change.");
}

function selectedSteps(plan: Plan, choices: ReadonlyMap<string, Choice>): Step[] {
    const paths = new Set(plan.steps.map(step => step.path));
    for (const path of choices.keys()) {
        if (!paths.has(path)) throw new SafeError("A sync choice does not belong to this preview.");
    }
    const selected: Step[] = [];
    for (const step of plan.steps) {
        const choice = choices.has(step.path) ? choices.get(step.path)! : "planned";
        const action = selectedAction(step, choice);
        if (action === "defer") continue;
        selected.push({
            ...step,
            action,
            reason: choice === "planned" || action === "skip" ? step.reason :
                choice === "local" ? "Selected local version" : "Selected pCloud version"
        });
    }
    return selected;
}

function largeChange(steps: readonly Step[], baselineSize: number, limits: Limits): boolean {
    const changes = steps.filter(step => step.action !== "skip" && step.action !== "defer").length;
    const deletions = steps.filter(step => step.action === "delete-local" || step.action === "delete-remote").length;
    return changes >= limits.changeLimit || deletions >= limits.deleteLimit || (deletions >= 2 && deletions >= baselineSize / 4);
}

export function requiresConfirmation(plan: Plan, choices: ReadonlyMap<string, Choice>): boolean {
    return largeChange(selectedSteps(plan, choices), plan.baselineSize ?? 0, safeLimits(plan.limits ?? defaultLimits));
}

interface Preview {
    plan: Plan;
    baseline: Snapshot;
    preferLocal: boolean;
}

export class Engine {
    private readonly previews = new WeakMap<Plan, Preview>();
    private readonly limits: Limits;
    // Local replacement uses one recovery journal. Checkpoints and history share one archive.
    private readonly localChange = serial();
    private readonly archiving = serial();

    constructor(private readonly local: Store, private readonly remote: Store, private readonly archive: Archive,
        limits: Limits = defaultLimits, private readonly onScanned?: (signal: AbortSignal, steps: readonly Step[]) => Promise<void>,
        private readonly onApplied?: (signal: AbortSignal) => Promise<void>) {
        this.limits = safeLimits(limits);
    }

    private ignores(path: string): boolean {
        validatePath(path);
        const local = this.local as Store & { excludes?: (path: string) => boolean };
        return excluded(path) || !!local.excludes?.(path);
    }

    // If one scan fails, cancel the other and wait for it before reporting the first error.
    private async scanBoth(signal: AbortSignal): Promise<Snapshot[]> {
        checkSignal(signal);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        signal.addEventListener("abort", cancel, { once: true });
        let failure: { error: unknown } | undefined;
        try {
            const snapshots = await Promise.all([this.local, this.remote].map(async store => {
                try {
                    return await store.scan(controller.signal);
                } catch (error) {
                    failure ??= { error };
                    cancel();
                    return new Map() as Snapshot;
                }
            }));
            checkSignal(signal);
            if (failure) throw failure.error;
            return snapshots;
        } finally {
            signal.removeEventListener("abort", cancel);
        }
    }

    private async createPlan(preferLocal: boolean, signal: AbortSignal): Promise<Preview> {
        checkSignal(signal);
        // A missing local target can mean an interrupted replacement. Resolve
        // that gap before either preview or pre-apply validation sees a deletion.
        await this.local.recover?.(signal);
        checkSignal(signal);
        const baseline = await this.archive.snapshot();
        const [local, remote] = await this.scanBoth(signal);
        validateCombined(local, remote);
        const paths = new Set([...baseline.keys(), ...local.keys(), ...remote.keys()]);
        const steps = Array.from(paths).sort().filter(path => !this.ignores(path))
            .map((path): Step => {
                const step = planStep(path, local.get(path), remote.get(path), baseline.get(path), preferLocal);
                // An unrepresentable remote path must never look like a local deletion.
                if (step.remote && step.action !== "skip") {
                    const reason = this.local.downloadBlockReason?.(path);
                    if (reason) return { ...step, action: "defer", conflict: false, reason };
                }
                return step;
            });
        checkSignal(signal);
        await this.onScanned?.(signal, steps);
        checkSignal(signal);
        return {
            baseline, preferLocal,
            plan: {
                scope: this.archive.scope, steps, baselineSize: baseline.size, limits: this.limits,
                large: largeChange(steps, baseline.size, this.limits)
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
        signal: AbortSignal, preliminary = false): Promise<Uint8Array | null> {
        checkSignal(signal);
        const data = await store.read(path, signal, preliminary);
        if (!same(data ? await version(data, null) : undefined, expected)) {
            throw new SafeError("A file changed after planning. Generate a new preview.");
        }
        return data;
    }

    async compare(plan: Plan, path: string, signal: AbortSignal): Promise<{local: string; remote: string}> {
        const preview = this.previews.get(plan);
        if (!preview || plan.scope !== this.archive.scope) throw new SafeError("Generate a fresh sync preview.");
        const step = preview.plan.steps.find(item => item.path === path);
        const limit = 64 * 1024;
        if (!step?.local || !step.remote || !/\.(md|markdown|txt)$/i.test(path) ||
            step.local.size > limit || step.remote.size > limit) {
            throw new SafeError("Text comparison is available for Markdown or text files up to 64 KiB present on both sides.");
        }
        const local = await this.checked(this.local, path, step.local, signal);
        const remote = await this.checked(this.remote, path, step.remote, signal);
        if (!local || !remote) throw new SafeError("A comparison source is missing.");
        try {
            const decoder = new TextDecoder("utf-8", { fatal: true });
            const result = { local: decoder.decode(local), remote: decoder.decode(remote) };
            if (result.local.includes("\0") || result.remote.includes("\0")) throw new Error();
            return result;
        } catch {
            throw new SafeError("Text comparison requires valid UTF-8 text.");
        }
    }

    // No files change here. If the checkpoint fails, the next scan can establish agreement again.
    private async checkpointMatches(matches: Step[], baseline: Snapshot, signal: AbortSignal): Promise<void> {
        const changed = matches.filter(step => !same(step.local, baseline.get(step.path)));
        if (!changed.length) return;
        for (const { path, local } of changed) {
            if (local) baseline.set(path, local);
            else baseline.delete(path);
        }
        checkSignal(signal);
        await this.archive.save(baseline, changed.length === 1 ? changed[0].path : undefined);
        const first = changed[0];
        const reason = changed.length === 1 ? first.reason : `Both sides agree on ${changed.length} paths`;
        await this.archive.record({ path: first.path, time: Date.now(), reason, outcome: "skip" });
    }

    private async execute(step: Step, baseline: Snapshot, signal: AbortSignal): Promise<void> {
        const { path, local, remote, action, reason } = step;
        let backup: string | undefined;
        let result: Version | undefined;
        try {
            const localData = await this.checked(this.local, path, local, signal);
            this.local.checkEdits?.(path, localData);
            const remoteData = await this.checked(this.remote, path, remote, signal, action !== "download" || !!localData);
            const targetLocal = action === "download" || action === "delete-local";
            const target = targetLocal ? this.local : this.remote;
            const source = targetLocal ? this.remote : this.local;
            const targetVersion = targetLocal ? local : remote;
            const sourceVersion = targetLocal ? remote : local;
            const targetData = targetLocal ? localData : remoteData;
            const sourceData = targetLocal ? remoteData : localData;
            if (targetData && sourceData) target.preflightWrite?.(path, targetData, sourceData, signal);
            if (targetData) backup = await this.archiving(() => this.archive.backup(path, targetData, reason));
            // New downloads already read the source last, with no backup in between.
            if (action !== "download" || targetData) await this.checked(source, path, sourceVersion, signal);
            const checkedAt = performance.now();
            const change = async () => {
                checkSignal(signal);
                if (targetLocal && performance.now() - checkedAt > staleCheck) {
                    await this.checked(source, path, sourceVersion, signal);
                }
                if (!targetLocal) this.local.checkEdits?.(path, localData);
                if (action === "upload" || action === "download") {
                    if (!sourceData || !sourceVersion) throw new SafeError("The planned source no longer exists.");
                    result = sourceVersion;
                    return target.write(path, sourceData, targetVersion, signal);
                }
                if (!targetVersion) throw new SafeError("The planned deletion target no longer exists.");
                return target.remove(path, targetVersion, signal);
            };
            const verification = targetLocal ? await this.localChange(change) : await change();
            if (verification !== "verified") await this.checked(target, path, result, signal);
            await this.checked(source, path, result, signal);
        } catch (failure) {
            const outcome = failure instanceof DeferredEdit ? "deferred" : "failed";
            await this.archiving(() => this.archive.record({ path, time: Date.now(), reason, outcome, backup }));
            throw failure;
        }
        // Commit each reconciled file independently so interrupted runs can be retried.
        await this.archiving(async () => {
            if (result) baseline.set(path, result);
            else baseline.delete(path);
            await this.archive.save(baseline, path);
            await this.archive.record({ path, time: Date.now(), reason, outcome: action, backup });
        });
    }

    async apply(plan: Plan, confirmLarge: boolean, retentionDays: number, signal: AbortSignal,
        progress: (p: Progress) => void, choices?: ReadonlyMap<string, Choice>): Promise<number> {
        if (running.has(this.archive.scope)) throw new SafeError("A sync is already running.");
        const preview = this.previews.get(plan);
        if (!preview || plan.scope !== this.archive.scope) throw new SafeError("Generate a fresh sync preview.");
        const selection = new Map(choices);
        if (requiresConfirmation(preview.plan, selection) && !confirmLarge) {
            throw new SafeError("Large sync requires confirmation.");
        }
        running.add(this.archive.scope);
        this.previews.delete(plan);
        try {
            checkSignal(signal);
            // The private preview can authorize housekeeping alone. Any action or
            // baseline change still requires a fresh scan of both sides.
            if (preview.plan.steps.every(step => step.action === "skip" && same(step.local, preview.baseline.get(step.path)))) {
                await this.archive.prune(retentionDays);
                checkSignal(signal);
                const total = preview.plan.steps.length;
                progress({ done: total, total, path: "" });
                return 0;
            }
            this.remote.beginApply?.();
            const fresh = await this.createPlan(preview.preferLocal, signal);
            if (JSON.stringify(fresh.plan) !== JSON.stringify(preview.plan)
                || JSON.stringify([...fresh.baseline].sort()) !== JSON.stringify([...preview.baseline].sort())) {
                throw new SafeError("The vault or pCloud changed after planning. Generate a new preview.");
            }
            const steps = selectedSteps(fresh.plan, selection);
            const matches = steps.filter(step => step.action === "skip");
            const mutations = steps.filter(step => step.action !== "skip");
            await this.archive.prune(retentionDays);
            for (const step of fresh.plan.steps) {
                if (step.action !== "defer") continue;
                checkSignal(signal);
                await this.archive.record({ path: step.path, time: Date.now(), reason: step.reason, outcome: "deferred" });
            }
            const baseline = fresh.baseline;
            const total = steps.length;
            if (matches.length) {
                checkSignal(signal);
                progress({ done: 0, total, path: matches[0].path });
                await this.checkpointMatches(matches, baseline, signal);
            }
            let done = matches.length;
            let deferred = 0;
            let remoteChanged = false;
            const run = async ({ step }: { step: Step }) => {
                checkSignal(signal);
                progress({ done, total, path: step.path });
                checkSignal(signal);
                try {
                    // Use the outer signal. Another file's failure lets this one finish and be recorded.
                    await this.execute(step, baseline, signal);
                    if (step.action === "upload" || step.action === "delete-remote") remoteChanged = true;
                } catch (error) {
                    if (!(error instanceof DeferredEdit)) throw error;
                    deferred++;
                } finally {
                    this.remote.release?.(step.path);
                }
                done++;
                progress({ done, total, path: step.path });
            };
            // Independent changes are completed before any selected conflicts.
            for (const conflict of [false, true]) {
                const batch = mutations.filter(step => step.conflict === conflict)
                    .map(step => ({ step, size: (step.local?.size ?? 0) + (step.remote?.size ?? 0) }));
                await pool(batch, parallelSteps, parallelBytes, signal, run, 0);
            }
            checkSignal(signal);
            if (remoteChanged) await this.onApplied?.(signal);
            checkSignal(signal);
            progress({ done, total, path: "" });
            return deferred;
        } finally {
            this.remote.endApply?.();
            running.delete(this.archive.scope);
        }
    }
}
