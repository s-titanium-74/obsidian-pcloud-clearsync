// Only explicit, application-authored messages may cross the UI boundary.
export class SafeError extends Error {}
export function safeMessage(error: unknown): string {
  return error instanceof SafeError ? error.message :
    "Operation failed. Check connectivity, folder access and free space, then retry.";
}
