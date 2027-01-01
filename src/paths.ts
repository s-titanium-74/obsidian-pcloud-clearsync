import type { Snapshot, Version } from "./types";
import { SafeError } from "./errors";

// Use portable names across Windows, Android and pCloud.
export function validatePath(path: string): void {
    for (const part of path.split("/")) {
        if (!part || part === "." || part === ".." || /[\\:*?"<>|]/u.test(part) || Array.from(part).some(char => char.charCodeAt(0) < 32)
            || /[. ]$/u.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)) {
            throw new SafeError("Unsafe file or folder name encountered. Sync stopped.");
        }
    }
}

export function excluded(path: string): boolean {
    return path.split("/").some(part => part.startsWith(".") && part !== "." && part !== "..");
}

export function same(a?: Version, b?: Version): boolean {
    return a?.hash === b?.hash && a?.size === b?.size;
}

export async function digest(algorithm: "SHA-1" | "SHA-256", data: Uint8Array): Promise<string> {
    const result = await crypto.subtle.digest(algorithm, data.slice().buffer);
    return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function version(data: Uint8Array, mtime: number | null): Promise<Version> {
    return {
        hash: await digest("SHA-256", data),
        size: data.byteLength,
        mtime: typeof mtime === "number" && Number.isFinite(mtime) && mtime > 0 ? mtime : null
    };
}

type Entry = { path: string; directory: boolean };
const registries = new WeakMap<Snapshot, Map<string, Entry>>();

function key(path: string): string {
    return path.normalize("NFC").toUpperCase();
}

export function registerPath(snapshot: Snapshot, path: string, directory: boolean): void {
    validatePath(path);
    let entries = registries.get(snapshot);
    if (!entries) {
        entries = new Map();
        registries.set(snapshot, entries);
    }
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index++) {
        const prefix = parts.slice(0, index).join("/");
        const isDirectory = index < parts.length || directory;
        const old = entries.get(key(prefix));
        if (old && (old.path !== prefix || old.directory !== isDirectory)) {
            throw new SafeError("Conflicting file or folder paths encountered. Sync stopped.");
        }
        entries.set(key(prefix), { path: prefix, directory: isDirectory });
    }
}

export function validateCombined(...snapshots: Snapshot[]): void {
    const combined: Snapshot = new Map();
    for (const snapshot of snapshots) {
        for (const path of snapshot.keys()) {
            registerPath(snapshot, path, false);
        }
        for (const entry of registries.get(snapshot)?.values() ?? []) {
            registerPath(combined, entry.path, entry.directory);
        }
    }
}

export function checkSignal(signal: AbortSignal): void {
    if (signal.aborted) throw new SafeError("Sync cancelled.");
}
