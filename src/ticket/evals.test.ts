import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../lib/test-project-env.js';
import '../lib/test-scratch-home.js';
import { projectConfig } from '../lib/config.js';
import type { LedgerEntry } from './handoffs.js';
import { evalLines, gradeHandoff, isRepair, isStepDispatch, readCriteria, stageOf, type GradeContext } from './evals.js';

const cfg = projectConfig().agents;
const root = mkdtempSync(join(tmpdir(), 'oneshot-evals-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));

let seq = 0;
interface Fixture { art: string; wt: string; ctx: GradeContext; file: (rel: string, text: string) => void; wtFile: (rel: string, text?: string) => void }
function fx(over: Partial<GradeContext> = {}): Fixture {
  const dir = join(root, `f${seq++}`);
  const art = join(dir, 'artifacts'); const wt = join(dir, 'wt');
  mkdirSync(art, { recursive: true }); mkdirSync(wt, { recursive: true });
  const file = (rel: string, text: string): void => { mkdirSync(join(art, rel, '..'), { recursive: true }); writeFileSync(join(art, rel), text); };
  const wtFile = (rel: string, text = ''): void => { mkdirSync(join(wt, rel, '..'), { recursive: true }); writeFileSync(join(wt, rel), text); };
  const ctx: GradeContext = {
    iid: 9, artifactsDir: art, worktree: wt, base: 'dev', cfg, now: () => 1_700_000_000_000,
    git: { filesIn: () => [], diffNames: () => [] }, ledger: () => [], ...over,
  };
  return { art, wt, ctx, file, wtFile };
}
const entry = (agent: string, report: string, over: Partial<LedgerEntry> = {}): LedgerEntry =>
  ({ n: 1, agent, description: 'd', status: 'completed', startedAt: 1, endedAt: 2, brief: 'do it', report, facts: '', ...over });
const kinds = (r: ReturnType<typeof gradeHandoff>): string[] => (r ? r.issues.map((i) => i.kind) : ['<null>']);

const DESIGN = `# Design\n\n## Acceptance criteria\n\n1. AC-1 part-time staff show a badge\n2. AC-2 the filter has a part-time option\n\n## Code path\n\nx\n\n## UI path\n\n/people\n\n## Blast radius\n\nsmall\n\n## Unknowns\n\nnone\n`;
const PLAN = `# Plan\n\n## Step 1 — Add the field\nlayer: backend\nfiles: apps/people/models.py, apps/people/migrations/0042_part_time.py\ncovers: AC-1\n\nbody\n\n## Step 2 — Show the badge\nlayer: frontend\nfiles: frontend/src/components/People/Badge.js\ncovers: AC-1, AC-2\n\nbody\n`;
const PLAN_REPORT = 'step 1 | backend | Add the field\nstep 2 | frontend | Show the badge\nmigrations: yes';

// ------------------------------------------------------------- routing helpers

test('stageOf: Solo\'s six by name, implement agents by the layer map, reviewers by the review list, anything else null', () => {
  assert.equal(stageOf('solo-plan', '', cfg), 'plan');
  assert.equal(stageOf('backend-agent', 'plan step 1', cfg), 'implement');
  assert.equal(stageOf('frontend-reviewer-agent', '', cfg), 'review');
  assert.equal(stageOf('general-purpose', '', cfg), null);
});

test('isStepDispatch reads the step number from the brief; isRepair sees an eval line in the brief', () => {
  assert.equal(isStepDispatch('Implement plan step 3 of the plan file'), 3);
  assert.equal(isStepDispatch('[BLOCKER] apps/x.py:3 — fix this'), null);
  assert.equal(isRepair('do it again\neval: failed — plan: AC-2 is cited by no step', 'plan'), true);
  assert.equal(isRepair('do it', 'plan'), false);
});

test('an agent that is not graded gets null; a repair is attempt 1 and carries repaired or unresolved', () => {
  const f = fx(); f.file('9-design.md', DESIGN);
  assert.equal(gradeHandoff(entry('general-purpose', 'x'), f.ctx), null);
  const ok = gradeHandoff(entry('solo-design', 'wrote: 9-design.md', { brief: 'again\neval: failed — design: x' }), f.ctx)!;
  assert.deepEqual([ok.attempt, ok.pass, ok.repaired, ok.unresolved], [1, true, true, false]);
  const bad = gradeHandoff(entry('solo-design', 'x', { brief: 'eval: failed — design: x' }), fx().ctx)!;
  assert.deepEqual([bad.attempt, bad.pass, bad.repaired, bad.unresolved], [1, false, false, true]);
});

test('evalLines: nothing for a pass, at most five prefixed lines for a fail', () => {
  const f = fx(); f.file('9-design.md', DESIGN);
  assert.deepEqual(evalLines(gradeHandoff(entry('solo-design', 'ok'), f.ctx)!), []);
  const many = gradeHandoff(entry('solo-plan', 'migrations: no', { brief: 'plan' }), fx().ctx)!;
  many.issues = Array.from({ length: 7 }, (_, i) => ({ kind: 'k', detail: `d${i}` }));
  const lines = evalLines(many);
  assert.equal(lines.length, 5);
  assert.ok(lines.every((l) => l.startsWith('eval: failed — ')));
});

// ------------------------------------------------------------------- reproduce

test('reproduce: pass — a verdict line, the repro file, and its evidence files on disk', () => {
  const f = fx(); f.file('9-repro.md', 'seen'); f.file('repro-before.png', 'png');
  assert.deepEqual(kinds(gradeHandoff(entry('solo-reproduce', 'verdict: reproduced\nevidence: repro-before.png'), f.ctx)), []);
});
test('reproduce: verdict-missing, evidence-missing, repro-file-missing', () => {
  const f = fx();
  assert.deepEqual(kinds(gradeHandoff(entry('solo-reproduce', 'evidence: gone.png'), f.ctx)).sort(), ['evidence-missing', 'repro-file-missing', 'verdict-missing']);
});

// ---------------------------------------------------------------------- design

test('design: pass with every heading and numbered criteria', () => {
  const f = fx(); f.file('9-design.md', DESIGN);
  assert.deepEqual(kinds(gradeHandoff(entry('solo-design', 'wrote: 9-design.md'), f.ctx)), []);
});
test('design: design-file-missing', () => {
  assert.deepEqual(kinds(gradeHandoff(entry('solo-design', 'x'), fx().ctx)), ['design-file-missing']);
});
test('design: heading-missing names each absent heading', () => {
  const f = fx(); f.file('9-design.md', '## Acceptance criteria\n\n1. AC-1 x\n\n## Code path\n\ny\n');
  const r = gradeHandoff(entry('solo-design', 'x'), f.ctx)!;
  assert.deepEqual(r.issues.filter((i) => i.kind === 'heading-missing').map((i) => i.detail), ['UI path', 'Blast radius', 'Unknowns']);
});
test('design: criteria-missing when the section has no list; criteria-unnumbered when items lack AC ids', () => {
  const f = fx(); f.file('9-design.md', DESIGN.replace('1. AC-1 part-time staff show a badge\n2. AC-2 the filter has a part-time option\n', ''));
  assert.ok(kinds(gradeHandoff(entry('solo-design', 'x'), f.ctx)).includes('criteria-missing'));
  const g = fx(); g.file('9-design.md', DESIGN.replace('AC-1 ', '').replace('AC-2 ', ''));
  const r = gradeHandoff(entry('solo-design', 'x'), g.ctx)!;
  assert.ok(kinds(r).includes('criteria-unnumbered'));
  assert.match(r.issues.find((i) => i.kind === 'criteria-unnumbered')!.detail, /line 5/);
});
test('readCriteria: ids, none, unreadable, missing', () => {
  const f = fx(); f.file('9-design.md', DESIGN);
  assert.deepEqual(readCriteria(join(f.art, '9-design.md')), { ids: ['AC-1', 'AC-2'] });
  const g = fx(); g.file('9-design.md', DESIGN.replace(/1\. AC-1.*\n2\. AC-2.*\n/, '1. AC-0 — none stated\n'));
  assert.equal(readCriteria(join(g.art, '9-design.md')), 'none');
  const h = fx(); h.file('9-design.md', DESIGN.replace('AC-1 ', ''));
  assert.equal(readCriteria(join(h.art, '9-design.md')), 'unreadable');
  assert.equal(readCriteria(join(fx().art, '9-design.md')), 'missing');
});

// ------------------------------------------------------------------------ plan

function planFx(plan = PLAN, design = DESIGN): Fixture {
  const f = fx(); f.file('9-design.md', design); f.file('9-plan.md', plan);
  f.wtFile('apps/people/models.py'); f.wtFile('frontend/src/components/People/Badge.js');
  return f;
}
test('plan: pass — headings match the report, layers known, files exist or sit in their layer, every criterion covered', () => {
  assert.deepEqual(kinds(gradeHandoff(entry('solo-plan', PLAN_REPORT), planFx().ctx)), []);
});
test('plan: plan-file-missing', () => {
  const f = fx(); f.file('9-design.md', DESIGN);
  assert.deepEqual(kinds(gradeHandoff(entry('solo-plan', PLAN_REPORT), f.ctx)), ['plan-file-missing']);
});
test('plan: step-report-mismatch when the report lists steps the file does not have, in count or order', () => {
  assert.ok(kinds(gradeHandoff(entry('solo-plan', 'step 1 | backend | Add the field\nmigrations: yes'), planFx().ctx)).includes('step-report-mismatch'));
});
test('plan: layer-unknown and file-unknown name the step', () => {
  const f = planFx(PLAN.replace('layer: frontend', 'layer: mobile').replace('apps/people/models.py', 'docs/nowhere.md'));
  const r = gradeHandoff(entry('solo-plan', PLAN_REPORT.replace('frontend', 'mobile')), f.ctx)!;
  assert.match(r.issues.find((i) => i.kind === 'layer-unknown')!.detail, /step 2.*mobile/);
  assert.match(r.issues.find((i) => i.kind === 'file-unknown')!.detail, /step 1.*docs\/nowhere\.md/);
});
test('plan: a new file under its layer\'s pattern is not unknown', () => {
  assert.deepEqual(kinds(gradeHandoff(entry('solo-plan', PLAN_REPORT), planFx().ctx)).filter((k) => k === 'file-unknown'), [], '0042_part_time.py does not exist yet but is under apps/**');
});
test('plan: criterion-uncovered names the AC id; migrations-line-missing', () => {
  const f = planFx(PLAN.replace('covers: AC-1, AC-2', 'covers: AC-1'));
  const r = gradeHandoff(entry('solo-plan', PLAN_REPORT.replace('\nmigrations: yes', '')), f.ctx)!;
  assert.match(r.issues.find((i) => i.kind === 'criterion-uncovered')!.detail, /AC-2/);
  assert.ok(kinds(r).includes('migrations-line-missing'));
});
test('plan: unreadable criteria skip the coverage check and say so; none stated skips it too', () => {
  const f = planFx(PLAN, DESIGN.replace('AC-1 ', '').replace('AC-2 ', ''));
  const r = gradeHandoff(entry('solo-plan', PLAN_REPORT), f.ctx)!;
  assert.ok(!kinds(r).includes('criterion-uncovered'));
  assert.deepEqual(r.skipped, ['criteria: unreadable']);
  const g = planFx(PLAN, DESIGN.replace(/1\. AC-1.*\n2\. AC-2.*\n/, '1. AC-0 — none stated\n'));
  assert.deepEqual(gradeHandoff(entry('solo-plan', PLAN_REPORT), g.ctx)!.skipped, ['criteria: none']);
});

// ------------------------------------------------------------------- implement

const STEP_FACTS = 'git: abc1234 step 1: add the field\ngit: 2 files changed\nreviewers: backend-reviewer-agent';
const IMPL_REPORT = 'commit: abc1234 step 1: add the field\nlint: clean\ntests: passed 12';
test('implement: a step pass — one step: commit inside its layer, lint and tests lines present', () => {
  const f = planFx(); f.ctx.git = { filesIn: () => ['apps/people/models.py', 'apps/people/tests/test_models.py'], diffNames: () => [] };
  assert.deepEqual(kinds(gradeHandoff(entry('backend-agent', IMPL_REPORT, { brief: 'Implement plan step 1', facts: STEP_FACTS }), f.ctx)), []);
});
test('implement: no-commit on a step dispatch; a fix dispatch with no commit passes (a dispute is legitimate)', () => {
  const f = planFx();
  assert.deepEqual(kinds(gradeHandoff(entry('backend-agent', 'lint: clean\ntests: passed 3', { brief: 'Implement plan step 1', facts: 'git: no new commit' }), f.ctx)), ['no-commit']);
  const fix = gradeHandoff(entry('backend-agent', 'disputed: the finding is wrong, see apps/x.py:3\nlint: clean\ntests: passed 3', { brief: '[BLOCKER] apps/people/models.py:4 — rename', facts: 'git: no new commit' }), f.ctx)!;
  assert.deepEqual(kinds(fix), []);
  assert.equal(fix.pass, true);
});
test('implement: commit-outside-layer, subject-mismatch, lint-missing, tests-missing', () => {
  const f = planFx(); f.ctx.git = { filesIn: () => ['frontend/src/App.js'], diffNames: () => [] };
  const r = gradeHandoff(entry('backend-agent', 'commit: abc1234 added field', { brief: 'plan step 1', facts: 'git: abc1234 added field\ngit: 1 files changed' }), f.ctx)!;
  assert.deepEqual(kinds(r).sort(), ['commit-outside-layer', 'lint-missing', 'subject-mismatch', 'tests-missing']);
  assert.match(r.issues.find((i) => i.kind === 'commit-outside-layer')!.detail, /frontend\/src\/App\.js/);
});
test('implement: tests-failing only when the tests line says failed and no could not: line owns it', () => {
  const f = planFx(); f.ctx.git = { filesIn: () => ['apps/people/models.py'], diffNames: () => [] };
  const failing = entry('backend-agent', 'commit: abc1234 step 1: x\nlint: clean\ntests: failed test_badge', { brief: 'plan step 1', facts: STEP_FACTS });
  assert.deepEqual(kinds(gradeHandoff(failing, f.ctx)), ['tests-failing']);
  const owned = entry('backend-agent', 'could not: make test_badge pass\ncommit: abc1234 step 1: x\nlint: clean\ntests: failed test_badge', { brief: 'plan step 1', facts: STEP_FACTS });
  assert.deepEqual(kinds(gradeHandoff(owned, f.ctx)), []);
  const pre = entry('backend-agent', 'commit: abc1234 step 1: x\nlint: clean\ntests: pre-existing test_old fails on origin/dev too', { brief: 'plan step 1', facts: STEP_FACTS });
  assert.deepEqual(kinds(gradeHandoff(pre, f.ctx)), []);
});

// ------------------------------------------------------------------------ cases

const CASES = [{ id: 'C1', title: 'badge shows', covers: ['AC-1'] }, { id: 'C2', title: 'filter works', covers: ['AC-2'] }];
test('cases: pass', () => {
  const f = fx(); f.file('9-design.md', DESIGN); f.file('cases.json', JSON.stringify(CASES));
  assert.deepEqual(kinds(gradeHandoff(entry('solo-cases', 'cases: 2'), f.ctx)), []);
});
test('cases: cases-file-invalid, count-mismatch, id-duplicate, verdict-premature, criterion-uncovered', () => {
  const f = fx(); f.file('9-design.md', DESIGN); f.file('cases.json', '{"not":"a list"}');
  assert.deepEqual(kinds(gradeHandoff(entry('solo-cases', 'cases: 2'), f.ctx)), ['cases-file-invalid']);
  const g = fx(); g.file('9-design.md', DESIGN);
  g.file('cases.json', JSON.stringify([{ id: 'C1', title: 'a', covers: ['AC-1'], verdict: 'pass' }, { id: 'C1', title: 'b', covers: ['AC-1'] }]));
  const r = gradeHandoff(entry('solo-cases', 'cases: 3'), g.ctx)!;
  assert.deepEqual(kinds(r).sort(), ['count-mismatch', 'criterion-uncovered', 'id-duplicate', 'verdict-premature']);
  assert.match(r.issues.find((i) => i.kind === 'criterion-uncovered')!.detail, /AC-2/);
});
test('cases: a file with no covers at all skips the coverage check and says so', () => {
  const f = fx(); f.file('9-design.md', DESIGN); f.file('cases.json', JSON.stringify([{ id: 'C1', title: 'a' }]));
  const r = gradeHandoff(entry('solo-cases', 'cases: 1'), f.ctx)!;
  assert.ok(!kinds(r).includes('criterion-uncovered'));
  assert.deepEqual(r.skipped, ['covers: absent']);
});

// ----------------------------------------------------------------------- review

test('review: findings whose paths are in the diff pass; the clean line passes in either dash', () => {
  const f = fx(); f.ctx.git = { filesIn: () => [], diffNames: () => ['apps/people/models.py'] };
  assert.deepEqual(kinds(gradeHandoff(entry('backend-reviewer-agent', '[BLOCKER] apps/people/models.py:12 — null not handled'), f.ctx)), []);
  assert.deepEqual(kinds(gradeHandoff(entry('backend-reviewer-agent', 'Clean - nothing to report'), f.ctx)), []);
  assert.deepEqual(kinds(gradeHandoff(entry('backend-reviewer-agent', 'Clean — nothing to report'), f.ctx)), []);
});
test('review: report-unparsable and finding-path-unknown', () => {
  const f = fx(); f.ctx.git = { filesIn: () => [], diffNames: () => ['apps/people/models.py'] };
  assert.deepEqual(kinds(gradeHandoff(entry('backend-reviewer-agent', 'Looks fine to me.'), f.ctx)), ['report-unparsable']);
  const r = gradeHandoff(entry('backend-reviewer-agent', '[SUGGESTION] apps/other/views.py:3 — rename'), f.ctx)!;
  assert.deepEqual(kinds(r), ['finding-path-unknown']);
  assert.match(r.issues[0]!.detail, /apps\/other\/views\.py/);
});

// ----------------------------------------------------------------------- verify

const VERIFIED = [{ id: 'C1', title: 'a', verdict: 'pass', note: 'badge seen, `C1-pass.png`' }, { id: 'C2', title: 'b', verdict: 'fail', note: 'no option' }];
const VERIFY_REPORT = 'pass: 1 fail: 1 blocked: 0 skipped: 0\nfail: C2 | frontend | no option vs option shown';
test('verify: pass', () => {
  const f = fx(); f.file('cases.json', JSON.stringify(VERIFIED)); f.file('C1-pass.png', 'png'); f.file('9-verify.md', 'ran all, see `C1-pass.png`');
  assert.deepEqual(kinds(gradeHandoff(entry('solo-verify', VERIFY_REPORT), f.ctx)), []);
});
test('verify: verdict-unknown, orphan-id, note-missing, screenshot-missing, counts-mismatch', () => {
  const f = fx();
  f.file('cases.json', JSON.stringify([{ id: 'C1', title: 'a', verdict: 'PASSED' }, { id: 'C2', title: 'b', verdict: 'fail' }]));
  f.file('9-verify.md', 'see `C9-pass.png`');
  const r = gradeHandoff(entry('solo-verify', 'pass: 2 fail: 0 blocked: 0 skipped: 0\nfail: C7 | backend | x vs y'), f.ctx)!;
  assert.deepEqual(kinds(r).sort(), ['counts-mismatch', 'note-missing', 'orphan-id', 'screenshot-missing', 'verdict-unknown']);
  assert.match(r.issues.find((i) => i.kind === 'orphan-id')!.detail, /C7/);
  assert.match(r.issues.find((i) => i.kind === 'screenshot-missing')!.detail, /C9-pass\.png/);
});

// --------------------------------------------------------------------------- mr

const RESULT = { mrIid: 5, mrUrl: 'https://g/x/-/merge_requests/5', summary: 's', assumptions: [], regressions: [], openFindings: [] };
test('mr: pass — a result file, an mr line, and no reviewer blocker left unlisted', () => {
  const f = fx(); f.file('9-result.json', JSON.stringify(RESULT));
  assert.deepEqual(kinds(gradeHandoff(entry('solo-mr', 'mr: !5 https://g/x/-/merge_requests/5'), f.ctx)), []);
});
test('mr: result-file-invalid, mr-line-missing, left-open-mismatch', () => {
  const f = fx(); f.file('9-result.json', '{"no":"summary"}');
  assert.deepEqual(kinds(gradeHandoff(entry('solo-mr', 'wrote: 9-result.json'), f.ctx)).sort(), ['mr-line-missing', 'result-file-invalid']);
  const g = fx(); g.file('9-result.json', JSON.stringify(RESULT));
  g.ctx.ledger = () => [entry('backend-reviewer-agent', '[BLOCKER] apps/people/models.py:12 — null not handled')];
  const r = gradeHandoff(entry('solo-mr', 'mr: !5 https://g/x/-/merge_requests/5'), g.ctx)!;
  assert.deepEqual(kinds(r), ['left-open-mismatch']);
  assert.match(r.issues[0]!.detail, /backend-reviewer-agent/);
});

// ------------------------------------------------------------- review fixes

test('implement: a repair of an already-committed step owes no commit', () => {
  const f = planFx();
  const r = gradeHandoff(entry('backend-agent', 'lint: clean\ntests: passed 3', { brief: 'Implement plan step 1 again\neval: failed — implement: no lint: line in the report', facts: 'git: no new commit' }), f.ctx)!;
  assert.deepEqual(kinds(r), []);
  assert.equal(r.attempt, 1);
});

test('reproduce and verify accept absolute paths under the artifacts dir, and refuse one outside it', () => {
  const f = fx(); f.file('9-repro.md', 'seen'); f.file('repro-1.png', 'png');
  assert.deepEqual(kinds(gradeHandoff(entry('solo-reproduce', `verdict: reproduced\nevidence: ${join(f.art, 'repro-1.png')}`), f.ctx)), []);
  const outside = gradeHandoff(entry('solo-reproduce', 'verdict: reproduced\nevidence: /etc/hosts'), f.ctx)!;
  assert.deepEqual(kinds(outside), ['evidence-missing']);
  const g = fx(); g.file('cases.json', JSON.stringify([{ id: 'C1', title: 'a', verdict: 'pass', note: `see \`${join(g.art, 'C1.png')}\`` }])); g.file('C1.png', 'png');
  assert.deepEqual(kinds(gradeHandoff(entry('solo-verify', 'pass: 1 fail: 0 blocked: 0 skipped: 0'), g.ctx)), []);
});

test('reproduce: evidence files separated by spaces or "and" are each checked', () => {
  const f = fx(); f.file('9-repro.md', 'seen'); f.file('a.png', 'x'); f.file('b.png', 'x');
  assert.deepEqual(kinds(gradeHandoff(entry('solo-reproduce', 'verdict: reproduced\nevidence: `a.png` and `b.png`'), f.ctx)), []);
});

test('review: backticked or bolded paths, dashes in paths, and bulleted findings all parse', () => {
  const f = fx(); f.ctx.git = { filesIn: () => [], diffNames: () => ['frontend/src/my-component/Foo.js', 'apps/x/views.py'] };
  assert.deepEqual(kinds(gradeHandoff(entry('backend-reviewer-agent', '[BLOCKER] `apps/x/views.py:42` — null'), f.ctx)), []);
  assert.deepEqual(kinds(gradeHandoff(entry('backend-reviewer-agent', '- [SUGGESTION] **frontend/src/my-component/Foo.js:3** — rename'), f.ctx)), []);
  assert.deepEqual(kinds(gradeHandoff(entry('backend-reviewer-agent', '[SUGGESTION] frontend/src/other-thing/Bar.js:3 — rename'), f.ctx)), ['finding-path-unknown']);
  assert.deepEqual(kinds(gradeHandoff(entry('backend-reviewer-agent', '- Clean — nothing'), f.ctx)), []);
});

test('implement: a path no layer claims belongs to the first layer, as the orchestrator is told', () => {
  const f = planFx(); f.ctx.git = { filesIn: () => ['apps/people/models.py', 'requirements/base.txt'], diffNames: () => [] };
  assert.deepEqual(kinds(gradeHandoff(entry('backend-agent', IMPL_REPORT, { brief: 'plan step 1', facts: STEP_FACTS }), f.ctx)), []);
  const g = planFx(); g.ctx.git = { filesIn: () => ['frontend/src/components/People/Badge.js', 'requirements/base.txt'], diffNames: () => [] };
  const r = gradeHandoff(entry('frontend-agent', 'commit: abc1234 step 2: badge\nlint: clean\ntests: passed 1', { brief: 'plan step 2', facts: 'git: abc1234 step 2: badge\ngit: 2 files changed' }), g.ctx)!;
  assert.deepEqual(kinds(r), ['commit-outside-layer'], 'a frontend step touching a backend-owned file is outside');
});

test('isRepair is stage-aware: an eval line about another stage does not make this dispatch a repair', () => {
  assert.equal(isRepair('write the MR\neval: failed — plan: AC-2 is covered by no step', 'mr'), false);
  assert.equal(isRepair('plan again\neval: failed — plan: AC-2 is covered by no step', 'plan'), true);
  const f = fx(); f.file('9-result.json', JSON.stringify(RESULT));
  const r = gradeHandoff(entry('solo-mr', 'mr: !5 https://g/x', { brief: 'open the MR\neval: failed — plan: AC-2 is covered by no step' }), f.ctx)!;
  assert.equal(r.attempt, 0);
});

test('verify: a malformed cases.json is one cases-file-invalid issue, never a throw', () => {
  const f = fx(); f.file('cases.json', '{not json');
  assert.deepEqual(kinds(gradeHandoff(entry('solo-verify', 'pass: 1 fail: 0 blocked: 0 skipped: 0'), f.ctx)), ['cases-file-invalid']);
});

test('design: criteria-unnumbered names only lines inside the Acceptance criteria section; a missing heading is reported once', () => {
  const f = fx(); f.file('9-design.md', DESIGN.replace('AC-1 ', '').replace('AC-2 ', '') + '\n- a stray bullet under Unknowns\n');
  const r = gradeHandoff(entry('solo-design', 'x'), f.ctx)!;
  const detail = r.issues.find((i) => i.kind === 'criteria-unnumbered')!.detail;
  assert.match(detail, /line 5, 6$/);
  const g = fx(); g.file('9-design.md', '## Code path\n\nx\n\n## UI path\n\ny\n\n## Blast radius\n\nz\n\n## Unknowns\n\nw\n');
  const k = kinds(gradeHandoff(entry('solo-design', 'x'), g.ctx));
  assert.ok(k.includes('heading-missing') && !k.includes('criteria-missing'));
});

test('tolerant contracts: bold or backticked AC ids, nested sub-bullets, a hyphen or colon after Step, a count before the tests verdict, an index further down the step', () => {
  const design = DESIGN.replace('1. AC-1 part-time staff show a badge\n2. AC-2 the filter has a part-time option\n', '1. **AC-1** part-time staff show a badge\n   - a sub-point\n2. `AC-2` the filter has a part-time option\n');
  const plan = PLAN.replace('## Step 1 — Add the field\nlayer: backend', '## Step 1: Add the field\n\nOne line of summary first.\n\nlayer: backend').replace('## Step 2 — Show the badge', '## Step 2 - Show the badge');
  const f = planFx(plan, design);
  assert.deepEqual(readCriteria(join(f.art, '9-design.md')), { ids: ['AC-1', 'AC-2'] });
  assert.deepEqual(kinds(gradeHandoff(entry('solo-plan', PLAN_REPORT), f.ctx)), []);
  f.ctx.git = { filesIn: () => ['apps/people/models.py'], diffNames: () => [] };
  assert.deepEqual(kinds(gradeHandoff(entry('backend-agent', 'commit: abc1234 step 1: x\nlint: clean\ntests: 12 passed', { brief: 'plan step 1', facts: STEP_FACTS }), f.ctx)), []);
});

test('a dispatch that failed or was interrupted is not graded', () => {
  const f = fx();
  assert.equal(gradeHandoff(entry('solo-design', '', { status: 'failed' }), f.ctx), null);
  assert.equal(gradeHandoff(entry('solo-design', '', { status: 'interrupted' }), f.ctx), null);
});

test('the round carries the dispatch\'s tool use id when the context has it', () => {
  const f = fx(); f.file('9-design.md', DESIGN);
  assert.equal(gradeHandoff(entry('solo-design', 'x'), { ...f.ctx, toolUseId: 'tu9' })!.toolUseId, 'tu9');
});
