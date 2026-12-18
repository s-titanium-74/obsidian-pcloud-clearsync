import { isList, isRecord } from "./validation";
import type { App, EventRef } from "obsidian";
import { excluded } from "./paths";

const STORAGE_KEY = "pcloud-clearsync-status";
type Result = "clean" | "pending" | "failed" | "cancelled";
type DisplayState = Result | "interrupted" | "active" | "unavailable" | "unknown";
type Marker = { generation: number; state: Result | "interrupted" };
type Active = { generation: number; changed: boolean; writes: Map<string, boolean> };

function validGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validState(value: unknown): value is Marker["state"] {
  return value === "clean" || value === "pending" || value === "failed" ||
    value === "cancelled" || value === "interrupted";
}

/** A device-local record of observed work, scoped to the selected account and root. */
export class SyncStatus {
  private generation = 0;
  private readonly markers = new Map<string, Marker>();
  private readonly active = new Map<string, Active>();
  private readonly refs: EventRef[] = [];
  private started = false;
  private storageUnavailable = false;

  constructor(private readonly app: App, private readonly changed: () => void) {
    try {
      const data: unknown = app.loadLocalStorage(STORAGE_KEY);
      if (!isRecord(data) || data.version !== 1 || !validGeneration(data.generation)) return;
      this.generation = data.generation;
      if (!isList(data.markers)) return;
      for (const entry of data.markers) {
        if (!isList(entry)) continue;
        const [scope, marker] = entry;
        if (typeof scope === "string" && /^[a-zA-Z0-9_-]{0,128}:(EU|US)-\d+-\d+$/.test(scope) &&
          isRecord(marker) && validGeneration(marker.generation) &&
          marker.generation <= this.generation && validState(marker.state)) {
          this.markers.set(scope, { generation: marker.generation, state: marker.state });
        }
      }
    } catch {
      this.storageUnavailable = true;
    }
  }

  private save() {
    try {
      this.app.saveLocalStorage(STORAGE_KEY, {
        version: 1,
        generation: this.generation,
        markers: [...this.markers],
      });
      this.storageUnavailable = false;
    } catch {
      // Keep tracking in memory even if device-local storage is blocked.
      this.storageUnavailable = true;
    }
    this.changed();
  }

  private eligible(path: string): boolean {
    const config = this.app.vault.configDir.normalize("NFC").toUpperCase();
    const candidate = path.normalize("NFC").toUpperCase();
    return !!path && !excluded(path) && candidate !== config && !candidate.startsWith(config + "/");
  }

  private observe(paths: string[], create: boolean) {
    const eligible = paths.filter(path => this.eligible(path));
    if (!eligible.length) return;
    this.generation++;
    for (const active of this.active.values()) {
      const write = [...active.writes.keys()].find(path =>
        eligible.every(candidate => candidate === path || (create && path.startsWith(candidate + "/"))));
      if (write !== undefined) active.writes.set(write, true);
      else active.changed = true;
    }
    this.save();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.app.workspace.onLayoutReady(() => {
      if (!this.started || this.refs.length) return;
      this.refs.push(this.app.vault.on("create", file => this.observe([file.path], true)));
      this.refs.push(this.app.vault.on("modify", file => this.observe([file.path], false)));
      this.refs.push(this.app.vault.on("delete", file => this.observe([file.path], false)));
      this.refs.push(this.app.vault.on("rename", (file, oldPath) => this.observe([file.path, oldPath], false)));
    });
  }

  stop(): void {
    this.started = false;
    for (const ref of this.refs.splice(0)) this.app.vault.offref(ref);
    this.active.clear();
  }

  begin(scope: string): number {
    const generation = this.generation;
    this.active.set(scope, { generation, changed: false, writes: new Map() });
    this.markers.set(scope, { generation, state: "interrupted" });
    this.save();
    return generation;
  }

  /** Register a local mutation before it starts. Only verified mutations absorb their own events. */
  writing(path: string): void {
    for (const active of this.active.values()) active.writes.set(path, false);
  }

  written(path: string, verified: boolean): void {
    let recorded = false;
    let tracked = false;
    for (const active of this.active.values()) {
      if (!active.writes.has(path)) continue;
      tracked = true;
      const observed = active.writes.get(path);
      if (observed) recorded = true;
      if (observed && !verified) active.changed = true;
      active.writes.delete(path);
    }
    // An adapter can complete a local mutation before Obsidian notices it.
    // Other roots still need to see that their local baseline has changed.
    if (verified && tracked && !recorded) {
      this.generation++;
      this.save();
    }
  }

  finish(scope: string, generation: number, state: Result): void {
    const active = this.active.get(scope);
    if (!active || active.generation !== generation) return;
    this.active.delete(scope);
    if (state === "clean" && (active.changed || active.writes.size)) state = "pending";
    this.markers.set(scope, { generation: this.generation, state });
    this.save();
  }

  private state(scope: string): DisplayState {
    const marker = this.markers.get(scope);
    if (this.active.has(scope)) return "active";
    if (marker && marker.state !== "clean") return marker.state;
    if ((marker?.generation ?? 0) < this.generation) return "pending";
    if (this.storageUnavailable) return "unavailable";
    return marker?.state ?? "unknown";
  }

  label(scope: string): string {
    const labels: Record<DisplayState, string> = {
      active: "Sync in progress",
      failed: "Pending — sync failed",
      cancelled: "Pending — sync cancelled",
      interrupted: "Pending — sync interrupted",
      pending: "Pending local changes or review",
      unavailable: "Pending status unavailable",
      clean: "No pending changes observed",
      unknown: "Sync status unknown",
    };
    return labels[this.state(scope)];
  }

  icon(scope: string): string {
    const state = this.state(scope);
    if (state === "active") return "refresh-cw";
    if (state === "clean") return "cloud-check";
    if (state === "unknown") return "cloud";
    return "cloud-alert";
  }
}
