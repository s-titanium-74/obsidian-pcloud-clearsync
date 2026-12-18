import { getIcon, Notice, Platform, Plugin, requestUrl, setIcon } from "obsidian";
import { APP_KEY } from "./key";
import { Auth } from "./auth";
import { Cloud } from "./cloud";
import { Archive } from "./archive";
import { Engine } from "./engine";
import { Local } from "./local";
import { ClearSyncSettingTab, pickRoot } from "./settings";
import { showHistory, showSync } from "./sync-ui";
import { safeMessage, SafeError } from "./errors";
import type { Root, Session, SyncOptions, Triggers } from "./types";
import { prepare, reviewOutcome, type SyncOutcome } from "./policy";
import { SyncStatus } from "./status";
import { clearScans, loadScans, saveScans, type ScanMaps } from "./scan-cache";
import { schedule } from "./triggers";

interface Preferences extends SyncOptions, Triggers {
  roots: Record<string, Root>;
  results: Record<string, string>;
}

function identity(session: Session) {
  return APP_KEY + ":" + session.region + "-" + session.account;
}

function preferences(data: Partial<Preferences> | null): Preferences {
  const days = Number(data?.days);
  const mode = data?.mode;
  const policy = data?.policy;
  const delay = Number(data?.delay), interval = Number(data?.interval);
  const bounded = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
  const settings: Preferences = {
    minimum: bounded(data?.minimum, 0, 3600, 60),
    changeLimit: bounded(data?.changeLimit, 1, 10000, 20),
    deleteLimit: bounded(data?.deleteLimit, 1, 10000, 5),
    // Existing vaults previously required confirmation for every change.
    mode: mode === "auto" || mode === "semi" ? mode : data == null ? "semi" : "manual",
    policy: policy === "local" || policy === "remote" || policy === "newest" || policy === "oldest"
      ? policy : "ask",
    startup: data?.startup === true, resume: data?.resume === true,
    delay: Number.isInteger(delay) && delay >= 1 && delay <= 3600 ? delay : 0,
    interval: Number.isInteger(interval) && interval >= 1 && interval <= 1440 ? interval : 0,
    days: Number.isInteger(days) && days >= 1 && days <= 3650 ? days : 30,
    preferLocal: data?.preferLocal === true, roots: {}, results: {},
  };
  for (const [key, root] of Object.entries(data?.roots ?? {})) {
    if (/^[a-zA-Z0-9_-]{0,128}:(EU|US)-\d+$/.test(key) && Number.isSafeInteger(root?.id) && root.id >= 0 &&
        typeof root.path === "string" && root.path.startsWith("/")) {
      settings.roots[key] = { id: root.id, path: root.path };
    }
  }
  for (const [key, result] of Object.entries(data?.results ?? {})) {
    if (/^[a-zA-Z0-9_-]{0,128}:(EU|US)-\d+-\d+$/.test(key) && typeof result === "string") settings.results[key] = result;
  }
  return settings;
}

export default class ClearSyncPlugin extends Plugin {
  prefs = preferences(null);
  auth!: Auth;
  private tab!: ClearSyncSettingTab;
  private notice?: Notice;
  private lifetime = new AbortController();
  private operation?: AbortController;
  busy = "";
  private scans?: ScanMaps;
  private ignoreStoredScans = false;
  private tracker!: SyncStatus;
  private indicator?: HTMLElement;
  private triggerClock: { lastStart?: number } = {};
  private stopTriggers?: () => void;

  async onload() {
    const life = this.lifetime = new AbortController();
    this.prefs = preferences(await this.loadData());
    if (life.signal.aborted) return;
    this.auth = new Auth(this.app);
    this.tab = new ClearSyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.tracker = new SyncStatus(this.app, () => {
      if (!life.signal.aborted) {
        this.refreshIndicator();
        this.tab.refreshState();
      }
    });
    const showStatus = () => {
      if (!life.signal.aborted) this.notify(this.syncState() + "\n" + this.status());
    };
    if (Platform.isDesktop) {
      this.indicator = this.addStatusBarItem();
      this.indicator.addEventListener("click", showStatus);
    } else {
      this.indicator = this.addRibbonIcon("cloud", "ClearSync status", showStatus);
    }
    this.tracker.start();
    this.refreshIndicator();
    const command = (id: string, name: string, run: () => void) =>
      this.addCommand({ id, name, callback: () => { if (!life.signal.aborted) run(); } });
    command("show-status", "Show status", showStatus);
    command("sync", "Sync", () => this.sync());
    command("clear-scan-cache", "Clear scan cache", () => this.run("Clearing scan cache", async () => {
      this.resetScans();
      this.notify("The next sync will recheck all file contents.");
    }));
    command("history", "History and recovery", () => this.sync(true));
    command("cancel", "Cancel current operation", () => this.cancel());
    this.configureTriggers();
  }

  private configureTriggers(onLoad = true) {
    this.stopTriggers?.();
    this.stopTriggers = schedule(this.app, { ...this.prefs, startup: onLoad && this.prefs.startup }, () => {
      if (this.lifetime.signal.aborted || this.operation) return;
      try {
        const session = this.auth.session();
        if (session && this.root(session)) void this.sync(false, true);
      } catch (error) { this.notify(safeMessage(error)); }
    }, () => !!this.operation, this.triggerClock);
  }

  onunload() {
    this.scans = undefined;
    this.lifetime.abort();
    this.tracker?.stop();
    this.stopTriggers?.();
    this.cancel();
    this.notice?.hide();
  }

  cancel() { this.operation?.abort(); }

  private notify(message: string) {
    if (this.lifetime.signal.aborted) return;
    this.notice?.hide();
    this.notice = new Notice(message, 8000);
  }

  root(session: Session) { return this.prefs.roots[identity(session)]; }

  private activeScope() {
    const session = this.auth.session();
    const root = session && this.root(session);
    return session && root ? identity(session) + "-" + root.id : null;
  }

  async backupUsage() {
    const scope = this.activeScope();
    return scope ? new Archive(this.app, scope).usage() : null;
  }

  syncState(): string {
    if (this.busy === "Sync" || this.busy === "Scheduled sync") return "Sync in progress";
    try {
      const session = this.auth.session();
      if (!session) return "Disconnected";
      const root = this.root(session);
      return root ? this.tracker.label(identity(session) + "-" + root.id) : "Choose a folder";
    } catch { return "Status unavailable"; }
  }

  private refreshIndicator() {
    if (!this.indicator || this.lifetime.signal.aborted) return;
    const state = this.syncState();
    if (Platform.isDesktop) {
      this.indicator.setText("ClearSync · " + state);
    } else {
      this.indicator.setAttribute("aria-label", "ClearSync · " + state);
      let icon = "cloud";
      try {
        const scope = this.activeScope();
        if (scope) icon = this.tracker.icon(scope);
      } catch { icon = "alert-circle"; }
      setIcon(this.indicator, getIcon(icon) ? icon : "cloud");
    }
  }

  lastResult(): string {
    const scope = this.activeScope();
    return scope && this.prefs.results[scope] || "No sync recorded.";
  }

  status() {
    try {
      const session = this.auth.session();
      if (!session) return "Disconnected from pCloud.";
      const root = this.root(session);
      const label = "Connected (" + session.region + ", account " + session.account + "). ";
      if (!root) return label + "Choose an existing folder.";
      const last = this.lastResult();
      return label + root.path + " (ID " + root.id + "). " + last;
    } catch (error) { return safeMessage(error); }
  }

  private async run(label: string, action: (signal: AbortSignal) => Promise<void>) {
    if (this.lifetime.signal.aborted) return;
    if (this.operation) return this.notify("Finish or cancel the current operation first.");
    const operation = this.operation = new AbortController();
    this.busy = label;
    try {
      this.refreshIndicator();
      this.tab.refresh();
      await action(operation.signal);
    } catch (error) {
      this.notify(operation.signal.aborted ? "Cancelled. Review history before retrying." : safeMessage(error));
    } finally {
      this.operation = undefined;
      this.busy = "";
      this.refreshIndicator();
      if (!this.lifetime.signal.aborted) this.tab.refresh();
    }
  }

  private async persist(next: Preferences) {
    try { await this.saveData(next); }
    catch { throw new SafeError("Could not save ClearSync settings. Check vault storage."); }
    this.prefs = next;
  }

  update(values: Partial<SyncOptions & Triggers>) {
    return this.run("Saving settings", async () => {
      await this.persist(preferences({ ...this.prefs, ...values }));
      if (!this.lifetime.signal.aborted && ["startup", "resume", "delay", "interval", "minimum"].some(k => k in values)) {
        this.configureTriggers(false);
      }
    });
  }

  private resetScans() {
    this.scans = undefined;
    this.ignoreStoredScans = true;
    clearScans(this.app);
  }

  connect() {
    return this.run("Approve access in the browser, then return to Obsidian", async signal => {
      await this.auth.connect(signal);
      this.resetScans();
      this.notify(this.status());
    });
  }

  disconnect() {
    return this.run("Disconnecting", async () => {
      this.auth.disconnect();
      this.resetScans();
      this.notify("Local credentials cleared. Revoke the app separately in pCloud account settings.");
    });
  }

  private session() {
    const session = this.auth.session();
    if (!session) throw new SafeError("Connect to pCloud in ClearSync settings first.");
    return session;
  }

  choose() {
    return this.run("Choosing folder", async signal => {
      const session = this.session();
      const root = await pickRoot(this.app, session, signal);
      if (!root || signal.aborted) return;
      await this.persist({ ...this.prefs, roots: { ...this.prefs.roots, [identity(session)]: root } });
      this.resetScans();
    });
  }

  sync(history = false, scheduled = false) {
    return this.run(history ? "History and recovery" : scheduled ? "Scheduled sync" : "Sync", async signal => {
      const session = this.session();
      const root = this.root(session);
      if (!root) throw new SafeError("Choose a pCloud folder in ClearSync settings first.");
      const scope = identity(session) + "-" + root.id;
      const archive = new Archive(this.app, scope);
      if (history) return showHistory(this.app, archive, signal);
      if (this.scans?.scope !== scope) {
        if (this.scans) this.resetScans();
        const maps = this.ignoreStoredScans ? { scope, local: new Map(), remote: new Map() }
          : await loadScans(this.app, scope);
        if (signal.aborted) return;
        this.scans = maps;
        this.ignoreStoredScans = false;
      }
      const maps = this.scans;
      const local = new Local(this.app, this.tracker, maps.local);
      const cloud = new Cloud(session, root, path => local.excludes(path), requestUrl, maps.remote);
      const engine = new Engine(local, cloud, archive, this.prefs, scanSignal => saveScans(this.app, maps, scanSignal));
      const tracker = this.tracker;
      const generation = tracker.begin(scope);
      let outcome: SyncOutcome = "cancelled";
      let last = "";
      try {
        if (scheduled) {
          const review = await prepare(engine, this.prefs, signal, () => {});
          outcome = reviewOutcome(review);
          last = new Date().toISOString() + " " + review.status;
          if (outcome === "pending") this.notify(review.status + " Run ClearSync: Sync to review.");
        } else {
          await showSync(this.app, root, engine, this.prefs, signal,
            (message, state) => {
              outcome = state;
              last = new Date().toISOString() + " " + message;
            });
        }
      } catch (error) {
        outcome = signal.aborted ? "cancelled" : "failed";
        last = new Date().toISOString() + " " + (signal.aborted ? "Sync cancelled." : safeMessage(error));
        throw error;
      } finally {
        tracker.finish(scope, generation, outcome);
        if (last && !signal.aborted) await this.persist({ ...this.prefs, results: { ...this.prefs.results, [scope]: last } });
      }
    });
  }
}
