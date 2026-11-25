import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import {
  CASES_HEADER, GOOGLE_DOC, GOOGLE_SHEET, HARNESS, INDEX_HEADER, caseForShot, csvField, demoPdfHtml, findIndexRow, indexRow, mimeFor,
  indexStatus, packEntries, renderCasesCsv, renderEvalsMd, renderReadmeMd, renderResultMd, runStatusText, sameRow, shotCaption,
  ticketFolderName, type IndexInput, type PackInput,
} from './drivepack.js';
import { codeFromPasted, consentUrl, signJwt, tokenRequest } from './gdrive.js';

const ISSUE = 'https://gitlab.arbisoft.com/arbisoft/erp/-/issues/9002';

const base = (over: Partial<PackInput> = {}): PackInput => ({
  iid: 9002, title: 'Page titles', issueUrl: ISSUE, attempts: [],
  ticketMd: null, reproMd: null, designMd: null, planMd: null, cases: null, verifyMd: null, result: null, ledgerMd: null, evals: null, shots: [],
  others: [], evalsPath: null,
  ...over,
});

test('the folder is named <iid> — <title>, flattened and capped', () => {
  assert.equal(ticketFolderName(9002, '[Story] WEB: Page titles'), '9002 — [Story] WEB: Page titles');
  assert.equal(ticketFolderName(7, 'a\n\tb   c'), '7 — a b c');
  assert.equal(ticketFolderName(7, '  '), '7');
  const long = ticketFolderName(7, 'x'.repeat(300));
  assert.ok(long.length <= 115 && long.endsWith('…'));
});

test('a run with no artifacts yet still gets a README naming the harness and linking the full issue URL', () => {
  const entries = packEntries(base());
  assert.deepEqual(entries.map((e) => e.key), ['readme']);
  const readme = entries[0]!;
  assert.equal(readme.convertTo, GOOGLE_DOC);
  assert.equal(readme.source.kind, 'text');
  const text = (readme.source as { text: string }).text;
  assert.match(text, new RegExp(ISSUE.replace(/[/.]/g, '\\$&')));
  assert.match(text, new RegExp(`Run by: \\*\\*${HARNESS}\\*\\*`));
  assert.match(text, new RegExp(`Maintained by ${HARNESS}`));
});

test('every Solo artifact maps to one named entry, in folder order, with screenshots last', () => {
  const shots = [
    { file: 'C1-pass.png', path: '/r/C1-pass.png', caption: 'C1 — a (pass)', caseId: 'C1' },
    { file: 'C2-fail.png', path: '/r/C2-fail.png', caption: 'C2 — b (fail)', caseId: 'C2' },
  ];
  const entries = packEntries(base({
    ticketMd: '# ticket', reproMd: '# repro', designMd: '# design', planMd: '# plan',
    cases: [{ id: 'C1', title: 'a', verdict: 'pass' }], verifyMd: '# verify', result: { summary: 'did it' }, ledgerMd: '## 1 · solo-plan · x',
    evals: { iid: 9002, rounds: [] }, shots,
    mrUrl: 'https://gitlab.arbisoft.com/arbisoft/erp/-/merge_requests/1',
  }));
  assert.deepEqual(entries.map((e) => [e.key, e.name]), [
    ['readme', '00 README'],
    ['ticket', '01 Ticket'],
    ['repro', '02 Reproduction'],
    ['design', '03 Design'],
    ['plan', '04 Plan'],
    ['testcases', '05 Test cases'],
    ['verify', '06 Verification'],
    ['result', '07 Result'],
    ['handoffs', '08 Handoffs'],
    ['evals', '09 Stage evals'],
    ['demo-pdf', '10 Demo — screenshots.pdf'],
    ['shot:C1-pass.png', 'C1-pass.png'],
    ['shot:C2-fail.png', 'C2-fail.png'],
  ]);
  const by = Object.fromEntries(entries.map((e) => [e.key, e]));
  assert.equal(by.testcases!.convertTo, GOOGLE_SHEET);
  assert.equal(by['demo-pdf']!.convertTo, undefined);
  assert.equal(by['shot:C1-pass.png']!.folder, 'shots');
  const pdf = by['demo-pdf']!.source;
  assert.equal(pdf.kind, 'pdf');
  assert.deepEqual((pdf as { shots: unknown[] }).shots, shots);
  assert.equal((pdf as { meta: { summary?: string } }).meta.summary, 'did it');
  const readme = (by.readme!.source as { text: string }).text;
  assert.match(readme, /merge_requests\/1/);
  assert.match(readme, /Screenshots\/ \(2 image\(s\)\)/);
  assert.match(readme, /- 10 Demo — screenshots\.pdf/);
});

test('keys are stable across titles, so a renamed ticket never duplicates its files', () => {
  const a = packEntries(base({ title: 'one', planMd: '# p' })).map((e) => e.key);
  const b = packEntries(base({ title: 'two', planMd: '# p' })).map((e) => e.key);
  assert.deepEqual(a, b);
});

test('the README holds no clock, lists the attempts and says how the run ended', () => {
  const input = base({
    status: 'done', merged: true, mrIid: 11, branch: 'oneshot/9002',
    attempts: [{ phase: 'ticket', lap: 1, status: 'ok', startedAt: 1, endedAt: Date.UTC(2026, 10, 24, 9, 30), model: 'claude-fable-5-1', turns: 40, handoffs: [] }],
  });
  const md = renderReadmeMd(input, []);
  assert.equal(md, renderReadmeMd(input, []));
  assert.match(md, /Run status: \*\*done — merged !11\*\*/);
  assert.match(md, /Branch: `oneshot\/9002`/);
  assert.match(md, /\| 1 \| ok \| claude-fable-5-1 \| 40 \| 0 \| 2026-11-24 09:30 \|/);
  assert.match(renderReadmeMd(base({ status: 'blocked', blockedWhy: 'worktree: git fetch failed' }), []), /Stopped because: worktree: git fetch failed/);
});

test('the run status reads as a person would say it', () => {
  assert.equal(runStatusText('done', true, 4), 'done — merged !4');
  assert.equal(runStatusText('done', false, 4), 'done — !4 in review');
  assert.equal(runStatusText('done', false), 'done — in review');
  assert.equal(runStatusText('blocked', false), 'blocked');
  assert.equal(runStatusText(undefined, undefined), 'running');
});

test('cases.json becomes the team sheet: one row per case, structure-bearing values quoted', () => {
  const csv = renderCasesCsv([
    { id: 'C1', title: 'Title, with comma', passes: ['happy', 'edge'], blast: 'high', precondition: 'p', steps: ['a', 'b'], expected: 'e "quoted"', verdict: 'pass', note: 'n' },
    { id: 'C2', title: 't' },
  ]);
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines[0], CASES_HEADER.join(','));
  assert.equal(lines.length, 4, 'the header, C1 over two physical lines (its quoted steps cell holds a newline), and C2');
  assert.match(csv, /"Title, with comma"/);
  assert.match(csv, /"1\. a\n2\. b"/);
  assert.match(csv, /"e ""quoted"""/);
  assert.equal(lines[lines.length - 1], 'C2,t,,,,,,,');
  assert.equal(csvField('plain'), 'plain');
});

test('the result renders its lists and leaves out empty ones', () => {
  const md = renderResultMd(1, 'T', { summary: 'S', mrUrl: 'https://g/mr/1', assumptions: ['A'], regressions: [], openFindings: ['F'], evalNotes: [] });
  assert.match(md, /^# Result — 1 T/);
  assert.match(md, /## Summary\nS/);
  assert.match(md, /## Assumptions\n- A/);
  assert.match(md, /## Open findings\n- F/);
  assert.doesNotMatch(md, /## Regressions|## Eval notes/);
});

test('the evals record renders a round per line, with each round\'s issues under it', () => {
  const md = renderEvalsMd(1, 'T', { iid: 1, rounds: [
    { n: 1, agent: 'solo-design', stage: 'design', attempt: 0, at: '2026-11-24T09:00:00Z', pass: true, issues: [], repaired: false, unresolved: false },
    { n: 2, agent: 'solo-plan', stage: 'plan', attempt: 1, at: 't', pass: false, issues: [{ kind: 'scope', detail: 'no step for the migration' }], repaired: false, unresolved: true },
  ] });
  assert.match(md, /1 of 2 round\(s\) passed or were repaired; 1 unresolved\./);
  assert.match(md, /\| 1 \| design \| solo-design \| 0 \| pass \| 0 \|/);
  assert.match(md, /\| 2 \| plan \| solo-plan \| 1 \| unresolved \| 1 \|/);
  assert.match(md, /## Round 2 — plan \(unresolved\)\n- \*\*scope\*\*: no step for the migration/);
  assert.match(renderEvalsMd(1, 'T', { iid: 1, rounds: [] }), /No stage was graded/);
});

test('a screenshot is captioned by the case its name opens with, else by its stem', () => {
  const cases = [{ id: 'C1', title: 'first', verdict: 'pass' }, { id: 'C10', title: 'tenth', verdict: 'fail' }];
  assert.equal(caseForShot('C1-pass.png', cases)?.title, 'first');
  assert.equal(caseForShot('C10 after.png', cases)?.title, 'tenth');
  assert.equal(caseForShot('C100.png', cases), null, 'C100 is not C10 or C1');
  assert.deepEqual(shotCaption('C1-pass.png', cases), { caption: 'C1 — first (pass)', caseId: 'C1' });
  assert.deepEqual(shotCaption('timing-before.png', cases), { caption: 'timing-before' });
  assert.deepEqual(shotCaption('C1-pass.png', null), { caption: 'C1-pass' });
});

test('the PDF page is a cover then one page per screenshot in order, captions escaped', () => {
  const html = demoPdfHtml({ iid: 1, title: 'T', issueUrl: ISSUE }, [
    { src: 'data:a', caption: 'shows <title>', file: 'a.png' },
    { src: 'data:b', caption: 'b', file: 'b.png', caseId: 'C2' },
  ]);
  assert.equal((html.match(/<section class="page/g) ?? []).length, 3);
  assert.ok(html.indexOf('data:a') < html.indexOf('data:b'));
  assert.match(html, /shows &lt;title&gt;/);
  assert.match(html, /2 \/ 2 · b\.png · C2/);
  assert.match(html, /Run by Oneshot Solo/);
});

test('the service-account JWT is RS256-signed over the drive scope', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwt = signJwt({
    client_email: 'sa@p.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }, 1000);
  const [h, c, s] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(c!, 'base64url').toString());
  assert.equal(claims.iss, 'sa@p.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/drive');
  assert.equal(claims.exp - claims.iat, 3600);
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s!, 'base64url')));
});

test('a credential file is exchanged by its kind: refresh token, or signed service-account assertion', () => {
  const user = tokenRequest({ type: 'authorized_user', client_id: 'c', client_secret: 's', refresh_token: 'r' }, 1);
  assert.equal(user.get('grant_type'), 'refresh_token');
  assert.equal(user.get('refresh_token'), 'r');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sa = tokenRequest({ client_email: 'a@b', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }, 1);
  assert.equal(sa.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.throws(() => tokenRequest({ type: 'authorized_user', client_id: 'c' }, 1), /missing a field/);
  assert.throws(() => tokenRequest({ foo: 1 }, 1), /neither/);
});

test('a person\'s sign-in asks only for drive.file, offline, with PKCE', () => {
  const u = new URL(consentUrl('cid', 'http://127.0.0.1:5555/', 'chal', 'st'));
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://127.0.0.1:5555/');
});

test('a pasted-back sign-in yields its code only when it belongs to this attempt', () => {
  assert.equal(codeFromPasted('http://127.0.0.1:1/?state=st&code=4/abc&scope=x', 'st'), '4/abc');
  assert.equal(codeFromPasted('  4/abc  ', 'st'), '4/abc');
  assert.throws(() => codeFromPasted('http://127.0.0.1:1/?state=other&code=4/abc', 'st'), /different sign-in/);
  assert.throws(() => codeFromPasted('http://127.0.0.1:1/?state=st&error=access_denied', 'st'), /access_denied/);
  assert.throws(() => codeFromPasted('', 'st'), /nothing/);
});

const ROW_BASE: IndexInput = { iid: 9002, title: 'Page titles', issueUrl: ISSUE, attempts: [], files: {} };

test('an index row keeps oneshot\'s columns, links the ticket by its full issue URL and names Solo as the phase', () => {
  const row = indexRow({ ...ROW_BASE });
  assert.equal(row.length, INDEX_HEADER.length);
  assert.equal(row[0], `=HYPERLINK("${ISSUE}","9002")`);
  assert.equal(row[1], "'Page titles");
  assert.equal(row[3], "'solo");
  const withAttempt = indexRow({ ...ROW_BASE, attempts: [{ phase: 'ticket', lap: 2, status: 'ok', startedAt: 1 }] });
  assert.equal(withAttempt[3], "'solo · attempt 2");
});

test('an index row links every artifact that exists and leaves oneshot-only columns blank', () => {
  const row = indexRow({
    ...ROW_BASE,
    files: { plan: { id: 'P' }, testcases: { id: 'T' }, 'demo-pdf': { id: 'D' } },
    mrUrl: 'https://gitlab.arbisoft.com/arbisoft/erp/-/merge_requests/11237',
    folderUrl: 'https://drive.google.com/drive/folders/F',
  });
  const byCol = Object.fromEntries(INDEX_HEADER.map((h, i) => [h, row[i]]));
  assert.equal(byCol.Plan, '=HYPERLINK("https://docs.google.com/document/d/P/edit","Plan")');
  assert.equal(byCol.Research, '');
  assert.equal(byCol['Test cases'], '=HYPERLINK("https://docs.google.com/spreadsheets/d/T/edit","Test cases")');
  assert.equal(byCol['Demo PDF'], '=HYPERLINK("https://drive.google.com/file/d/D/view","Demo PDF")');
  assert.equal(byCol['Demo video'], '');
  assert.match(byCol.MR!, /merge_requests\/11237","https:\/\/gitlab\.arbisoft\.com\/arbisoft\/erp\/-\/merge_requests\/11237"\)$/);
  assert.equal(byCol['Drive folder'], '=HYPERLINK("https://drive.google.com/drive/folders/F","Folder")');
});

test('status reads as a person would say it, and the stamp is the run\'s own last activity', () => {
  assert.equal(indexStatus('done', true), 'merged');
  assert.equal(indexStatus('done', false), 'done');
  assert.equal(indexStatus('blocked'), 'blocked');
  assert.equal(indexStatus(undefined), 'running');
  const attempts = [{ phase: 'ticket' as const, lap: 1, status: 'ok' as const, startedAt: 1, endedAt: Date.UTC(2026, 9, 29, 17, 59) }];
  assert.equal(indexRow({ ...ROW_BASE, attempts, status: 'running' })[4], "'2026-10-29 17:59 UTC");
});

test('a title shaped like a formula is written as text, and quotes cannot break out of a link', () => {
  const row = indexRow({ ...ROW_BASE, title: '=IMPORTXML("http://evil")', issueUrl: 'https://g/x/-/issues/1"),("y' });
  assert.equal(row[1], `'=IMPORTXML("http://evil")`);
  assert.equal(row[0], '=HYPERLINK("https://g/x/-/issues/1""),(""y","9002")');
});

test('the upsert finds the ticket\'s row by its issue URL, not by the iid label', () => {
  const other = 'https://gitlab.arbisoft.com/arbisoft/other/-/issues/9002';
  const col = ['Ticket', `=HYPERLINK("${other}","9002")`, '=HYPERLINK("https://x/-/issues/8878","8878")', `=HYPERLINK("${ISSUE}","9002")`];
  assert.equal(findIndexRow(col, ISSUE), 4);
  assert.equal(findIndexRow(col, `${ISSUE}/`), 4);
  assert.equal(findIndexRow(col, 'https://x/-/issues/1'), null);
  assert.equal(findIndexRow(['Ticket', ISSUE], ISSUE), null, 'the header row and a bare value never match');
});

test('a row read back as Sheets returns it compares equal to what was written', () => {
  const row = indexRow({ ...ROW_BASE, files: { plan: { id: 'P' } } });
  const readBack = row.map((c) => c.replace(/^'/, ''));
  while (readBack[readBack.length - 1] === '') readBack.pop();
  assert.ok(sameRow(readBack, row));
  assert.ok(!sameRow([...readBack.slice(0, 2), 'blocked'], row));
  assert.ok(!sameRow(undefined, row));
});

const MB = 1024 * 1024;

test('every other artifact goes into Files/, in the order given, with a media type from its extension', () => {
  const entries = packEntries(base({ others: [
    { rel: 'notes/timing-after.txt', path: '/r/notes/timing-after.txt', bytes: 10 },
    { rel: 'test-data.json', path: '/r/test-data.json', bytes: 20 },
  ] }));
  const files = entries.filter((e) => e.key.startsWith('file:'));
  assert.deepEqual(files.map((e) => [e.key, e.name, e.mime, e.folder]), [
    ['file:notes/timing-after.txt', 'notes/timing-after.txt', 'text/plain', 'files'],
    ['file:test-data.json', 'test-data.json', 'application/json', 'files'],
  ]);
  assert.equal(files[0]!.convertTo, undefined, 'uploaded as-is');
  assert.deepEqual(files[1]!.source, { kind: 'file', path: '/r/test-data.json' });
  assert.match((entries[0]!.source as { text: string }).text, /- Files\/ \(2 file\(s\)\)/);
  assert.equal(mimeFor('clip.webm'), 'video/webm');
  assert.equal(mimeFor('a.weird'), 'application/octet-stream');
});

test('a file over 100 MB is listed as skipped, not uploaded', () => {
  const entries = packEntries(base({ others: [{ rel: 'big.webm', path: '/r/big.webm', bytes: 150 * MB }, { rel: 'ok.txt', path: '/r/ok.txt', bytes: 1 }] }));
  assert.ok(!entries.some((e) => e.key === 'file:big.webm'));
  assert.ok(entries.some((e) => e.key === 'file:ok.txt'));
  assert.match((entries[0]!.source as { text: string }).text, /- Files\/big\.webm — skipped, 150 MB \(over the 100 MB limit\)/);
});

test('the raw evals sit right after the rendered ones; the run report is never uploaded', () => {
  const entries = packEntries(base({ evals: { iid: 9002, rounds: [] } as never, evalsPath: '/r/evals.json' }));
  const keys = entries.map((e) => e.key);
  assert.equal(keys.indexOf('evals-raw'), keys.indexOf('evals') + 1);
  const raw = entries.find((e) => e.key === 'evals-raw')!;
  assert.deepEqual([raw.name, raw.mime, raw.convertTo], ['09 Stage evals (raw).json', 'application/json', undefined]);
  assert.deepEqual(raw.source, { kind: 'file', path: '/r/evals.json' });
  assert.ok(!packEntries(base()).some((e) => e.key === 'evals-raw'), 'none when there is no evals.json');
  // The report carries the session transcripts: it stays on the desk (docs/GDRIVE.md).
  assert.ok(!keys.includes('report'));
});

test('a handed-off run says so in the README and the index', () => {
  assert.equal(runStatusText('done', false, 9, true), 'done — !9 handed over for review; merging is the team\'s call');
  assert.equal(indexStatus('done', false, true), 'in review');
  assert.equal(indexStatus('done', false), 'done');
  const md = renderReadmeMd(base({ status: 'done', handedOff: true, mrIid: 9, handoffFindings: ['1 case(s) failed: C3'] }), []);
  assert.match(md, /Run status: \*\*done — !9 handed over for review; merging is the team's call\*\*/);
  assert.match(md, /## Look at this before merging\n- 1 case\(s\) failed: C3/);
  assert.doesNotMatch(renderReadmeMd(base({ status: 'done', handedOff: true, mrIid: 9, handoffFindings: [] }), []), /Look at this/);
});

test('Files/ is capped at 200 files and 500 MB in all; the rest is named in the README as skipped', () => {
  const many = Array.from({ length: 205 }, (_, i) => ({ rel: `f${String(i).padStart(3, '0')}.txt`, path: `/r/${i}`, bytes: 1 }));
  const a = packEntries(base({ others: many }));
  assert.equal(a.filter((e) => e.key.startsWith('file:')).length, 200);
  assert.match((a[0]!.source as { text: string }).text, /- Files\/ — 5 more file\(s\) skipped \(over the 200-file, 500 MB limit\)/);
  const heavy = Array.from({ length: 6 }, (_, i) => ({ rel: `v${i}.webm`, path: `/r/v${i}`, bytes: 90 * MB }));
  const b = packEntries(base({ others: heavy }));
  assert.equal(b.filter((e) => e.key.startsWith('file:')).length, 5, '5 × 90 MB fit under 500 MB, the sixth does not');
  assert.match((b[0]!.source as { text: string }).text, /1 more file\(s\) skipped/);
});
