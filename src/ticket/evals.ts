/**
 * One deterministic grader per stage, run by the conductor the moment a
 * handoff's report comes back (handoffs.ts `record`). No model, no network: a
 * grader reads the files the stage wrote, the git state, and the report lines
 * the agent was told to produce — the same constants the prompts are built from
 * (prompt.ts), so a finding is never two wordings disagreeing.
 *
 * The round goes to state/runs/<iid>/evals.json (src/lib/evalsrecord.ts) and,
 * when it fails, to the orchestrator as `eval: failed — …` lines after the
 * `git:` lines. Which failures retry and which block is the orchestrator's rule
 * (spec §5.3): the existing retry rules win where they overlap; a fix dispatch
 * is graded but never repaired; a step dispatch with no commit is the existing
 * failed handoff.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { artifactFiles, type AgentsConfig } from '../lib/config.js';
import type { EvalIssue, EvalRound, EvalStage } from '../lib/evalsrecord.js';
import { CLEAN_VERDICT, FINDING_LINE, type LedgerEntry } from './handoffs.js';
import {
  CRITERION_RE, DESIGN_HEADINGS, EVAL_FAILED_PREFIX, NO_CRITERIA, STEP_HEADING_RE, TESTS_LINE_RE,
} from './prompt.js';
import { blockersNotListed, parseResultFile, readCaseFile } from './result.js';
import { isImplementAgent, layerOf, matchesPattern } from './roster.js';

export interface GradeGit {
  /** The paths one commit touched. */
  filesIn(sha: string): string[];
  /** The paths the branch changes against its base. */
  diffNames(): string[];
}

export interface GradeContext {
  iid: number;
  artifactsDir: string;
  worktree: string;
  base: string;
  cfg: AgentsConfig;
  git: GradeGit;
  /** The ledger so far, for the MR grader; empty when unknown. */
  ledger: () => LedgerEntry[];
  /** The dispatch's tool_use id, the key the dashboard joins rounds to rows on. */
  toolUseId?: string;
  now?: () => number;
}

/** The git the graders read, by running git in the worktree; a failed call answers empty. */
export function gradeGit(worktree: string, base: string): GradeGit {
  const run = (...args: string[]): string[] => {
    try {
      return execFileSync('git', ['-C', worktree, ...args], { stdio: 'pipe' }).toString().split('\n').map((l) => l.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };
  return {
    filesIn: (sha) => run('show', '--name-only', '--format=', sha),
    diffNames: () => run('diff', '--name-only', `origin/${base}...HEAD`),
  };
}

const MAX_EVAL_LINES = 5;
const STAGE_BY_AGENT: Record<string, EvalStage> = {
  'solo-reproduce': 'reproduce', 'solo-design': 'design', 'solo-plan': 'plan', 'solo-cases': 'cases', 'solo-verify': 'verify', 'solo-mr': 'mr',
};
const STEP_BRIEF = /plan step (\d+)/i;
const EVAL_LINE = (stage: string): RegExp => new RegExp(`^eval: failed — ${stage}:`, 'm');
const UNGRADED_STATUSES = new Set(['failed', 'interrupted']);
const VERDICT_LINE = /^verdict:\s*(reproduced|not-reproduced|inconclusive|not-applicable)\b/im;
const EVIDENCE_LINE = /^evidence:\s*(.+)$/im;
const STEP_REPORT = /^step (\d+) \| ([^|]+) \| (.+)$/;
const MIGRATIONS_LINE = /^migrations:\s*(yes|no)\b/im;
const CASES_LINE = /^cases:\s*(\d+)/im;
const COUNTS_LINE = /^pass:\s*(\d+)\s+fail:\s*(\d+)\s+blocked:\s*(\d+)\s+skipped:\s*(\d+)/im;
const FAIL_CASE_LINE = /^(?:fail|pre-existing):\s*([^|]+?)\s*\|/gim;
const MR_LINE = /^mr:\s*!\d+/im;
const COULD_NOT = /^could not:/im;
const GIT_COMMIT = /^git: ([0-9a-f]{7,40}) (.+)$/;
const NO_NEW_COMMIT = 'git: no new commit';
const IMAGE_REF = /`([^`]+\.(?:png|jpe?g|gif|webm|mp4))`/gi;
const VERDICTS = new Set(['pass', 'fail', 'blocked', 'skipped']);

const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);
const read = (file: string): string | null => (existsSync(file) ? readFileSync(file, 'utf8') : null);
const headingPresent = (text: string, heading: string): boolean =>
  new RegExp(`^(?:#{1,6}\\s*${heading}\\s*$|\\*\\*${heading}\\*\\*)`, 'm').test(text);

export function stageOf(agent: string, _brief: string, cfg: AgentsConfig): EvalStage | null {
  if (STAGE_BY_AGENT[agent]) return STAGE_BY_AGENT[agent]!;
  if (isImplementAgent(agent, cfg)) return 'implement';
  if (cfg.review.some((r) => r.agent === agent)) return 'review';
  return null;
}

export function isStepDispatch(brief: string): number | null {
  const m = STEP_BRIEF.exec(brief);
  return m ? Number(m[1]) : null;
}

/** A repair is a dispatch whose brief carries an eval line about THIS stage; one about another stage is pasted context. */
export function isRepair(brief: string, stage: EvalStage): boolean {
  return EVAL_LINE(stage).test(brief);
}

/** A file an agent named, resolved against the artifacts dir; null when it points outside it. */
function artifactPath(artifactsDir: string, file: string): string | null {
  const full = isAbsolute(file) ? file : join(artifactsDir, file);
  const rel = relative(resolve(artifactsDir), resolve(full));
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? null : full;
}

/** The lines of a markdown section, from its heading to the next heading. */
function sectionLines(all: string[], heading: string): { start: number; lines: Array<{ text: string; line: number }> } | null {
  const start = all.findIndex((l) => new RegExp(`^(?:#{1,6}\\s*${heading}\\s*$|\\*\\*${heading}\\*\\*)`).test(l.trim()));
  if (start === -1) return null;
  const lines: Array<{ text: string; line: number }> = [];
  for (let i = start + 1; i < all.length; i += 1) {
    const l = all[i]!;
    if (/^#{1,6}\s/.test(l) || /^\*\*[^*]+\*\*\s*$/.test(l.trim())) break;
    lines.push({ text: l, line: i + 1 });
  }
  return { start, lines };
}

/**
 * The design's numbered acceptance criteria: the list items under its
 * **Acceptance criteria** heading, up to the next heading. Every item must
 * begin with its `AC-<n>` id; the single item `AC-0 — none stated` is 'none'.
 */
export function readCriteria(designFile: string): { ids: string[] } | 'none' | 'unreadable' | 'missing' {
  const text = read(designFile);
  if (text === null) return 'missing';
  const section = sectionLines(text.split('\n'), 'Acceptance criteria');
  if (!section) return 'missing';
  const items = section.lines.map((l) => l.text).filter((l) => /^(?:[-*]|\d+\.)\s+\S/.test(l));
  if (items.length === 0) return 'missing';
  const ids = items.map((l) => CRITERION_RE.exec(l)?.[1] ?? null);
  if (ids.some((id) => id === null)) return 'unreadable';
  if (ids.length === 1 && items[0]!.includes(NO_CRITERIA)) return 'none';
  return { ids: ids as string[] };
}

type Grader = (entry: LedgerEntry, ctx: GradeContext, skipped: string[]) => EvalIssue[];

const gradeReproduce: Grader = (entry, ctx) => {
  const f = artifactFiles(ctx.artifactsDir, ctx.iid);
  const issues: EvalIssue[] = [];
  if (!VERDICT_LINE.test(entry.report)) issues.push({ kind: 'verdict-missing', detail: 'no verdict: line in the report' });
  const repro = read(f.repro);
  if (repro === null || repro.trim() === '') issues.push({ kind: 'repro-file-missing', detail: `${basename(f.repro)} absent or empty` });
  const evidence = EVIDENCE_LINE.exec(entry.report)?.[1] ?? '';
  for (const file of evidence.split(/[,\s]+/).map((s) => s.replace(/^`|`$/g, '')).filter((s) => s && s !== 'and')) {
    const path = artifactPath(ctx.artifactsDir, file);
    if (!path || !existsSync(path)) issues.push({ kind: 'evidence-missing', detail: `${file} is not under the artifacts dir` });
  }
  return issues;
};

const gradeDesign: Grader = (_entry, ctx) => {
  const f = artifactFiles(ctx.artifactsDir, ctx.iid);
  const text = read(f.design);
  if (text === null || text.trim() === '') return [{ kind: 'design-file-missing', detail: `${basename(f.design)} absent or empty` }];
  const issues: EvalIssue[] = DESIGN_HEADINGS.filter((h) => !headingPresent(text, h)).map((h) => ({ kind: 'heading-missing', detail: h }));
  const criteria = readCriteria(f.design);
  if (criteria === 'missing' && headingPresent(text, 'Acceptance criteria')) issues.push({ kind: 'criteria-missing', detail: 'no list under Acceptance criteria' });
  if (criteria === 'unreadable') {
    const section = sectionLines(text.split('\n'), 'Acceptance criteria');
    const bad = (section?.lines ?? []).filter(({ text: l }) => /^(?:[-*]|\d+\.)\s+\S/.test(l) && !CRITERION_RE.test(l));
    issues.push({ kind: 'criteria-unnumbered', detail: `items without an AC-<n> id at line ${bad.map(({ line }) => line).join(', ')}` });
  }
  return issues;
};

interface PlanStep { n: number; title: string; layer: string; files: string[]; covers: string[] }

function readPlanSteps(text: string): PlanStep[] {
  const steps: PlanStep[] = [];
  const all = text.split('\n');
  all.forEach((l, i) => {
    const m = STEP_HEADING_RE.exec(l);
    if (!m) return;
    const step: PlanStep = { n: Number(m[1]), title: m[2]!.trim(), layer: '', files: [], covers: [] };
    for (const next of all.slice(i + 1)) {
      if (/^#{1,6}\s/.test(next)) break;
      const kv = /^(layer|files|covers):\s*(.*)$/.exec(next.trim());
      if (!kv) continue;
      const list = kv[2]!.split(',').map((s) => s.trim().replace(/^`|`$/g, '')).filter((s) => s && s !== 'none');
      if (kv[1] === 'layer') step.layer = kv[2]!.trim();
      else if (kv[1] === 'files') step.files = list;
      else step.covers = list;
    }
    steps.push(step);
  });
  return steps;
}

function coverage(ctx: GradeContext, covered: Set<string>, skipped: string[], where: string): EvalIssue[] {
  const criteria = readCriteria(artifactFiles(ctx.artifactsDir, ctx.iid).design);
  if (criteria === 'none' || criteria === 'unreadable' || criteria === 'missing') {
    skipped.push(`criteria: ${criteria}`);
    return [];
  }
  return criteria.ids.filter((id) => !covered.has(id)).map((id) => ({ kind: 'criterion-uncovered', detail: `${id} is covered by no ${where}` }));
}

const gradePlan: Grader = (entry, ctx, skipped) => {
  const f = artifactFiles(ctx.artifactsDir, ctx.iid);
  const text = read(f.plan);
  if (text === null || text.trim() === '') return [{ kind: 'plan-file-missing', detail: `${basename(f.plan)} absent or empty` }];
  const issues: EvalIssue[] = [];
  const steps = readPlanSteps(text);
  const reported = lines(entry.report).map((l) => STEP_REPORT.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  const same = reported.length === steps.length && reported.every((m, i) => Number(m[1]) === steps[i]!.n && m[2]!.trim() === steps[i]!.layer);
  if (!same) issues.push({ kind: 'step-report-mismatch', detail: `the report lists ${reported.length} step(s), the file has ${steps.length}, or their order or layers differ` });
  const layers = ctx.cfg.layers;
  for (const s of steps) {
    if (!(s.layer in layers)) issues.push({ kind: 'layer-unknown', detail: `step ${s.n}: layer ${s.layer} is not one of ${Object.keys(layers).join(', ')}` });
    const patterns = layers[s.layer] ?? [];
    for (const file of s.files) {
      if (!existsSync(join(ctx.worktree, file)) && !patterns.some((p) => matchesPattern(file, p))) {
        issues.push({ kind: 'file-unknown', detail: `step ${s.n}: ${file} is not in the worktree and not under the ${s.layer} layer` });
      }
    }
  }
  issues.push(...coverage(ctx, new Set(steps.flatMap((s) => s.covers)), skipped, 'step'));
  if (!MIGRATIONS_LINE.test(entry.report)) issues.push({ kind: 'migrations-line-missing', detail: 'no migrations: yes|no line in the report' });
  return issues;
};

const gradeImplement: Grader = (entry, ctx) => {
  const issues: EvalIssue[] = [];
  const step = isStepDispatch(entry.brief);
  const commits = lines(entry.facts).map((l) => GIT_COMMIT.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  if (step !== null && !isRepair(entry.brief, 'implement') && (commits.length === 0 || lines(entry.facts).includes(NO_NEW_COMMIT))) {
    issues.push({ kind: 'no-commit', detail: `plan step ${step} produced no commit` });
  }
  const layer = step !== null ? planLayerOf(ctx, step) : null;
  for (const m of commits) {
    const [, sha, subject] = m;
    const expected = step !== null ? /^step \d+:/ : /^fix:/;
    if (!expected.test(subject!)) issues.push({ kind: 'subject-mismatch', detail: `${sha} "${subject}" is not ${step !== null ? '`step <n>: …`' : '`fix: …`'}` });
    if (layer && ctx.cfg.layers[layer]) {
      const outside = ctx.git.filesIn(sha!).filter((p) => layerOf(p, ctx.cfg) !== layer && !/(^|\/)(tests?|__tests__)\//.test(p));
      if (outside.length) issues.push({ kind: 'commit-outside-layer', detail: `${sha} touches ${outside.join(', ')} outside the ${layer} layer` });
    }
  }
  if (commits.length > 0 || step !== null) {
    if (!/^lint:/im.test(entry.report)) issues.push({ kind: 'lint-missing', detail: 'no lint: line in the report' });
    const tests = TESTS_LINE_RE.exec(lines(entry.report).find((l) => /^tests:/i.test(l)) ?? '');
    if (!tests) issues.push({ kind: 'tests-missing', detail: 'no tests: line with a passed | failed | pre-existing verdict' });
    else if (tests[1]!.toLowerCase() === 'failed' && !COULD_NOT.test(entry.report)) issues.push({ kind: 'tests-failing', detail: 'the tests: line says failed and no could not: line owns it' });
  }
  return issues;
};

function planLayerOf(ctx: GradeContext, step: number): string | null {
  const text = read(artifactFiles(ctx.artifactsDir, ctx.iid).plan);
  return text ? readPlanSteps(text).find((s) => s.n === step)?.layer ?? null : null;
}

const gradeCases: Grader = (entry, ctx, skipped) => {
  const f = artifactFiles(ctx.artifactsDir, ctx.iid);
  const raw = read(f.cases);
  let parsed: unknown;
  try { parsed = raw === null ? null : JSON.parse(raw); } catch { parsed = undefined; }
  if (!Array.isArray(parsed)) return [{ kind: 'cases-file-invalid', detail: raw === null ? 'cases.json is missing' : 'cases.json is not a JSON list' }];
  const { problems } = readCaseFile(f.cases);
  const issues: EvalIssue[] = problems.map((p) => ({ kind: 'cases-file-invalid', detail: p }));
  const said = Number(CASES_LINE.exec(entry.report)?.[1] ?? NaN);
  if (said !== parsed.length) issues.push({ kind: 'count-mismatch', detail: `the report says ${Number.isNaN(said) ? 'no count' : said} case(s), the file has ${parsed.length}` });
  const ids = parsed.map((c) => (c && typeof c === 'object' ? String((c as { id?: unknown }).id ?? '') : ''));
  const dupes = ids.filter((id, i) => id && ids.indexOf(id) !== i);
  if (dupes.length) issues.push({ kind: 'id-duplicate', detail: [...new Set(dupes)].join(', ') });
  const early = parsed.filter((c) => c && typeof c === 'object' && (c as { verdict?: unknown }).verdict !== undefined).map((c) => String((c as { id?: unknown }).id));
  if (early.length) issues.push({ kind: 'verdict-premature', detail: `${early.join(', ')} carry a verdict before verify` });
  const withCovers = parsed.filter((c) => c && typeof c === 'object' && Array.isArray((c as { covers?: unknown }).covers));
  if (withCovers.length === 0) skipped.push('covers: absent');
  else issues.push(...coverage(ctx, new Set(withCovers.flatMap((c) => (c as { covers: unknown[] }).covers.map(String))), skipped, 'case'));
  return issues;
};

const gradeReview: Grader = (entry, ctx) => {
  const report = lines(entry.report).map((l) => l.replace(/^(?:[\s>*_#-]|\d+[.)])+/, ''));
  const findings = report.filter((l) => FINDING_LINE.test(l));
  if (findings.length === 0 && !report.some((l) => CLEAN_VERDICT.test(l))) return [{ kind: 'report-unparsable', detail: 'neither findings lines nor the clean verdict' }];
  const changed = new Set(ctx.git.diffNames());
  const issues: EvalIssue[] = [];
  for (const l of findings) {
    const path = /^\[[A-Z]+\]\s+[`*]*((?:[\w.-]+\/)*[\w.-]+\.[a-z0-9]+)(?::\d+)?/i.exec(l)?.[1];
    if (path && !changed.has(path)) issues.push({ kind: 'finding-path-unknown', detail: `${path} is not in the branch's diff` });
  }
  return issues;
};

const gradeVerify: Grader = (entry, ctx) => {
  const f = artifactFiles(ctx.artifactsDir, ctx.iid);
  const issues: EvalIssue[] = [];
  let rawParsed: unknown;
  try { rawParsed = JSON.parse(read(f.cases) ?? '[]'); } catch { rawParsed = undefined; }
  if (!Array.isArray(rawParsed)) return [{ kind: 'cases-file-invalid', detail: 'cases.json is missing, not JSON, or not a list' }];
  const raw = rawParsed.filter((c): c is Record<string, unknown> => !!c && typeof c === 'object');
  const { cases, problems } = readCaseFile(f.cases);
  for (const p of problems) if (/verdict/.test(p)) issues.push({ kind: 'verdict-unknown', detail: p });
  const known = new Set(cases.map((c) => c.id));
  for (const m of entry.report.matchAll(FAIL_CASE_LINE)) {
    const id = m[1]!.trim();
    if (!known.has(id)) issues.push({ kind: 'orphan-id', detail: `${id} is reported but is not in cases.json` });
  }
  const silent = raw.filter((c) => c.verdict !== undefined && VERDICTS.has(String(c.verdict).toLowerCase()) && !(typeof c.note === 'string' && c.note.trim())).map((c) => String(c.id));
  if (silent.length) issues.push({ kind: 'note-missing', detail: `${silent.join(', ')} have a verdict and no note` });
  const notes = `${read(f.verify) ?? ''}\n${raw.map((c) => String(c.note ?? '')).join('\n')}`;
  for (const m of notes.matchAll(IMAGE_REF)) {
    const file = m[1]!;
    const path = artifactPath(ctx.artifactsDir, file);
    if (!path || !existsSync(path)) issues.push({ kind: 'screenshot-missing', detail: `${file} is named in the notes and not on disk` });
  }
  const counts = COUNTS_LINE.exec(entry.report);
  const tally = (v: string): number => raw.filter((c) => String(c.verdict ?? '').toLowerCase() === v).length;
  if (!counts || [tally('pass'), tally('fail'), tally('blocked'), tally('skipped')].some((n, i) => n !== Number(counts[i + 1]))) {
    issues.push({ kind: 'counts-mismatch', detail: counts ? 'the pass/fail/blocked/skipped line differs from the file' : 'no counts line in the report' });
  }
  return issues;
};

const gradeMr: Grader = (entry, ctx) => {
  const f = artifactFiles(ctx.artifactsDir, ctx.iid);
  const issues: EvalIssue[] = [];
  let parsed: unknown;
  try { parsed = JSON.parse(read(f.result) ?? 'null'); } catch { parsed = undefined; }
  const result = parseResultFile(parsed);
  if (!result) issues.push({ kind: 'result-file-invalid', detail: `${basename(f.result)} is missing or has no summary` });
  if (!MR_LINE.test(entry.report)) issues.push({ kind: 'mr-line-missing', detail: 'no mr: !<iid> line in the report' });
  if (result) {
    for (const p of blockersNotListed(ctx.ledger(), result.openFindings, ctx.cfg)) issues.push({ kind: 'left-open-mismatch', detail: p });
  }
  return issues;
};

const GRADERS: Record<EvalStage, Grader> = {
  reproduce: gradeReproduce, design: gradeDesign, plan: gradePlan, implement: gradeImplement,
  cases: gradeCases, review: gradeReview, verify: gradeVerify, mr: gradeMr,
};

/** The round for one handoff, or null for an agent no stage owns. */
export function gradeHandoff(entry: LedgerEntry, ctx: GradeContext): EvalRound | null {
  const stage = stageOf(entry.agent, entry.brief, ctx.cfg);
  if (!stage || UNGRADED_STATUSES.has(entry.status)) return null;
  const skipped: string[] = [];
  const issues = GRADERS[stage](entry, ctx, skipped);
  const attempt: 0 | 1 = isRepair(entry.brief, stage) ? 1 : 0;
  const pass = issues.length === 0;
  return {
    n: entry.n, agent: entry.agent, stage, attempt, at: new Date((ctx.now ?? Date.now)()).toISOString(),
    pass, issues, repaired: attempt === 1 && pass, unresolved: attempt === 1 && !pass,
    ...(ctx.toolUseId ? { toolUseId: ctx.toolUseId } : {}),
    ...(skipped.length ? { skipped } : {}),
  };
}

/** What the orchestrator reads: nothing for a pass, at most five lines for a fail. */
export function evalLines(round: EvalRound): string[] {
  if (round.pass) return [];
  return round.issues.slice(0, MAX_EVAL_LINES).map((i) => `${EVAL_FAILED_PREFIX}${round.stage}: ${i.detail}`);
}
