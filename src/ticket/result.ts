/**
 * Assembles the run's TicketResult from the files the agents wrote.
 *
 * The orchestrator only says whether it finished; the cases live in cases.json
 * and the merge request's facts in <iid>-result.json. Both are written by
 * model-driven agents, so every reader here tolerates a missing, half-written
 * or wrong-shaped file — and what it falls back to keeps the merge gate shut.
 */
import { readFileSync } from 'node:fs';
import { artifactFiles } from '../lib/config.js';
import type { OrchestratorResult, TicketCase, TicketResult } from './types.js';

export interface ResultFile { mrIid?: number; mrUrl?: string; summary: string; assumptions: string[]; regressions: string[]; openFindings: string[] }

export const NO_RESULT_FILE = 'solo-mr wrote no result file — assumptions, regressions and open findings are unknown';

export const UNKNOWN_OPEN_FINDINGS = "the result file's openFindings is missing or not a list of strings — whether review findings were left open is unknown";
export const UNKNOWN_REGRESSIONS = "the result file's regressions is not a list of strings — the regressions it names are unknown";

const NO_REASON = 'blocked with no reason given';
const NO_VERDICT_NOTE = 'no verdict recorded';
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

/** A case whose verdict is missing or unknown counts as skipped, never as a pass. */
export function readCases(file: string): TicketCase[] {
  const raw = readJson(file);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object' && typeof (c as Record<string, unknown>).id === 'string' && typeof (c as Record<string, unknown>).title === 'string')
    .map((c) => {
      const note = typeof c.note === 'string' ? c.note : undefined;
      const known = VERDICTS.has(String(c.verdict));
      return {
        id: c.id as string,
        title: c.title as string,
        verdict: known ? c.verdict as TicketCase['verdict'] : 'skipped',
        ...(known ? (note !== undefined ? { note } : {}) : { note: note ?? NO_VERDICT_NOTE }),
      };
    });
}

/** A blocked run needs no result file; a finished run without a usable one, or with a list it cannot read, reports a problem, which holds the merge. */
export function assembleResult(artifactsDir: string, iid: number, orch: OrchestratorResult): { result: TicketResult; problems: string[] } {
  const files = artifactFiles(artifactsDir, iid);
  const cases = readCases(files.cases);
  if (orch.outcome === 'blocked') {
    const reason = orch.reason?.trim() || NO_REASON;
    return { result: { summary: reason, blocked: reason, cases }, problems: [] };
  }
  const rawFile = readJson(files.result);
  const file = parseResultFile(rawFile);
  if (!file) {
    return { result: { summary: 'The run finished, but solo-mr left no result file.', cases }, problems: [NO_RESULT_FILE] };
  }
  const raw = rawFile as Record<string, unknown>;
  const problems = [
    ...(isStringList(raw.openFindings) ? [] : [UNKNOWN_OPEN_FINDINGS]),
    ...(raw.regressions === undefined || isStringList(raw.regressions) ? [] : [UNKNOWN_REGRESSIONS]),
  ];
  const { summary, mrIid, mrUrl, assumptions, regressions, openFindings } = file;
  return {
    result: { summary, ...(mrIid !== undefined ? { mrIid } : {}), ...(mrUrl !== undefined ? { mrUrl } : {}), cases, assumptions, regressions, openFindings },
    problems,
  };
}
