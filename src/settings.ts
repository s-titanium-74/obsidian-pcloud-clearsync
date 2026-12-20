import { App, Modal, PluginSettingTab, Setting } from "obsidian";
import type ClearSyncPlugin from "./main";
import { Cloud } from "./cloud";
import { safeMessage } from "./errors";
import { APP_KEY, APP_FOLDER_NAME } from "./key";
import type { Mode, Policy, Root, Session } from "./types";

function accountPath(path: string): string {
  const base = "/Applications/" + (APP_FOLDER_NAME || "<app folder>");
  return base + (path === "/" ? "" : path);
}

export function pickRoot(app: App, session: Session, signal: AbortSignal): Promise<Root | undefined> {
  return new Promise(resolve => {
    const stack: Root[] = [];
    const lifetime = new AbortController();
    let selected: Root | undefined;
    const close = () => picker.close();
    class Picker extends Modal {
      private page = 0;

      private active(page: number) {
        return !lifetime.signal.aborted && this.page === page;
      }

      private newFolder(parent: Root) {
        const page = ++this.page;
        const el = this.contentEl;
        el.empty();
        this.setTitle("New pCloud folder");
        el.createEl("p", { text: "Create a subfolder in " + accountPath(parent.path) });
        el.createEl("p", { text: "Creating a folder changes pCloud immediately. Closing this window leaves the folder in place and keeps your current sync settings." });
        const input = el.createEl("input", { type: "text", placeholder: "Folder name" });
        input.setAttribute("aria-label", "Folder name");
        const status = el.createEl("p");
        status.setAttribute("aria-live", "polite");
        const actions = new Setting(el);
        const submit = async () => {
          if (!this.active(page) || input.disabled || !input.value.trim()) return;
          input.disabled = true;
          actions.setDisabled(true);
          status.setText("Creating folder…");
          try {
            const child = await new Cloud(session, parent).createFolder(input.value, lifetime.signal);
            if (!this.active(page)) return;
            stack.push(child);
            await this.list();
          } catch (error) {
            if (!this.active(page)) return;
            status.setText(safeMessage(error));
            input.disabled = false;
            actions.setDisabled(false);
            input.focus();
          }
        };
        actions.addButton(b => b.setButtonText("Back").onClick(() => {
          if (this.active(page) && !input.disabled) void this.list();
        })).addButton(b => {
          b.setCta().setButtonText("Create").setDisabled(true).onClick(submit);
          input.oninput = () => b.setDisabled(input.disabled || !input.value.trim());
        });
        input.focus();
      }

      onOpen() {
        signal.addEventListener("abort", close, { once: true });
        if (signal.aborted) this.close();
        else void this.list();
      }

      onClose() {
        lifetime.abort();
        signal.removeEventListener("abort", close);
        resolve(selected);
      }

      async list() {
        const page = ++this.page;
        let current = stack[stack.length - 1];
        const el = this.contentEl;
        el.empty();
        this.setTitle("Choose a pCloud folder");
        const location = el.createEl("p", { text: current ? current.path + " (ID " + current.id + ")" : "/" });
        const state = el.createEl("p", { text: "Loading folders…" });
        let children: Root[] | undefined;
        try {
          if (current) {
            children = await new Cloud(session, current).folders(lifetime.signal);
          } else {
            const discovered = await Cloud.discover(session, lifetime.signal);
            if (!this.active(page)) return;
            current = discovered.root;
            stack.push(current);
            location.setText(current.path + " (ID " + current.id + ")");
            children = discovered.children;
          }
        } catch (error) {
          if (!this.active(page)) return;
          state.setText(safeMessage(error));
          new Setting(el).addButton(b => b.setButtonText("Retry").onClick(() => {
            if (this.active(page)) void this.list();
          }));
        }
        if (!this.active(page)) return;
        if (stack.length > 1) {
          new Setting(el).addButton(b => b.setButtonText("Up").onClick(() => {
            if (!this.active(page)) return;
            stack.pop();
            void this.list();
          }));
        }
        if (!children) return;
        state.setText("Only the pCloud app folder (/) and its subfolders are accessible.");
        el.createEl("p", { text: "In pCloud Drive: " + accountPath(current.path) });
        if (!children.length) el.createEl("p", { text: "No subfolders here. Create one or choose this folder." });
        new Setting(el).addButton(b => b.setButtonText("New folder").onClick(() => {
          if (this.active(page)) this.newFolder(current);
        }));
        el.createEl("p", { text: "The entire vault will sync with the selected location. Choose a disposable test folder." });
        new Setting(el).addButton(b => b.setButtonText("Cancel").onClick(() => {
          if (this.active(page)) this.close();
        })).addButton(b => b.setCta().setButtonText("Use this folder").onClick(() => {
          if (!this.active(page)) return;
          selected = current;
          this.close();
        }));
        for (const child of children.sort((a, b) => a.path.localeCompare(b.path))) {
          new Setting(el).setName(child.path.slice(child.path.lastIndexOf("/") + 1))
            .addButton(b => b.setButtonText("Open").onClick(() => {
              if (!this.active(page)) return;
              stack.push(child);
              void this.list();
            }));
        }
      }
    }
    const picker = new Picker(app);
    picker.open();
  });
}

export class ClearSyncSettingTab extends PluginSettingTab {
  private visible = false;
  private state?: Setting;
  private debugOutput?: HTMLElement;
  constructor(app: App, private readonly pluginRef: ClearSyncPlugin) { super(app, pluginRef); }
  hide() { this.visible = false; this.debugOutput = undefined; }
  refresh() { if (this.visible) this.display(); }
  refreshState() {
    if (!this.visible) return;
    this.state?.setDesc(this.pluginRef.syncState());
    if (this.debugOutput) {
      const text = this.pluginRef.debugText() || "No debug events recorded.";
      if (this.debugOutput.textContent !== text) this.debugOutput.setText(text);
    }
  }

  display() {
    this.visible = true;
    const el = this.containerEl;
    const plugin = this.pluginRef;
    const prefs = plugin.prefs;
    el.empty();
    this.debugOutput = undefined;

    this.state = new Setting(el).setName("Current state").setDesc(plugin.syncState());
    this.state.descEl.setAttribute("aria-live", "polite");
    if (plugin.busy) {
      new Setting(el).setName(plugin.busy)
        .addButton(b => b.setButtonText("Cancel").onClick(() => plugin.cancel()));
      return;
    }
    let connected = false;
    let connection = plugin.status();
    let root: Root | undefined;
    try {
      const session = plugin.auth.session();
      connected = !!session;
      if (session) connection = "Connected (" + session.region + ", account " + session.account + ").";
      root = session ? plugin.root(session) : undefined;
    } catch { /* Status above explains the failure. */ }

    new Setting(el).setName("Connection").setHeading();
    new Setting(el).setName("pCloud")
      .setDesc(connection + (APP_KEY ? " Test vaults only. Review permissions before approving access." :
        " This build has no public app key. Install a configured build to connect."))
      .addButton(b => b.setButtonText(connected ? "Reauthorize" : "Connect").setDisabled(!APP_KEY)
        .onClick(() => plugin.connect()))
      .addButton(b => b.setButtonText("Disconnect").onClick(() => plugin.disconnect()));
    if (connected) {
      new Setting(el).setName("Sync folder").setDesc(root
        ? "In pCloud Drive: " + accountPath(root.path) + " (ID " + root.id + "). Sync follows the folder ID."
        : "Choose or create a folder under " + accountPath("/") + ".")
        .addButton(b => b.setButtonText("Choose").onClick(() => plugin.choose()));
    }

    new Setting(el).setName("Sync").setHeading();
    if (root) new Setting(el).setName("Last result").setDesc(plugin.lastResult());
    new Setting(el).setName("Sync now").setDesc("Run a sync using the selected application mode.")
      .addButton(b => b.setCta().setButtonText("Sync").setDisabled(!root).onClick(() => plugin.sync()));
    new Setting(el).setName("Application mode")
      .setDesc("Choose how sync plans are applied. Large runs always require review.")
      .addDropdown(dropdown => {
        dropdown.selectEl.setAttribute("aria-label", "Application mode");
        dropdown.addOptions({
          manual: "Manual review",
          semi: "Automatic non-conflicts",
          auto: "Automatic conflict policy",
        }).setValue(prefs.mode).onChange(value => plugin.update({ mode: value as Mode }));
      });
    if (prefs.mode === "auto") {
      new Setting(el).setName("Automatic conflict policy")
        .setDesc("Equal or unknown timestamps defer newest and oldest decisions. An edit takes precedence over a deletion.")
        .addDropdown(dropdown => {
          dropdown.selectEl.setAttribute("aria-label", "Automatic conflict policy");
          dropdown.addOptions({
            ask: "Ask (review conflicts)",
            local: "Prefer this device",
            remote: "Prefer pCloud",
            newest: "Newest modification time",
            oldest: "Oldest modification time",
          }).setValue(prefs.policy).onChange(value => plugin.update({ policy: value as Policy }));
        });
    }

    new Setting(el).setName("Automatic timing").setHeading();
    el.createEl("p", { text: "Triggers run while Obsidian is active. Closing the app or mobile suspension can delay a sync." });
    const toggle = (name: string, description: string, value: boolean, save: (enabled: boolean) => void) =>
      new Setting(el).setName(name).setDesc(description).addToggle(control => {
        control.toggleEl.setAttribute("aria-label", name);
        control.setValue(value).onChange(save);
      });
    toggle("Sync on startup", "Trigger when this vault is ready.", prefs.startup,
      startup => void plugin.update({ startup }));
    toggle("Sync on foreground", "Trigger when Obsidian returns to the foreground.", prefs.resume,
      resume => void plugin.update({ resume }));
    toggle("Sync after file changes", "Trigger after the last eligible vault change.", prefs.delay > 0,
      enabled => void plugin.update({ delay: enabled ? 10 : 0 }));
    if (prefs.delay > 0) {
      this.number("File change delay (seconds)", "Wait this long after the last eligible change.",
        prefs.delay, 1, 3600, delay => void plugin.update({ delay }));
    }
    toggle("Sync periodically", "Trigger periodically while the vault is open.", prefs.interval > 0,
      enabled => void plugin.update({ interval: enabled ? 15 : 0 }));
    if (prefs.interval > 0) {
      this.number("Sync interval (minutes)", "Time between periodic triggers.",
        prefs.interval, 1, 1440, interval => void plugin.update({ interval }));
    }
    if (prefs.startup || prefs.resume || prefs.delay > 0 || prefs.interval > 0) {
      this.number("Minimum automatic sync interval (seconds)", "Limit how frequently automatic runs start. Set 0 for no minimum.",
        prefs.minimum, 0, 3600, minimum => void plugin.update({ minimum }));
    }

    new Setting(el).setName("Backups and recovery").setHeading();
    this.number("Local backup retention (days)", "Expired backups can be removed during sync in any application mode.",
      prefs.days, 1, 3650, days => void plugin.update({ days }));
    const usage = new Setting(el).setName("Local backup usage")
      .setDesc(root ? "Checking local backup storage…" : "Choose a sync folder to view backup usage.");
    usage.addButton(b => b.setButtonText("History and recovery").setDisabled(!root).onClick(() => plugin.sync(true)));
    if (root) {
      void plugin.backupUsage().then(result => {
        usage.setDesc(result ? formatBytes(result.bytes) + " of " + formatBytes(result.limit) + " for this sync folder."
          : "Backup usage unavailable.");
      }).catch(() => usage.setDesc("Backup usage unavailable."));
    }
    el.createEl("p", { text: "Backups are unencrypted files on this device. Overwrites and deletions require verified backups within the storage limit." });

    new Setting(el).setName("Safety").setHeading();
    this.number("Large-change threshold (files)", "Require review when the number of planned changes reaches the threshold.",
      prefs.changeLimit, 1, 10000, changeLimit => void plugin.update({ changeLimit }));
    this.number("Deletion threshold (files)", "Require review when the number of planned deletions reaches the threshold.",
      prefs.deleteLimit, 1, 10000, deleteLimit => void plugin.update({ deleteLimit }));
    el.createEl("p", { text: "Deleting two or more files and at least a quarter of the previous baseline also requires review." });

    el.createEl("p", { text: "Confirmation is always required for two or more deletions affecting at least 25% of previously synced files." });
    new Setting(el).setName("Advanced").setHeading();
    toggle("Debug mode", "Enable optional sync timing and diagnostic tools.", prefs.debug,
      debug => void plugin.update({ debug }));
    if (prefs.debug) {
      toggle("Trigger and timing notices", "Show brief notices when automatic sync triggers are received or delayed.",
        prefs.debugNotices, debugNotices => void plugin.update({ debugNotices }));
      toggle("Countdown", "Show time until the next automatic sync, including the minimum interval.",
        prefs.debugCountdown, debugCountdown => void plugin.update({ debugCountdown }));
      toggle("Debug log", "Keep the last 100 diagnostic events in memory, without file paths or account details.",
        prefs.debugLog, debugLog => void plugin.update({ debugLog }));
      if (prefs.debugLog) {
        const copy = new Setting(el).setName("Copy debug log")
          .setDesc("Copy the current diagnostic events to the clipboard.");
        copy.addButton(b => b.setButtonText("Copy").onClick(async () => {
          const log = plugin.debugText();
          if (!log) {
            copy.setDesc("No debug events recorded.");
            return;
          }
          try {
            await navigator.clipboard.writeText(log);
            copy.setDesc("Debug log copied.");
          } catch {
            copy.setDesc("Unable to copy the debug log. You can select the text below.");
          }
        }));
        const log = el.createEl("details");
        log.createEl("summary", { text: "View debug log" });
        this.debugOutput = log.createEl("pre", { text: plugin.debugText() || "No debug events recorded." });
      }
    }
    const exclusions = el.createEl("details");
    exclusions.createEl("summary", { text: "Excluded files and folders" });
    const list = exclusions.createEl("ul");
    list.createEl("li", { text: "Hidden files and folders (names beginning with a dot), including their contents." });
    list.createEl("li", { text: "The vault configuration folder, including plugin data and backups." });
    const diagnostics = el.createEl("details");
    diagnostics.createEl("summary", { text: "Diagnostics" });
    diagnostics.createEl("p", { text: "Configuration summary without account details, folder paths or credentials." });
    diagnostics.createEl("pre", { text: JSON.stringify({
      configuredBuild: !!APP_KEY,
      connected,
      folderSelected: !!root,
      mode: prefs.mode,
      ...(prefs.mode === "auto" ? { policy: prefs.policy } : {}),
      startup: prefs.startup, resume: prefs.resume, delay: prefs.delay, interval: prefs.interval,
      minimum: prefs.minimum, retentionDays: prefs.days, changeLimit: prefs.changeLimit, deleteLimit: prefs.deleteLimit,
    }, null, 2) });
  }

  private number(name: string, description: string, initial: number, min: number, max: number,
      save: (value: number) => void) {
    let value = String(initial);
    const setting = new Setting(this.containerEl).setName(name)
      .setDesc(description + " " + min + "–" + max + ".");
    setting.addText(input => {
      input.inputEl.setAttribute("aria-label", name);
      input.inputEl.setAttribute("inputmode", "numeric");
      input.setValue(value).onChange(text => { value = text; });
    }).addButton(button => {
      button.buttonEl.setAttribute("aria-label", "Save " + name);
      button.setButtonText("Save").onClick(() => {
        if (!/^\d+$/.test(value) || +value < min || +value > max) {
          setting.setDesc("Enter a whole number from " + min + " to " + max + ".");
          return;
        }
        save(+value);
      });
    });
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + " MiB";
  return (bytes / 1024 ** 3).toFixed(2) + " GiB";
}
