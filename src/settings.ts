import { App, PluginSettingTab } from "obsidian";
import type ClearSyncPlugin from "./main";

export const FOUNDATION_STATUS =
  "ClearSync is installed. Connecting to pCloud and syncing are not yet available.";

export class ClearSyncSettingTab extends PluginSettingTab {
  constructor(app: App, plugin: ClearSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    this.containerEl.empty();
    this.containerEl.createEl("p", { text: FOUNDATION_STATUS });
  }
}
