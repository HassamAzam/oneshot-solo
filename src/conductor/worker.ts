/**
 * The second of Solo's two paths: the worker. It takes the queue's head, runs
 * that ticket to its end — the hand-off at the open MR, or a block — and only
 * then takes the next. One ticket at a time is not a flag here but the shape
 * of the loop: nothing is taken while a run is awaited.
 *
 * What it will not do:
 * - take anything while the worker is held: `state/PAUSE` (the operator's, or
 *   the conductor's after a machine error), a quota park, or GitLab out of reach;
 * - run a labelled entry whose ticket no longer qualifies — the watcher may not
 *   have ticked since the label came off, so the ticket is read again first;
 * - lose an interrupted run: a run that ends `aborted` (shutdown, quota, a
 *   machine error) goes back to the head of its band and resumes next time.
 *
 * And it watches itself: two tickets in a row blocked by an API error is the
 * machine, not the tickets, whatever the error looked like — the worker
 * pauses rather than block the rest of the queue one ticket at a time.
 */
import { TICK_MS } from '../lib/config.js';
import { getIssue } from '../lib/gitlab.js';
import { notifyNeedsAction } from '../lib/actionalert.js';
import { readJournal, type RunJournal } from '../lib/journal.js';
import { log } from '../lib/log.js';
import { pauseReason, pauseWorker } from '../lib/pause.js';
import { done, isOperator, recoverInflight, requeue, takeNext, type QueueEntry } from '../lib/queue.js';
import { quotaParked } from '../lib/quota.js';
import { isReachable, netState } from '../lib/reachability.js';
import { triage } from '../ticket/scan.js';
import { runTicket, type RunTicketResult } from '../ticket/run.js';
import { GONE } from './watcher.js';

export interface WorkerDeps {
  takeNext(): QueueEntry | null;
  requeue(e: QueueEntry): void;
  /** The entry's run ended for good: release it from the in-flight dir. */
  done(e: QueueEntry): void;
  /** Put back what a conductor that died left in flight. */
  recover(): number[];
  runTicket(iid: number, opts: { signal?: AbortSignal; force?: boolean }): Promise<RunTicketResult>;
  /** Label entries only: re-read the ticket and triage it alone. 'unknown' when GitLab did not answer. */
  eligible(iid: number): Promise<{ ok: true } | { ok: false; why: string } | 'unknown'>;
  /** Why the worker may not take anything now (PAUSE, a quota park, the network); null to work. */
  held(): string | null;
  readJournal(iid: number): RunJournal | null;
  pauseWorker(reason: string): void;
  alertPaused(j: RunJournal, reason: string): Promise<void>;
}

export interface WorkerControl {
  stopping(): boolean;
  /** Wait a tick — or less, when the watcher queued something or the conductor is shutting down. */
  nap(ms: number): Promise<void>;
  signal?: AbortSignal;
  /** `--once`: one take, then return. */
  once?: boolean;
}

/** Blocked-by-the-API runs in a row after which the worker pauses itself. */
export const API_ERROR_STREAK = 2;

async function eligible(iid: number): Promise<{ ok: true } | { ok: false; why: string } | 'unknown'> {
  const res = await getIssue(iid);
  if (!res.ok || !res.data) return 'unknown';
  const t = triage([res.data]);
  if (t.candidates.length) return { ok: true };
  const skip = t.skipped[0];
  if (skip?.hold) return 'unknown';
  return { ok: false, why: skip?.why ?? GONE };
}

function held(): string | null {
  const paused = pauseReason();
  if (paused) return `paused (state/PAUSE): ${paused}`;
  const park = quotaParked();
  if (park) {
    const whose = park.owner === 'self' ? 'this desk' : `peer ${park.owner}`;
    return `parked after a subscription usage limit (${whose}) until ${new Date(park.until).toLocaleTimeString()}`;
  }
  return isReachable() ? null : `network ${netState()}`;
}

const REAL: WorkerDeps = {
  takeNext, requeue, done, recover: recoverInflight, runTicket, eligible, held, readJournal, pauseWorker,
  alertPaused: (j, reason) => notifyNeedsAction({ iid: j.iid, title: j.title, url: j.url, runId: j.runId }, 'paused', reason),
};

/**
 * One take: the head of the queue, run to its end. Returns 'idle' when there
 * was nothing to do (or the worker is held), else the iid it ran or dropped.
 * `streak` counts consecutive claimed runs blocked by an API error.
 */
export async function workOnce(deps: WorkerDeps, ctl: WorkerControl, streak: { n: number }): Promise<'idle' | number> {
  if (deps.held()) return 'idle';
  const e = deps.takeNext();
  if (!e) return 'idle';

  if (!isOperator(e)) {
    const ok = await deps.eligible(e.iid);
    if (ok === 'unknown') {
      deps.requeue(e);
      return 'idle';
    }
    if (!ok.ok) {
      log.info(`dropped    #${e.iid}  ${ok.why}`);
      deps.done(e);
      return e.iid;
    }
  }

  log.phase(`working    #${e.iid} (${e.by})`);
  let r: RunTicketResult;
  try {
    r = await deps.runTicket(e.iid, { signal: ctl.signal, force: isOperator(e) });
  } catch (err) {
    // The conductor's own failure, not the ticket's: the entry goes back.
    deps.requeue(e);
    throw err;
  }
  log.info(`#${e.iid} ended ${r.status}${r.claimed ? '' : ' (not claimed)'}`);
  if (r.retry) {
    // GitLab did not answer: back to the head, and a tick's nap before asking again.
    deps.requeue(e);
    return 'idle';
  }
  if (r.claimed && r.status === 'aborted') deps.requeue(e);
  else deps.done(e);

  if (r.claimed) {
    const j = deps.readJournal(e.iid);
    if (r.status === 'blocked' && j?.stoppedBy === 'api-error') streak.n += 1;
    else streak.n = 0;
    if (j && streak.n >= API_ERROR_STREAK) {
      const reason = `two tickets in a row were blocked by an API error — check the machine: ${j.blockedWhy ?? 'no reason recorded'}`;
      deps.pauseWorker(reason);
      await deps.alertPaused(j, reason);
      streak.n = 0;
    }
  }
  return e.iid;
}

/**
 * The worker's loop: take, run, repeat, until the conductor stops. Says once
 * each time why it is held, rather than every tick.
 */
export async function workerLoop(ctl: WorkerControl, deps: WorkerDeps = REAL): Promise<void> {
  const streak = { n: 0 };
  const back = deps.recover();
  if (back.length) log.info(`requeued   ${back.map((i) => `#${i}`).join(', ')} — left in flight by a conductor that stopped hard`);
  let lastHeld: string | null = null;
  while (!ctl.stopping()) {
    const why = deps.held();
    if (why !== lastHeld) {
      if (why) log.warn(`worker held — ${why}`);
      else if (lastHeld) log.info('worker free again — taking from the queue');
      lastHeld = why;
    }
    let took: 'idle' | number = 'idle';
    try {
      took = await workOnce(deps, ctl, streak);
    } catch (err) {
      // The worker never dies of one bad take: say it, wait a tick, try again.
      log.error('worker take failed (worker continues)', { error: (err as Error)?.message ?? String(err) });
    }
    if (ctl.once) return;
    if (took === 'idle') await ctl.nap(TICK_MS);
  }
}
