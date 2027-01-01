import type { Engine } from "./engine";
import type { ScanSaver } from "./scan-cache";
import type { Choice, Plan, Progress, Step, SyncOptions } from "./types";

export type SyncOutcome = "pending" | "clean" | "failed" | "cancelled";

export interface Review {
  plan?: Plan;
  choices: Map<string, Choice>;
  status: string;
}

export function reviewOutcome(review: Review): SyncOutcome {
  return review.plan?.steps.some(step => step.action !== "skip") ? "pending" : "clean";
}

export function deferredMessage(count: number): string {
  return count ? ` Markdown updates deferred: ${count}. Check the notes and retry after saving.` : "";
}

function decision(step: Step, options: SyncOptions): Choice {
  if (options.mode !== "auto") return "defer";
  // The only conflict with a missing side is an edit versus a deletion.
  if (!step.local || !step.remote) return "planned";
  const policy = options.policy;
  if (policy === "local" || policy === "remote") return policy;
  if (policy !== "newest" && policy !== "oldest") return "defer";
  const a = step.local.mtime, b = step.remote.mtime;
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b) ||
      a <= 0 || b <= 0 || Math.floor(a / 1000) === Math.floor(b / 1000)) return "defer";
  return (a > b) === (policy === "newest") ? "local" : "remote";
}

function choicesFor(plan: Plan, options: SyncOptions) {
  const choices = new Map<string, Choice>();
  for (const step of plan.steps) {
    if (step.action === "defer") choices.set(step.path, "defer");
    else if (step.conflict) choices.set(step.path, decision(step, options));
  }
  return choices;
}

// Both foreground and scheduled runs enter through this gate. Only the
// foreground review can confirm a large plan or resolve a deferred path.
export async function prepare(engine: Engine, options: SyncOptions, signal: AbortSignal,
  progress: (p: Progress) => void, scans?: Pick<ScanSaver, "hold" | "flush">): Promise<Review> {
  if (options.mode !== "manual") scans?.hold();
  try {
    return await run(engine, options, signal, progress);
  } finally {
    // Also runs before a review opens and after a partial failure.
    await scans?.flush(signal);
  }
}

async function run(engine: Engine, options: SyncOptions, signal: AbortSignal,
  progress: (p: Progress) => void): Promise<Review> {
  const plan = await engine.preview(options.preferLocal, signal);
  const choices = choicesFor(plan, options);
  const changes = plan.steps.filter(step => step.action !== "skip");
  if (options.mode === "manual" || plan.large) {
    const status = plan.large ? "Large sync paused. Review all changes." :
      changes.length ? "Review the planned changes before syncing." : "No changes to apply.";
    return { plan, choices, status };
  }

  const pending = changes.filter(step => choices.get(step.path) === "defer").length;
  // Apply even when files agree to checkpoint new matches and prune expired
  // backups. A deferred path retains its previous baseline.
  const held = await engine.apply(plan, false, options.days, signal, progress, choices);
  const count = changes.length - pending - held;
  const status = count ? "Applied " + count + (count === 1 ? " change." : " changes.") : "No changes applied.";
  if (!pending && !held) return { choices, status };

  // Never reuse a consumed plan. Re-read the remaining conflicts and show
  // any changes that arrived during the run without auto-applying them.
  const next = await engine.preview(options.preferLocal, signal);
  const remaining = next.steps.filter(step => step.action !== "skip");
  if (!remaining.length) return { choices: new Map(), status };
  return {
    plan: next,
    choices: new Map(remaining.map(step => [step.path, "defer" as const])),
    status: status + deferredMessage(held) + " Pending review: " + remaining.length + ".",
  };
}
