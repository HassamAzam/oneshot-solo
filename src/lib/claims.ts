/**
 * Claim notes: the ticket's own comments as the arbiter of who owns it
 * across conductors.
 *
 * Solo's claim on this desk is the run journal under a live pid. Another
 * conductor on the same project — oneshot on the same server, a teammate's
 * desk — cannot see that journal. The one state every conductor shares is
 * GitLab, so the claim is posted there too, in the exact phrase oneshot's
 * own claims module matches, and read back before claiming.
 *
 * The rule is oneshot's: the OLDEST live claim owns the ticket. Note ids are
 * monotonic per project, so "oldest" is an integer compare. A claim is live
 * only while no later non-system note reports its run stopped and it is
 * younger than ONESHOT_CLAIM_STALE_HOURS (default 24) — the escape hatch for a
 * run that died without a stop note.
 */
import { envOr } from './config.js';
import { issueNotes, type IssueNote } from './gitlab.js';

/** The phrase every oneshot claim note carries; it is the compatibility contract. */
const CLAIM_RE = /claimed this ticket — run `(r-[a-z0-9-]+)`/;
/**
 * A note that ends a run: oneshot's stop and old close notes, and the hidden
 * marker on every note Solo's finish posts (stop, merged, opened). oneshot
 * reads only the first two, so a finished Solo run's claim stays live for
 * oneshot until the stale bound — harmless, since a finished Solo ticket no
 * longer carries the entry label.
 */
const STOP_RE = /Oneshot stopped|— complete|<!-- oneshot:(stop|merged|note):/;
const RUN_ID_RE = /r-[a-z0-9-]+/g;

export function claimMarker(runId: string): string {
  return `<!-- oneshot:claim:${runId} -->`;
}

export function claimNoteBody(runId: string, operator: string): string {
  return `Oneshot claimed this ticket — run \`${runId}\` (${operator}).\n\n${claimMarker(runId)}`;
}

export interface Claim {
  noteId: number;
  runId: string;
  author: string | null;
  createdAt: number;
}

/** How long a fresh claim waits for a simultaneous claimant's note to land before it counts. */
export function settleMs(): number {
  const n = Number(envOr('ONESHOT_CLAIM_SETTLE_MS', '15000'));
  return Number.isFinite(n) && n >= 0 ? n : 15_000;
}

/** Past this age a claim with no stop note is presumed abandoned. */
export function staleMs(): number {
  const h = Number(envOr('ONESHOT_CLAIM_STALE_HOURS', '24'));
  return (Number.isFinite(h) && h > 0 ? h : 24) * 3_600_000;
}

export function parseClaims(notes: IssueNote[]): Claim[] {
  const out: Claim[] = [];
  for (const n of notes) {
    if (n.system) continue;
    const m = CLAIM_RE.exec(n.body ?? '');
    if (!m) continue;
    out.push({ noteId: n.id, runId: m[1]!, author: n.author?.username ?? null, createdAt: n.created_at ? Date.parse(n.created_at) : 0 });
  }
  return out.sort((a, b) => a.noteId - b.noteId);
}

/**
 * Every run id a stop note reports finished, with the id of the latest such
 * note. A system note cannot end a claim: GitLab writes run ids into its own
 * notes (a cross-reference from the MR) and they only have to sit beside the
 * word "stopped" to kill a live claim.
 */
export function stoppedRuns(notes: IssueNote[]): Map<string, number> {
  const done = new Map<string, number>();
  for (const n of notes) {
    if (n.system) continue;
    if (!STOP_RE.test(n.body ?? '')) continue;
    for (const id of (n.body ?? '').match(RUN_ID_RE) ?? []) done.set(id, Math.max(done.get(id) ?? 0, n.id));
  }
  return done;
}

/** Live claims, oldest first. Empty means the ticket is nobody's. */
export function activeClaims(notes: IssueNote[], now = Date.now(), stale = staleMs()): Claim[] {
  const stopped = stoppedRuns(notes);
  return parseClaims(notes).filter((c) => {
    const s = stopped.get(c.runId);
    return (s === undefined || s < c.noteId) && now - c.createdAt < stale;
  });
}

/** The oldest live claim when it is not `mine` (this desk's journal run id), else null. */
export function foreignClaim(notes: IssueNote[], mine: string | null, now = Date.now(), stale = staleMs()): Claim | null {
  const earliest = activeClaims(notes, now, stale)[0] ?? null;
  return earliest && earliest.runId !== mine ? earliest : null;
}

/**
 * The foreign owner of a ticket, read from GitLab. `{ unknown: true }` when
 * the notes could not be read — which is NOT "nobody owns it": callers do not
 * claim on the strength of it.
 */
export async function foreignOwner(iid: number, mine: string | null): Promise<{ claim: Claim | null; unknown: boolean }> {
  const res = await issueNotes(iid);
  if (!res.ok || !res.data) return { claim: null, unknown: true };
  return { claim: foreignClaim(res.data, mine), unknown: false };
}
