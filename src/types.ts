export type Region = "US" | "EU";
export interface Session { region: Region; account: string; token: string }
export interface Root { id: number; path: string }
export interface Version { hash: string; size: number; mtime: number | null }
export type CacheEntry = { key: string; version: Version };
export type ScanCache = Map<string, CacheEntry>;
export type Snapshot = Map<string, Version>;
export type Action = "upload"|"download"|"delete-local"|"delete-remote"|"skip";
export interface Step { path: string; local?: Version; remote?: Version; action: Action | "defer"; reason: string; conflict: boolean }
export interface Plan { baselineSize?: number; limits?: Limits; scope: string; steps: Step[]; large: boolean }
export interface Store {
 downloadBlockReason?(path: string): string | undefined;
 preflightWrite?(path: string, original: Uint8Array, data: Uint8Array, signal: AbortSignal): void;
 checkEdits?(path: string, data: Uint8Array | null): void;
 recover?(signal: AbortSignal): Promise<void>;
 scan(signal: AbortSignal): Promise<Snapshot>;
 beginApply?(): void;
 endApply?(): void;
 // Drop any contents retained for a file once its step has finished.
 release?(path: string): void;
 // A preliminary read is always followed by a fresh check before changing either side.
 read(path: string, signal: AbortSignal, preliminary?: boolean): Promise<Uint8Array | null>;
 // Recheck expected (undefined = absent) immediately before commit.
 // Return "verified" only after checking the final path and contents or provider metadata.
 write(path: string, data: Uint8Array, expected: Version | undefined, signal: AbortSignal): Promise<void | "verified">;
 remove(path: string, expected: Version, signal: AbortSignal): Promise<void | "verified">;
}
export interface HistoryEntry { path: string; time: number; reason: string; outcome: string; backup?: string }
export interface Progress { done: number; total: number; path: string }

export type Mode = "manual" | "semi" | "auto";
export type Choice = "local" | "remote" | "defer" | "planned";
export type Policy = "ask" | "local" | "remote" | "newest" | "oldest";
export interface Limits { changeLimit: number; deleteLimit: number }
export interface SyncOptions extends Limits { mode: Mode; policy: Policy; days: number; preferLocal: boolean }
export interface Triggers { startup: boolean; resume: boolean; delay: number; interval: number; minimum: number }
