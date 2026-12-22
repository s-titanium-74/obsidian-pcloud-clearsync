import { App, Modal, PluginSettingTab, Setting, setIcon } from "obsidian";
import type ClearSyncPlugin from "./main";
import { Cloud } from "./cloud";
import { safeMessage } from "./errors";
import { APP_KEY, APP_FOLDER_NAME } from "./key";
import type { Mode, Policy, Root, Session } from "./types";

function accountPath(path: string): string {
  const base = "/Applications/" + (APP_FOLDER_NAME || "<app folder>");
  return base + (path === "/" ? "" : path);
}

export function pickRoot(app: App, session: Session, signal: AbortSignal, saved?: Root, vaultName?: string): Promise<Root | undefined> {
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

      private suggest(page: number, parent: Root, name: string, existing?: Root) {
        const el = this.contentEl;
        el.empty();
        this.setTitle("Choose a sync folder");
        const target = el.createDiv({ cls: "pcloud-clearsync-destination" });
        target.createDiv({ text: "Suggested folder" });
        target.createEl("strong", { text: accountPath("/" + name) });
        el.createEl("p", { text: existing
          ? "This folder already exists in pCloud. Choose it if it belongs to this vault."
          : "Create a folder in pCloud with the same name as this vault." });
        el.createDiv({ cls: "pcloud-clearsync-saved", text: "You’ll review changes before the first sync." });
        const status = el.createEl("p");
        status.setAttribute("role", "status");
        const actions = el.createDiv({ cls: "pcloud-clearsync-suggestion" });
        const confirm = actions.createEl("button", {
          type: "button", cls: "mod-cta", text: existing ? "Use existing folder" : "Create and use this folder",
        });
        const browse = actions.createEl("button", { type: "button", text: "Choose another folder" });
        const cancel = actions.createEl("button", { type: "button", text: "Cancel" });
        cancel.onclick = () => { if (this.active(page)) this.close(); };
        browse.onclick = () => {
          if (this.active(page) && !browse.disabled) void this.list();
        };
        confirm.onclick = async () => {
          if (!this.active(page) || confirm.disabled) return;
          confirm.disabled = browse.disabled = true;
          if (!existing) status.setText("Creating folder…");
          try {
            const folder = existing ?? await new Cloud(session, parent).createFolder(name, lifetime.signal);
            if (!this.active(page)) return;
            selected = folder;
            this.close();
          } catch (error) {
            if (!this.active(page)) return;
            status.setText(safeMessage(error));
            confirm.disabled = browse.disabled = false;
          }
        };
      }

      private newFolder(parent: Root) {
        const page = ++this.page;
        const el = this.contentEl;
        el.empty();
        this.setTitle("New pCloud folder");
        el.createDiv({ cls: "pcloud-clearsync-destination", text: "Create in " + accountPath(parent.path) });
        el.createEl("p", { text: "Creating a folder adds it to pCloud immediately. Your sync folder stays the same until you select “Use this folder”." });
        const input = el.createEl("input", { type: "text", cls: "pcloud-clearsync-folder-input", placeholder: "Folder name" });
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
        input.onkeydown = event => {
          if (event.key === "Enter" && !event.isComposing) {
            event.preventDefault();
            void submit();
          }
        };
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

      private breadcrumbs(el: HTMLElement, page: number) {
        const nav = el.createEl("nav", { cls: "pcloud-clearsync-crumbs" });
        nav.setAttribute("aria-label", "Folder path");
        stack.forEach((folder, index) => {
          const name = index === 0 ? (APP_FOLDER_NAME || "App folder") : folder.path.split("/").pop()!;
          if (index) setIcon(nav.createSpan(), "chevron-right");
          if (index === stack.length - 1) {
            nav.createEl("strong", { text: name }).setAttribute("aria-current", "location");
          } else {
            const button = nav.createEl("button", { text: name, type: "button" });
            button.onclick = () => {
              if (!this.active(page)) return;
              stack.length = index + 1;
              void this.list();
            };
          }
        });
      }

      async list() {
        const page = ++this.page;
        const el = this.contentEl;
        el.empty();
        this.setTitle("Choose a sync folder");
        if (saved) {
          el.createDiv({ cls: "pcloud-clearsync-saved", text: "Saved sync folder: " + accountPath(saved.path) });
        } else {
          el.createDiv({ cls: "pcloud-clearsync-saved", text: "Only the pCloud app folder and its subfolders are available." });
        }
        const header = el.createDiv({ cls: "pcloud-clearsync-browser" });
        const state = el.createDiv({ cls: "pcloud-clearsync-saved", text: "Loading folders…" });
        state.setAttribute("role", "status");
        let children: Root[];
        try {
          if (stack.length) {
            children = await new Cloud(session, stack[stack.length - 1]).folders(lifetime.signal);
          } else {
            const discovered = await Cloud.discover(session, lifetime.signal, saved ? undefined : vaultName);
            if (!this.active(page)) return;
            stack.push(discovered.root);
            if (discovered.suggestion) {
              this.suggest(page, discovered.root, discovered.suggestion.name, discovered.suggestion.existing);
              return;
            }
            children = discovered.children;
          }
        } catch (error) {
          if (!this.active(page)) return;
          this.breadcrumbs(header, page);
          state.setText(safeMessage(error));
          new Setting(el).addButton(b => b.setButtonText("Cancel").onClick(() => {
            if (this.active(page)) this.close();
          })).addButton(b => b.setButtonText("Retry").onClick(() => {
            if (this.active(page)) void this.list();
          }));
          return;
        }
        if (!this.active(page)) return;
        const current = stack[stack.length - 1];
        this.breadcrumbs(header, page);
        const create = header.createEl("button", { type: "button", text: "New folder" });
        create.onclick = () => {
          if (this.active(page)) this.newFolder(current);
        };
        state.setText(children.length ? "Open a subfolder to change the destination below." :
          "No subfolders here. Choose this folder or create a new one.");
        if (children.length) {
          const list = el.createDiv({ cls: "pcloud-clearsync-folders" });
          for (const child of children.sort((a, b) => a.path.localeCompare(b.path))) {
            const name = child.path.slice(child.path.lastIndexOf("/") + 1);
            const row = list.createEl("button", { type: "button" });
            setIcon(row.createSpan(), "folder");
            row.createSpan({ text: name, cls: "pcloud-clearsync-folder-name" });
            if (child.id === saved?.id) row.createEl("small", { text: "Current" });
            setIcon(row.createSpan(), "chevron-right");
            row.onclick = () => {
              if (!this.active(page)) return;
              stack.push(child);
              void this.list();
            };
          }
        }
        const target = el.createDiv({ cls: "pcloud-clearsync-destination" });
        target.createDiv({ text: current.id === saved?.id ? "Current destination" : "Sync this entire vault with" });
        target.createEl("strong", { text: accountPath(current.path) });
        new Setting(el).addButton(b => b.setButtonText("Cancel").onClick(() => {
          if (this.active(page)) this.close();
        })).addButton(b => b.setCta().setButtonText("Use this folder").onClick(() => {
          if (!this.active(page)) return;
          selected = current;
          this.close();
        }));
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
  private readonly drafts = new Map<string, string>();
  constructor(app: App, private readonly pluginRef: ClearSyncPlugin) { super(app, pluginRef); }
  hide() { this.visible = false; this.debugOutput = undefined; this.drafts.clear(); }
  refresh() { if (this.visible) this.display(); }

  refreshAfterSave() {
    if (!this.visible) return;
    const el = this.containerEl;
    const active = el.ownerDocument?.activeElement;
    if (!active) return this.display();
    const focused = el.contains(active) ? active.getAttribute("aria-label") : null;
    const input = focused && active.tagName === "INPUT" ? active as HTMLInputElement : null;
    const start = input?.selectionStart;
    const end = input?.selectionEnd;
    const opened = new Set(Array.from(el.querySelectorAll("details[open]"), item => item.firstElementChild?.textContent));
    // Desktop and mobile can scroll different ancestors of the settings tab.
    const scroll = new Map<HTMLElement, number>();
    for (let node: HTMLElement | null = el; node; node = node.parentElement) {
      if (node.scrollTop) scroll.set(node, node.scrollTop);
    }
    this.display();
    el.querySelectorAll("details").forEach(item => {
      if (opened.has(item.firstElementChild?.textContent)) item.open = true;
    });
    if (focused) {
      const control = Array.from(el.querySelectorAll<HTMLElement>("[aria-label]"))
        .find(item => item.getAttribute("aria-label") === focused);
      control?.focus({ preventScroll: true });
      if (control?.tagName === "INPUT" && start != null && end != null) {
        (control as HTMLInputElement).setSelectionRange(start, end);
      }
    }
    for (const [node, top] of scroll) node.scrollTop = top;
  }

  refreshState() {
    if (!this.visible) return;
    this.state?.setDesc(this.pluginRef.syncState());
    if (this.debugOutput) {
      const text = this.pluginRef.debugText() || "No debug events recorded.";
      if (this.debugOutput.textContent !== text) this.debugOutput.setText(text);
    }
  }

  private setupGuide(step: 1 | 2 | 3, root?: Root) {
    const plugin = this.pluginRef;
    const card = this.containerEl.createEl("section", { cls: "pcloud-clearsync-setup" });
    card.setAttribute("aria-label", "Set up ClearSync");
    const header = card.createEl("header");
    header.createEl("strong", { text: "Set up ClearSync" });
    header.createEl("small", { text: "Step " + step + " of 3" });
    const list = card.createEl("ol");
    const labels = ["Connect to pCloud", "Choose a sync folder", "Run your first sync"];
    labels.forEach((text, index) => {
      const done = index + 1 < step;
      const item = list.createEl("li");
      if (index + 1 === step) item.setAttribute("aria-current", "step");
      item.createSpan({ text: done ? "✓" : String(index + 1) }).setAttribute("aria-hidden", "true");
      item.createSpan({ text });
      if (done) item.setAttribute("aria-label", text + " (completed)");
    });
    const guidance = step === 1
      ? (APP_KEY ? "Approve access to the dedicated app folder in your browser." : "Install a configured build to connect.")
      : step === 2
        ? "Choose or create a folder in pCloud before syncing this vault."
        : "Review changes before applying them. Your selected mode takes effect after the first sync.";
    card.createEl("p", { text: guidance });
    if (step === 3 && root) card.createEl("strong", { text: accountPath(root.path) });
    new Setting(card).addButton(button => {
      button.setCta();
      if (step === 1) button.setButtonText("Connect").setDisabled(!APP_KEY).onClick(() => plugin.connect());
      else if (step === 2) button.setButtonText("Choose folder").onClick(() => plugin.choose());
      else button.setButtonText("Preview first sync").onClick(() => plugin.sync());
    });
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

    const step = plugin.setupStep();
    if (step) this.setupGuide(step, root);
    new Setting(el).setName("Connection").setHeading();
    const account = new Setting(el).setName("pCloud")
      .setDesc(connection + (APP_KEY ? " Test vaults only. Review permissions before approving access." :
        " This build has no public app key. Install a configured build to connect."));
    if (step !== 1) {
      account.addButton(b => b.setButtonText(connected ? "Reauthorize" : "Connect").setDisabled(!APP_KEY)
        .onClick(() => plugin.connect()))
        .addButton(b => b.setButtonText("Disconnect").onClick(() => plugin.disconnect()));
    }
    if (connected && step !== 2) {
      new Setting(el).setName("Sync folder").setDesc(root
        ? accountPath(root.path)
        : "Choose or create a folder under " + accountPath("/") + ".")
        .addButton(b => b.setButtonText("Choose").onClick(() => plugin.choose()));
    }

    new Setting(el).setName("Sync").setHeading();
    if (root) new Setting(el).setName("Last result").setDesc(plugin.lastResult());
    if (!step) new Setting(el).setName("Sync now").setDesc("Run a sync using the selected application mode.")
      .addButton(b => b.setCta().setButtonText("Sync").setDisabled(!root).onClick(() => plugin.sync()));
    new Setting(el).setName("Application mode")
      .setDesc(step ? "Applies after your first sync. Large runs always require review."
        : "Choose how sync plans are applied. Large runs always require review.")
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
    let value = this.drafts.get(name) ?? String(initial);
    if (value === String(initial)) this.drafts.delete(name);
    const setting = new Setting(this.containerEl).setName(name)
      .setDesc(description + " " + min + "–" + max + ".");
    setting.addText(input => {
      input.inputEl.setAttribute("aria-label", name);
      input.inputEl.setAttribute("inputmode", "numeric");
      input.setValue(value).onChange(text => {
        value = text;
        this.drafts.set(name, text);
      });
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
