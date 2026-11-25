/**
 * How a run ends on GitLab and in its journal (spec 2026-11-24 §5.5).
 *
 * A finished run ends at the open MR, handed to the team: the entry label (and
 * the pickup label) comes off, `In Review` goes on, and a note says the MR is
 * ready for review and that merging is the team's call. Solo never merges and
 * never edits the MR — Draft or not, it is left as the session opened it. The
 * readiness check (merge.ts) says in the note what a reviewer should look at
 * first; it decides nothing. A run that blocked, died or could not finish goes
 * to `Needs Human` with a stop note, as before.
 *
 * Every GitLab write goes through `deps` so the label and note arithmetic is
 * testable without a GitLab. `preserveLabels` are never named: editIssueLabels
 * is the atomic add/remove PUT, so a label this code does not mention cannot
 * be dropped.
 *
 * The run's app (Django and its webpack) is stopped in every status — a
 * resumed run starts its own again. A handed-off run's worktree is freed too:
 * its branch is on GitLab under the MR and no later run reuses it. A blocked
 * run keeps its worktree for whoever looks at the block; the next fresh claim
 * reaps it.
 *
 * The journal's terminal `status` is written LAST, after the label swap and
 * the note. A terminal journal makes a later finish() a no-op, so writing it
 * first would let a throw part-way leave the ticket on the entry label with no
 * note and run.ts's catch-all unable to put it in front of a human. What the
 * run found (the MR, why it blocked) is recorded first, so the dashboard and
 * the next claim see it even when a later call throws.
 */
import { notifyNeedsAction } from '../lib/actionalert.js';
import { addIssueNote, editIssueLabels, type GitlabResult, type MergeRequest } from '../lib/gitlab.js';
import { pickupLabel, projectConfig } from '../lib/config.js';
import { mdText } from '../lib/gitlabmd.js';
import { readJournal, updateJournal } from '../lib/journal.js';
import { reapWorktree, unpushedCommits } from '../lib/worktrees.js';
import { stopRunApp } from '../lib/appserver.js';
import { pauseWorker } from '../lib/pause.js';
import { log } from '../lib/log.js';
import { readiness } from './merge.js';
import type { Outcome } from './outcome.js';
import type { TicketResult } from './types.js';

export interface FinishDeps {
  editIssueLabels: typeof editIssueLabels;
  addIssueNote: typeof addIssueNote;
  stopRunApp: typeof stopRunApp;
  reapWorktree: typeof reapWorktree;
  unpushedCommits: typeof unpushedCommits;
  pauseWorker: typeof pauseWorker;
  sleep: (ms: number) => Promise<void>;
  /** The needs-action channel (src/lib/actionalert.ts): told after the note, never before the journal's facts. */
  notifyNeedsAction: typeof notifyNeedsAction;
}

const REAL: FinishDeps = {
  editIssueLabels, addIssueNote, stopRunApp, reapWorktree, unpushedCommits, pauseWorker, notifyNeedsAction,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Tries at the hand-off's label swap, and the wait between them. */
const SWAP_TRIES = 3;
const SWAP_RETRY_MS = 5_000;

function casesLine(r: TicketResult): string {
  const c = r.cases ?? [];
  const n = (v: string): number => c.filter((x) => x.verdict === v).length;
  return c.length ? `cases: ${n('pass')} pass, ${n('fail')} fail, ${n('blocked')} blocked, ${n('skipped')} skipped` : 'cases: none recorded';
}

const dur = (ms: number): string => {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

const bullets = (title: string, items: string[] | undefined): string =>
  items?.length ? `${title}\n${items.map((a) => `- ${mdText(a)}`).join('\n')}` : '';

/** The ticket note a handed-off run leaves: the MR, what the run did, what to look at first. */
export function handoffNote(o: { runId: string; mr: MergeRequest; result: TicketResult; findings: string[]; elapsedMs: number }): string {
  return [
    `Oneshot Solo is done with this ticket: !${o.mr.iid} is ready for review. Merging it is the team's call on GitLab.`,
    mdText(o.result.summary),
    casesLine(o.result),
    bullets('Look at this before merging:', o.findings),
    bullets('Assumptions:', o.result.assumptions),
    bullets('Regressions (not caused by this change):', o.result.regressions),
    bullets('Eval notes:', o.result.evalNotes),
    `Run \`${o.runId}\`, ${dur(o.elapsedMs)} — complete.`,
    `<!-- oneshot:note:${o.runId} -->`,
  ].filter((s) => s !== '').join('\n\n');
}

/** A failed label or note write does not change how the run ended; it is said, not thrown. */
function warnIfFailed(what: string, res: GitlabResult<unknown>): void {
  if (!res.ok) log.warn(`${what} failed — fix it on GitLab by hand`, { kind: res.kind, status: res.status, error: res.error?.slice(0, 120) });
}

/** Journal statuses a run ends in; finish() has already spoken for a run in one of them. */
const TERMINAL = new Set(['done', 'blocked', 'aborted']);

export async function finish(iid: number, runId: string, outcome: Outcome, deps: FinishDeps = REAL): Promise<void> {
  const L = projectConfig().labels;
  const j = readJournal(iid);
  // Re-entered after the run already ended: the first verdict stands, since
  // relabelling a finished ticket or posting a second note would be wrong on
  // GitLab and in the journal. A finish that threw part-way never stops here —
  // its status is written last — so run.ts's catch-all still puts that ticket
  // in front of a human.
  if (j && TERMINAL.has(j.status)) {
    log.warn(`#${iid} finish called again on a ${j.status} run — leaving GitLab and the journal as they are`, { outcome: outcome.kind });
    return;
  }
  const elapsed = j ? Date.now() - j.createdAt : 0;
  deps.stopRunApp(j?.worktree, j?.port);

  if (outcome.kind === 'aborted') {
    updateJournal(iid, { status: 'aborted', stoppedAt: Date.now() });
    log.warn(`■ #${iid} aborted — resumable with --ticket ${iid}`);
    if (outcome.pause) {
      deps.pauseWorker(outcome.pause);
      await deps.notifyNeedsAction({ iid, title: j?.title ?? '', url: j?.url ?? '', runId }, 'paused', outcome.pause);
    }
    return;
  }

  if (outcome.kind === 'infra' || outcome.kind === 'blocked') {
    updateJournal(iid, { blockedWhy: outcome.why, ...(outcome.kind === 'blocked' && outcome.apiError ? { stoppedBy: 'api-error' as const } : {}) });
    const detail = outcome.kind === 'infra'
      ? `Run \`${runId}\`, ${dur(elapsed)}: it ended without a verdict — the machinery failed, not the work. `
        + `Check the machine, then swap \`${L.blocked}\` for \`${L.entry}\` or run \`npm start -- --ticket ${iid}\`.`
      : `Run \`${runId}\`, ${dur(elapsed)}.`;
    warnIfFailed(`#${iid} label swap`, await deps.editIssueLabels(iid, { remove: [L.entry, L.inReview], add: [L.blocked] }));
    warnIfFailed(`#${iid} stop note`, await deps.addIssueNote(iid,
      `Oneshot stopped: **${mdText(outcome.why)}**\n\n${detail}\n\n<!-- oneshot:stop:${runId} -->`));
    updateJournal(iid, { status: 'blocked', stoppedAt: Date.now() });
    log.error(`■ #${iid} BLOCKED${outcome.kind === 'infra' ? ' (infra)' : ''} — ${outcome.why}`);
    await deps.notifyNeedsAction({ iid, title: j?.title ?? '', url: j?.url ?? '', runId }, 'blocked', outcome.why);
    return;
  }

  // done: the hand-off at the open MR.
  const { result, mr } = outcome;
  updateJournal(iid, { mrIid: mr.iid, mrUrl: mr.web_url });
  const findings = readiness(result, mr, outcome.problems);
  const pickup = pickupLabel();
  const swap = { remove: [L.entry, ...(pickup ? [pickup] : []), L.blocked], add: [L.inReview] };
  let swapped = false;
  for (let i = 1; i <= SWAP_TRIES && !swapped; i += 1) {
    if (i > 1) await deps.sleep(SWAP_RETRY_MS);
    const res = await deps.editIssueLabels(iid, swap);
    swapped = res.ok;
    if (!swapped) warnIfFailed(`#${iid} hand-off label swap (try ${i}/${SWAP_TRIES})`, res);
  }
  warnIfFailed(`#${iid} hand-off note`, await deps.addIssueNote(iid, handoffNote({ runId, mr, result, findings, elapsedMs: elapsed })));
  updateJournal(iid, {
    status: 'done', stoppedAt: Date.now(), handedOff: true, merged: false,
    handoffFindings: findings, handoffLabels: swapped ? 'ok' : 'failed',
  });
  log.ok(`■ #${iid} handed off — !${mr.iid} is open for review${findings.length ? ` (${findings.length} thing(s) to look at)` : ''}`);

  if (j?.worktree) {
    const ahead = deps.unpushedCommits(j.worktree);
    if (ahead === 0) deps.reapWorktree(j.worktree, runId);
    else log.warn(`#${iid} worktree kept: ${ahead < 0 ? 'git could not say whether its commits are on GitLab' : `${ahead} commit(s) not on GitLab`} — ${j.worktree}`);
  }

  const open = `!${mr.iid} is open for review${findings.length ? ` — ${findings.join('; ')}` : ''}`;
  await deps.notifyNeedsAction({ iid, title: j?.title ?? '', url: j?.url ?? '', runId }, 'handoff',
    swapped ? open : `the label swap failed — fix the labels on #${iid} by hand; ${open}`);
}
