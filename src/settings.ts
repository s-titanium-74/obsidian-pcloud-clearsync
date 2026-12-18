import { App, Modal, PluginSettingTab, Setting } from "obsidian";
import type ClearSyncPlugin from "./main";
import { Cloud } from "./cloud";
import { safeMessage } from "./errors";
import { APP_KEY } from "./key";
import type { Mode, Policy, Root, Session } from "./types";

export function pickRoot(app: App, session: Session, signal: AbortSignal): Promise<Root | undefined> {
  return new Promise(resolve => {
    const stack: Root[] = [];
    const lifetime = new AbortController();
    let selected: Root | undefined;
    const close = () => picker.close();
    class Picker extends Modal {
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
            if (lifetime.signal.aborted) return;
            current = discovered.root;
            stack.push(current);
            location.setText(current.path + " (ID " + current.id + ")");
            children = discovered.children;
          }
        } catch (error) { state.setText(safeMessage(error)); }
        if (lifetime.signal.aborted) return;
        if (stack.length > 1) {
          new Setting(el).addButton(b => b.setButtonText("Up").onClick(() => {
            stack.pop();
            void this.list();
          }));
        }
        if (!children) return;
        state.setText("Sync this entire vault with the selected folder. Use a disposable test folder.");
        new Setting(el).addButton(b => b.setCta().setButtonText("Use this folder").onClick(() => {
          selected = current;
          this.close();
        }));
        for (const child of children.sort((a, b) => a.path.localeCompare(b.path))) {
          new Setting(el).setName(child.path.slice(child.path.lastIndexOf("/") + 1))
            .addButton(b => b.setButtonText("Open").onClick(() => {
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
  constructor(app: App, private readonly pluginRef: ClearSyncPlugin) { super(app, pluginRef); }
  hide() { this.visible = false; }
  refresh() { if (this.visible) this.display(); }

  display() {
    this.visible = true;
    const el = this.containerEl;
    const plugin = this.pluginRef;
    el.empty();
    el.createEl("p", { text: plugin.status() });
    if (plugin.busy) {
      new Setting(el).setName(plugin.busy)
        .addButton(b => b.setButtonText("Cancel").onClick(() => plugin.cancel()));
      return;
    }
    let connected = false;
    try { connected = !!plugin.auth.session(); } catch { /* Status above explains the failure. */ }
    new Setting(el).setName("pCloud")
      .setDesc(APP_KEY ? "Test vaults only. Review permissions before approving access." :
        "This build has no public app key. Install a configured build to connect.")
      .addButton(b => b.setButtonText(connected ? "Reauthorize" : "Connect").setDisabled(!APP_KEY)
        .onClick(() => plugin.connect()))
      .addButton(b => b.setButtonText("Disconnect").onClick(() => plugin.disconnect()));
    if (connected) {
      new Setting(el).setName("Sync folder").setDesc("The displayed path is from the last selection. Sync follows the folder ID.")
        .addButton(b => b.setButtonText("Choose").onClick(() => plugin.choose()));
      new Setting(el).setName("Sync").setDesc("Run a sync using the selected application mode.")
        .addButton(b => b.setCta().setButtonText("Sync").onClick(() => plugin.sync()))
        .addButton(b => b.setButtonText("History and recovery").onClick(() => plugin.sync(true)));
    }
    new Setting(el).setName("Application mode")
      .setDesc("Choose how sync plans are applied. Large runs always require review.")
      .addDropdown(dropdown => dropdown.addOptions({
        manual: "Manual review",
        semi: "Automatic non-conflicts",
        auto: "Automatic conflict policy",
      }).setValue(plugin.prefs.mode).onChange(value => plugin.update({ mode: value as Mode })));
    new Setting(el).setName("Automatic conflict policy")
      .setDesc("Used in automatic policy mode. Equal or unknown timestamps defer newest and oldest decisions. An edit takes precedence over a deletion.")
      .addDropdown(dropdown => dropdown.addOptions({
        ask: "Ask (review conflicts)",
        local: "Prefer this device",
        remote: "Prefer pCloud",
        newest: "Newest modification time",
        oldest: "Oldest modification time",
      }).setValue(plugin.prefs.policy).onChange(value => plugin.update({ policy: value as Policy })));
    new Setting(el).setName("Sync on startup")
      .setDesc("Trigger when this vault is ready.")
      .addToggle(toggle => toggle.setValue(plugin.prefs.startup).onChange(startup => plugin.update({ startup })));
    new Setting(el).setName("Sync on foreground")
      .setDesc("Trigger when Obsidian returns to the foreground.")
      .addToggle(toggle => toggle.setValue(plugin.prefs.resume).onChange(resume => plugin.update({ resume })));
    let delay = String(plugin.prefs.delay);
    let interval = String(plugin.prefs.interval);
    const changes = new Setting(el).setName("File change delay (seconds)")
      .setDesc("Wait after the last eligible vault change. Enter 0 to disable, or 1–3600 seconds.")
      .addText(input => input.setValue(delay).onChange(value => { delay = value; }))
      .addButton(button => button.setButtonText("Save").onClick(() => {
        if (!/^\d+$/.test(delay) || +delay > 3600) {
          changes.setDesc("Enter a whole number from 0 to 3600.");
          return;
        }
        void plugin.update({ delay: +delay });
      }));
    const periodic = new Setting(el).setName("Sync interval (minutes)")
      .setDesc("Trigger periodically while the vault is open. Enter 0 to disable, or 1–1440 minutes.")
      .addText(input => input.setValue(interval).onChange(value => { interval = value; }))
      .addButton(button => button.setButtonText("Save").onClick(() => {
        if (!/^\d+$/.test(interval) || +interval > 1440) {
          periodic.setDesc("Enter a whole number from 0 to 1440.");
          return;
        }
        void plugin.update({ interval: +interval });
      }));
    let days = String(plugin.prefs.days);
    const retention = new Setting(el).setName("Local backup retention (days)")
      .setDesc("1–3650 days. Expired backups can be removed during sync in any application mode.")
      .addText(t => t.setValue(days).onChange(value => { days = value; }))
      .addButton(b => b.setButtonText("Save").onClick(() => {
        if (!/^\d+$/.test(days) || +days < 1 || +days > 3650) {
          retention.setDesc("Enter a whole number between 1 and 3650.");
          return;
        }
        void plugin.update({ days: +days });
      }));
  }
}
