import { decodeRecord, encodeRecord, siblings, type Replacement } from "./replacement";
import { Platform, type App, type DataAdapter } from "obsidian";
import type { Snapshot, Store, Version, CacheEntry, ScanCache } from "./types";
import { checkSignal, excluded, registerPath, same, validatePath, version } from "./paths";
import type { SyncStatus } from "./status";
import { DeferredEdit, SafeError } from "./errors";
import { checkEdits, isMarkdown, prepareMarkdown } from "./markdown";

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
    };
};

// Desktop scans mostly wait on file metadata. Mobile reads every file and has less memory.
const desktopReads = 16;
const mobileReads = 4;
const parallelBytes = 24 * 1024 * 1024;

const lock = Symbol.for("pcloud-clearsync.local-write");

export class Local implements Store {
    cacheHits = 0;
    private readonly adapter: DataAdapter;
    private readingBytes = 0;
    private waiting: (() => void)[] = [];

    constructor(private readonly app: App, private readonly status?: SyncStatus,
        private readonly cache?: ScanCache) {
        this.adapter = app.vault.adapter;
    }

    downloadBlockReason(path: string): string | undefined {
        if (!Platform.isAndroidApp) return;
        const encoder = new TextEncoder();
        for (const name of path.split("/")) {
            const size = encoder.encode(name).byteLength;
            if (size > 255) {
                return `A file or folder name uses ${size} UTF-8 bytes. Shorten it to 255 bytes or less for Android, then sync again.`;
            }
        }
        return undefined;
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
        // UI mode can differ from the runtime. Load Node only inside the desktop app.
        if (!Platform.isDesktopApp || !desktop.getBasePath) return;
        const fs = require("fs").promises;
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

    // Hold at most parallelBytes of scanned contents. A larger file is read alone.
    private async reserve<T>(size: number, read: () => Promise<T>): Promise<T> {
        while (this.readingBytes && this.readingBytes + size > parallelBytes) {
            await new Promise<void>(resolve => this.waiting.push(resolve));
        }
        this.readingBytes += size;
        try {
            return await read();
        } finally {
            this.readingBytes -= size;
            for (const resume of this.waiting.splice(0)) resume();
        }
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
        return this.reserve(before.size, () => this.hashFile(path, before, signal));
    }

    private async hashFile(path: string, before: Metadata, signal: AbortSignal) {
        checkSignal(signal);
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
                // An orphan could be the only surviving original. Never let a
                // missing journal turn an interrupted rename into a deletion.
                if (/(?:^|\/)\.clearsync-old-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(path)) {
                    throw new SafeError("Unresolved local replacement file found. Preserve all versions and check recovery instructions.");
                }
            }
            const files = listed.files.filter(path => !this.excludes(path));
            const folders = listed.folders.filter(path => !this.excludes(path));
            for (const path of files) registerPath(result, path, false);
            for (const path of folders) registerPath(result, path, true);
            // A listing validates names and collisions once for all its direct children.
            // Read in bounded batches, waiting for all outstanding reads even after an error.
            const reads = Platform.isDesktopApp ? desktopReads : mobileReads;
            for (let index = 0; index < files.length; index += reads) {
                const batch = files.slice(index, index + reads);
                const results = await Promise.allSettled(batch.map(path => this.scanFile(path, signal)));
                for (let offset = 0; offset < results.length; offset++) {
                    const read = results[offset];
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

    preflightWrite(path: string, original: Uint8Array, data: Uint8Array, signal: AbortSignal): void {
        // Validate now, then prepare again at commit time against the latest editor state.
        if (isMarkdown(path)) prepareMarkdown(this.app, path, original, data, signal);
    }

    checkEdits(path: string, data: Uint8Array | null): void {
        checkEdits(this.app, path, data);
    }

    private async verify(path: string, expected: Version | undefined, signal: AbortSignal, preparing = false) {
        const current = await this.read(path, signal);
        if (!same(current ? await version(current, null) : undefined, expected)) {
            if (preparing && expected && current && isMarkdown(path)) throw new DeferredEdit();
            throw new SafeError("Local file changed after planning.");
        }
        return current;
    }

    private get journal(): string {
        return this.app.vault.configDir + "/pcloud-clearsync-replacement.json";
    }

    private async locked(operation: () => Promise<void>): Promise<void> {
        // The same adapter survives a plugin reload. A new instance must never
        // recover the gap between two renames belonging to the previous one.
        const adapter = this.adapter as DataAdapter & { [lock]?: boolean };
        if (adapter[lock]) throw new SafeError("A local file operation is in progress. Retry shortly.");
        Object.defineProperty(adapter, lock, { value: true, configurable: true });
        try {
            await operation();
        } finally {
            delete adapter[lock];
        }
    }

    private async inspect(path: string): Promise<Version | undefined> {
        await this.verifyPath(path);
        const stat = await this.adapter.stat(path);
        if (!stat) return;
        if (stat.type !== "file") throw new SafeError("Unexpected folder during local replacement.");
        await this.rejectLink(path);
        return version(new Uint8Array(await this.adapter.readBinary(path)), null);
    }

    private async expect(path: string, expected: Version | undefined): Promise<void> {
        if (!same(await this.inspect(path), expected)) {
            throw new SafeError("A local replacement file changed. Preserve all versions and check recovery instructions.");
        }
    }

    private async rename(source: string, target: string): Promise<void> {
        try {
            await this.adapter.rename(source, target);
        } catch {
            throw new SafeError("Unable to commit the local download. Close any apps using the file, check vault write access, and try a fresh sync preview.");
        }
    }

    private async readRecord(): Promise<{ record: Replacement; digest: Version } | undefined> {
        validatePath(this.journal);
        // Check even hidden ancestors on desktop. Some adapters omit them
        // from normal folder listings. No tree walk for a missing journal.
        const parts = this.app.vault.configDir.split("/");
        for (let i = 1; i <= parts.length; i++) await this.rejectLink(parts.slice(0, i).join("/"));
        if (!await this.adapter.stat(this.journal)) return;
        await this.verifyPath(this.journal);
        await this.rejectLink(this.journal);
        const data = new Uint8Array(await this.adapter.readBinary(this.journal));
        const record = await decodeRecord(data);
        this.eligible(record.path);
        return { record, digest: await version(data, null) };
    }

    private async publish(record: Replacement): Promise<Version> {
        const pending = this.journal + ".pending-" + record.id;
        const data = await encodeRecord(record);
        const digest = await version(data, null);
        await this.expect(pending, undefined);
        await this.adapter.writeBinary(pending, data.slice().buffer);
        await this.expect(pending, digest);
        await this.expect(this.journal, undefined);
        await this.rename(pending, this.journal);
        await this.expect(this.journal, digest);
        return digest;
    }

    // A single immutable record covers every crash point. An observed third
    // version or an impossible combination always leaves the record in place.
    private async reconcile(record: Replacement, digest: Version, declined = false): Promise<void> {
        const { path, id, before, after } = record;
        const { stage, aside } = siblings(path, id);
        const old = await this.inspect(aside);
        const staged = await this.inspect(stage);
        const target = await this.inspect(path);
        const copied = record.format === 2;
        // Only the live writer knows it has not handed replacement text to
        // Obsidian. A concurrent save during preparation must survive cleanup.
        const untouched = copied && declined && target && staged;
        const rollback = (copied || !old) && same(target, before);
        const installed = (copied || !staged) && same(target, after);
        const gap = !target && !!old;
        if ((old && !same(old, before)) || (staged && !same(staged, after))
            || !(rollback || installed || gap || untouched)) {
            throw new SafeError("Local replacement needs manual recovery. Preserve all versions before retrying sync.");
        }
        await this.expect(this.journal, digest);
        if (gap) {
            await this.expect(aside, before);
            await this.expect(path, undefined);
            await this.rename(aside, path);
        }
        const final = untouched ? target : installed ? after : before;
        const cleanup = async (file: string, expected: Version) => {
            await this.expect(file, expected);
            await this.expect(path, final);
            await this.expect(this.journal, digest);
            await this.adapter.remove(file);
        };
        if (staged) await cleanup(stage, after);
        if (old && !gap) await cleanup(aside, before);
        await this.expect(path, final);
        await this.expect(this.journal, digest);
        await this.adapter.remove(this.journal);
    }

    async recover(signal: AbortSignal): Promise<void> {
        checkSignal(signal);
        await this.locked(async () => {
            try {
                const saved = await this.readRecord();
                if (!saved) return;
                checkSignal(signal);
                await this.track(saved.record.path, () => this.reconcile(saved.record, saved.digest));
            } catch (error) {
                if (error instanceof SafeError) throw error;
                throw new SafeError("Cannot recover an interrupted local replacement. Preserve all versions and check recovery instructions.");
            }
        });
        checkSignal(signal);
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
        await this.locked(async () => {
            try {
                if (await this.readRecord()) throw new SafeError("Recover the interrupted replacement before writing files.");
                await this.verify(path, expected, signal, true);
                await this.track(path, () => this.stageAndReplace(path, data, expected, signal));
            } catch (error) {
                if (error instanceof SafeError) throw error;
                throw new SafeError("Local replacement failed. Check storage and recovery before retrying.");
            }
        });
    }

    private async stageAndReplace(path: string, data: Uint8Array, expected: Version | undefined, signal: AbortSignal) {
        await this.verifyPath(path, true);
        const id = crypto.randomUUID();
        const { stage, aside } = siblings(path, id);
        const pendingCopy = aside + ".pending";
        let preparingCopy: Uint8Array | undefined;
        const after = await version(data, null);
        await this.expect(stage, undefined);
        await this.adapter.writeBinary(stage, data.slice().buffer);
        let published = false;
        try {
            await this.expect(stage, after);
            const original = await this.verify(path, expected, signal, true);
            checkSignal(signal);
            if (!expected || !original) {
                this.checkEdits(path, null);
                await this.rename(stage, path);
                await this.verify(path, after, signal);
                return;
            }
            const process = isMarkdown(path) ? prepareMarkdown(this.app, path, original, data, signal) : null;
            await this.expect(aside, undefined);
            const record: Replacement = { format: process ? 2 : 1, id, path, before: expected, after };
            if (process) {
                // A short write must not leave a corrupt recovery record or an
                // orphan .clearsync-old file that blocks the next vault scan.
                await this.expect(pendingCopy, undefined);
                preparingCopy = original;
                await this.adapter.writeBinary(pendingCopy, original.slice().buffer);
                await this.expect(pendingCopy, expected);
                if (!same(await this.inspect(path), expected)) throw new DeferredEdit();
                checkSignal(signal);
            }
            const digest = await this.publish(record);
            published = true;
            let declined = !!process;
            try {
                await this.expect(aside, undefined);
                if (process) {
                    await this.rename(pendingCopy, aside);
                    preparingCopy = undefined;
                    await this.expect(aside, expected);
                    await this.expect(this.journal, digest);
                }
                await this.expect(stage, after);
                if (process) {
                    if (!same(await this.inspect(path), expected)) throw new DeferredEdit();
                    declined = false;
                    try {
                        await process();
                    } catch (error) {
                        declined = error instanceof DeferredEdit;
                        throw error;
                    }
                } else {
                    await this.verify(path, expected, signal);
                    checkSignal(signal);
                    await this.rename(path, aside);
                    await this.expect(this.journal, digest);
                    await this.expect(aside, expected);
                    await this.expect(stage, after);
                    await this.expect(path, undefined);
                    checkSignal(signal);
                    await this.rename(stage, path);
                }
            } finally {
                // Once the original may have moved, finish or roll back even if
                // cancellation or plugin unload has aborted the operation.
                await this.reconcile(record, digest, declined);
            }
            await this.verify(path, after, signal);
        } finally {
            if (preparingCopy) {
                // ENOSPC can leave a partial write. Only remove a verified
                // prefix of the bytes we attempted to copy at this unique path.
                const saved = await this.inspect(pendingCopy);
                if (saved && saved.size <= preparingCopy.length &&
                    same(saved, await version(preparingCopy.subarray(0, saved.size), null))) {
                    await this.adapter.remove(pendingCopy);
                }
            }
            if (!published && same(await this.inspect(stage), after)) await this.adapter.remove(stage);
        }
    }

    async remove(path: string, expected: Version, signal: AbortSignal): Promise<void> {
        const original = await this.verify(path, expected, signal);
        checkSignal(signal);
        this.checkEdits(path, original);
        await this.track(path, async () => {
            await this.adapter.remove(path);
            await this.verify(path, undefined, signal);
        });
    }
}
