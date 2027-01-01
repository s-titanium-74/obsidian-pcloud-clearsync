import { TransientFailure } from "./api";
import { checkSignal } from "./paths";

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = window.setTimeout(done, ms);
    signal.addEventListener("abort", done);
    if (signal.aborted) done();
  });
}

// Start items in order as slots and memory become free. An item above the byte
// limit runs alone. After a transient failure, halve the concurrency that item
// started with, wait briefly and retry it. A failure while running alone is final.
// A zero retryDelay makes every failure final. Use it where a retry could repeat a change.
// The first final failure cancels the rest, and every started item settles first.
export async function pool<T extends { size: number }>(items: readonly T[], slots: number, maxBytes: number,
  signal: AbortSignal, run: (item: T, signal: AbortSignal) => Promise<void>, retryDelay = 500): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const queue = [...items].reverse();
  const active = new Set<Promise<void>>();
  let limit = slots;
  let bytes = 0;
  let delay = 0;
  let failure: { error: unknown } | undefined;
  const start = (item: T) => {
    const started = limit;
    bytes += item.size;
    const task = run(item, controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted || !retryDelay || !(error instanceof TransientFailure) || started === 1) {
        failure ??= { error };
        cancel();
        return;
      }
      const reduced = Math.floor(started / 2);
      if (reduced < limit) {
        limit = reduced;
        delay += retryDelay;
      }
      queue.push(item);
    }).finally(() => {
      bytes -= item.size;
      active.delete(task);
    });
    active.add(task);
  };
  try {
    while (!controller.signal.aborted && (queue.length || active.size)) {
      if (delay && queue.length) {
        // Let the failed burst settle so it causes one reduction and one pause.
        await Promise.all(active);
        const wait = delay;
        delay = 0;
        await pause(wait, controller.signal);
        continue;
      }
      const next = queue[queue.length - 1];
      if (next && active.size < limit && (!active.size || bytes + next.size <= maxBytes)) {
        queue.pop();
        start(next);
      } else await Promise.race(active);
    }
    await Promise.all(active);
    if (failure) throw failure.error;
    checkSignal(controller.signal);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

// Run one task at a time, in call order. A failed task does not block the next one.
export function serial(): <T>(task: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = last.then(task);
    last = result.catch(() => {});
    return result;
  };
}
