/**
 * Oneshot Solo entry point. `npm start`.
 *
 * The conductor is code, never a model, and it runs two paths in one process
 * (spec 2026-11-24):
 *
 * - the WATCHER (src/conductor/watcher.ts) ticks: it probes GitLab, reads the
 *   board, and queues every eligible ticket carrying the entry label into
 *   state/queue/ (src/lib/queue.ts), taking an entry out again when its
 *   ticket stops qualifying. It never runs anything, and pause and quota do
 *   not stop it — queueing is not claiming.
 * - the WORKER (src/conductor/worker.ts) takes the queue's head — an
 *   operator's request from the board first, then labelled tickets, each
 *   oldest first — and runs it to its end: the hand-off at the open MR, or a
 *   block. Then the next. One ticket at a time, because the worker awaits it.
 *
 *   npm start                     both paths, until a signal
 *   npm start -- --once           one watcher tick, then one worker take, awaited
 *   npm start -- --ticket <iid>   run exactly that ticket, then exit (no queue)
 *
 * One conductor per checkout: state/conductor.pid holds its pid, and a second
 * start refuses while that pid is alive.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DRY_RUN, PID_FILE, ROOT, RUNS, TICK_MS, WORK_REPO,
  appPort, auditAuth, pathSources, pickupLabel, projectConfig, repoIdentity, seedFrom, sessionModel, superpowersPath,
} from './lib/config.js';
import { resolveToken, setupHint } from './lib/token.js';
import { checkIdentity, describeIdentity, recheckIdentity } from './lib/identity.js';
import { checkoutFindings, identityFindings, relaxRepoChecks, repoCheckOverrideNotice } from './lib/repocheck.js';
import { ensureClaudeDir } from './lib/claudedir.js';
import { pidAlive } from './lib/journal.js';
import { netState, nextProbeDelayMs, probe } from './lib/reachability.js';
import { quotaParked } from './lib/quota.js';
import { log } from './lib/log.js';
import { queued } from './lib/queue.js';
import { pauseReason } from './lib/pause.js';
import { checkDiskAlert } from './lib/diskalert.js';
import { describe } from './ticket/scan.js';
import { runTicket } from './ticket/run.js';
import { watchOnce } from './conductor/watcher.js';
import { workerLoop } from './conductor/worker.js';

/** `--ticket <iid>`: run exactly that ticket and exit. Null when absent or malformed (main refuses a malformed one). */
const ticketGiven = process.argv.includes('--ticket');
const ticketArg = (() => {
  const i = process.argv.indexOf('--ticket');
  if (i === -1) return null;
  const n = Number(process.argv[i + 1]);
  return Number.isInteger(n) && n > 0 ? n : null;
})();

/**
 * One watcher tick and one worker take, then exit. `--ticket` is always one
 * pass: running again would re-claim a ticket its own run just finished.
 */
const once = process.argv.includes('--once') || ticketArg !== null;

/**
 * One controller for the whole process. The first signal aborts it: the
 * session ends `aborted`, which is resumable, and the next boot picks the
 * ticket up from its journal.
 */
const aborter = new AbortController();
let stopping = false;

/** A nap something else can cut short: a signal, or the watcher waking the worker. */
function napper(): { nap(ms: number): Promise<void>; wake(): void } {
  let waker: (() => void) | null = null;
  return {
    nap: (ms) => new Promise((resolve) => {
      const timer = setTimeout(() => { waker = null; resolve(); }, ms);
      waker = () => { clearTimeout(timer); waker = null; resolve(); };
    }),
    wake: () => { if (waker) waker(); },
  };
}
const watcherNap = napper();
const workerNap = napper();

/** TICK_MS ordinarily; backed off along the breaker's ladder while GitLab is unreachable. */
function tickDelayMs(): number {
  return netState() === 'ok' ? TICK_MS : Math.max(TICK_MS, nextProbeDelayMs());
}

function refuse(reason: string): never {
  log.error(reason);
  process.exit(1);
}

function readPid(): number | null {
  try { return Number(readFileSync(PID_FILE, 'utf8').trim()) || null; } catch { return null; }
}

/** Only our own pid file: a refused second conductor must not delete the first one's. */
function removePid(): void {
  try { if (readPid() === process.pid) rmSync(PID_FILE, { force: true }); } catch { /* best effort on the way out */ }
}

/**
 * Refuse to start on a misconfiguration that would otherwise surface as a
 * confusing failure hours into a ticket. Each refusal exits 1 and says why;
 * nothing here writes state or calls GitLab.
 */
function bootChecks(): void {
  const token = resolveToken();
  if (!token.token) refuse(`no GitLab token for this desk.\n${setupHint()}`);

  const auth = auditAuth();
  for (const n of auth.notes) log.warn(`auth       ${n}`);
  if (!auth.clean) {
    for (const p of auth.problems) log.error(`auth       ${p}`);
    refuse('a metered credential is set in this shell — unset it and re-run; sessions run on the subscription only');
  }

  const sp = superpowersPath();
  if (!sp) refuse('superpowers is not installed — `claude plugin install superpowers`, or set ONESHOT_SUPERPOWERS_PATH');
  if (!existsSync(join(sp, 'skills', 'brainstorming', 'SKILL.md'))) {
    refuse(`superpowers dir ${sp} has no skills/brainstorming/SKILL.md — fix ONESHOT_SUPERPOWERS_PATH or \`claude plugin install superpowers\``);
  }

  const held = readPid();
  if (held && held !== process.pid && pidAlive(held)) refuse(`another conductor is running (pid ${held}) — stop it first`);

  // Which project, and whether this machine's clone is a clone of it: a
  // WORK_REPO left over from another project would cut every worktree from
  // the wrong code (src/lib/repocheck.ts). ONESHOT_SKIP_REPO_CHECK relaxes
  // the origin judgement to a warning, and says so.
  const override = repoCheckOverrideNotice();
  if (override) log.warn(override);
  const say = (findings: ReturnType<typeof identityFindings>): void => {
    for (const f of relaxRepoChecks(findings)) {
      if (f.level === 'fail') refuse(`${f.label}: ${f.detail}`);
      if (f.level === 'warn') log.warn(`${f.label}: ${f.detail}`);
    }
  };
  say(identityFindings());
  if (!WORK_REPO || !existsSync(WORK_REPO)) {
    refuse(`WORK_REPO does not exist: ${WORK_REPO || '(no path)'} — clone the project there, or set WORK_REPO in .env`);
  }
  say(checkoutFindings({ workRepo: WORK_REPO, seed: seedFrom(), sources: pathSources() }));
}

async function banner(): Promise<void> {
  const cfg = projectConfig();
  log.banner('Oneshot Solo');
  log.info(`project    ${repoIdentity().repo?.project ?? '?'}  (work repo ${WORK_REPO})`);
  const pickup = pickupLabel();
  log.info(`labels     "${cfg.labels.entry}"${pickup ? ` + "${pickup}"` : ''} in  ->  "${cfg.labels.exit}" merged / "${cfg.labels.inReview}" / "${cfg.labels.blocked}"`);
  log.info(`base       ${cfg.branches.base}   hands off at the open MR   model ${sessionModel()}   port ${appPort()}`);
  log.info(`superpowers ${superpowersPath()}`);
  // The assignee rule reads this desk's username from the same token every
  // GitLab write is made with; resolved here, and by the tick while GitLab
  // has not answered (recheckIdentity).
  const idc = await checkIdentity();
  log.info(describeIdentity(idc));
  if (idc.warning) log.warn(idc.warning);
  if (DRY_RUN) log.warn('DRY_RUN is on — GitLab writes are refused');
  if (process.env.ONESHOT_MERGE !== undefined) log.warn('ONESHOT_MERGE is set and ignored: Solo never merges — the run stops at the open MR');
}

/** The watcher's tick: the machine's health, then the board into the queue. */
async function watcherTick(): Promise<void> {
  await checkDiskAlert();
  const net = await probe();
  const idc = await recheckIdentity(net.state === 'ok');
  if (idc?.username) log.info(describeIdentity(idc));
  const t = await watchOnce();
  const waiting = queued();
  log.info(`tick  ${describe(t.result)}  queue ${waiting.length}${waiting.length ? ` (next #${waiting[0]!.iid})` : ''}`);
  for (const s of t.result.skipped) log.info(`skip       #${s.iid}  ${s.why}`);
  if (t.enqueued.length) workerNap.wake();
}

async function watcherLoop(): Promise<void> {
  while (!stopping) {
    try {
      await watcherTick();
    } catch (err) {
      log.error('watcher tick failed (watcher continues)', { error: (err as Error).message });
    }
    if (once) return;
    await watcherNap.nap(tickDelayMs());
  }
}

/** `--ticket <iid>`: the one path that runs a named ticket and nothing else. */
async function single(iid: number): Promise<void> {
  const paused = pauseReason();
  if (paused) {
    log.warn(`paused (state/PAUSE): ${paused} — not claiming`);
    return;
  }
  const park = quotaParked();
  if (park) {
    const whose = park.owner === 'self' ? 'this desk' : `peer ${park.owner}`;
    log.warn(`parked after a subscription usage limit (${whose}) until ${new Date(park.until).toLocaleTimeString()} — not claiming`);
    return;
  }
  log.phase(`targeting #${iid}`);
  // Naming the ticket is the operator's say-so: it bypasses the blocked cooldown.
  log.info(`#${iid} ended ${(await runTicket(iid, { signal: aborter.signal, force: true })).status}`);
}

async function main(): Promise<void> {
  if (ticketGiven && ticketArg === null) refuse('--ticket needs a positive ticket iid, e.g. --ticket 8420');

  if (!existsSync(join(ROOT, '.env'))) {
    if (!process.stdin.isTTY) refuse('no .env — run `npm run setup` in a terminal first');
    log.banner('No .env found — starting first-run setup.');
    execFileSync(process.execPath, [join(ROOT, 'node_modules/tsx/dist/cli.mjs'), join(ROOT, 'scripts/setup.ts')], { stdio: 'inherit' });
    log.info('Setup complete — re-run: npm start');
    process.exit(0);
  }

  bootChecks();

  // The conductor root gets the same composed .claude a worktree does.
  ensureClaudeDir(ROOT);
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(PID_FILE, `${process.pid}\n`);
  process.on('exit', removePid);

  await banner();
  log.banner(ticketArg !== null ? `Single run: ticket #${ticketArg}.`
    : once ? 'One watcher tick and one worker take, then exit.' : `Watching every ${TICK_MS / 1000}s; the worker runs one ticket at a time. Ctrl-C to stop.`);

  // First signal: stop claiming, withdraw the session (it ends `aborted`,
  // resumable, and the worker puts its ticket back at the head of the queue),
  // and wait for both paths to wind up. Second signal: the operator has
  // decided the wait is not worth it.
  const shutdown = (sig: string): void => {
    if (stopping) {
      log.error(`${sig} again — hard exit; a run in flight is abandoned mid-run`);
      process.exit(1);
    }
    stopping = true;
    log.warn(`${sig} — no longer claiming; letting the run in flight, if any, wind up`);
    aborter.abort();
    watcherNap.wake();
    workerNap.wake();
    const progress = setInterval(() => log.info('still winding up'), 15_000);
    progress.unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  if (ticketArg !== null) {
    try {
      await single(ticketArg);
    } catch (err) {
      log.error('run failed', { error: (err as Error).message });
    }
  } else {
    // --once: one tick queues the board first, so the one take sees it.
    const watcher = watcherLoop();
    if (once) await watcher;
    const worker = workerLoop({ stopping: () => stopping, nap: (ms) => workerNap.nap(ms), signal: aborter.signal, once });
    await Promise.all([watcher, worker]);
  }
  process.exit(0);
}

// A session the conductor aborts can still throw from the SDK's transport
// AFTER runSession has returned — an async write against a dead process
// rejecting with AbortError. The conductor never dies for a session's corpse:
// log it and keep conducting. A genuinely fatal error still surfaces, loudly,
// in the log it would have crashed into anyway.
process.on('unhandledRejection', (reason) => {
  log.error('unhandled rejection (conductor continues)', {
    error: reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason),
  });
});
process.on('uncaughtException', (err) => {
  log.error('uncaught exception (conductor continues)', { error: `${err.name}: ${err.message}` });
});

main().catch((err) => {
  log.error('fatal', { error: (err as Error).message });
  process.exit(1);
});
