import { isList, isRecord } from "./validation";
import type { App } from "obsidian";
import { SafeError } from "./errors";
import { Local } from "./local";
import { excluded, validatePath, version } from "./paths";
import type { HistoryEntry, Snapshot, Version } from "./types";

const LIMIT = 1024 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const ID = /^\d{13}-[0-9a-f]{32}$/;
const STATE = /^state-(\d{12})\.json$/;
const HISTORY = /^history-(\d{13}-[0-9a-f]{32})\.json$/;

interface Backup extends HistoryEntry { backup: string; version: Version }

function identifier(): string {
  const random = crypto.getRandomValues(new Uint8Array(16));
  return `${String(Date.now()).padStart(13, "0")}-${Array.from(random, n => n.toString(16).padStart(2, "0")).join("")}`;
}

function validVersion(value: unknown): value is Version {
  return isRecord(value) && typeof value.hash === "string" && /^[0-9a-f]{64}$/i.test(value.hash)
    && typeof value.size === "number" && Number.isSafeInteger(value.size) && value.size >= 0
    && (value.mtime === null || Number.isFinite(value.mtime));
}

function validHistory(entry: unknown): asserts entry is HistoryEntry {
  if (!isRecord(entry) || typeof entry.path !== "string" || !Number.isFinite(entry.time)
    || typeof entry.reason !== "string" || typeof entry.outcome !== "string"
    || (entry.backup !== undefined && (typeof entry.backup !== "string" || !ID.test(entry.backup)))) {
    throw new SafeError("Recovery history is damaged.");
  }
  validatePath(entry.path);
}

export class Archive {
  private checkpoints = new WeakMap<Snapshot, {
    base: string;
    checksum: string;
    latest: string;
    // Reopen a loaded base before its first reuse. Never alias mutable caller versions.
    entries?: Snapshot;
  }>();

  // Stored backup bytes. Pruning at the start of each apply discards the total.
  private stored?: number;

  constructor(private app: App, readonly scope: string) {}

  private get adapter() { return this.app.vault.adapter; }

  private async directory(create = true): Promise<string> {
    const base = `${this.app.vault.configDir}/pcloud-clearsync-archive`;
    if (create && !await this.adapter.exists(base)) await this.adapter.mkdir(base);
    const hash = (await version(new TextEncoder().encode(this.scope), null)).hash;
    const dir = `${base}/${hash}`;
    if (create && !await this.adapter.exists(dir)) await this.adapter.mkdir(dir);
    return dir;
  }

  private async states(dir: string): Promise<string[]> {
    return (await this.adapter.list(dir)).files.filter(path => STATE.test(path.split("/").pop()!)).sort();
  }

  private async commitJson(path: string, value: unknown): Promise<void> {
    const staged = `${path}.pending-${identifier()}`;
    const json = JSON.stringify(value);
    await this.adapter.write(staged, json);
    if (await this.adapter.read(staged) !== json) throw new SafeError("Recovery metadata verification failed.");
    await this.adapter.rename(staged, path);
    if (await this.adapter.read(path) !== json) throw new SafeError("Recovery metadata verification failed.");
  }

  async snapshot(): Promise<Snapshot> {
    const dir = await this.directory(false);
    if (!await this.adapter.exists(dir)) return new Map();
    const states = await this.states(dir);
    const latest = states[states.length - 1];
    if (!latest) return new Map();
    const saved: unknown = JSON.parse(await this.adapter.read(latest));
    if (!isRecord(saved) || saved.scope !== this.scope) throw new SafeError("Sync state is damaged.");
    const result: Snapshot = new Map();
    if (saved.format === 1) {
      const checksum = await this.readBase(saved, result);
      this.checkpoints.set(result, { base: latest, latest, checksum });
      return result;
    }
    if (saved.format !== 2 || typeof saved.base !== "string" || !STATE.test(saved.base)
        || !isList(saved.changes) || saved.changes.length > 128) throw new SafeError("Sync state is damaged.");
    const base = dir + "/" + saved.base;
    if (base >= latest || !states.includes(base)) throw new SafeError("Sync state is missing its base.");
    const checksum = await this.readBase(JSON.parse(await this.adapter.read(base)), result);
    if (await this.digest([saved.base, checksum, saved.changes]) !== saved.checksum) {
      throw new SafeError("Sync state integrity verification failed.");
    }
    this.applyRows(saved.changes, result, true);
    this.checkpoints.set(result, { base, latest, checksum });
    return result;
  }

  private async digest(value: unknown): Promise<string> {
    return (await version(new TextEncoder().encode(JSON.stringify(value)), null)).hash;
  }

  private async readBase(saved: unknown, result: Snapshot): Promise<string> {
    if (!isRecord(saved) || saved.format !== 1 || saved.scope !== this.scope || !isList(saved.entries)) throw new SafeError("Sync state is damaged.");
    const checksum = await this.digest(saved.entries);
    if (checksum !== saved.checksum) throw new SafeError("Sync state integrity verification failed.");
    this.applyRows(saved.entries, result, false);
    return checksum;
  }

  private applyRows(rows: unknown[], result: Snapshot, delta: boolean): void {
    const seen = delta ? new Set<string>() : result;
    for (const row of rows) {
      if (!isList(row) || row.length !== 2 || typeof row[0] !== "string") throw new SafeError("Sync state is damaged.");
      const [path, item] = row;
      validatePath(path);
      if (excluded(path) || seen.has(path)) throw new SafeError("Sync state is damaged.");
      if (seen instanceof Set) seen.add(path);
      if (delta && item === null) result.delete(path);
      else if (validVersion(item)) result.set(path, item);
      else throw new SafeError("Sync state is damaged.");
    }
  }

  // Recompute the bounded diff from the original full state. A path hint alone
  // cannot prove there were no other edits, especially across sync runs.
  private differences(entries: Snapshot, snapshot: Snapshot) {
    const changes: [string, Version | null][] = [];
    for (const [path, current] of snapshot) {
      const old = entries.get(path);
      if (!old || old.hash !== current.hash || old.size !== current.size || old.mtime !== current.mtime) {
        changes.push([path, current]);
        if (changes.length > 128) return;
      }
    }
    for (const path of entries.keys()) {
      if (!snapshot.has(path)) {
        changes.push([path, null]);
        if (changes.length > 128) return;
      }
    }
    return changes;
  }

  // Each delta independently references one full snapshot, never another delta.
  async save(snapshot: Snapshot, changedPath?: string): Promise<void> {
    const dir = await this.directory();
    const states = await this.states(dir);
    const latest = states[states.length - 1];
    const sequence = latest ? Number(STATE.exec(latest.split("/").pop()!)![1]) + 1 : 1;
    if (sequence > 999999999999) throw new SafeError("Sync state sequence exhausted.");
    const path = `${dir}/state-${String(sequence).padStart(12, "0")}.json`;
    const previous = this.checkpoints.get(snapshot);
    this.checkpoints.delete(snapshot);
    let keep: string | undefined;
    if (previous && previous.latest !== latest) throw new SafeError("Sync state changed. Retry with a fresh preview.");
    if (changedPath && previous && snapshot.size >= 256) {
      if (!states.includes(previous.base)) throw new SafeError("Sync state is missing its base.");
      if (!previous.entries) {
        const entries: Snapshot = new Map();
        const checksum = await this.readBase(JSON.parse(await this.adapter.read(previous.base)), entries);
        if (checksum !== previous.checksum) throw new SafeError("Sync state integrity verification failed.");
        previous.entries = entries;
      }
    }
    const changes = changedPath && previous?.entries && snapshot.size >= 256
      ? this.differences(previous.entries, snapshot) : undefined;
    if (changes && previous) {
      const base = previous.base.split("/").pop()!;
      const checksum = await this.digest([base, previous.checksum, changes]);
      await this.commitJson(path, { format: 2, scope: this.scope, base, changes, checksum });
      keep = previous.base;
      this.checkpoints.set(snapshot, { ...previous, latest: path });
    } else {
      const entries = [...snapshot].map(([key, value]) => [key, { ...value }] as const);
      const checksum = await this.digest(entries);
      await this.commitJson(path, { format: 1, scope: this.scope, entries, checksum });
      this.checkpoints.set(snapshot, { base: path, checksum, latest: path, entries: new Map(entries) });
    }
    for (const old of states) if (old !== keep) await this.adapter.remove(old);
  }

  private async backupMetadata(dir: string, id: string): Promise<Backup> {
    if (!ID.test(id)) throw new SafeError("Invalid backup identifier.");
    const entry: unknown = JSON.parse(await this.adapter.read(`${dir}/${id}/metadata.json`));
    validHistory(entry);
    if (entry.backup !== id || !("version" in entry) || !validVersion(entry.version)) throw new SafeError("Backup metadata is damaged.");
    return { ...entry, backup: id, version: entry.version };
  }

  private async verifiedData(dir: string, entry: Backup): Promise<Uint8Array> {
    const path = `${dir}/${entry.backup}/data`;
    const data = new Uint8Array(await this.adapter.readBinary(path));
    const actual = await version(data, null);
    if (actual.hash !== entry.version.hash || actual.size !== entry.version.size) throw new SafeError("Backup integrity verification failed.");
    return data;
  }

  private async backupBytes(dir: string): Promise<number> {
    let size = 0;
    for (const folder of (await this.adapter.list(dir)).folders) {
      const name = folder.split("/").pop()!;
      if (!ID.test(name) && !(name.startsWith("pending-") && ID.test(name.slice(8)))) continue;
      const stat = await this.adapter.stat(`${folder}/data`);
      size += stat?.size ?? 0;
    }
    return size;
  }

  async usage(): Promise<{bytes: number; limit: number}> {
    const dir = await this.directory(false);
    const bytes = await this.adapter.exists(dir) ? await this.backupBytes(dir) : 0;
    return { bytes, limit: LIMIT };
  }

  async backup(path: string, data: Uint8Array, reason: string): Promise<string> {
    validatePath(path);
    if (excluded(path)) throw new SafeError("Excluded path cannot be backed up.");
    const dir = await this.directory();
    this.stored ??= await this.backupBytes(dir);
    if (this.stored + data.byteLength > LIMIT) throw new SafeError("The recovery storage limit (1 GiB) would be exceeded. Retain or export existing backups before retrying.");
    const total = this.stored + data.byteLength;
    // An interrupted backup can leave any part of its data. Count again after a failure.
    this.stored = undefined;
    const id = identifier();
    const staged = `${dir}/pending-${id}`;
    await this.adapter.mkdir(staged);
    const expected = await version(data, null);
    const entry: Backup = { path, time: Date.now(), reason, outcome: "Backup created", backup: id, version: expected };
    await this.adapter.writeBinary(`${staged}/data`, new Uint8Array(data).buffer);
    await this.commitJson(`${staged}/metadata.json`, entry);
    const read = await version(new Uint8Array(await this.adapter.readBinary(`${staged}/data`)), null);
    if (read.hash !== expected.hash || read.size !== expected.size) throw new SafeError("Backup integrity verification failed.");
    await this.adapter.rename(staged, `${dir}/${id}`);
    await this.verifiedData(dir, await this.backupMetadata(dir, id));
    this.stored = total;
    return id;
  }

  async record(entry: HistoryEntry): Promise<void> {
    validHistory(entry);
    const dir = await this.directory();
    await this.commitJson(`${dir}/history-${identifier()}.json`, entry);
  }

  async history(): Promise<HistoryEntry[]> {
    const dir = await this.directory(false);
    if (!await this.adapter.exists(dir)) return [];
    const listing = await this.adapter.list(dir);
    const entries = await this.records(listing.files);
    const recorded = new Set(entries.map(entry => entry.backup));
    for (const folder of listing.folders) {
      const id = folder.split("/").pop()!;
      if (ID.test(id) && !recorded.has(id)) entries.push(await this.backupMetadata(dir, id));
    }
    return entries.sort((a, b) => b.time - a.time);
  }

  private async records(files: string[]): Promise<HistoryEntry[]> {
    const entries: HistoryEntry[] = [];
    for (const file of files.filter(path => HISTORY.test(path.split("/").pop()!))) {
      const entry: unknown = JSON.parse(await this.adapter.read(file));
      validHistory(entry);
      entries.push(entry);
    }
    return entries;
  }

  async available(id: string): Promise<boolean> {
    if (!ID.test(id)) return false;
    return this.adapter.exists(`${await this.directory(false)}/${id}/metadata.json`);
  }

  async previewText(id: string): Promise<string> {
    const dir = await this.directory(false);
    if (!await this.available(id)) throw new SafeError("This backup is no longer available.");
    const entry = await this.backupMetadata(dir, id);
    if (!/\.(?:md|txt)$/i.test(entry.path) || entry.version.size > 1024 * 1024) {
      throw new SafeError("Restore and open a separate copy to view this backup.");
    }
    return new TextDecoder().decode(await this.verifiedData(dir, entry));
  }

  async restore(id: string, signal: AbortSignal): Promise<string> {
    const dir = await this.directory(false);
    if (!await this.available(id)) throw new SafeError("This backup is no longer available.");
    const entry = await this.backupMetadata(dir, id);
    const data = await this.verifiedData(dir, entry);
    const original = entry.path.split("/").pop()!;
    const dot = original.lastIndexOf(".");
    const suffix = dot > 0 ? Array.from(original.slice(dot)).slice(0, 24).join("").replace(/[. ]+$/, "") : "";
    const stem = dot > 0 ? original.slice(0, dot) : original;
    const path = `Recovered-${identifier()}-${Array.from(stem).slice(0, 36).join("")}${suffix}`;
    validatePath(path);
    await new Local(this.app).write(path, data, undefined, signal);
    return path;
  }

  async prune(days: number): Promise<void> {
    if (!Number.isFinite(days) || days < 1) throw new SafeError("Invalid backup retention period.");
    this.stored = undefined;
    const cutoff = Date.now() - days * DAY;
    const dir = await this.directory();
    const listing = await this.adapter.list(dir);
    let recorded: Set<string | undefined> | undefined;
    for (const folder of listing.folders) {
      const name = folder.split("/").pop()!;
      if (ID.test(name) && (await this.backupMetadata(dir, name)).time < cutoff) {
        recorded ??= new Set((await this.records(listing.files)).map(entry => entry.backup));
        if (!recorded.has(name)) await this.record(await this.backupMetadata(dir, name));
        const staged = `${dir}/pending-${name}`;
        await this.adapter.rename(folder, staged);
        await this.adapter.rmdir(staged, true);
      } else if (name.startsWith("pending-") && ID.test(name.slice(8)) && Number(name.slice(8, 21)) < cutoff) {
        await this.adapter.rmdir(folder, true);
      }
    }
    for (const file of listing.files) {
      const pending = file.match(/\.pending-(\d{13}-[0-9a-f]{32})$/);
      if (pending && Number(pending[1].slice(0, 13)) < cutoff) await this.adapter.remove(file);
    }
  }
}
