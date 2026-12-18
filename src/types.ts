export type Region = "US" | "EU";
export interface Session { region: Region; account: string; token: string }
export interface Root { id: number; path: string }
export interface Version { hash: string; size: number; mtime: number | null }
export type Snapshot = Map<string, Version>;
export type Action = "upload"|"download"|"delete-local"|"delete-remote"|"skip";
export interface Step { path: string; local?: Version; remote?: Version; action: Action; reason: string; conflict: boolean }
export interface Plan { scope: string; steps: Step[]; large: boolean }
export interface Store {
 scan(signal: AbortSignal): Promise<Snapshot>;
 read(path: string, signal: AbortSignal): Promise<Uint8Array | null>;
 // recheck expected (undefined = absent) immediately before commit, stage + verify
 write(path: string, data: Uint8Array, expected: Version | undefined, signal: AbortSignal): Promise<void>;
 remove(path: string, expected: Version, signal: AbortSignal): Promise<void>;
}
export interface HistoryEntry { path: string; time: number; reason: string; outcome: string; backup?: string }
export interface Progress { done: number; total: number; path: string }
