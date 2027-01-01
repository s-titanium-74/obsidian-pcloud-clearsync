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
const maxExpanded = 6 * maxBytes;
const maxPairs = 40000;
// Only remember digests. A repeated scan must still match both the verified
// entries and the current bytes in storage before we can skip compression.
const packedDigests = new WeakMap<App, { scope: string; source: string; sha256: string }>();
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

// Pair matching paths so duplicate path and content hashes are close enough for
// gzip to reuse. Only large caches require the newer WebView compression API.
type Pair = [Row | null, Row | null];

async function compress(scope: string, source: Uint8Array<ArrayBuffer>): Promise<string | undefined> {
  if (source.length > maxExpanded) return;
  const stream = new Blob([source]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.length * 4 / 3 > maxBytes) return;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 16384) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  }
  const payload = JSON.stringify({ schema: 2, scope, gzip: btoa(binary) });
  return payload.length <= maxBytes ? payload : undefined;
}

async function expand(gzip: string): Promise<{ local: ScanCache; remote: ScanCache; source: string }> {
  const bytes = Uint8Array.from(atob(gzip), c => c.charCodeAt(0));
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let remaining = maxExpanded;
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    remaining -= chunk.value.length;
    if (remaining < 0) {
      await reader.cancel();
      throw new Error("Scan cache exceeds size limit.");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  text += decoder.decode();
  const pairs: unknown = JSON.parse(text);
  if (!isList(pairs) || pairs.length > maxPairs) throw new Error("Invalid scan cache.");
  const local: unknown[] = [], remote: unknown[] = [];
  for (const pair of pairs) {
    if (!isList(pair) || pair.length !== 2) throw new Error("Invalid scan cache pair.");
    if (pair[0] !== null) remote.push(pair[0]);
    if (pair[1] !== null) local.push(pair[1]);
  }
  const source = (await version(new TextEncoder().encode(text), null)).hash;
  return { local: decode(local, false), remote: decode(remote, true), source };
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
    if (!isRecord(payload) || payload.scope !== scope) return empty(scope);
    if (payload.schema === 2 && typeof payload.gzip === "string") {
      const { local, remote, source } = await expand(payload.gzip);
      if (generations.get(app) !== generation) return empty(scope);
      packedDigests.set(app, { scope, source, sha256 });
      return { scope, local, remote };
    }
    if (payload.schema !== schema) return empty(scope);
    return { scope, local: decode(payload.local, false), remote: decode(payload.remote, true) };
  } catch {
    // This cache is optional. Corruption, unavailable storage or crypto failures
    // leave both stores to establish fresh verified versions.
    return empty(scope);
  }
}

export function clearScans(app: App): void {
  nextGeneration(app);
  packedDigests.delete(app);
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
    let budget = maxExpanded - 2;
    const pairs: Pair[] = [];
    const byPath = new Map<string, Pair>();
    const collect = (cache: ScanCache, remote: boolean): Row[] => {
      const rows: Row[] = [];
      for (const [path, { key, version: entry }] of cache) {
        const row: Row = [path, key, entry.hash, entry.size, entry.mtime];
        const cost = encoder.encode(JSON.stringify(row)).length + (rows.length ? 1 : 0);
        const previous = byPath.get(path);
        if (cost + 8 <= budget && (previous || pairs.length < maxPairs)) {
          if (previous) previous[1] = row;
          else {
            const pair: Pair = remote ? [row, null] : [null, row];
            pairs.push(pair);
            if (remote) byPath.set(path, pair);
          }
          budget -= cost + 8;
        }
        if (cost > remaining) continue;
        rows.push(row);
        remaining -= cost;
      }
      return rows;
    };
    // Remote cache misses incur network round trips. Keep those entries first.
    const remote = collect(maps.remote, true);
    const local = collect(maps.local, false);
    let payload: string | undefined;
    let source: string | undefined;
    if ((remote.length < maps.remote.size || local.length < maps.local.size)
        && typeof CompressionStream !== "undefined" && typeof DecompressionStream !== "undefined") {
      try {
        const bytes = encoder.encode(JSON.stringify(pairs));
        source = (await version(bytes, null)).hash;
        if (!current()) return;
        const known = packedDigests.get(app);
        if (known && known.scope === maps.scope && known.source === source) {
          const stored: unknown = app.loadLocalStorage(slot);
          if (isRecord(stored) && stored.sha256 === known.sha256 && typeof stored.payload === "string"
              && stored.payload.length <= maxBytes
              && (await version(encoder.encode(stored.payload), null)).hash === known.sha256) return;
        }
        let packed = await compress(maps.scope, bytes);
        // Preserve remote hits first if both sides cannot fit.
        if (!packed && current() && byPath.size > remote.length) {
          const remotePairs = Array.from(byPath.values(), ([row]): Pair => [row, null]);
          packed = await compress(maps.scope, encoder.encode(JSON.stringify(remotePairs)));
        }
        if (packed) payload = packed;
      } catch { /* Keep the bounded uncompressed payload on older WebViews. */ }
    }
    if (!current()) return;
    if (!payload) {
      source = undefined;
      payload = JSON.stringify({ schema, scope: maps.scope, remote, local });
    }
    const sha256 = (await version(encoder.encode(payload), null)).hash;
    if (!current()) return;
    const previous: unknown = app.loadLocalStorage(slot);
    if (!isRecord(previous) || previous.payload !== payload || previous.sha256 !== sha256) {
      // Reuse only a verified digest. Validate every new payload before writing,
      // without rebuilding path registries on an unchanged scan.
      const localPaths: Snapshot = new Map(), remotePaths: Snapshot = new Map();
      const check = (row: Row, remote: boolean) => {
        if (!validateRow(row, remote, remote ? remotePaths : localPaths)) throw new Error("Invalid scan cache entry.");
      };
      if (source) {
        for (const [remoteRow, localRow] of pairs) {
          if (remoteRow) check(remoteRow, true);
          if (localRow) check(localRow, false);
        }
      } else {
        for (const row of remote) check(row, true);
        for (const row of local) check(row, false);
      }
      app.saveLocalStorage(slot, { payload, sha256 });
    }
    if (source) packedDigests.set(app, { scope: maps.scope, source, sha256 });
    else packedDigests.delete(app);
  } catch {
    // A quota error or serialization failure must not block synchronization.
    if (current()) clearScans(app);
  }
}

// An automatic run scans up to three times. Saving once at the end avoids
// serializing and compressing a large cache for every scan.
export class ScanSaver {
  private holding = false;
  private held?: ScanMaps;

  // active() turns false when the cache is cleared, its scope changes or the plugin unloads.
  constructor(private readonly app: App, private readonly maps: ScanMaps, private readonly active: () => boolean) {}

  hold(): void {
    this.holding = true;
  }

  async save(signal: AbortSignal, urgent = false): Promise<void> {
    if (this.holding && !urgent) {
      // A later failed scan clears the live maps. Entries are never modified in place.
      const { scope, local, remote } = this.maps;
      this.held = { scope, local: new Map(local), remote: new Map(remote) };
      return;
    }
    this.held = undefined;
    if (this.active()) await saveScans(this.app, this.maps, signal);
  }

  async flush(signal: AbortSignal): Promise<void> {
    const held = this.held;
    this.held = undefined;
    this.holding = false;
    if (held && this.active()) await saveScans(this.app, held, signal);
  }
}
