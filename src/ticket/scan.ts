/**
 * The scan: which tickets carrying the entry label this desk may claim now.
 *
 * Lifted from oneshot's watcher (src/conductor/watcher.ts at 49899db) minus
 * everything a single desk does not need — cross-machine claim notes, the
 * automation mode's routing, the token-budget gate. "Is this claimed" is the
 * run journal: status claimed/running under a live pid (isClaimed).
 */
import { gitlabUsername, pickupAnyAssignee, pickupLabel, projectConfig } from '../lib/config.js';
import { foreignOwner, type Claim } from '../lib/claims.js';
import { issuesWithEntryLabel, type Issue } from '../lib/gitlab.js';
import { isClaimed, readJournal } from '../lib/journal.js';
import { isReachable, netState } from '../lib/reachability.js';
import { log } from '../lib/log.js';
import { CLAIM_COOLDOWN_MS, decideClaim } from './run.js';

/**
 * A ticket the scan passed over, and why. `hold` marks "cannot tell yet" — who
 * this desk is, or whose claim is on the ticket, is unknown this tick — so the
 * watcher keeps a queued entry for it rather than dropping it.
 */
export interface Skip { iid: number; why: string; hold?: true }

export interface WatchResult {
  candidates: Issue[];
  skipped: Skip[];
  held?: string;
}

/**
 * One scan. Returns what is claimable right now and why everything else was
 * passed over — the "why" matters, because a queue that silently drops work
 * looks identical to a queue with nothing to do.
 */
export async function scan(): Promise<WatchResult> {
  if (!isReachable()) return { candidates: [], skipped: [], held: `network ${netState()}` };

  const res = await issuesWithEntryLabel();
  if (!res.ok || !res.data) {
    // An auth failure is a config problem the operator must fix, not
    // something to retry against forever.
    if (res.kind === 'auth') log.error('GitLab refused the token — check its scope (needs api)', { status: res.status });
    return { candidates: [], skipped: [], held: `gitlab ${res.kind}` };
  }
  return withoutForeign(triage(res.data), foreignOwner);
}

/**
 * The scan's verdict on each ticket it read: claimable, skipped with a reason,
 * or dropped silently (a teammate's). Split from scan() so a test can hand it
 * tickets without the network in front. `me` is this desk's GitLab username,
 * resolved from its own token at boot, or by a later tick when GitLab was not
 * reachable at boot (recheckIdentity). `required` is the pickup label: a ticket
 * without it is not this desk's board at all and is dropped silently, because
 * one line per other desk's ticket every tick would bury this desk's own.
 * `anyAssignee` (ONESHOT_PICKUP_ANY_ASSIGNEE) waives the assignee check, and only
 * together with a pickup label: on a shared server the opt-in label is the consent
 * and the bot account is never the assignee. Without the label the waiver would
 * take every entry-labelled ticket on the project, so it does not apply.
 */
export function triage(issues: Issue[], me: string = gitlabUsername(), required: string | null = pickupLabel(), anyAssignee: boolean = pickupAnyAssignee()): WatchResult {
  const L = projectConfig().labels;
  const candidates: Issue[] = [];
  const skipped: Skip[] = [];
  const waiveAssignee = anyAssignee && required !== null;

  for (const issue of issues) {
    if (required && !issue.labels.includes(required)) continue;
    // A human has to act on each of these first; re-claiming would only
    // repeat a run that already ended.
    const stop = [L.exit, L.inReview, L.blocked].find((l) => issue.labels.includes(l));
    if (stop) {
      skipped.push({ iid: issue.iid, why: `carries ${stop}` });
      continue;
    }
    if (issue.assignees.length > 0 && !waiveAssignee) {
      // The account that claims the ticket is the account that will comment,
      // push and merge on it, so an assigned ticket must be assigned to it.
      if (!me) {
        skipped.push({ iid: issue.iid, why: 'assigned ticket, but GitLab has not yet answered who this desk is (will retry each tick)', hold: true });
        continue;
      }
      // A teammate's ticket is not this desk's board at all: dropped silently,
      // because one line per teammate's ticket every tick buries this desk's own.
      if (!issue.assignees.some((a) => a.username === me)) continue;
    }
    if (isClaimed(issue.iid)) {
      skipped.push({ iid: issue.iid, why: 'run already in flight' });
      continue;
    }
    const last = readJournal(issue.iid);
    // Handed off, but the label swap never went through: the entry label still
    // on it is a leftover, not a request. A fresh run would open a second MR.
    if (last?.status === 'done' && last.handedOff && last.handoffLabels === 'failed') {
      skipped.push({ iid: issue.iid, why: 'hand-off label swap failed — fix the labels on GitLab' });
      continue;
    }
    // A block re-labelled before the cooldown: the claim would only refuse it.
    if (last?.status === 'blocked' && decideClaim(last) === 'refuse') {
      const ago = Date.now() - (last.stoppedAt ?? 0);
      skipped.push({ iid: issue.iid, why: `blocked ${Math.round(ago / 60_000)} min ago — queued in ${Math.ceil((CLAIM_COOLDOWN_MS - ago) / 60_000)} min` });
      continue;
    }
    candidates.push(issue);
  }

  return { candidates: orderCandidates(candidates, (iid) => readJournal(iid)?.status ?? null), skipped };
}

type OwnerLookup = (iid: number, mine: string | null) => Promise<{ claim: Claim | null; unknown: boolean }>;

/**
 * Candidates minus the ones another conductor's live claim note is on: the
 * ticket's comments are the one state every conductor on the project shares.
 * A ticket whose notes could not be read is held, not taken — "cannot tell"
 * is not "nobody's". Each is a skip line, so the operator sees why a labelled
 * ticket is not being worked.
 */
export async function withoutForeign(r: WatchResult, lookup: OwnerLookup): Promise<WatchResult> {
  const candidates: Issue[] = [];
  const skipped = [...r.skipped];
  for (const issue of r.candidates) {
    const owner = await lookup(issue.iid, readJournal(issue.iid)?.runId ?? null);
    if (owner.unknown) skipped.push({ iid: issue.iid, why: 'claims unreadable — GitLab did not answer', hold: true });
    else if (owner.claim) skipped.push({ iid: issue.iid, why: `claimed by run ${owner.claim.runId} (another conductor)` });
    else candidates.push(issue);
  }
  return { ...r, candidates, skipped };
}

/**
 * Last-run statuses that mean the ticket waits on a PERSON, not on capacity:
 * a block that was re-labelled before anything changed is refused by
 * runTicket for the cooldown, and at the head of the list it would hold the
 * one dispatch slot every tick.
 */
const STALLED_STATUSES = new Set(['blocked']);

/**
 * A stable partition — ready first, stalled last, original order kept within
 * each half — so the dispatcher, which takes the head of this list, reaches
 * fresh and resumable work before a ticket that will only be refused again.
 */
export function orderCandidates(candidates: Issue[], statusOf: (iid: number) => string | null): Issue[] {
  const ready: Issue[] = [];
  const stalled: Issue[] = [];
  for (const issue of candidates) (STALLED_STATUSES.has(statusOf(issue.iid) ?? '') ? stalled : ready).push(issue);
  return [...ready, ...stalled];
}

/** Human-readable one-liner for the console on every tick. */
export function describe(r: WatchResult): string {
  if (r.held) return `holding — ${r.held}`;
  if (!r.candidates.length && !r.skipped.length) return 'no tickets carry the entry label';
  const parts = [`${r.candidates.length} claimable`];
  if (r.skipped.length) parts.push(`${r.skipped.length} skipped`);
  return parts.join(', ');
}
