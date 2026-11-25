/**
 * The readiness check at the hand-off (spec 2026-11-24 §5.5).
 *
 * Solo never merges: a run ends at the open MR, handed to the team, and
 * merging is their call on GitLab. What the old merge gate checked is still
 * worth saying to whoever reviews the MR, so the same conditions are evaluated
 * here — from data the conductor holds, never from the session's say-so — and
 * reported in the hand-off note under "Look at this before merging". They
 * decide nothing: the ticket goes to In Review either way.
 *
 * Draft is not a finding. Solo leaves its MR's Draft state as the session left
 * it; lifting it is the reviewer's call.
 */
import type { MergeRequest } from '../lib/gitlab.js';
import type { TicketResult } from './types.js';

/** The problem outcome.ts mrPostCheck reports for a Draft MR — the reviewer's to lift, so no finding. */
const DRAFT_PROBLEM = 'MR is still marked Draft';

/**
 * GitLab merge statuses a reviewer must know about before merging. Everything
 * else — waiting on approval, CI, a rebase click, Draft — is the normal state
 * of an MR waiting for review.
 */
const STATUS_FINDINGS = new Set(['conflict', 'broken_status', 'not_open', 'blocked_status']);

/** What the reviewer should look at before merging, in the order they should hear it. Empty when the MR is ready. */
export function readiness(result: TicketResult, mr: MergeRequest, problems: string[]): string[] {
  const out = problems.filter((p) => p !== DRAFT_PROBLEM);
  const cases = result.cases ?? [];
  // Failures first: a lone failing case is reported as the failure it is, not as a missing pass.
  const fails = cases.filter((c) => c.verdict === 'fail');
  if (fails.length) out.push(`${fails.length} case(s) failed: ${fails.map((c) => c.id).join(', ')}`);
  else if (!cases.some((c) => c.verdict === 'pass')) out.push('no case recorded a pass');
  const open = result.openFindings ?? [];
  if (open.length) out.push(`review finding(s) left open: ${open.slice(0, 3).join('; ')}`);
  const desc = (mr.description ?? '').toLowerCase();
  const unlisted = (result.regressions ?? []).filter((r) => !desc.includes(r.toLowerCase().slice(0, 40)));
  if (unlisted.length) out.push(`regression(s) not listed in the MR: ${unlisted.join('; ')}`);
  // Absent on GitLab < 15.6: then there is nothing to say.
  const status = mr.detailed_merge_status;
  if (status && STATUS_FINDINGS.has(status)) out.push(`GitLab says ${status}`);
  return out;
}
