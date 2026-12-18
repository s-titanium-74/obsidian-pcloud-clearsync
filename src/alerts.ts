import { Notice } from "obsidian";

type AlertKind = "pending" | "conflict" | "error";
const titles: Record<AlertKind, string> = {
  pending: "ClearSync — Review pending",
  conflict: "ClearSync — Unresolved conflicts",
  error: "ClearSync — Sync failed",
};

type Alert = {
  scope: string;
  kind: AlertKind;
  message: string;
  close?: () => void;
};

export class ReviewAlerts {
  private current?: Alert;

  constructor(private readonly openReview: (scope: string) => void) {}

  show(scope: string, kind: AlertKind, message: string): void {
    const previous = this.current;
    if (previous?.scope === scope && previous.kind === kind && previous.message === message) return;
    this.clear();
    const alert: Alert = { scope, kind, message };
    const doc = activeDocument;
    const content = doc.createDocumentFragment();
    const title = doc.createElement("strong");
    title.textContent = titles[kind];
    const color = kind === "error" ? "var(--text-error)" :
      kind === "conflict" ? "var(--text-warning)" : "var(--text-normal)";
    title.style.color = color;
    const description = doc.createElement("div");
    description.style.whiteSpace = "pre-line";
    description.textContent = message;
    const actions = doc.createElement("div");
    actions.style.display = "flex";
    actions.style.flexWrap = "wrap";
    actions.style.gap = "0.4em";
    actions.style.marginTop = "0.6em";
    const review = doc.createElement("button");
    review.type = "button";
    review.textContent = "Review changes";
    const dismiss = doc.createElement("button");
    dismiss.type = "button";
    dismiss.textContent = "Dismiss";
    actions.append(review, dismiss);
    content.append(title, description, actions);
    const notice = new Notice(content, 0);
    const container = notice.containerEl;
    container.style.borderInlineStart = "4px solid " + (kind === "pending" ? "var(--interactive-accent)" : color);
    container.style.cursor = "pointer";
    container.tabIndex = 0;
    container.setAttribute("role", "group");
    container.setAttribute("aria-label", titles[kind]);
    const active = () => this.current === alert && !!alert.close;
    const close = () => {
      container.inert = true;
      container.removeEventListener("click", click, true);
      container.removeEventListener("keydown", keydown);
      notice.hide();
    };
    const click = (event: MouseEvent) => {
      // Obsidian normally dismisses a notice when its content is clicked.
      // Intercept the click so review stays visible until acknowledged or resolved.
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!active()) return;
      if (dismiss.contains(event.target as Node)) {
        alert.close = undefined;
        close();
      } else {
        this.openReview(scope);
      }
    };
    const keydown = (event: KeyboardEvent) => {
      // Native buttons handle their own keyboard activation through click.
      if (event.target !== container || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (active() && !event.repeat) this.openReview(scope);
    };
    alert.close = close;
    this.current = alert;
    container.addEventListener("click", click, true);
    container.addEventListener("keydown", keydown);
  }

  clear(): void {
    const previous = this.current;
    this.current = undefined;
    previous?.close?.();
  }
}
