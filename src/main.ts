import { Notice, Plugin } from "obsidian";
import { ClearSyncSettingTab, FOUNDATION_STATUS } from "./settings";

export default class ClearSyncPlugin extends Plugin {
  private lifetime?: AbortController;
  private statusNotice?: Notice;

  onload(): void {
    const lifetime = new AbortController();
    this.lifetime = lifetime;

    this.addSettingTab(new ClearSyncSettingTab(this.app, this));
    this.addCommand({
      id: "show-status",
      name: "Show status",
      callback: () => {
        if (lifetime.signal.aborted) {
          return;
        }
        this.statusNotice?.hide();
        this.statusNotice = new Notice(FOUNDATION_STATUS);
      },
    });

    lifetime.signal.addEventListener("abort", () => {
      this.statusNotice?.hide();
      this.statusNotice = undefined;
    }, { once: true });
  }

  onunload(): void {
    this.lifetime?.abort();
    this.lifetime = undefined;
  }
}
