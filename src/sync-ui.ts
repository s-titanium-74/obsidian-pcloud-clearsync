import { App, Modal, Notice, TFile } from "obsidian";
import type { Archive } from "./archive";
import { requiresConfirmation, selectedAction, type Engine } from "./engine";
import { deferredMessage, prepare, reviewOutcome, type SyncOutcome } from "./policy";
import { safeMessage } from "./errors";
import type { ScanSaver } from "./scan-cache";
import type { Action, Choice, Plan, Progress, Root, SyncOptions, Version } from "./types";

class OperationModal extends Modal {
  readonly controller = new AbortController();
  readonly done: Promise<void>;
  private finish!: () => void;
  private pending: Promise<void> = Promise.resolve();
  private closed = false;
  private closeTimer?: number;
  private parentAbort = () => this.close();

  constructor(app: App, private parentSignal: AbortSignal, private render: (modal: OperationModal) => void) {
    super(app);
    this.done = new Promise(resolve => { this.finish = resolve; });
    this.parentSignal.addEventListener("abort", this.parentAbort, { once: true });
  }

  onOpen(): void {
    if (this.parentSignal.aborted) { this.close(); return; }
    this.render(this);
  }

  run(task: () => Promise<void>): void {
    if (!this.closed) this.pending = Promise.resolve().then(task);
  }

  get active(): boolean { return !this.closed && !this.controller.signal.aborted; }

  closeAfterSuccess(): void {
    if (!this.active || this.closeTimer !== undefined) return;
    this.closeTimer = window.setTimeout(() => {
      if (this.active) this.close();
    }, 1200);
  }

  onClose(): void {
    this.closed = true;
    window.clearTimeout(this.closeTimer);
    this.controller.abort();
    this.parentSignal.removeEventListener("abort", this.parentAbort);
    this.contentEl.empty();
    void this.pending.then(this.finish, this.finish);
  }
}

const labels: Record<Action, string> = {
  upload: "Upload", download: "Download", "delete-local": "Delete local",
  "delete-remote": "Delete pCloud", skip: "Skip",
};

function description(info: Version | undefined): string {
  if (!info) return "Absent";
  const size = info.size < 1024 ? `${info.size} B` : info.size < 1024 * 1024
    ? `${(info.size / 1024).toFixed(1)} KiB` : `${(info.size / (1024 * 1024)).toFixed(1)} MiB`;
  const date = info.mtime === null || !Number.isFinite(info.mtime)
    ? "time unavailable" : new Date(info.mtime).toLocaleString();
  return `${size} · ${date}`;
}

type DiffLine = {
  mark: " " | "-" | "+";
  text: string;
  local?: number;
  remote?: number;
};

function lineDiff(local: string, remote: string): DiffLine[] | null {
  const a = local ? local.split("\n") : [];
  const b = remote ? remote.split("\n") : [];
  // Limit the quadratic comparison on mobile. For longer documents, show each side in full.
  if (a.length > 400 || b.length > 400) return null;
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] = a[i] === b[j] ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ mark: " ", text: a[i], local: ++i, remote: ++j });
    } else if (j === b.length || (i < a.length && lengths[i + 1][j] >= lengths[i][j + 1])) {
      lines.push({ mark: "-", text: a[i], local: ++i });
    } else {
      lines.push({ mark: "+", text: b[j], remote: ++j });
    }
  }
  return lines;
}

function renderComparison(pane: HTMLElement, local: string, remote: string): void {
  const lines = lineDiff(local, remote);
  const legend = pane.createDiv({ cls: "pcloud-clearsync-diff-legend" });
  legend.createEl("strong", { text: "Text comparison" });
  if (lines) {
    const removed = lines.filter(line => line.mark === "-").length;
    const added = lines.filter(line => line.mark === "+").length;
    const counts = legend.createDiv({ cls: "pcloud-clearsync-diff-counts" });
    counts.createSpan({ cls: "pcloud-clearsync-removed", text: `− Local only (${removed})` });
    counts.createSpan({ cls: "pcloud-clearsync-added", text: `+ pCloud only (${added})` });
    counts.createSpan({ text: "Unmarked lines match" });
    legend.createDiv({ cls: "pcloud-clearsync-diff-columns", text: "Line numbers · Local | pCloud" });
    for (const line of lines) {
      const row = pane.createDiv({ cls: "pcloud-clearsync-diff-row" });
      if (line.mark !== " ") {
        row.addClass(line.mark === "-" ? "pcloud-clearsync-removed" : "pcloud-clearsync-added");
      }
      for (const [name, number] of [["Local", line.local], ["pCloud", line.remote]] as const) {
        row.createSpan({
          cls: "pcloud-clearsync-diff-gutter",
          text: number === undefined ? "" : String(number),
          attr: { "aria-label": number === undefined ? `No ${name} line` : `${name} line ${number}` },
        });
      }
      row.createSpan({ cls: "pcloud-clearsync-diff-content", text: `${line.mark} ${line.text}` });
    }
  } else {
    legend.createDiv({ text: "Long text. Complete versions shown below." });
    for (const [name, contents] of [["Local", local], ["pCloud", remote]]) {
      const section = pane.createDiv({ cls: "pcloud-clearsync-diff-section" });
      section.createEl("strong", { text: name });
      section.createEl("pre", { cls: "pcloud-clearsync-diff-version", text: contents });
    }
  }
}

function renderReview(dialog: OperationModal, engine: Engine, plan: Plan, choices: Map<string, Choice>,
  options: SyncOptions, status: HTMLElement, cancel: HTMLButtonElement, result: (status: string, outcome: SyncOutcome, reviewed?: boolean) => void,
  progress: (p: Progress) => void, first = false): void {
  const signal = dialog.controller.signal;
  const controls: Array<HTMLSelectElement | HTMLButtonElement> = [];
  const conflicts = plan.steps.filter(step => step.conflict && step.local && step.remote);
  const summary = dialog.contentEl.createEl("p");
  dialog.contentEl.createEl("p", { text: `Overwritten or deleted versions are backed up on this device for ${options.days} days. Restore a separate file from Sync history. Deferred conflicts remain pending for a future sync.` });
  const bulk = dialog.contentEl.createDiv({ cls: "pcloud-clearsync-actions" });
  const selectors = new Map<string, HTMLSelectElement>();
  const list = dialog.contentEl.createDiv({ cls: "pcloud-clearsync-review-list" });
  const warning = dialog.contentEl.createEl("p", { text: "This selection exceeds the large-change threshold. Review the changes and deletions before confirming." });
  const confirmLabel = dialog.contentEl.createEl("label");
  const confirm = confirmLabel.createEl("input", { type: "checkbox" });
  confirmLabel.createSpan({ text: " I confirm this large sync." });
  const apply = dialog.contentEl.createEl("button", { text: first && plan.steps.every(step => step.action === "skip") ? "Finish setup" : "Apply plan" });
  let busy = false;
  let finished = false;
  let large = false;

  function refresh(resetConfirmation = true): void {
    const counts = new Map<Action | "defer", number>();
    for (const step of plan.steps) {
      const action = selectedAction(step, choices.get(step.path) ?? "planned");
      counts.set(action, (counts.get(action) ?? 0) + 1);
    }
    summary.setText([
      `${counts.get("upload") ?? 0} uploads`, `${counts.get("download") ?? 0} downloads`,
      `${counts.get("delete-local") ?? 0} local deletions`, `${counts.get("delete-remote") ?? 0} pCloud deletions`,
      `${counts.get("skip") ?? 0} unchanged`, `${counts.get("defer") ?? 0} deferred`,
      `${conflicts.length} content conflicts`,
    ].join(" · "));
    large = requiresConfirmation(plan, choices);
    warning.hidden = confirmLabel.hidden = !large;
    if (resetConfirmation) confirm.checked = false;
    apply.disabled = busy || finished || (large && !confirm.checked);
  }

  if (conflicts.length) {
    bulk.createSpan({ text: "For all content conflicts" });
    const actions: Array<[Choice, string]> = [["local", "Use local"], ["remote", "Use pCloud"], ["defer", "Defer"]];
    for (const [choice, title] of actions) {
      const button = bulk.createEl("button", { text: title });
      controls.push(button);
      button.onclick = () => {
        if (finished || busy) return;
        for (const step of conflicts) {
          choices.set(step.path, choice);
          selectors.get(step.path)!.value = choice;
        }
        refresh();
      };
    }
  }
  for (const step of plan.steps) {
    if (step.action === "skip") continue;
    const row = list.createDiv({ cls: "pcloud-clearsync-review-row" });
    row.createEl("strong", { text: step.path });
    if (step.action === "defer") {
      row.createEl("p", { text: "Deferred — " + step.reason });
      continue;
    }
    row.createEl("p", { text: `Suggested: ${labels[step.action]}${step.conflict ? " · Conflict" : ""} — ${step.reason}` });
    row.createEl("p", { text: `Local: ${description(step.local)}` });
    row.createEl("p", { text: `pCloud: ${description(step.remote)}` });
    const field = row.createEl("label", { text: "Decision " });
    const select = field.createEl("select", { cls: "pcloud-clearsync-decision" });
    const candidates: Array<[Choice, string]> = [[ "planned", `Planned: ${labels[step.action]}`], ["defer", "Defer"]];
    if (step.local && step.remote) {
      candidates.splice(0, 1, ["local", "Use local version"], ["remote", "Use pCloud version"]);
    } else if (step.action === "delete-local") {
      candidates.splice(1, 0, ["local", "Restore local version to pCloud"]);
    } else if (step.action === "delete-remote") {
      candidates.splice(1, 0, ["remote", "Restore pCloud version to local"]);
    }
    for (const [choice, label] of candidates) {
      const option = select.createEl("option", { text: label });
      option.value = choice;
    }
    controls.push(select);
    const initial = choices.get(step.path) ?? "planned";
    select.value = step.local && step.remote && initial === "planned"
      ? (step.action === "upload" ? "local" : "remote") : initial;
    selectors.set(step.path, select);
    select.onchange = () => {
      choices.set(step.path, select.value as Choice);
      refresh();
    };
    if (step.local && step.remote && /\.(?:md|markdown|txt)$/i.test(step.path)
      && Math.max(step.local.size, step.remote.size) <= 64 * 1024) {
      const compare = row.createEl("button", { text: "Compare text" });
      controls.push(compare);
      const diff = row.createDiv({
        cls: "pcloud-clearsync-diff",
        attr: { role: "region", "aria-label": "Local and pCloud text comparison" },
      });
      diff.hidden = true;
      diff.tabIndex = 0;
      compare.onclick = () => {
        if (busy || finished) return;
        if (!diff.hidden) {
          diff.empty();
          diff.hidden = true;
          compare.setText("Compare text");
          return;
        }
        busy = true;
        compare.disabled = true;
        refresh(false);
        dialog.run(async () => {
          try {
            const text = await engine.compare(plan, step.path, signal);
            if (!dialog.active) return;
            diff.hidden = false;
            renderComparison(diff, text.local, text.remote);
            compare.setText("Hide comparison");
            diff.scrollIntoView?.({ block: "nearest" });
          } catch (error) {
            if (dialog.active) status.setText(safeMessage(error));
          } finally {
            busy = false;
            compare.disabled = false;
            if (dialog.active) refresh(false);
          }
        });
      };
    }
  }
  confirm.onchange = () => refresh(false);
  apply.onclick = () => {
    if (busy || finished || apply.disabled) return;
    finished = true;
    controls.forEach(control => { control.disabled = true; });
    confirm.disabled = true;
    refresh(false);
    dialog.run(async () => {
      try {
        status.setText("Applying sync plan…");
        const held = await engine.apply(plan, confirm.checked, options.days, signal, progress, choices);
        const deferred = held + plan.steps.filter(step => choices.get(step.path) === "defer").length;
        const message = held ? `Pending changes: ${deferred}.` + deferredMessage(held) :
          deferred ? `Sync completed with ${deferred} deferred changes pending.` : "Sync completed.";
        result(message, deferred ? "pending" : "clean", true);
        if (dialog.active) status.setText(message);
        if (!deferred) dialog.closeAfterSuccess();
      } catch (error) {
        const message = signal.aborted ? "Sync cancelled. Preview a new plan before retrying." : safeMessage(error);
        result(message, signal.aborted ? "cancelled" : "failed");
        if (dialog.active) status.setText(message);
      } finally {
        if (dialog.active) cancel.setText("Close");
      }
    });
  };
  refresh();
}

export async function showSync(app: App, root: Root, engine: Engine, options: SyncOptions,
  signal: AbortSignal, result: (status: string, outcome: SyncOutcome, reviewed?: boolean) => void, first = false,
  scans?: ScanSaver): Promise<void> {
  const modal = new OperationModal(app, signal, dialog => {
    dialog.titleEl.setText("Sync");
    dialog.contentEl.createEl("p", { text: `pCloud folder: ${root.path}` });
    const status = dialog.contentEl.createEl("p", { text: "Checking both sides…" });
    const cancel = dialog.contentEl.createEl("button", { text: "Cancel" });
    cancel.onclick = () => dialog.close();
    const progress = (p: Progress) => {
      if (dialog.active) status.setText(`${p.done}/${p.total} · ${p.path}`);
    };
    dialog.run(async () => {
      const operationSignal = dialog.controller.signal;
      try {
        const review = await prepare(engine, options, operationSignal, progress, scans);
        if (!dialog.active) {
          result(review.plan ? review.status + " Review closed." : review.status, reviewOutcome(review));
          return;
        }
        status.setText(review.status);
        if (!review.plan) {
          result(review.status, reviewOutcome(review));
          cancel.setText("Close");
          dialog.closeAfterSuccess();
          return;
        }
        if (first && review.plan.steps.length === 0) {
          const message = "No files to sync. Setup complete.";
          result(message, "clean", true);
          status.setText(message);
          cancel.setText("Close");
          dialog.closeAfterSuccess();
          return;
        }
        dialog.titleEl.setText("Review sync plan");
        result(review.status, reviewOutcome(review));
        renderReview(dialog, engine, review.plan, review.choices, options, status, cancel, result, progress, first);
      } catch (error) {
        const message = operationSignal.aborted ? "Sync cancelled." : safeMessage(error);
        result(message, operationSignal.aborted ? "cancelled" : "failed");
        if (dialog.active) { status.setText(message); cancel.setText("Close"); }
      }
    });
  });
  modal.open();
  return modal.done;
}

export async function showHistory(app: App, archive: Archive, signal: AbortSignal): Promise<void> {
  const modal = new OperationModal(app, signal, dialog => {
    dialog.titleEl.setText("Sync history");
    const status = dialog.contentEl.createEl("p", { text: "Loading history…" });
    const list = dialog.contentEl.createDiv({ cls: "pcloud-clearsync-history-list" });
    const more = dialog.contentEl.createEl("button", { text: "Show more" });
    more.hidden = true;
    dialog.contentEl.createEl("button", { text: "Close" }).onclick = () => dialog.close();
    dialog.run(async () => {
      try {
        const entries = await archive.history();
        if (!dialog.active) return;
        status.setText(entries.length ? `${entries.length} recorded events` : "No history for this sync root yet.");
        let offset = 0;
        const render = async () => {
          more.disabled = true;
          for (const entry of entries.slice(offset, offset + 50)) {
            if (!dialog.active) return;
            const row = list.createDiv({ cls: "pcloud-clearsync-history-row" });
            row.createEl("strong", { text: entry.path });
            row.createEl("p", { text: `${new Date(entry.time).toLocaleString()} · ${entry.outcome} — ${entry.reason}` });
            if (!entry.backup) continue;
            const id = entry.backup;
            if (!await archive.available(id)) {
              row.createEl("p", { text: "Backup expired or unavailable." });
              continue;
            }
            if (!dialog.active) return;
            row.createEl("p", { text: `Backup ${id}` });
            if (/\.(?:md|txt)$/i.test(entry.path)) {
              const preview = row.createEl("button", { text: "View saved text" });
              const text = row.createEl("pre", { cls: "pcloud-clearsync-history-preview" });
              text.hidden = true;
              preview.onclick = () => {
                if (more.disabled) return;
                if (!text.hidden) {
                  text.empty();
                  text.hidden = true;
                  preview.setText("View saved text");
                  return;
                }
                more.disabled = true;
                preview.disabled = true;
                dialog.run(async () => {
                  try {
                    const saved = await archive.previewText(id);
                    if (dialog.active) {
                      text.setText(saved);
                      text.hidden = false;
                      preview.setText("Hide saved text");
                    }
                  } catch (error) {
                    if (dialog.active) status.setText(safeMessage(error));
                  } finally { more.disabled = false; preview.disabled = false; }
                });
              };
            }
            const restore = row.createEl("button", { text: "Restore and open separate copy" });
            restore.onclick = () => {
              // Keep a single history operation active, including pagination.
              if (more.disabled) return;
              more.disabled = true;
              restore.disabled = true;
              dialog.run(async () => {
                try {
                  const path = await archive.restore(id, dialog.controller.signal);
                  if (!dialog.active) return;
                  const file = app.vault.getAbstractFileByPath(path);
                  if (file instanceof TFile) await app.workspace.getLeaf(true).openFile(file);
                  new Notice(`Recovered file: ${path}`);
                  dialog.close();
                } catch (error) {
                  if (dialog.active) status.setText(safeMessage(error));
                } finally { more.disabled = false; restore.disabled = false; }
              });
            };
          }
          offset += 50;
          more.hidden = offset >= entries.length;
          more.disabled = false;
        };
        more.onclick = () => dialog.run(async () => {
          try { await render(); } catch (error) { if (dialog.active) status.setText(safeMessage(error)); }
        });
        await render();
      } catch (error) {
        if (dialog.active) status.setText(safeMessage(error));
      }
    });
  });
  modal.open();
  return modal.done;
}
