/**
 * Assembles the run's TicketResult from the files the agents wrote.
 *
 * The orchestrator only says whether it finished; the cases live in cases.json
 * and the merge request's facts in <iid>-result.json. Both are written by
 * model-driven agents, so every reader here tolerates a missing, half-written
 * or wrong-shaped file — and what it falls back to keeps the merge gate shut.
 *
 * The verdicts are what the merge gate acts on, so nothing about them is read
 * generously: a verdict the reader cannot place is reported, never quietly
 * taken for "not run", and no case that carries one is left out.
 *
 * What review left open reaches the result file as text two models copied, so
 * a finished run is also held to the ledger the conductor wrote itself: who
 * was dispatched, what each reviewer last reported, and whether the last
 * commit was verified.
 */
import { existsSync, readFileSync } from 'node:fs';
import { artifactFiles, projectConfig, type AgentsConfig } from '../lib/config.js';
import { CLEAN_VERDICT, FINDING_LINE, readLedger, type LedgerEntry } from './handoffs.js';
import { BLOCKED_WITHOUT_REASON, type OrchestratorResult, type TicketCase, type TicketResult } from './types.js';

export interface ResultFile { mrIid?: number; mrUrl?: string; summary: string; assumptions: string[]; regressions: string[]; openFindings: string[]; evalNotes: string[] }

export const NO_RESULT_FILE = 'solo-mr wrote no result file — assumptions, regressions and open findings are unknown';

export const UNKNOWN_OPEN_FINDINGS = "the result file's openFindings is missing or not a list of strings — whether review findings were left open is unknown";
export const UNKNOWN_REGRESSIONS = "the result file's regressions is not a list of strings — the regressions it names are unknown";

export const CASES_NOT_A_LIST = 'cases.json is not a list of cases — the verdicts cannot be read';
export const malformedCases = (n: number): string => `${n} case(s) in cases.json are malformed (no id or no title)`;
export const unreadableVerdicts = (ids: string[]): string =>
  `${ids.length} case(s) carry a verdict that is not pass, fail, blocked or skipped: ${ids.join(', ')}`;

export const NO_HANDOFF_ON_RECORD = "the ledger records no handoff — the run's review and verification cannot be confirmed";
export const NO_REVIEW_ON_RECORD = 'no review is on record in the ledger — the change was not reviewed';

const NO_VERDICT_NOTE = 'no verdict recorded';
const UNTITLED = '(untitled)';
const VERDICTS = new Set(['pass', 'fail', 'blocked', 'skipped']);

const readJson = (file: string): unknown => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
};

const isStringList = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === 'string');

const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];

/** Keeps a wrong-typed field out rather than failing the file; only a missing summary makes it unusable. */
export function parseResultFile(raw: unknown): ResultFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.summary !== 'string') return null;
  return {
    ...(Number.isInteger(o.mrIid) ? { mrIid: o.mrIid as number } : {}),
    ...(typeof o.mrUrl === 'string' ? { mrUrl: o.mrUrl } : {}),
    summary: o.summary,
    assumptions: strings(o.assumptions),
    regressions: strings(o.regressions),
    openFindings: strings(o.openFindings),
    evalNotes: strings(o.evalNotes),
  };
}

const caseId = (v: unknown): string | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() ? v : undefined;
};

/**
 * The cases of a cases file, and what about the file could not be read as
 * written. A verdict counts in any letter case and with space around it; one
 * that is still none of the four words leaves its case `skipped` and is named
 * in a problem, because "FAILED" read as "not run" would let a failing change
 * through. Every entry that is an object is kept — its position stands in for
 * a missing id — so a case with a verdict can never fall out of the count. A
 * file that is not there has no cases and no problem: nothing was written yet.
 */
export function readCaseFile(file: string): { cases: TicketCase[]; problems: string[] } {
  if (!existsSync(file)) return { cases: [], problems: [] };
  const raw = readJson(file);
  if (!Array.isArray(raw)) return { cases: [], problems: [CASES_NOT_A_LIST] };
  const cases: TicketCase[] = [];
  const unreadable: string[] = [];
  let malformed = 0;
  raw.forEach((entry: unknown, at) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { malformed += 1; return; }
    const c = entry as Record<string, unknown>;
    const named = caseId(c.id);
    const titled = typeof c.title === 'string' && c.title.trim() ? c.title : undefined;
    if (named === undefined || titled === undefined) malformed += 1;
    const id = named ?? String(at + 1);
    const said = typeof c.verdict === 'string' ? c.verdict.trim().toLowerCase() : c.verdict;
    const absent = said === undefined || said === null || said === '';
    const known = typeof said === 'string' && VERDICTS.has(said);
    if (!absent && !known) unreadable.push(id);
    const note = typeof c.note === 'string' ? c.note : undefined;
    const fallback = absent ? NO_VERDICT_NOTE : `verdict ${JSON.stringify(c.verdict)} is not pass, fail, blocked or skipped`;
    cases.push({
      id,
      title: titled ?? UNTITLED,
      verdict: known ? said as TicketCase['verdict'] : 'skipped',
      ...(known ? (note !== undefined ? { note } : {}) : { note: note ?? fallback }),
    });
  });
  return {
    cases,
    problems: [...(malformed > 0 ? [malformedCases(malformed)] : []), ...(unreadable.length > 0 ? [unreadableVerdicts(unreadable)] : [])],
  };
}

/** The cases alone, for a reader with no use for what the file got wrong. */
export function readCases(file: string): TicketCase[] {
  return readCaseFile(file).cases;
}

const VERIFY_AGENT = 'solo-verify';
const MR_AGENT = 'solo-mr';
const COMPLETED = 'completed';
const COMMIT_FACT = /^git: ([0-9a-f]{7,} .*)$/;
const REVIEWERS_FACT = /^reviewers:(.*)$/;
const BLOCKER_LINE = /^\[BLOCKER\]/i;
const COVER_LENGTH = 60;

const completed = (e: LedgerEntry): boolean => e.status === COMPLETED;
const trimmedLines = (text: string): string[] => text.split('\n').map((line) => line.trim());

/** A line without the list and emphasis marks a model may put in front of a tag (`- `, `1. `, `**`, `> `). */
const unmarked = (line: string): string => line.replace(/^(?:[\s>*_#-]|\d+[.)])+/, '');

/** The `<sha> <subject>` of each commit the conductor recorded after a handoff, in order. */
const commitsOf = (e: LedgerEntry): string[] =>
  trimmedLines(e.facts).map((line) => COMMIT_FACT.exec(line)?.[1]).filter((c): c is string => c !== undefined);

/**
 * A finding as two copies of it are compared: lower-cased, whitespace
 * collapsed and without a leading `Left open:`, and — as `key` — its first
 * characters after the severity tag. The key is all that has to survive two
 * models copying the line.
 */
function comparable(finding: string): { whole: string; key: string } {
  const whole = finding.toLowerCase().replace(/\s+/g, ' ').trim().replace(/^left open:\s*/, '');
  return { whole, key: unmarked(whole).replace(/^\[(?:blocker|suggestion|nitpick)\][\s*_]*/, '').slice(0, COVER_LENGTH) };
}

const covers = (a: { whole: string; key: string }, b: { whole: string; key: string }): boolean =>
  (a.key !== '' && b.whole.includes(a.key)) || (b.key !== '' && a.whole.includes(b.key));

/**
 * Every `[BLOCKER]` in each reviewer's last completed report that the result
 * file's `openFindings` does not cover — the one ledger check a `solo-mr`
 * repair can answer, so the MR stage's eval grades it on its own.
 */
export function blockersNotListed(entries: LedgerEntry[], openFindings: string[], agents: AgentsConfig): string[] {
  const problems: string[] = [];
  const open = openFindings.map(comparable);
  for (const agent of [...new Set(agents.review.map((r) => r.agent))]) {
    const mine = entries.filter((e) => e.agent === agent);
    if (mine.length === 0) continue;
    for (const line of trimmedLines(mine.findLast(completed)?.report ?? '').filter((l) => BLOCKER_LINE.test(unmarked(l)))) {
      const finding = comparable(line);
      if (!open.some((o) => covers(finding, o))) problems.push(`${agent}'s last review holds a [BLOCKER] the result file does not list as open: ${line}`);
    }
  }
  return problems;
}

/**
 * What the ledger says a finished run still owes, against what the result
 * file lists as left open. Nothing here trusts the orchestrator's account of
 * the review: each check reads entries the conductor appended itself.
 *
 * A change that was committed must have been reviewed by every reviewer the
 * conductor named for the first round; a reviewer whose last report is not
 * findings or its clean line, or holds a `[BLOCKER]`, must show up in
 * `openFindings`; the last commit must be followed by a verify handoff that
 * came back; and the merge request must be the last thing the run did. A
 * ledger with no handoff can confirm none of it, so that is the one problem
 * reported.
 */
export function ledgerProblems(entries: LedgerEntry[], openFindings: string[], agents: AgentsConfig): string[] {
  if (entries.length === 0) return [NO_HANDOFF_ON_RECORD];
  const problems: string[] = [];
  const reviewers = [...new Set(agents.review.map((r) => r.agent))];
  const isReview = (e: LedgerEntry): boolean => reviewers.includes(e.agent);
  const lastCommitAt = entries.findLastIndex((e) => commitsOf(e).length > 0);

  if (lastCommitAt !== -1 && !entries.some((e) => isReview(e) && completed(e))) problems.push(NO_REVIEW_ON_RECORD);

  const firstReviewAt = entries.findIndex(isReview);
  const beforeReview = firstReviewAt === -1 ? entries : entries.slice(0, firstReviewAt);
  const named = beforeReview.flatMap((e) => trimmedLines(e.facts)).map((line) => REVIEWERS_FACT.exec(line)?.[1]).filter((l) => l !== undefined).at(-1);
  for (const agent of (named ?? '').split(',').map((a) => a.trim()).filter(Boolean)) {
    if (!entries.some((e) => e.agent === agent && completed(e))) problems.push(`${agent} was named for review and never ran`);
  }

  for (const agent of reviewers) {
    const last = entries.filter((e) => e.agent === agent).at(-1);
    if (!last) continue;
    const reported = trimmedLines(last.report).map(unmarked).some((line) => FINDING_LINE.test(line) || CLEAN_VERDICT.test(line));
    if ((!completed(last) || !reported) && !openFindings.some((f) => f.toLowerCase().includes(agent.toLowerCase()))) {
      problems.push(`${agent}'s last review did not complete and the result file does not say so`);
    }
  }
  problems.push(...blockersNotListed(entries, openFindings, agents));

  if (lastCommitAt !== -1 && !entries.slice(lastCommitAt + 1).some((e) => e.agent === VERIFY_AGENT && completed(e))) {
    problems.push(`the last commit (${commitsOf(entries[lastCommitAt]!).at(-1)}) was not followed by a verify handoff`);
  }

  const last = entries.at(-1)!;
  if (last.agent !== MR_AGENT) problems.push(`the last handoff on record is ${last.agent}, not ${MR_AGENT} — the merge request may not describe the final state`);
  return problems;
}

/**
 * A blocked run needs no result file and reports no problem. A finished run
 * reports everything it could not read as written — the cases file, the result
 * file, a list inside it — and everything its ledger does not bear out; each
 * problem holds the merge.
 */
export function assembleResult(
  artifactsDir: string, iid: number, orch: OrchestratorResult, agents: AgentsConfig = projectConfig().agents,
): { result: TicketResult; problems: string[] } {
  const files = artifactFiles(artifactsDir, iid);
  const read = readCaseFile(files.cases);
  const { cases } = read;
  if (orch.outcome === 'blocked') {
    const reason = orch.reason?.trim() || BLOCKED_WITHOUT_REASON;
    return { result: { summary: reason, blocked: reason, cases }, problems: [] };
  }
  const rawFile = readJson(files.result);
  const file = parseResultFile(rawFile);
  const onRecord = ledgerProblems(readLedger(files.ledger), file?.openFindings ?? [], agents);
  if (!file) {
    return { result: { summary: 'The run finished, but solo-mr left no result file.', cases }, problems: [...read.problems, NO_RESULT_FILE, ...onRecord] };
  }
  const raw = rawFile as Record<string, unknown>;
  const problems = [
    ...read.problems,
    ...(isStringList(raw.openFindings) ? [] : [UNKNOWN_OPEN_FINDINGS]),
    ...(raw.regressions === undefined || isStringList(raw.regressions) ? [] : [UNKNOWN_REGRESSIONS]),
    ...onRecord,
  ];
  const { summary, mrIid, mrUrl, assumptions, regressions, openFindings, evalNotes } = file;
  return {
    result: { summary, ...(mrIid !== undefined ? { mrIid } : {}), ...(mrUrl !== undefined ? { mrUrl } : {}), cases, assumptions, regressions, openFindings, evalNotes },
    problems,
  };
}
