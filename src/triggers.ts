import { Platform } from "obsidian";
import type { App, EventRef, TAbstractFile } from "obsidian";
import { excluded } from "./paths";
import type { Triggers } from "./types";

export type Trigger = "Startup" | "Foreground" | "File change" | "Interval";
export type TriggerPhase = "queued" | "busy" | "start";

/** Schedule opt-in triggers for a loaded vault. Cleanup also invalidates deferred layout callbacks. */
export function schedule(app: App, triggers: Triggers, run: (trigger: Trigger) => void, busy: () => boolean,
  clock: {lastStart?: number} = {},
  observe?: (trigger: Trigger, phase: TriggerPhase, due: number, limited: boolean) => void): () => void {
  if (!triggers.startup && !triggers.resume && !triggers.delay && !triggers.interval) return () => {};
  let closed = false;
  let pending: number | undefined;
  let interval: number | undefined;
  const refs: EventRef[] = [];

  const minimum = (triggers.minimum ?? 0) * 1000;
  const report = (trigger: Trigger, phase: TriggerPhase, due: number, limited: boolean) => {
    try { observe?.(trigger, phase, due, limited); } catch { /* Optional diagnostics. */ }
  };
  const queue = (trigger: Trigger, delay: number) => {
    if (closed) return;
    if (busy()) {
      report(trigger, "busy", Date.now(), false);
      return;
    }
    window.clearTimeout(pending);
    const now = Date.now();
    const remaining = clock.lastStart === undefined ? 0 : Math.max(0, minimum - (now - clock.lastStart));
    const wait = Math.max(delay, remaining);
    const limited = remaining > delay;
    const fire = () => {
      pending = undefined;
      if (closed) return;
      if (busy()) {
        // A request held for the minimum interval may still be waiting for an operation to finish.
        if (remaining > 0) {
          pending = window.setTimeout(fire, 1000);
          report(trigger, "busy", Date.now() + 1000, true);
        } else report(trigger, "busy", Date.now(), false);
        return;
      }
      clock.lastStart = Date.now();
      report(trigger, "start", clock.lastStart, limited);
      run(trigger);
    };
    pending = window.setTimeout(fire, wait);
    report(trigger, "queued", now + wait, limited);
  };

  // Always pair foreground callbacks with the vault workspace, even when a popout has focus.
  let workspaceDoc: Document | undefined;
  const resume = () => {
    if (workspaceDoc?.visibilityState === "visible") queue("Foreground", 0);
  };

  const eligible = (path: string) => {
    const config = app.vault.configDir.normalize("NFC").toUpperCase();
    const candidate = path.normalize("NFC").toUpperCase();
    return !!path && !excluded(path) && candidate !== config && !candidate.startsWith(config + "/");
  };

  const changed = (file: TAbstractFile) => {
    if (eligible(file.path)) queue("File change", triggers.delay * 1000);
  };

  app.workspace.onLayoutReady(() => {
    if (closed) return;
    if (triggers.resume) {
      workspaceDoc = app.workspace.containerEl.ownerDocument;
      workspaceDoc.addEventListener("visibilitychange", resume);
      if (Platform.isDesktopApp) workspaceDoc.defaultView?.addEventListener("focus", resume);
    }
    if (triggers.delay > 0) {
      refs.push(app.vault.on("create", changed));
      refs.push(app.vault.on("modify", changed));
      refs.push(app.vault.on("delete", changed));
      refs.push(app.vault.on("rename", (file, oldPath) => {
        if (eligible(file.path) || eligible(oldPath)) queue("File change", triggers.delay * 1000);
      }));
    }
    if (triggers.interval > 0) interval = window.setInterval(() => queue("Interval", 0), triggers.interval * 60_000);
    if (triggers.startup) queue("Startup", 0);
  });

  return () => {
    if (closed) return;
    closed = true;
    window.clearTimeout(pending);
    window.clearInterval(interval);
    for (const ref of refs) app.vault.offref(ref);
    if (workspaceDoc) {
      workspaceDoc.removeEventListener("visibilitychange", resume);
      if (Platform.isDesktopApp) workspaceDoc.defaultView?.removeEventListener("focus", resume);
    }
  };
}
