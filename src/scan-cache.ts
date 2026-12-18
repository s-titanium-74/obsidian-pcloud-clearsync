import { isList, isRecord } from "./validation";
import type { App } from "obsidian";
import { excluded, registerPath, version } from "./paths";
import type { ScanCache, Snapshot } from "./types";

export type ScanMaps = { scope: string; local: ScanCache; remote: ScanCache };

type Row = [path: string, key: string, hash: string, size: number, mtime: number | null];
const slot = "pcloud-clearsync-scans";
const schema = 1;
// Leave room in the shared WebView storage quota for Obsidian and other plugins.
const maxBytes = 1024 * 1024;
const generations = new WeakMap<App, number>();
const hashPattern = /^[0-9a-f]{64}$/;
const validScope = (scope: string) => /^[a-zA-Z0-9_-]{0,128}:(EU|US)-\d+-\d+$/.test(scope);
const validId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function nextGeneration(app: App): number {
  const generation = (generations.get(app) ?? 0) + 1;
  generations.set(app, generation);
  return generation;
}

function empty(scope: string): ScanMaps {
  return { scope, local: new Map(), remote: new Map() };
}

function validLocalKey(key: string, size: number, mtime: number | null): boolean {
  const parts = key.split(":");
  if (parts.length !== 6 || ![parts[0], parts[1], parts[3], parts[4]].every(part => /^[1-9]\d*$/.test(part)) ||
      parts[2] !== String(size) || mtime === null || parts[5] !== String(mtime)) return false;
  return !parts[4].endsWith("000000");
}

function validRemoteKey(key: string, size: number, mtime: number | null): boolean {
  const fields: unknown = JSON.parse(key);
  if (!isList(fields) || fields.length !== 5 || JSON.stringify(fields) !== key) return false;
  const [file, parent, bytes, modified, hash] = fields;
  if (!validId(file) || !validId(parent) || bytes !== size || typeof modified !== "string" ||
      typeof hash !== "string" || !/^(?:0|[1-9]\d{0,19})$/.test(hash) || BigInt(hash) > 18446744073709551615n) return false;
  const timestamp = Date.parse(modified);
  return Number.isFinite(timestamp) && (timestamp > 0 ? timestamp : null) === mtime;
}

function validateRow(row: unknown, remote: boolean, paths: Snapshot): row is Row {
  if (!isList(row) || row.length !== 5) return false;
  const [path, key, hash, size, mtime] = row;
  if (typeof path !== "string" || excluded(path) || typeof key !== "string" ||
      typeof hash !== "string" || !hashPattern.test(hash) || !validId(size) ||
      !(mtime === null || (typeof mtime === "number" && Number.isFinite(mtime) && mtime > 0))) return false;
  if (!(remote ? validRemoteKey(key, size, mtime) : validLocalKey(key, size, mtime))) return false;
  // A persisted cache must never contain duplicate or colliding paths.
  if (paths.has(path)) return false;
  registerPath(paths, path, false);
  paths.set(path, { hash, size, mtime });
  return true;
}

function decode(rows: unknown, remote: boolean): ScanCache {
  if (!isList(rows)) throw new Error("Invalid scan cache rows.");
  const cache: ScanCache = new Map();
  const paths: Snapshot = new Map();
  for (const row of rows) {
    if (!validateRow(row, remote, paths)) throw new Error("Invalid scan cache entry.");
    const [path, key, hash, size, mtime] = row;
    cache.set(path, { key, version: { hash, size, mtime } });
  }
  return cache;
}

export async function loadScans(app: App, scope: string): Promise<ScanMaps> {
  try {
    if (!validScope(scope)) return empty(scope);
    const encoder = new TextEncoder();
    const generation = generations.get(app);
    const stored: unknown = app.loadLocalStorage(slot);
    if (!isRecord(stored) || typeof stored.payload !== "string" || stored.payload.length > maxBytes ||
        typeof stored.sha256 !== "string" || !hashPattern.test(stored.sha256)) return empty(scope);
    const { payload: serialized, sha256 } = stored;
    const bytes = encoder.encode(serialized);
    if (bytes.length > maxBytes || (await version(bytes, null)).hash !== sha256 ||
        generations.get(app) !== generation) return empty(scope);
    const payload: unknown = JSON.parse(serialized);
    if (!isRecord(payload) || payload.schema !== schema || payload.scope !== scope) return empty(scope);
    return { scope, local: decode(payload.local, false), remote: decode(payload.remote, true) };
  } catch {
    // This cache is optional. Corruption, unavailable storage or crypto failures
    // leave both stores to establish fresh verified versions.
    return empty(scope);
  }
}

export function clearScans(app: App): void {
  nextGeneration(app);
  try { app.saveLocalStorage(slot, null); } catch { /* Optional storage. */ }
}

export async function saveScans(app: App, maps: ScanMaps, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const generation = nextGeneration(app);
  const current = () => !signal?.aborted && generations.get(app) === generation;
  try {
    if (!validScope(maps.scope)) return;
    const encoder = new TextEncoder();
    const emptyPayload = JSON.stringify({ schema, scope: maps.scope, remote: [], local: [] });
    let remaining = maxBytes - encoder.encode(emptyPayload).length;
    const collect = (cache: ScanCache, remote: boolean): Row[] => {
      const rows: Row[] = [];
      const paths: Snapshot = new Map();
      for (const [path, { key, version: entry }] of cache) {
        const row: Row = [path, key, entry.hash, entry.size, entry.mtime];
        if (!validateRow(row, remote, paths)) throw new Error("Invalid scan cache entry.");
        const cost = encoder.encode(JSON.stringify(row)).length + (rows.length ? 1 : 0);
        if (cost > remaining) continue;
        rows.push(row);
        remaining -= cost;
      }
      return rows;
    };
    // Remote cache misses incur network round trips. Keep those entries first.
    const remote = collect(maps.remote, true);
    const local = collect(maps.local, false);
    const payload = JSON.stringify({ schema, scope: maps.scope, remote, local });
    const sha256 = (await version(encoder.encode(payload), null)).hash;
    if (!current()) return;
    const previous: unknown = app.loadLocalStorage(slot);
    if (!isRecord(previous) || previous.payload !== payload || previous.sha256 !== sha256) {
      app.saveLocalStorage(slot, { payload, sha256 });
    }
  } catch {
    // A quota error or serialization failure must not block synchronization.
    if (current()) clearScans(app);
  }
}
