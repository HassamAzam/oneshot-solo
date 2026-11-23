/**
 * The per-run evals record: one round per graded handoff, in
 * state/runs/<iid>/evals.json — beside run.json, outside every directory the
 * session can write. This module knows the JSON and nothing about grading;
 * the graders live in src/ticket/evals.ts and the dashboard reads through here.
 *
 * A round is a stage's grade at one dispatch. attempt 0 is the stage's first
 * grade; attempt 1 is the grade of its repair, and carries `repaired` or
 * `unresolved`. A record that cannot be read is reported as such, never
 * thrown over: the dashboard shows the rest of the page.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const EVALS_FILE = 'evals.json';

export type EvalStage = 'reproduce' | 'design' | 'plan' | 'implement' | 'cases' | 'review' | 'verify' | 'mr';

export interface EvalIssue { kind: string; detail: string }

export interface EvalRound {
  n: number;
  agent: string;
  stage: EvalStage;
  attempt: 0 | 1;
  at: string;
  pass: boolean;
  issues: EvalIssue[];
  repaired: boolean;
  unresolved: boolean;
  /** The dispatch's tool_use id — the stable key the dashboard joins on; absent on records written before it existed. */
  toolUseId?: string;
  /** Set on rounds carried from an earlier run of the ticket. */
  earlier?: true;
  /** Why a check was skipped, e.g. 'criteria: none' | 'criteria: unreadable'. */
  skipped?: string[];
}

export interface EvalRecord { iid: number; rounds: EvalRound[] }

export function evalsPath(runDir: string): string {
  return join(runDir, EVALS_FILE);
}

export function readEvals(runDir: string): EvalRecord | 'unreadable' | null {
  const file = evalsPath(runDir);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<EvalRecord>;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.rounds)) return 'unreadable';
    return { iid: Number(parsed.iid) || 0, rounds: parsed.rounds as EvalRound[] };
  } catch {
    return 'unreadable';
  }
}

/** Appends one round, creating the file; the write is atomic (tmp then rename). An unreadable record is started over. */
export function appendRound(runDir: string, iid: number, round: EvalRound): void {
  const existing = readEvals(runDir);
  const rounds = existing && existing !== 'unreadable' ? existing.rounds : [];
  const file = evalsPath(runDir);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ iid, rounds: [...rounds, round] }, null, 2));
  renameSync(tmp, file);
}

export interface EvalsSummary { graded: number; passed: number; repaired: number; unresolved: number }

/**
 * One item per stage dispatch: an attempt-1 round pairs with the nearest
 * preceding attempt-0 round of the same agent and stage, so a failed grade
 * and its repair count once. A failed round with no repair yet is graded only.
 */
export function summarise(rounds: EvalRound[]): EvalsSummary {
  const out: EvalsSummary = { graded: 0, passed: 0, repaired: 0, unresolved: 0 };
  for (const r of rounds) {
    if (r.attempt === 0) {
      out.graded += 1;
      if (r.pass) out.passed += 1;
      continue;
    }
    const paired = [...rounds].reverse().some((p) => p.attempt === 0 && !p.pass && p.n < r.n && p.agent === r.agent && p.stage === r.stage);
    if (!paired) out.graded += 1;
    if (r.pass) out.repaired += 1; else out.unresolved += 1;
  }
  return out;
}

/** The Sessions cell for the rounds of one ledger entry. */
export function verdictOf(roundsForN: EvalRound[]): 'pass' | 'repaired' | 'unresolved' | 'failed' | null {
  const r = roundsForN[roundsForN.length - 1];
  if (!r) return null;
  if (r.attempt === 1) return r.pass ? 'repaired' : 'unresolved';
  return r.pass ? 'pass' : 'failed';
}
