import { FileSystemAdapter, Platform, type App, type DataAdapter } from "obsidian";
import type { Snapshot, Store, Version } from "./types";
import { checkSignal, excluded, registerPath, same, validatePath, version } from "./paths";
import type { SyncStatus } from "./status";
import { SafeError } from "./errors";

// Obsidian exposes a Node-backed adapter only on desktop.
declare const require: (name: string) => {
    promises: {
        lstat(path: string): Promise<{ isSymbolicLink(): boolean }>;
        rename(source: string, target: string): Promise<void>;
    };
};

export class Local implements Store {
    private readonly adapter: DataAdapter;

    constructor(private readonly app: App, private readonly status?: SyncStatus) {
        this.adapter = app.vault.adapter;
    }

    excludes(path: string): boolean {
        const config = this.app.vault.configDir.normalize("NFC").toUpperCase();
        const candidate = path.normalize("NFC").toUpperCase();
        return excluded(path) || candidate === config || candidate.startsWith(config + "/");
    }

    private eligible(path: string): void {
        validatePath(path);
        if (this.excludes(path)) throw new SafeError("Excluded file path encountered.");
    }

    private async rejectLink(path: string): Promise<void> {
        const desktop = this.adapter as DataAdapter & { getBasePath?: () => string };
        if (!Platform.isDesktop || !desktop.getBasePath) return;
        const nodeRequire = require;
        const fs = nodeRequire("fs").promises;
        const stat = await fs.lstat(desktop.getBasePath() + "/" + path);
        if (stat.isSymbolicLink()) throw new SafeError("Symbolic links are unsupported for sync.");
    }

    async scan(signal: AbortSignal): Promise<Snapshot> {
        const result: Snapshot = new Map();
        if ((await this.adapter.stat(""))?.type !== "folder") {
            throw new SafeError("Unable to verify the vault root.");
        }
        const visit = async (folder: string) => {
            checkSignal(signal);
            const listed = await this.adapter.list(folder);
            const all = [...listed.files, ...listed.folders];
            if (all.length !== new Set(all).size) throw new SafeError("Duplicate local paths encountered.");
            for (const path of all) {
                if (path.slice(0, Math.max(0, path.lastIndexOf("/"))) !== folder) {
                    throw new SafeError("Unexpected local folder listing.");
                }
                validatePath(path);
            }
            for (const path of listed.files) {
                if (this.excludes(path)) continue;
                registerPath(result, path, false);
                const file = await this.readFile(path, signal);
                if (!file) throw new SafeError("Local file changed during scan.");
                result.set(path, await version(file.data, file.mtime));
            }
            for (const path of listed.folders) {
                if (this.excludes(path)) continue;
                registerPath(result, path, true);
                await this.rejectLink(path);
                await visit(path);
            }
        };
        await visit("");
        return result;
    }

    private async verifyPath(path: string, createParents = false): Promise<void> {
        // Listing each ancestor detects newly introduced case aliases and file/folder collisions.
        let folder = "";
        const parts = path.split("/");
        for (let index = 0; index < parts.length; index++) {
            const child = folder ? folder + "/" + parts[index] : parts[index];
            const list = await this.adapter.list(folder);
            const target = child.normalize("NFC").toUpperCase();
            const aliases = [...list.files, ...list.folders].filter(p => p.normalize("NFC").toUpperCase() === target);
            if (aliases.length > 1 || (aliases.length === 1 && aliases[0] !== child)) {
                throw new SafeError("Local file or folder name changed.");
            }
            const isParent = index < parts.length - 1;
            if ((isParent && list.files.includes(child)) || (!isParent && list.folders.includes(child))) {
                throw new SafeError("Local file and folder paths conflict.");
            }
            if (aliases.length) await this.rejectLink(child);
            if (isParent && !list.folders.includes(child)) {
                if (!createParents) return;
                await this.adapter.mkdir(child);
            }
            folder = child;
        }
    }

    async read(path: string, signal: AbortSignal): Promise<Uint8Array | null> {
        return (await this.readFile(path, signal))?.data ?? null;
    }

    private async readFile(path: string, signal: AbortSignal): Promise<{ data: Uint8Array; mtime: number } | null> {
        this.eligible(path);
        checkSignal(signal);
        await this.verifyPath(path);
        const before = await this.adapter.stat(path);
        if (!before) return null;
        if (before.type !== "file") throw new SafeError("Local path is no longer a file.");
        await this.rejectLink(path);
        const data = new Uint8Array(await this.adapter.readBinary(path));
        const after = await this.adapter.stat(path);
        if (!after || after.type !== "file" || before.mtime !== after.mtime || before.size !== after.size
            || after.size !== data.length) {
            throw new SafeError("Local file changed during read.");
        }
        checkSignal(signal);
        return { data, mtime: after.mtime };
    }

    private async verify(path: string, expected: Version | undefined, signal: AbortSignal): Promise<void> {
        const current = await this.read(path, signal);
        if (!same(current ? await version(current, null) : undefined, expected)) {
            throw new SafeError("Local file changed after planning.");
        }
    }

    private async commitStage(stage: string, path: string, replacing: boolean): Promise<void> {
        try {
            // Obsidian's desktop adapter refuses to rename onto an existing file.
            // Node can replace it in a single filesystem operation.
            if (replacing && Platform.isDesktop && this.adapter instanceof FileSystemAdapter) {
                const base = this.adapter.getBasePath();
                const nodeRequire = require;
                await nodeRequire("fs").promises.rename(base + "/" + stage, base + "/" + path);
            } else {
                await this.adapter.rename(stage, path);
            }
        } catch {
            throw new SafeError("Unable to commit the local download. Close any apps using the file, check vault write access, and try a fresh sync preview.");
        }
    }

    private async track(path: string, mutation: () => Promise<void>): Promise<void> {
        this.status?.writing(path);
        let verified = false;
        try {
            await mutation();
            verified = true;
        } finally {
            this.status?.written(path, verified);
        }
    }

    async write(path: string, data: Uint8Array, expected: Version | undefined, signal: AbortSignal): Promise<void> {
        this.eligible(path);
        await this.verify(path, expected, signal);
        await this.track(path, () => this.stageAndReplace(path, data, expected, signal));
    }

    private async stageAndReplace(path: string, data: Uint8Array, expected: Version | undefined, signal: AbortSignal) {
        await this.verifyPath(path, true);
        const parent = path.substring(0, path.lastIndexOf("/") + 1);
        const stage = parent + ".clearsync-stage-" + crypto.randomUUID();
        try {
            await this.adapter.writeBinary(stage, data.slice().buffer);
            const staged = new Uint8Array(await this.adapter.readBinary(stage));
            const wanted = await version(data, null);
            if (!same(await version(staged, null), wanted)) throw new SafeError("Local staged download could not be verified.");
            await this.verifyPath(stage);
            await this.rejectLink(stage);
            await this.verify(path, expected, signal);
            checkSignal(signal);
            await this.commitStage(stage, path, expected !== undefined);
            await this.verify(path, wanted, signal);
        } finally {
            if (await this.adapter.exists(stage)) await this.adapter.remove(stage);
        }
    }

    async remove(path: string, expected: Version, signal: AbortSignal): Promise<void> {
        await this.verify(path, expected, signal);
        checkSignal(signal);
        await this.track(path, async () => {
            await this.adapter.remove(path);
            await this.verify(path, undefined, signal);
        });
    }
}
