import { Platform } from "obsidian";
import type { App, EventRef, TAbstractFile } from "obsidian";
import { excluded } from "./paths";
import type { Triggers } from "./types";

/** Schedule opt-in triggers for a loaded vault. Cleanup also invalidates deferred layout callbacks. */
export function schedule(app: App, triggers: Triggers, run: () => void, busy: () => boolean,
  clock: {lastStart?: number} = {}): () => void {
  if (!triggers.startup && !triggers.resume && !triggers.delay && !triggers.interval) return () => {};
  let closed = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  const refs: EventRef[] = [];

  const minimum = (triggers.minimum ?? 0) * 1000;
  const queue = (delay: number) => {
    if (closed || busy()) return;
    clearTimeout(pending);
    const remaining = clock.lastStart === undefined ? 0 : Math.max(0, minimum - (Date.now() - clock.lastStart));
    const wait = Math.max(delay, remaining);
    const fire = () => {
      pending = undefined;
      if (closed) return;
      if (busy()) {
        // A request held for the minimum interval may still be waiting for an operation to finish.
        if (remaining > 0) pending = setTimeout(fire, 1000);
        return;
      }
      clock.lastStart = Date.now();
      run();
    };
    pending = setTimeout(fire, wait);
  };

  const resume = () => {
    if (document.visibilityState === "visible") queue(0);
  };

  const eligible = (path: string) => {
    const config = app.vault.configDir.normalize("NFC").toUpperCase();
    const candidate = path.normalize("NFC").toUpperCase();
    return !!path && !excluded(path) && candidate !== config && !candidate.startsWith(config + "/");
  };

  const changed = (file: TAbstractFile) => {
    if (eligible(file.path)) queue(triggers.delay * 1000);
  };

  app.workspace.onLayoutReady(() => {
    if (closed) return;
    if (triggers.resume) {
      document.addEventListener("visibilitychange", resume);
      if (Platform.isDesktop) window.addEventListener("focus", resume);
    }
    if (triggers.delay > 0) {
      refs.push(app.vault.on("create", changed));
      refs.push(app.vault.on("modify", changed));
      refs.push(app.vault.on("delete", changed));
      refs.push(app.vault.on("rename", (file, oldPath) => {
        if (eligible(file.path) || eligible(oldPath)) queue(triggers.delay * 1000);
      }));
    }
    if (triggers.interval > 0) interval = setInterval(() => queue(0), triggers.interval * 60_000);
    if (triggers.startup) queue(0);
  });

  return () => {
    if (closed) return;
    closed = true;
    clearTimeout(pending);
    clearInterval(interval);
    for (const ref of refs) app.vault.offref(ref);
    if (triggers.resume) {
      document.removeEventListener("visibilitychange", resume);
      if (Platform.isDesktop) window.removeEventListener("focus", resume);
    }
  };
}
