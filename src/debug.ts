import { Notice } from "obsidian";
import type { Trigger, TriggerPhase } from "./triggers";

export type DebugOptions = {
  debug: boolean;
  debugNotices: boolean;
  debugCountdown: boolean;
  debugLog: boolean;
};

const noticeDuration = 4000;
const logLimit = 100;

export class SyncDebug {
  private readonly lines: string[] = [];
  private pending?: { trigger: Trigger; due: number; limited: boolean };
  private countdownTimer?: number;
  private notice?: Notice;
  private noticeTimer?: number;
  private lastNotice?: { message: string; time: number };
  private lastBusyNotice = -Infinity;

  constructor(private readonly options: () => DebugOptions, private readonly refresh: () => void) {}

  private activeOptions(): DebugOptions | undefined {
    const options = this.options();
    if (!options.debug) {
      this.reset();
      return undefined;
    }
    if (!options.debugNotices) this.hideNotice();
    if (!options.debugCountdown) this.stopCountdown();
    if (!options.debugLog) this.lines.length = 0;
    return options;
  }

  applyOptions(): void {
    this.activeOptions();
  }

  private hideNotice(): void {
    window.clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    this.notice?.hide();
    this.notice = undefined;
  }

  private showNotice(message: string): void {
    const now = Date.now();
    if (this.lastNotice?.message === message && now - this.lastNotice.time < noticeDuration) return;
    this.lastNotice = { message, time: now };
    if (this.notice && this.notice.containerEl?.isConnected !== false) this.notice.setMessage(message);
    else this.notice = new Notice(message, 0);
    window.clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => this.hideNotice(), noticeDuration);
  }

  record(message: string, notify = false): void {
    const options = this.activeOptions();
    if (!options) return;
    if (options.debugLog) {
      this.lines.push(`${new Date(Date.now()).toISOString()} ${message}`);
      if (this.lines.length > logLimit) this.lines.shift();
      this.refresh();
    }
    if (options.debugNotices && notify) this.showNotice(message);
  }

  private wait(trigger: Trigger, due: number, limited: boolean): void {
    this.pending = { trigger, due, limited };
    window.clearInterval(this.countdownTimer);
    this.countdownTimer = undefined;
    if (due > Date.now()) {
      this.countdownTimer = window.setInterval(() => {
        if (!this.activeOptions()?.debugCountdown) return;
        if (this.pending && this.pending.due <= Date.now()) {
          window.clearInterval(this.countdownTimer);
          this.countdownTimer = undefined;
        }
        this.refresh();
      }, 1000);
    }
    this.refresh();
  }

  event(trigger: Trigger, phase: TriggerPhase, due: number, limited: boolean): void {
    const options = this.activeOptions();
    if (!options) return;
    const now = Date.now();
    const seconds = Math.max(0, Math.ceil((due - now) / 1000));
    if (phase === "queued") {
      if (options.debugCountdown) this.wait(trigger, due, limited);
      this.record(`${trigger} check queued in ${seconds}s${limited ? " (minimum interval)" : ""}.`, true);
    } else if (phase === "start") {
      this.stopCountdown();
      this.record(`${trigger} check starting.`, true);
    } else {
      const retry = limited && due > now;
      if (options.debugCountdown && retry) this.wait(trigger, due, limited);
      else if (this.pending && this.pending.due <= now) this.stopCountdown();
      const notify = options.debugNotices && now - this.lastBusyNotice >= noticeDuration;
      if (notify) this.lastBusyNotice = now;
      this.record(retry ? `${trigger} check waiting for another operation. Retry in ${seconds}s.` :
        `${trigger} check skipped because another operation is running.`, notify);
    }
  }

  countdown(): string {
    if (!this.activeOptions()?.debugCountdown || !this.pending) return "";
    const { trigger, due, limited } = this.pending;
    const seconds = Math.max(0, Math.ceil((due - Date.now()) / 1000));
    return `${trigger} check in ${seconds}s${limited ? " (minimum interval)" : ""}`;
  }

  text(): string {
    return this.activeOptions()?.debugLog ? this.lines.join("\n") : "";
  }

  stopCountdown(): void {
    const changed = this.pending !== undefined;
    this.pending = undefined;
    window.clearInterval(this.countdownTimer);
    this.countdownTimer = undefined;
    if (changed) this.refresh();
  }

  reset(): void {
    this.lines.length = 0;
    this.hideNotice();
    this.lastNotice = undefined;
    this.lastBusyNotice = -Infinity;
    this.stopCountdown();
  }
}
