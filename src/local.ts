import { FileSystemAdapter, Platform, type App, type DataAdapter } from "obsidian";
import type { Snapshot, Store, Version, CacheEntry, ScanCache } from "./types";
import { checkSignal, excluded, registerPath, same, validatePath, version } from "./paths";
import type { SyncStatus } from "./status";
import { SafeError } from "./errors";

type NativeStat = {
    isSymbolicLink(): boolean;
    isFile(): boolean;
    isDirectory(): boolean;
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
};
type Metadata = { size: number; mtime: number; key?: string };

// Obsidian exposes a Node-backed adapter only on desktop.
declare const require: (name: string) => {
    promises: {
        lstat(path: string, options?: { bigint: true }): Promise<NativeStat>;
        rename(source: string, target: string): Promise<void>;
    };
};

export class Local implements Store {
    cacheHits = 0;
    private readonly adapter: DataAdapter;

    constructor(private readonly app: App, private readonly status?: SyncStatus,
        private readonly cache?: ScanCache) {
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

    private async nativeStat(path: string): Promise<NativeStat | undefined> {
        const desktop = this.adapter as DataAdapter & { getBasePath?: () => string };
        if (!Platform.isDesktop || !desktop.getBasePath) return;
        const nodeRequire = require;
        const fs = nodeRequire("fs").promises;
        const stat = await fs.lstat(desktop.getBasePath() + "/" + path, { bigint: true });
        if (stat.isSymbolicLink()) throw new SafeError("Symbolic links are unsupported for sync.");
        return stat;
    }

    private async rejectLink(path: string): Promise<void> {
        await this.nativeStat(path);
    }

    private async scanMetadata(path: string): Promise<Metadata> {
        const adapterStat = await this.adapter.stat(path);
        if (!adapterStat || adapterStat.type !== "file") throw new SafeError("Local file changed during scan.");
        const stat = await this.nativeStat(path);
        if (stat && (!stat.isFile() || Number(stat.size) !== adapterStat.size)) {
            throw new SafeError("Local file changed during scan.");
        }
        let key: string | undefined;
        // Adapter mtime and size alone can miss edits with restored timestamps. Require a
        // native file identity and a high-resolution change time, falling back on hashing
        // where the platform/filesystem exposes incomplete or coarse metadata.
        if (stat && typeof stat.ino === "bigint" && stat.ino > 0n
            && typeof stat.dev === "bigint" && stat.dev > 0n
            && typeof stat.mtimeNs === "bigint" && stat.mtimeNs > 0n
            && typeof stat.ctimeNs === "bigint" && stat.ctimeNs > 0n
            && stat.ctimeNs % 1000000n !== 0n
            && Number.isFinite(adapterStat.mtime) && adapterStat.mtime > 0) {
            key = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, adapterStat.mtime].join(":");
        }
        return { size: adapterStat.size, mtime: adapterStat.mtime, key };
    }

    private async scanFile(path: string, signal: AbortSignal): Promise<CacheEntry | { version: Version; key?: undefined }> {
        checkSignal(signal);
        const before = await this.scanMetadata(path);
        const cached = this.cache?.get(path);
        if (before.key && cached?.key === before.key) {
            checkSignal(signal);
            this.cacheHits++;
            return { key: before.key, version: { ...cached.version } };
        }
        const data = new Uint8Array(await this.adapter.readBinary(path));
        const after = await this.scanMetadata(path);
        if (before.mtime !== after.mtime || before.size !== after.size || after.size !== data.length
            || before.key !== after.key) {
            throw new SafeError("Local file changed during read.");
        }
        const current = await version(data, after.mtime);
        checkSignal(signal);
        return { version: current, key: after.key };
    }

    async scan(signal: AbortSignal): Promise<Snapshot> {
        this.cacheHits = 0;
        const result: Snapshot = new Map();
        const nextCache = new Map<string, CacheEntry>();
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
            const files = listed.files.filter(path => !this.excludes(path));
            const folders = listed.folders.filter(path => !this.excludes(path));
            for (const path of files) registerPath(result, path, false);
            for (const path of folders) registerPath(result, path, true);
            // A listing validates names and collisions once for all its direct children.
            // Read in bounded batches, waiting for all outstanding reads even after an error.
            for (let index = 0; index < files.length; index += 4) {
                const batch = files.slice(index, index + 4);
                const reads = await Promise.allSettled(batch.map(path => this.scanFile(path, signal)));
                for (let offset = 0; offset < reads.length; offset++) {
                    const read = reads[offset];
                    if (read.status === "rejected") throw read.reason;
                    const entry = read.value;
                    result.set(batch[offset], entry.version);
                    if (this.cache && entry.key) nextCache.set(batch[offset], { key: entry.key, version: { ...entry.version } });
                }
            }
            for (const path of folders) {
                const before = await this.nativeStat(path);
                if (before && !before.isDirectory()) throw new SafeError("Local folder changed during scan.");
                await visit(path);
                const after = await this.nativeStat(path);
                if (before && (!after || !after.isDirectory() || before.dev !== after.dev
                    || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs
                    || before.ctimeNs !== after.ctimeNs)) {
                    throw new SafeError("Local folder changed during scan.");
                }
            }
        };
        await visit("");
        checkSignal(signal);
        if (this.cache) {
            this.cache.clear();
            for (const [path, entry] of nextCache) this.cache.set(path, entry);
        }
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
