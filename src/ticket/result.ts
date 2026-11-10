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
 */
import { existsSync, readFileSync } from 'node:fs';
import { artifactFiles } from '../lib/config.js';
import type { OrchestratorResult, TicketCase, TicketResult } from './types.js';

export interface ResultFile { mrIid?: number; mrUrl?: string; summary: string; assumptions: string[]; regressions: string[]; openFindings: string[] }

export const NO_RESULT_FILE = 'solo-mr wrote no result file — assumptions, regressions and open findings are unknown';

export const UNKNOWN_OPEN_FINDINGS = "the result file's openFindings is missing or not a list of strings — whether review findings were left open is unknown";
export const UNKNOWN_REGRESSIONS = "the result file's regressions is not a list of strings — the regressions it names are unknown";

export const CASES_NOT_A_LIST = 'cases.json is not a list of cases — the verdicts cannot be read';
export const malformedCases = (n: number): string => `${n} case(s) in cases.json are malformed (no id or no title)`;
export const unreadableVerdicts = (ids: string[]): string =>
  `${ids.length} case(s) carry a verdict that is not pass, fail, blocked or skipped: ${ids.join(', ')}`;

const NO_REASON = 'blocked with no reason given';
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

/**
 * A blocked run needs no result file and reports no problem. A finished run
 * reports everything it could not read as written — the cases file, the result
 * file, a list inside it — and each problem holds the merge.
 */
export function assembleResult(artifactsDir: string, iid: number, orch: OrchestratorResult): { result: TicketResult; problems: string[] } {
  const files = artifactFiles(artifactsDir, iid);
  const read = readCaseFile(files.cases);
  const { cases } = read;
  if (orch.outcome === 'blocked') {
    const reason = orch.reason?.trim() || NO_REASON;
    return { result: { summary: reason, blocked: reason, cases }, problems: [] };
  }
  const rawFile = readJson(files.result);
  const file = parseResultFile(rawFile);
  if (!file) {
    return { result: { summary: 'The run finished, but solo-mr left no result file.', cases }, problems: [...read.problems, NO_RESULT_FILE] };
  }
  const raw = rawFile as Record<string, unknown>;
  const problems = [
    ...read.problems,
    ...(isStringList(raw.openFindings) ? [] : [UNKNOWN_OPEN_FINDINGS]),
    ...(raw.regressions === undefined || isStringList(raw.regressions) ? [] : [UNKNOWN_REGRESSIONS]),
  ];
  const { summary, mrIid, mrUrl, assumptions, regressions, openFindings } = file;
  return {
    result: { summary, ...(mrIid !== undefined ? { mrIid } : {}), ...(mrUrl !== undefined ? { mrUrl } : {}), cases, assumptions, regressions, openFindings },
    problems,
  };
}
