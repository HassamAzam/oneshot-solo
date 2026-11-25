/**
 * The first of Solo's two paths: deterministic code that waits for tickets and
 * queues them. It never runs one — the worker (./worker.ts) does, one at a time.
 *
 * Each tick reads the board (src/ticket/scan.ts: the entry label, the
 * assignee rule, the stop labels, live claims, the cooldown) and makes the
 * queue agree with it:
 *
 * - every claimable ticket not yet queued is queued `by: 'label'`, in the
 *   scan's order;
 * - every `label` entry whose ticket is no longer claimable is taken out, with
 *   the scan's reason — unless the scan could not tell this tick (`hold`), or
 *   could not read the board at all (`held`): "cannot tell" is never "gone".
 *
 * An operator's entry (board or CLI) is the operator's say-so and is never
 * taken out here. Pause and quota stop the worker, not this: queueing is not
 * claiming, and the board's queue list stays true while the worker waits.
 */
import { enqueue, isOperator, queued, remove, type QueueEntry } from '../lib/queue.js';
import { log } from '../lib/log.js';
import { scan, type WatchResult } from '../ticket/scan.js';

export interface WatchDeps {
  scan(): Promise<WatchResult>;
  queued(): QueueEntry[];
  enqueue(iid: number, by: 'label'): QueueEntry;
  remove(iid: number): boolean;
}

export interface WatchTick { enqueued: number[]; removed: Array<{ iid: number; why: string }>; result: WatchResult }

const REAL: WatchDeps = { scan, queued, enqueue, remove };

/** Why a queued labelled ticket left the board when the scan has no line for it (triage drops these silently). */
export const GONE = 'no longer carries the entry label (or no longer this desk\'s)';

/** One tick of the watcher: read the board, then queue and unqueue to match it. */
export async function watchOnce(deps: WatchDeps = REAL): Promise<WatchTick> {
  const result = await deps.scan();
  const already = new Set(deps.queued().map((e) => e.iid));
  const enqueued: number[] = [];
  for (const issue of result.candidates) {
    if (already.has(issue.iid)) continue;
    deps.enqueue(issue.iid, 'label');
    enqueued.push(issue.iid);
    log.info(`queued     #${issue.iid} (label)`);
  }

  const removed: Array<{ iid: number; why: string }> = [];
  if (!result.held) {
    const claimable = new Set(result.candidates.map((c) => c.iid));
    const skips = new Map(result.skipped.map((s) => [s.iid, s]));
    for (const e of deps.queued()) {
      if (isOperator(e) || claimable.has(e.iid)) continue;
      const skip = skips.get(e.iid);
      if (skip?.hold) continue;
      const why = skip?.why ?? GONE;
      if (deps.remove(e.iid)) {
        removed.push({ iid: e.iid, why });
        log.info(`unqueued   #${e.iid}  ${why}`);
      }
    }
  }
  return { enqueued, removed, result };
}
