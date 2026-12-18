import { Notice, Plugin, requestUrl } from "obsidian";
import { APP_KEY } from "./key";
import { Auth } from "./auth";
import { Cloud } from "./cloud";
import { Archive } from "./archive";
import { Engine } from "./engine";
import { Local } from "./local";
import { ClearSyncSettingTab, pickRoot } from "./settings";
import { showHistory, showSync } from "./sync-ui";
import { safeMessage, SafeError } from "./errors";
import type { Root, Session } from "./types";

interface Preferences {
  days: number;
  preferLocal: boolean;
  roots: Record<string, Root>;
  results: Record<string, string>;
}

function identity(session: Session) {
  return APP_KEY + ":" + session.region + "-" + session.account;
}

function preferences(data: Partial<Preferences> | null): Preferences {
  const days = Number(data?.days);
  const settings: Preferences = {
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

  async onload() {
    const life = this.lifetime = new AbortController();
    this.prefs = preferences(await this.loadData());
    if (life.signal.aborted) return;
    this.auth = new Auth(this.app);
    this.tab = new ClearSyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    const command = (id: string, name: string, run: () => void) =>
      this.addCommand({ id, name, callback: () => { if (!life.signal.aborted) run(); } });
    command("show-status", "Show status", () => this.notify(this.status()));
    command("sync", "Sync", () => this.sync());
    command("history", "History and recovery", () => this.sync(true));
    command("cancel", "Cancel current operation", () => this.cancel());
  }

  onunload() {
    this.lifetime.abort();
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

  status() {
    try {
      const session = this.auth.session();
      if (!session) return "Disconnected from pCloud.";
      const root = this.root(session);
      const label = "Connected (" + session.region + ", account " + session.account + "). ";
      if (!root) return label + "Choose an existing folder.";
      const last = this.prefs.results[identity(session) + "-" + root.id] ?? "No sync recorded.";
      return label + root.path + " (ID " + root.id + "). " + last;
    } catch (error) { return safeMessage(error); }
  }

  private async run(label: string, action: (signal: AbortSignal) => Promise<void>) {
    if (this.lifetime.signal.aborted) return;
    if (this.operation) return this.notify("Finish or cancel the current operation first.");
    const operation = this.operation = new AbortController();
    this.busy = label;
    try {
      this.tab.refresh();
      await action(operation.signal);
    } catch (error) {
      this.notify(operation.signal.aborted ? "Cancelled. Review history before retrying." : safeMessage(error));
    } finally {
      this.operation = undefined;
      this.busy = "";
      if (!this.lifetime.signal.aborted) this.tab.refresh();
    }
  }

  private async persist(next: Preferences) {
    try { await this.saveData(next); }
    catch { throw new SafeError("Could not save ClearSync settings. Check vault storage."); }
    this.prefs = next;
  }

  update(values: Partial<Pick<Preferences, "days" | "preferLocal">>) {
    return this.run("Saving settings", () => this.persist({ ...this.prefs, ...values }));
  }

  connect() {
    return this.run("Approve access in the browser, then return to Obsidian", async signal => {
      await this.auth.connect(signal);
      this.notify(this.status());
    });
  }

  disconnect() {
    return this.run("Disconnecting", async () => {
      this.auth.disconnect();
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
    });
  }

  sync(history = false) {
    return this.run(history ? "History and recovery" : "Manual sync", async signal => {
      const session = this.session();
      const root = this.root(session);
      if (!root) throw new SafeError("Choose a pCloud folder in ClearSync settings first.");
      const scope = identity(session) + "-" + root.id;
      const archive = new Archive(this.app, scope);
      if (history) return showHistory(this.app, archive, signal);
      const local = new Local(this.app);
      const engine = new Engine(local, new Cloud(session, root, path => local.excludes(path), requestUrl), archive);
      let last = "";
      try {
        await showSync(this.app, root, engine, this.prefs.preferLocal, this.prefs.days, signal,
          message => { last = new Date().toISOString() + " " + message; });
      } finally {
        if (last) await this.persist({ ...this.prefs, results: { ...this.prefs.results, [scope]: last } });
      }
    });
  }
}
