import { App, Modal, PluginSettingTab, Setting } from "obsidian";
import type ClearSyncPlugin from "./main";
import { Cloud } from "./cloud";
import { safeMessage } from "./errors";
import { APP_KEY } from "./key";
import type { Root, Session } from "./types";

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
      new Setting(el).setName("Manual sync").setDesc("Review changes before applying them.")
        .addButton(b => b.setCta().setButtonText("Sync").onClick(() => plugin.sync()))
        .addButton(b => b.setButtonText("History and recovery").onClick(() => plugin.sync(true)));
    }
    new Setting(el).setName("Prefer this device")
      .setDesc("Use this device when modification times tie or cannot be compared. Otherwise pCloud wins ties.")
      .addToggle(t => t.setValue(plugin.prefs.preferLocal).onChange(preferLocal => plugin.update({ preferLocal })));
    let days = String(plugin.prefs.days);
    const retention = new Setting(el).setName("Local backup retention (days)")
      .setDesc("1–3650 days. Expired backups can be removed during manual sync.")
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
