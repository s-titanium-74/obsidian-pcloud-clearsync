// Only explicit, application-authored messages may cross the UI boundary.
export class SafeError extends Error {}
// Raised only when no mutation needs recovery and other paths can continue.
export class DeferredEdit extends SafeError {
  constructor() { super("Markdown update deferred. Check the note and retry after saving."); }
}
export function safeMessage(error: unknown): string {
  return error instanceof SafeError ? error.message :
    "Operation failed. Check connectivity, folder access and free space, then retry.";
}
