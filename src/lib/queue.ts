/**
 * The queue between Solo's two paths: `state/queue/<iid>.json`, one file per
 * ticket waiting to be run.
 *
 * Two writers put tickets here. The watcher (src/conductor/watcher.ts) queues
 * every eligible labelled ticket (`by: 'label'`) and takes such an entry out
 * again when its ticket stops being eligible; the operator queues a ticket by
 * number from the board or the CLI (`by: 'dashboard' | 'cli'`). One reader
 * takes them off: the worker (src/conductor/worker.ts), one at a time, head
 * first. Operator requests form the first band and labelled tickets the
 * second, each oldest first — an operator who names a ticket wants it next.
 * A file per ticket rather than one list, so two writers never rewrite each
 * other's entries and asking twice for one ticket is the same file.
 *
 * The conductor's liveness is its pid file, the same one a second `npm start`
 * refuses on; startConductor() launches it from the dashboard when that pid is
 * dead.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PID_FILE, ROOT, STATE } from './config.js';
import { pidAlive } from './journal.js';
import { allRuns } from './telemetry.js';

export const QUEUE_DIR: string = join(STATE, 'queue');

/**
 * Where the entry the worker took sits while its run is going: still on disk,
 * so a conductor that dies hard (a second Ctrl-C, a reboot, an OOM kill) does
 * not lose an operator's request — the next boot puts it back (recoverInflight).
 */
export const INFLIGHT_DIR: string = join(QUEUE_DIR, 'inflight');

const inflightFor = (iid: number): string => join(INFLIGHT_DIR, `${iid}.json`);

/** Where a conductor started from the dashboard writes its output. */
export const CONDUCTOR_LOG: string = join(STATE, 'conductor.log');

export interface QueueEntry { iid: number; requestedAt: number; by: 'dashboard' | 'cli' | 'label' }

const SOURCES = new Set<QueueEntry['by']>(['dashboard', 'cli', 'label']);

/** An operator's request (board or CLI), as against a ticket the watcher queued for its label. */
export function isOperator(e: QueueEntry): boolean {
  return e.by !== 'label';
}

const fileFor = (iid: number): string => join(QUEUE_DIR, `${iid}.json`);

/**
 * One queue file, or null when it is missing, unreadable, or not an entry for
 * the ticket it is named after — dequeue() removes by name, so a file naming
 * another ticket would be handed out on every tick and never removed.
 */
function read(iid: number): QueueEntry | null {
  try {
    const e = JSON.parse(readFileSync(fileFor(iid), 'utf8')) as Partial<QueueEntry>;
    if (e.iid !== iid || typeof e.requestedAt !== 'number' || !e.by || !SOURCES.has(e.by)) return null;
    return { iid, requestedAt: e.requestedAt, by: e.by };
  } catch {
    return null;
  }
}

/** Every queued ticket in the order the worker takes them: operator band, then label band, each oldest first. A malformed file is skipped, never fatal. */
export function queued(): QueueEntry[] {
  if (!existsSync(QUEUE_DIR)) return [];
  const out: QueueEntry[] = [];
  for (const name of readdirSync(QUEUE_DIR)) {
    const m = name.match(/^(\d+)\.json$/);
    const e = m ? read(Number(m[1])) : null;
    if (e) out.push(e);
  }
  return out.sort((a, b) => Number(isOperator(b)) - Number(isOperator(a)) || a.requestedAt - b.requestedAt);
}

/** Write an entry aside and rename it in, so a reader never sees half a file. */
function write(entry: QueueEntry): void {
  mkdirSync(QUEUE_DIR, { recursive: true });
  const tmp = `${fileFor(entry.iid)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(entry)}\n`);
  renameSync(tmp, fileFor(entry.iid));
}

/**
 * Queue a ticket. Idempotent: a ticket already queued keeps its place and its
 * entry is returned — except that an operator's request for a ticket the
 * watcher queued moves it into the operator band, as a new request. A label
 * sighting never downgrades an operator's entry. `requestedAt` is kept
 * strictly increasing, so two requests in one millisecond still come out in
 * the order they were made.
 */
export function enqueue(iid: number, by: QueueEntry['by'] = 'cli'): QueueEntry {
  const existing = read(iid);
  if (existing && (isOperator(existing) || by === 'label')) return existing;
  const last = queued().reduce((m, e) => Math.max(m, e.requestedAt), 0);
  const entry: QueueEntry = { iid, requestedAt: Math.max(Date.now(), last + 1), by };
  write(entry);
  return entry;
}

/**
 * Put an entry taken off the queue back exactly as it was. Its old
 * `requestedAt` returns it to the head of its band: the run it was taken for
 * was interrupted, and it goes before anything queued since.
 */
export function requeue(entry: QueueEntry): void {
  write(entry);
  rmSync(inflightFor(entry.iid), { force: true });
}

/** The run an entry was taken for has ended for good: let the entry go. */
export function done(entry: QueueEntry): void {
  rmSync(inflightFor(entry.iid), { force: true });
}

/**
 * Put back every entry a conductor took and never settled — it died with the
 * run in flight. Called once when the worker starts; one conductor per
 * checkout, so nothing in flight belongs to a live worker then. Returns the
 * iids put back, at the head of their bands (their old `requestedAt`).
 */
export function recoverInflight(): number[] {
  if (!existsSync(INFLIGHT_DIR)) return [];
  const back: number[] = [];
  for (const name of readdirSync(INFLIGHT_DIR)) {
    const m = name.match(/^(\d+)\.json$/);
    if (!m) continue;
    const iid = Number(m[1]);
    try {
      const e = JSON.parse(readFileSync(inflightFor(iid), 'utf8')) as QueueEntry;
      // An entry queued again meanwhile keeps its newer place.
      if (!read(iid) && e.iid === iid) { write(e); back.push(iid); }
    } catch { /* unreadable: dropped below */ }
    rmSync(inflightFor(iid), { force: true });
  }
  return back.sort((a, b) => a - b);
}

/** Remove a ticket from the queue. False when it was not queued. */
export function remove(iid: number): boolean {
  if (!existsSync(fileFor(iid))) return false;
  rmSync(fileFor(iid), { force: true });
  return true;
}

/** Take the head of the queue off it, or null when it is empty. */
export function dequeue(): QueueEntry | null {
  const next = queued()[0];
  if (!next) return null;
  remove(next.iid);
  return next;
}

/**
 * What the worker takes next: the head of the queue, moved off it into
 * `inflight/` until the worker says how its run ended (done / requeue) — or
 * null, with the queue untouched, while a run journal is live (a `--ticket`
 * run in another terminal holds the desk too).
 */
export function takeNext(): QueueEntry | null {
  const next = queued()[0];
  if (!next) return null;
  if (allRuns().some((r) => r.live)) return null;
  mkdirSync(INFLIGHT_DIR, { recursive: true });
  try {
    renameSync(fileFor(next.iid), inflightFor(next.iid));
  } catch {
    return null;   // removed under us (the watcher, the board): nothing taken this time
  }
  return next;
}

/** Whether the conductor is up: its pid file names a live process. */
export function conductorLive(): { live: boolean; pid: number | null } {
  let pid: number | null = null;
  try { pid = Number(readFileSync(PID_FILE, 'utf8').trim()) || null; } catch { /* no pid file: never started, or exited */ }
  return pid !== null && pidAlive(pid) ? { live: true, pid } : { live: false, pid: null };
}

/**
 * The launcher this process started and has not yet seen exit. The conductor
 * writes its pid file only after its boot checks, so for a moment after a start
 * the pid file says nothing; this is what stops a second click in that moment
 * from starting a second conductor.
 */
let launched: number | null = null;

/**
 * Start the conductor in the background: `tsx src/index.ts`, detached so it
 * outlives the dashboard, output appended to state/conductor.log. Refuses while
 * one is live or still starting.
 *
 * tsx's CLI directly, never `npm start`: a killed npm wrapper orphans the tsx
 * child under it, which keeps running and holding the desk. tsx relays SIGTERM
 * and SIGINT to the conductor, so `kill <pid>` of either stops it cleanly.
 */
export function startConductor(): { started: boolean; pid?: number; why?: string } {
  const c = conductorLive();
  if (c.live) return { started: false, why: `already running (pid ${c.pid})` };
  if (launched !== null) return { started: false, why: `already starting (pid ${launched})` };

  mkdirSync(STATE, { recursive: true });
  const fd = openSync(CONDUCTOR_LOG, 'a');
  try {
    const child = spawn(process.execPath, [join(ROOT, 'node_modules/tsx/dist/cli.mjs'), join(ROOT, 'src/index.ts')], {
      cwd: ROOT, detached: true, stdio: ['ignore', fd, fd], env: process.env,
    });
    const pid = child.pid;
    // Listened for before anything else: an unheard 'error' would take the dashboard down with it.
    const clear = (): void => { if (pid !== undefined && launched === pid) launched = null; };
    child.on('error', clear);
    child.once('exit', clear);
    child.unref();
    if (pid === undefined) return { started: false, why: 'the conductor could not be spawned' };
    launched = pid;
    return { started: true, pid };
  } finally {
    closeSync(fd);
  }
}
