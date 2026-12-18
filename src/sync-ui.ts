import { App, Modal, Notice, TFile } from "obsidian";
import type { Archive } from "./archive";
import type { Engine } from "./engine";
import { safeMessage } from "./errors";
import type { Plan, Root } from "./types";

class OperationModal extends Modal {
  readonly controller = new AbortController();
  readonly done: Promise<void>;
  private finish!: () => void;
  private pending: Promise<void> = Promise.resolve();
  private closed = false;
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

  onClose(): void {
    this.closed = true;
    this.controller.abort();
    this.parentSignal.removeEventListener("abort", this.parentAbort);
    this.contentEl.empty();
    void this.pending.then(this.finish, this.finish);
  }
}

function renderPlan(modal: OperationModal, plan: Plan): void {
  const counts = new Map<string, number>();
  for (const step of plan.steps) counts.set(step.action, (counts.get(step.action) ?? 0) + 1);
  modal.contentEl.createEl("p", { text: [
    `${counts.get("upload") ?? 0} uploads`, `${counts.get("download") ?? 0} downloads`,
    `${counts.get("delete-local") ?? 0} local deletions`, `${counts.get("delete-remote") ?? 0} remote deletions`,
    `${counts.get("skip") ?? 0} skipped`, `${plan.steps.filter(step => step.conflict).length} conflicts`
  ].join(" · ") });
  const list = modal.contentEl.createDiv();
  list.style.maxHeight = "45vh";
  list.style.overflowY = "auto";
  const labels = { upload: "Upload", download: "Download", "delete-local": "Delete local", "delete-remote": "Delete pCloud", skip: "Skip" };
  for (const step of plan.steps) {
    const row = list.createDiv();
    row.style.overflowWrap = "anywhere";
    row.createEl("strong", { text: step.path });
    row.createEl("p", { text: `${labels[step.action]}${step.conflict ? " · Conflict" : ""} — ${step.reason}` });
  }
}

export async function showSync(app: App, root: Root, engine: Engine, preferLocal: boolean,
  days: number, signal: AbortSignal, result: (status: string) => void): Promise<void> {
  const modal = new OperationModal(app, signal, dialog => {
    dialog.titleEl.setText("Preview sync");
    dialog.contentEl.createEl("p", { text: `pCloud folder: ${root.path}` });
    const status = dialog.contentEl.createEl("p", { text: "Checking both sides…" });
    const cancel = dialog.contentEl.createEl("button", { text: "Cancel" });
    cancel.onclick = () => dialog.close();
    dialog.run(async () => {
      const operationSignal = dialog.controller.signal;
      try {
        const plan = await engine.preview(preferLocal, operationSignal);
        if (!dialog.active) { result("Sync cancelled."); return; }
        status.setText("Review the planned changes before syncing.");
        renderPlan(dialog, plan);
        if (plan.large) dialog.contentEl.createEl("p", { text: "This sync exceeds the large-change threshold. Review all changes, especially deletions, before confirming." });
        const confirm = plan.large ? dialog.contentEl.createEl("input", { type: "checkbox" }) : undefined;
        if (confirm) {
          const label = dialog.contentEl.createEl("label", { text: " I confirm this large sync." });
          const id = `clearsync-confirm-${Date.now()}`;
          confirm.id = id;
          label.htmlFor = id;
        }
        const apply = dialog.contentEl.createEl("button", { text: "Apply plan" });
        apply.disabled = !!confirm;
        if (confirm) confirm.onchange = () => { apply.disabled = !confirm.checked; };
        apply.onclick = () => {
          apply.disabled = true;
          if (confirm) confirm.disabled = true;
          dialog.run(async () => {
            try {
              status.setText("Applying sync plan…");
              await engine.apply(plan, !!confirm?.checked, days, operationSignal, progress => {
                if (dialog.active) status.setText(`${progress.done}/${progress.total} · ${progress.path}`);
              });
              result("Sync completed.");
              if (dialog.active) status.setText("Sync completed.");
            } catch (error) {
              const message = operationSignal.aborted ? "Sync cancelled. Preview a new plan before retrying." : safeMessage(error);
              result(message);
              if (dialog.active) status.setText(message);
            } finally {
              if (dialog.active) cancel.setText("Close");
            }
          });
        };
      } catch (error) {
        const message = operationSignal.aborted ? "Sync cancelled." : safeMessage(error);
        result(message);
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
    const list = dialog.contentEl.createDiv();
    list.style.maxHeight = "55vh";
    list.style.overflowY = "auto";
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
            const row = list.createDiv();
            row.style.overflowWrap = "anywhere";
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
              const text = row.createEl("pre");
              text.hidden = true;
              text.style.whiteSpace = "pre-wrap";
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
