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
import type { Root, Session, Step, SyncOptions, Triggers } from "./types";
import { prepare, reviewOutcome, type SyncOutcome } from "./policy";
import { SyncStatus } from "./status";
import { clearScans, loadScans, ScanSaver, type ScanMaps } from "./scan-cache";
import { SyncDebug, type DebugOptions } from "./debug";
import { ReviewAlerts } from "./alerts";
import { schedule, type Trigger } from "./triggers";

interface Preferences extends SyncOptions, Triggers, DebugOptions {
  roots: Record<string, Root>;
  results: Record<string, string>;
  setupComplete: Record<string, true>;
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
    debug: data?.debug === true,
    debugCountdown: data?.debugCountdown !== false,
    debugNotices: data?.debugNotices !== false,
    debugLog: data?.debugLog !== false,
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
    preferLocal: data?.preferLocal === true, roots: {}, results: {}, setupComplete: {},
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
  for (const [key, complete] of Object.entries(data?.setupComplete ?? {})) {
    if (/^[a-zA-Z0-9_-]{0,128}:(EU|US)-\d+-\d+$/.test(key) && complete === true) settings.setupComplete[key] = true;
  }
  return settings;
}

function summarize(steps: readonly Step[]) {
  let uploads = 0, downloads = 0, deletions = 0, conflicts = 0, deferred = 0;
  for (const step of steps) {
    if (step.action === "defer") deferred++;
    else if (step.conflict) conflicts++;
    else if (step.action === "upload") uploads++;
    else if (step.action === "download") downloads++;
    else if (step.action !== "skip") deletions++;
  }
  const text = [uploads && `↑ ${uploads}`, downloads && `↓ ${downloads}`,
    deletions && `Delete ${deletions}`, conflicts && `Conflicts ${conflicts}`, deferred && `Deferred ${deferred}`].filter(Boolean).join(" · ");
  return { text, conflicts };
}

// An automatic run with more uncached files than this saves its scan cache right away.
const deferredDownloads = 16;

export default class ClearSyncPlugin extends Plugin {
  prefs = preferences(null);
  auth!: Auth;
  private tab!: ClearSyncSettingTab;
  private notice?: Notice;
  private lifetime = new AbortController();
  private operation?: AbortController;
  private recoveryBlocked = false;
  busy = "";
  private scans?: ScanMaps;
  private ignoreStoredScans = false;
  private tracker!: SyncStatus;
  private indicator?: HTMLElement;
  private triggerClock: { lastStart?: number } = {};
  private stopTriggers?: () => void;
  private readonly debug = new SyncDebug(() => this.prefs, () => {
    this.refreshIndicator();
    this.tab?.refreshState();
  });
  private readonly alerts = new ReviewAlerts(scope => this.openReview(scope));
  private reviewSummary?: { scope: string; text: string };

  debugText() { return this.debug.text(); }

  private openReview(expected?: string) {
    if (this.lifetime.signal.aborted) return;
    try {
      const scope = this.activeScope();
      if (expected && expected !== scope) return;
      if (!scope) {
        if (this.auth.session()) void this.choose();
        else void this.connect();
        return;
      }
      void this.runSync("review");
    } catch (error) { this.notify(safeMessage(error)); }
  }

  private clearReview() {
    this.alerts.clear();
    this.reviewSummary = undefined;
  }

  async onload() {
    const life = this.lifetime = new AbortController();
    if (Platform.isIosApp) {
      this.notify("ClearSync does not support iOS. Sync is disabled.");
      return;
    }
    this.prefs = preferences(await this.loadData() as Partial<Preferences> | null);
    if (life.signal.aborted) return;
    // Recovery belongs to the vault, even when no pCloud account is connected.
    // Finish it before installing listeners or scheduling automatic checks.
    try {
      await new Local(this.app).recover(life.signal);
      this.recoveryBlocked = false;
    } catch (error) {
      this.recoveryBlocked = true;
      this.notify("Local replacement recovery blocked. " + safeMessage(error));
    }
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
      const review = () => { if (!life.signal.aborted) this.openReview(); };
      this.indicator.setAttribute("role", "button");
      this.indicator.setAttribute("tabindex", "0");
      this.indicator.addEventListener("click", review);
      this.indicator.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          review();
        }
      });
    } else {
      this.indicator = this.addRibbonIcon("cloud", "ClearSync status", () => {
        if (life.signal.aborted) return;
        if (this.setupStep()) this.openReview();
        else showStatus();
      });
    }
    this.tracker.start();
    this.refreshIndicator();
    const command = (id: string, name: string, run: () => void) =>
      this.addCommand({ id, name, callback: () => { if (!life.signal.aborted) run(); } });
    command("show-status", "Show status", showStatus);
    command("sync", "Sync", () => { void this.sync(); });
    command("clear-scan-cache", "Clear scan cache", () => {
      void this.run("Clearing scan cache", async () => {
        this.resetScans();
        this.notify("The next sync will recheck all file contents.");
      });
    });
    command("history", "History and recovery", () => { void this.sync(true); });
    command("cancel", "Cancel current operation", () => this.cancel());
    this.configureTriggers();
  }

  private configureTriggers(onLoad = true) {
    this.stopTriggers?.();
    this.debug.stopCountdown();
    if (this.recoveryBlocked) return;
    this.stopTriggers = schedule(this.app, { ...this.prefs, startup: onLoad && this.prefs.startup }, trigger => {
      if (this.lifetime.signal.aborted || this.operation) return;
      try {
        const session = this.auth.session();
        if (session && this.root(session)) void this.runSync(trigger);
        else this.debug.record("Check skipped · no active sync folder");
      } catch (error) { this.notify(safeMessage(error)); }
    }, () => !!this.operation, this.triggerClock,
      (trigger, phase, due, limited) => this.debug.event(trigger, phase, due, limited));
  }

  onunload() {
    this.scans = undefined;
    this.lifetime.abort();
    this.clearReview();
    this.debug.reset();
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

  setupStep(): 1 | 2 | 3 | null {
    try {
      const session = this.auth.session();
      if (!session) return 1;
      const root = this.root(session);
      if (!root) return 2;
      return this.prefs.setupComplete[identity(session) + "-" + root.id] ? null : 3;
    } catch { return null; }
  }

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
    if (this.recoveryBlocked) return "Local recovery blocked · retry sync";
    if (this.busy === "Sync" || this.busy === "Scheduled sync") return "Sync in progress";
    try {
      const session = this.auth.session();
      if (!session) return "Connect to pCloud";
      const root = this.root(session);
      if (!root) return "Choose a sync folder";
      const scope = identity(session) + "-" + root.id;
      if (this.reviewSummary?.scope === scope) return "Pending · " + this.reviewSummary.text;
      if (!this.prefs.setupComplete[scope]) return "Ready for first sync";
      return this.tracker.label(scope);
    } catch { return "Status unavailable"; }
  }

  private refreshIndicator() {
    if (!this.indicator || this.lifetime.signal.aborted) return;
    const state = this.syncState();
    if (Platform.isDesktop) {
      const countdown = this.busy ? "" : this.debug.countdown();
      const suffix = countdown && this.reviewSummary ? " · " + state : "";
      this.indicator.setText("ClearSync · " + (countdown || state) + suffix);
      this.indicator.setAttribute("title", state + (this.setupStep() ? " · Continue setup" : " · Click to review changes"));
    } else {
      this.indicator.setAttribute("aria-label", "ClearSync · " + state);
      let icon = "cloud";
      try {
        const scope = this.activeScope();
        if (scope) icon = this.tracker.icon(scope);
      } catch { icon = "alert-circle"; }
      if (this.recoveryBlocked) icon = "cloud-alert";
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

  private async run(label: string, action: (signal: AbortSignal) => Promise<void>, keepSettingsPosition = false) {
    if (this.lifetime.signal.aborted) return;
    if (this.operation) return this.notify("Finish or cancel the current operation first.");
    const operation = this.operation = new AbortController();
    this.busy = label;
    try {
      this.refreshIndicator();
      // Keep the form mounted while updating preferences or picking a folder. The short busy view
      // would clamp the host's scroll position and discard the active control.
      if (!keepSettingsPosition) this.tab.refresh();
      await action(operation.signal);
    } catch (error) {
      this.notify(operation.signal.aborted ? "Cancelled. Review history before retrying." : safeMessage(error));
    } finally {
      this.operation = undefined;
      this.busy = "";
      this.refreshIndicator();
      if (!this.lifetime.signal.aborted) {
        if (keepSettingsPosition) this.tab.refreshAfterSave();
        else this.tab.refresh();
      }
    }
  }

  private async persist(next: Preferences) {
    try { await this.saveData(next); }
    catch { throw new SafeError("Could not save ClearSync settings. Check vault storage."); }
    this.prefs = next;
  }

  update(values: Partial<SyncOptions & Triggers & DebugOptions>) {
    return this.run("Saving settings", async () => {
      await this.persist(preferences({ ...this.prefs, ...values }));
      // Apply individual switches without discarding an unrelated log or countdown.
      this.debug.applyOptions();
      if (!this.lifetime.signal.aborted && ["startup", "resume", "delay", "interval", "minimum"].some(k => k in values)) {
        this.configureTriggers(false);
      }
    }, true);
  }

  private resetScans() {
    this.scans = undefined;
    this.ignoreStoredScans = true;
    clearScans(this.app);
  }

  connect() {
    return this.run("Approve access in the browser, then return to Obsidian", async signal => {
      const session = await this.auth.connect(signal);
      if (signal.aborted) return;
      this.clearReview();
      this.resetScans();
      if (!this.root(session)) {
        this.busy = "Choosing folder";
        this.tab.refresh();
        await this.selectFolder(session, signal);
      } else this.notify(this.status());
    });
  }

  disconnect() {
    return this.run("Disconnecting", async () => {
      this.auth.disconnect();
      this.clearReview();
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
    return this.run("Choosing folder", signal => this.selectFolder(this.session(), signal), true);
  }

  private async selectFolder(session: Session, signal: AbortSignal) {
    const saved = this.root(session);
    const root = await pickRoot(this.app, session, signal, saved, saved ? undefined : this.app.vault.getName());
    if (!root || signal.aborted) return;
    await this.persist({ ...this.prefs, roots: { ...this.prefs.roots, [identity(session)]: root } });
    this.clearReview();
    this.resetScans();
    if (this.setupStep() === 3) this.notify("Folder selected. Preview your first sync in ClearSync settings.");
  }

  sync(history = false) {
    return this.runSync(history ? "history" : "sync");
  }

  private runSync(source: "history" | "sync" | "review" | Trigger) {
    const history = source === "history";
    const reviewOnly = source === "review";
    const scheduled = !history && !reviewOnly && source !== "sync";
    return this.run(history ? "History and recovery" : scheduled ? "Scheduled sync" : "Sync", async signal => {
      if (!history && this.recoveryBlocked) {
        await new Local(this.app).recover(signal);
        if (signal.aborted || this.lifetime.signal.aborted) return;
        this.recoveryBlocked = false;
        this.configureTriggers(false);
      }
      const session = this.session();
      const root = this.root(session);
      if (!root) throw new SafeError("Choose a pCloud folder in ClearSync settings first.");
      const scope = identity(session) + "-" + root.id;
      const archive = new Archive(this.app, scope);
      if (history) return showHistory(this.app, archive, signal);
      const started = Date.now();
      if (!scheduled) this.debug.record(reviewOnly ? "Review requested" : "Sync requested", true);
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
      // Scheduled checks may preview, but cannot complete setup or mutate files.
      const first = !this.prefs.setupComplete[scope];
      const options = first || reviewOnly ? { ...this.prefs, mode: "manual" as const } : this.prefs;
      let summary = summarize([]);
      const saver = new ScanSaver(this.app, maps, () => this.scans === maps);
      const engine = new Engine(local, cloud, archive, options, async (scanSignal, steps) => {
        // Keep many new downloads even if the app closes while applying changes.
        const downloaded = steps.filter(step => step.remote).length - cloud.cacheHits;
        await saver.save(scanSignal, downloaded > deferredDownloads);
        if (scanSignal.aborted || signal.aborted) return;
        summary = summarize(steps);
        if (this.prefs.debug) {
          const localCount = steps.filter(step => step.local).length;
          const remoteCount = steps.filter(step => step.remote).length;
          this.debug.record(`Cache hits · device ${local.cacheHits}/${localCount} · pCloud ${cloud.cacheHits}/${remoteCount}`);
          this.debug.record("Plan · " + (summary.text || "No changes"));
        }
      }, applySignal => saver.save(applySignal));
      const tracker = this.tracker;
      const generation = tracker.begin(scope);
      let outcome: SyncOutcome = "cancelled";
      let last = "";
      let reported = false;
      let confirmed = false;
      const report = (message: string, state: SyncOutcome, reviewed = false) => {
        confirmed = reviewed && state === "clean";
        outcome = state;
        last = new Date().toISOString() + " " + message;
        if (signal.aborted || this.lifetime.signal.aborted) return;
        const elapsed = reported ? "" : ` · ${Date.now() - started} ms`;
        const label = { clean: options.mode === "manual" && !reported ? "No changes" : "Sync complete",
          pending: "Review needed", failed: "Sync failed", cancelled: "Cancelled" }[state];
        const trigger = scheduled ? source + " · " : "";
        const counts = state === "pending" && !reported ? " · " + summary.text : "";
        const reason = state === "failed" ? (reported ? " · After review · " : " · ") + message : "";
        this.debug.record(trigger + label + elapsed + counts + reason, true);
        this.reviewSummary = undefined;
        if (state === "failed") {
          this.alerts.show(scope, "error", message);
        } else if (state === "pending" && scheduled) {
          this.reviewSummary = { scope, text: summary.text };
          this.alerts.show(scope, summary.conflicts ? "conflict" : "pending", summary.text + "\n" + message);
        } else if (state !== "cancelled") {
          this.alerts.clear();
          if (state === "pending" && !reported) this.reviewSummary = { scope, text: summary.text };
        }
        reported = true;
      };
      try {
        if (scheduled) {
          const review = await prepare(engine, options, signal, () => {}, saver);
          report(review.status, reviewOutcome(review));
        } else {
          await showSync(this.app, root, engine, options, signal, report, first, saver);
        }
      } catch (error) {
        report(signal.aborted ? "Sync cancelled." : safeMessage(error), signal.aborted ? "cancelled" : "failed");
      } finally {
        if (signal.aborted && !this.lifetime.signal.aborted) this.debug.record("Operation cancelled", true);
        tracker.finish(scope, generation, outcome);
        if (last && !signal.aborted) {
          const setupComplete = { ...this.prefs.setupComplete };
          if (first && !scheduled && confirmed) setupComplete[scope] = true;
          await this.persist({ ...this.prefs, setupComplete, results: { ...this.prefs.results, [scope]: last } });
        }
      }
    });
  }
}
