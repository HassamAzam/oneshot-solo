/**
 * What a ticket's Google Drive folder holds, decided without touching Drive.
 *
 * The folder is the browsable record of one ticket — the Confluence space
 * beside the Jira issue. GitLab notes are a timeline; this is the shelf. Every
 * function here is pure over the run's artifacts so the mapping can be tested
 * without a credential, and `drivesync.ts` only has to resolve, hash and upload
 * what this file says exists.
 *
 * Ported from oneshot, whose runs write a phase artifact per file. A Solo run
 * writes what its agents hand back — the ticket, the reproduction, the design,
 * the plan, cases.json, the verification, the result, the handoff ledger, the
 * evals record and screenshots (src/lib/config.ts artifactFiles) — so the
 * mapping names those, and the README says the run was Solo's. The keys the
 * two harnesses share (`plan`, `testcases`, `demo-pdf`, `readme`) are spelled
 * the same, because both write rows into the one ticket index at the root.
 *
 * Names carry a two-digit prefix so the folder reads top to bottom in the order
 * the run produced them; Drive sorts by name by default and the prefix is the
 * only ordering a reader gets for free. Each entry also carries a stable `key`,
 * which is what the file is found by (as a Drive appProperty) on a later pass —
 * never the name, so a rename in the UI or a changed title never duplicates.
 */
import type { EvalRecord } from './evalsrecord.js';
import type { PhaseRecord } from './journal.js';

export const GOOGLE_DOC = 'application/vnd.google-apps.document';
export const GOOGLE_SHEET = 'application/vnd.google-apps.spreadsheet';
export const GOOGLE_FOLDER = 'application/vnd.google-apps.folder';

/** Subfolder the individual screenshots go into, so the top level stays a readable index. */
export const SHOTS_FOLDER = 'Screenshots';

/** Subfolder for every other file the run's agents wrote into its artifacts dir, uploaded as-is. */
export const FILES_FOLDER = 'Files';

/** A file in artifacts/ larger than this is named in the README as skipped rather than uploaded. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/** How many files Files/ takes, and how many bytes in all; the rest is named in the README as skipped. */
export const MAX_FILES = 200;
export const MAX_FILES_BYTES = 500 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain', '.log': 'text/plain', '.csv': 'text/csv',
  '.html': 'text/html', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webm': 'video/webm',
  '.mp4': 'video/mp4', '.pdf': 'application/pdf',
};

/** The media type a file is uploaded as, by its extension. */
export function mimeFor(name: string): string {
  const m = /\.[^./]+$/.exec(name.toLowerCase());
  return (m && MIME[m[0]]) || 'application/octet-stream';
}

/** How the README and the index name the harness that ran the ticket. */
export const HARNESS = 'Oneshot Solo';

/**
 * Where an entry's bytes come from. `text` is already rendered; `file` is read
 * (and hashed) from disk; `pdf` is assembled from screenshots only when its
 * inputs changed, because launching a browser on every pass is not free.
 */
export type EntrySource =
  | { kind: 'text'; text: string }
  | { kind: 'file'; path: string }
  | { kind: 'pdf'; meta: DemoMeta; shots: Shot[] };

export interface DriveEntry {
  /** Stable identity across passes and runs — stored as the file's appProperty. */
  key: string;
  name: string;
  /** Media type of the bytes uploaded. */
  mime: string;
  /** Set to convert on upload into a native Google Doc or Sheet. */
  convertTo?: string;
  /** Put the file in a subfolder of the ticket folder: Screenshots/ or Files/. */
  folder?: 'shots' | 'files';
  source: EntrySource;
}

export interface DemoMeta { iid: number; title: string; issueUrl: string; summary?: string }

export interface Shot {
  file: string;
  path: string;
  caption: string;
  caseId?: string;
}

/** One case as cases.json carries it: the fields the sheet and the captions read. */
export interface CaseRow {
  id?: unknown; title?: unknown; passes?: unknown; blast?: unknown; precondition?: unknown;
  steps?: unknown; expected?: unknown; verdict?: unknown; note?: unknown;
}

/** Everything the mapping reads — the journal's facts plus each artifact, null when absent. */
export interface PackInput {
  iid: number;
  title: string;
  issueUrl: string;
  status?: string;
  blockedWhy?: string;
  branch?: string;
  mrUrl?: string;
  mrIid?: number;
  merged?: boolean;
  attempts: PhaseRecord[];
  ticketMd: string | null;
  reproMd: string | null;
  designMd: string | null;
  planMd: string | null;
  cases: CaseRow[] | null;
  verifyMd: string | null;
  result: Record<string, unknown> | null;
  ledgerMd: string | null;
  evals: EvalRecord | null;
  shots: Shot[];
  /** Every other file in the artifacts dir (drivesync.ts othersOf), by path relative to it. */
  others: Array<{ rel: string; path: string; bytes: number }>;
  /** The run's evals.json, as written, when it exists. */
  evalsPath: string | null;
  /** The run ended at the open MR, handed to the team. */
  handedOff?: boolean;
  /** What the hand-off's readiness check found. */
  handoffFindings?: string[];
}

/**
 * `<iid> — <title>`. Control characters and runs of whitespace are flattened
 * because a title is model-free but human-typed, and a newline in a Drive name
 * renders as nothing useful. Capped so the column stays readable; the full
 * title is in the README.
 */
export function ticketFolderName(iid: number, title: string): string {
  const clean = String(title ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const capped = clean.length > 110 ? `${clean.slice(0, 109).trimEnd()}…` : clean;
  return capped ? `${iid} — ${capped}` : String(iid);
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (v == null ? '' : String(v)).trim();
const strings = (v: unknown): string[] => list(v).map(str).filter(Boolean);
/** One table cell: single line, pipe-safe. */
const cell = (v: unknown): string => str(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|') || '—';
const stamp = (ms: number | undefined): string => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : '—');

/** One CSV field, quoted whenever the value could be read as structure. */
export function csvField(v: unknown): string {
  const s = Array.isArray(v) ? v.map(str).filter(Boolean).join('\n') : str(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CASES_HEADER = ['ID', 'Title', 'Passes', 'Blast', 'Precondition', 'Steps', 'Expected', 'Verdict', 'Note'];

/** cases.json as the team's sheet: one row per case, steps one per line inside the cell. */
export function renderCasesCsv(cases: CaseRow[]): string {
  const rows = cases.map((c) => [
    c.id, c.title, strings(c.passes).join(', '), c.blast, c.precondition,
    strings(c.steps).map((s, i) => `${i + 1}. ${s}`), c.expected, c.verdict, c.note,
  ].map(csvField).join(','));
  return `${[CASES_HEADER.join(','), ...rows].join('\n')}\n`;
}

/** The result file as prose: what the run said about itself when it handed the MR over. */
export function renderResultMd(iid: number, title: string, r: Record<string, unknown>): string {
  const out: string[] = [`# Result — ${iid} ${title}`, ''];
  if (str(r.mrUrl)) out.push(`Merge request: ${str(r.mrUrl)}`, '');
  if (str(r.summary)) out.push('## Summary', str(r.summary), '');
  if (str(r.blocked)) out.push('## Blocked', str(r.blocked), '');
  const section = (heading: string, items: string[]): void => {
    if (items.length) out.push(`## ${heading}`, ...items.map((a) => `- ${a}`), '');
  };
  section('Assumptions', strings(r.assumptions));
  section('Regressions (not caused by this change)', strings(r.regressions));
  section('Open findings', strings(r.openFindings));
  section('Eval notes', strings(r.evalNotes));
  return `${out.join('\n').trimEnd()}\n`;
}

/** The stage evals: one line per grading round, then every issue a round raised. */
export function renderEvalsMd(iid: number, title: string, e: EvalRecord): string {
  const out: string[] = [`# Stage evals — ${iid} ${title}`, ''];
  const rounds = Array.isArray(e.rounds) ? e.rounds : [];
  if (!rounds.length) {
    out.push('No stage was graded.');
    return `${out.join('\n')}\n`;
  }
  const outcome = (r: EvalRecord['rounds'][number]): string => (r.pass ? 'pass' : r.repaired ? 'repaired' : r.unresolved ? 'unresolved' : 'failed');
  const passed = rounds.filter((r) => r.pass || r.repaired).length;
  out.push(`${passed} of ${rounds.length} round(s) passed or were repaired; ${rounds.filter((r) => r.unresolved).length} unresolved.`, '');
  out.push('| Round | Stage | Agent | Attempt | Outcome | Issues | Graded |', '|---|---|---|---|---|---|---|',
    ...rounds.map((r) => `| ${r.n} | ${cell(r.stage)} | ${cell(r.agent)} | ${r.attempt}${r.earlier ? ' (earlier run)' : ''} | ${outcome(r)} | ${
      (r.issues ?? []).length} | ${cell(r.at)} |`), '');
  for (const r of rounds) {
    const issues = r.issues ?? [];
    if (!issues.length && !r.skipped?.length) continue;
    out.push(`## Round ${r.n} — ${str(r.stage)} (${outcome(r)})`);
    for (const i of issues) out.push(`- **${str(i.kind)}**: ${str(i.detail)}`);
    for (const s of r.skipped ?? []) out.push(`- skipped: ${s}`);
    out.push('');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

/** How the README and the index say the run ended. */
export function runStatusText(status: string | undefined, merged: boolean | undefined, mrIid?: number, handedOff?: boolean): string {
  if (status === 'done') {
    if (merged) return mrIid ? `done — merged !${mrIid}` : 'done — merged';
    if (handedOff) return `done — ${mrIid ? `!${mrIid}` : 'the MR'} handed over for review; merging is the team's call`;
    return mrIid ? `done — !${mrIid} in review` : 'done — in review';
  }
  return status || 'running';
}

/**
 * The folder's front page. It is rewritten on every pass that changes what it
 * says, so it deliberately holds no "synced at" time — that would make every
 * pass an update and bury real revisions in the Doc's history.
 */
export function renderReadmeMd(input: PackInput, contents: string[]): string {
  const out: string[] = [`# ${input.iid} — ${input.title}`, '', `Ticket: ${input.issueUrl}`, '',
    `Run by: **${HARNESS}** — one orchestrator session per ticket, improvising the handoffs between its agents.`];
  if (input.mrUrl) out.push('', `Merge request: ${input.mrUrl}`);
  if (input.branch) out.push('', `Branch: \`${input.branch}\``);
  out.push('', `Run status: **${runStatusText(input.status, input.merged, input.mrIid, input.handedOff)}**`);
  if (input.blockedWhy) out.push('', `Stopped because: ${input.blockedWhy}`);
  if (input.handoffFindings?.length) out.push('', '## Look at this before merging', ...input.handoffFindings.map((f) => `- ${f}`));
  if (contents.length) out.push('', '## In this folder', ...contents.map((c) => `- ${c}`));
  if (input.attempts.length) {
    out.push('', '## Attempts', '| Attempt | Outcome | Model | Turns | Handoffs | Finished |', '|---|---|---|---|---|---|',
      ...input.attempts.map((a) => `| ${a.lap} | ${a.status} | ${cell(a.model)} | ${a.turns ?? '—'} | ${
        a.handoffs?.length ?? '—'} | ${stamp(a.endedAt)} |`));
  }
  out.push('', `_Maintained by ${HARNESS}. Edits made here are overwritten on the next run pass._`);
  return `${out.join('\n')}\n`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The screenshot demo as one printable page: a cover, then one screenshot per
 * page with its caption under it, in the order the files sort — the verify
 * agent names them by case, so that order is the walkthrough. Images are
 * referenced by `src` the caller supplies (a data: URI in practice), so this
 * stays pure and testable.
 */
export function demoPdfHtml(
  meta: DemoMeta,
  shots: Array<{ src: string; caption: string; file: string; caseId?: string }>,
): string {
  const pages = shots.map((s, i) => `
<section class="page">
  <div class="n">${i + 1} / ${shots.length} · ${escapeHtml(s.file)}${s.caseId ? ` · ${escapeHtml(s.caseId)}` : ''}</div>
  <img src="${escapeHtml(s.src)}" alt="${escapeHtml(s.file)}">
  <p class="cap">${escapeHtml(s.caption)}</p>
</section>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(`${meta.iid} demo`)}</title>
<style>
  @page { size: A4 landscape; margin: 12mm; }
  body { font: 11pt -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #1a1a1a; margin: 0; }
  .page { page-break-after: always; break-after: page; display: flex; flex-direction: column; height: 184mm; }
  .page:last-child { page-break-after: auto; break-after: auto; }
  .cover { justify-content: center; }
  .cover h1 { font-size: 22pt; margin: 0 0 6mm; }
  .cover .url { color: #555; margin-bottom: 8mm; word-break: break-all; }
  .n { font-size: 9pt; color: #777; margin-bottom: 3mm; }
  img { max-width: 100%; max-height: 145mm; object-fit: contain; align-self: center; border: 1px solid #ddd; }
  .cap { margin: 4mm 0 0; line-height: 1.4; }
</style></head><body>
<section class="page cover">
  <h1>${escapeHtml(`${meta.iid} — ${meta.title}`)}</h1>
  <div class="url">${escapeHtml(meta.issueUrl)}</div>
  ${meta.summary ? `<p>${escapeHtml(meta.summary)}</p>` : ''}
  <p class="n">${shots.length} screenshot(s), in walkthrough order. Run by ${escapeHtml(HARNESS)}.</p>
</section>${pages}
</body></html>`;
}

/** The case a screenshot belongs to, by the case id its name opens with (`C1-pass.png`, `C02 before.png`). */
export function caseForShot(file: string, cases: CaseRow[] | null): CaseRow | null {
  const m = /^([A-Za-z]+-?\d+)(?=[^A-Za-z0-9]|$)/.exec(file);
  if (!m || !cases) return null;
  const id = m[1]!.toLowerCase();
  return cases.find((c) => str(c.id).toLowerCase() === id) ?? null;
}

/** What a screenshot's page says: its case's title and verdict when the name says which case, else the file's stem. */
export function shotCaption(file: string, cases: CaseRow[] | null): { caption: string; caseId?: string } {
  const c = caseForShot(file, cases);
  const stem = file.replace(/\.[^.]+$/, '');
  if (!c) return { caption: stem };
  const verdict = str(c.verdict);
  return { caption: `${str(c.id)} — ${str(c.title)}${verdict ? ` (${verdict})` : ''}`, caseId: str(c.id) };
}

/**
 * Every file the ticket folder should hold right now, in folder order.
 *
 * An artifact that does not exist simply has no entry: a run that blocked
 * before its plan has a ticket and a README, and the README's contents list
 * says what is there.
 */
export function packEntries(input: PackInput): DriveEntry[] {
  const { iid, title, issueUrl } = input;
  const entries: DriveEntry[] = [];
  const md = (key: string, name: string, text: string): DriveEntry =>
    ({ key, name, mime: 'text/markdown', convertTo: GOOGLE_DOC, source: { kind: 'text', text } });

  if (input.ticketMd) entries.push(md('ticket', '01 Ticket', input.ticketMd));
  if (input.reproMd) entries.push(md('repro', '02 Reproduction', input.reproMd));
  if (input.designMd) entries.push(md('design', '03 Design', input.designMd));
  if (input.planMd) entries.push(md('plan', '04 Plan', input.planMd));
  if (input.cases?.length) {
    entries.push({
      key: 'testcases', name: '05 Test cases', mime: 'text/csv', convertTo: GOOGLE_SHEET,
      source: { kind: 'text', text: renderCasesCsv(input.cases) },
    });
  }
  if (input.verifyMd) entries.push(md('verify', '06 Verification', input.verifyMd));
  if (input.result) entries.push(md('result', '07 Result', renderResultMd(iid, title, input.result)));
  if (input.ledgerMd) entries.push(md('handoffs', '08 Handoffs', input.ledgerMd));
  if (input.evals) entries.push(md('evals', '09 Stage evals', renderEvalsMd(iid, title, input.evals)));
  if (input.evalsPath) {
    entries.push({ key: 'evals-raw', name: '09 Stage evals (raw).json', mime: 'application/json', source: { kind: 'file', path: input.evalsPath } });
  }
  if (input.shots.length) {
    const summary = typeof input.result?.summary === 'string' ? input.result.summary : undefined;
    entries.push({
      key: 'demo-pdf', name: '10 Demo — screenshots.pdf', mime: 'application/pdf',
      source: { kind: 'pdf', meta: { iid, title, issueUrl, summary }, shots: input.shots },
    });
  }
  for (const s of input.shots) {
    entries.push({
      key: `shot:${s.file}`, name: s.file, mime: s.file.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
      folder: 'shots', source: { kind: 'file', path: s.path },
    });
  }
  const tooBig = input.others.filter((o) => o.bytes > MAX_FILE_BYTES);
  const fits: typeof input.others = [];
  let over = 0;
  let total = 0;
  for (const o of input.others) {
    if (o.bytes > MAX_FILE_BYTES) continue;
    if (fits.length >= MAX_FILES || total + o.bytes > MAX_FILES_BYTES) { over += 1; continue; }
    fits.push(o);
    total += o.bytes;
  }
  for (const o of fits) {
    entries.push({ key: `file:${o.rel}`, name: o.rel, mime: mimeFor(o.rel), folder: 'files', source: { kind: 'file', path: o.path } });
  }

  const contents = entries.filter((e) => !e.folder).map((e) => e.name);
  if (input.shots.length) contents.push(`${SHOTS_FOLDER}/ (${input.shots.length} image(s))`);
  if (fits.length) contents.push(`${FILES_FOLDER}/ (${fits.length} file(s))`);
  for (const o of tooBig) contents.push(`${FILES_FOLDER}/${o.rel} — skipped, ${Math.round(o.bytes / (1024 * 1024))} MB (over the 100 MB limit)`);
  if (over) contents.push(`${FILES_FOLDER}/ — ${over} more file(s) skipped (over the ${MAX_FILES}-file, ${MAX_FILES_BYTES / (1024 * 1024)} MB limit)`);
  if (input.mrUrl) contents.push(`Merge request: ${input.mrUrl}`);
  entries.unshift(md('readme', '00 README', renderReadmeMd(input, contents)));
  return entries;
}

// ------------------------------------------------------------- ticket index

/**
 * The one spreadsheet at the root that lists every ticket — the board view of
 * the shelf. One row per ticket, found again by its issue URL, so a re-run, a
 * renamed title or a second desk rewrites the row instead of adding one.
 *
 * The sheet and its columns are oneshot's: both harnesses write into the same
 * one, so a row is readable whichever wrote it. Solo fills "Current phase" with
 * its own name and the attempt, and leaves the columns for files it has no
 * counterpart of (Research, Demo video) blank.
 */
export const INDEX_NAME = 'Oneshot ticket index';
export const INDEX_HEADER = [
  'Ticket', 'Title', 'Status', 'Current phase', 'Last updated',
  'Plan', 'Research', 'Test cases', 'Demo PDF', 'Demo video', 'MR', 'Drive folder',
];

export interface IndexInput {
  iid: number;
  title: string;
  issueUrl: string;
  status?: string;
  merged?: boolean;
  handedOff?: boolean;
  attempts: PhaseRecord[];
  createdAt?: number;
  stoppedAt?: number;
  mrUrl?: string;
  folderUrl?: string;
  /** Drive file id per entry key — `journal.drive.files`. */
  files: Record<string, { id: string }>;
}

/**
 * The status a reader of the index wants, from the journal's. `done` without a
 * merge is a run that finished short of merging (the MR handed over for review).
 */
export function indexStatus(status: string | undefined, merged?: boolean, handedOff?: boolean): string {
  if (status === 'done') return merged ? 'merged' : handedOff ? 'in review' : 'done';
  return status || 'running';
}

/** A Sheets formula string literal. */
const lit = (s: string): string => `"${s.replace(/"/g, '""')}"`;
const link = (url: string, label: string): string => `=HYPERLINK(${lit(url)},${lit(label)})`;
/**
 * A plain cell, forced to text. The apostrophe stops Sheets reading a title
 * that begins with `=`, `+`, `-` or `@` as a formula (the CSV-injection shape)
 * and stops it turning "2026-11-10 09:00 UTC" into a date serial — either of
 * which would also make the row never compare equal to what was written.
 */
const text = (s: string): string => (s ? `'${s}` : '');

function utcStamp(ms: number | undefined): string {
  return ms ? `${new Date(ms).toISOString().replace('T', ' ').slice(0, 16)} UTC` : '';
}

/**
 * One ticket's row. "Last updated" is the run's own last activity, not the
 * time of the pass — so a pass with nothing new produces the identical row and
 * costs no write.
 */
export function indexRow(input: IndexInput): string[] {
  const f = input.files;
  const doc = (k: string): string => (f[k] ? `https://docs.google.com/document/d/${f[k]!.id}/edit` : '');
  const sheet = (k: string): string => (f[k] ? `https://docs.google.com/spreadsheets/d/${f[k]!.id}/edit` : '');
  const file = (k: string): string => (f[k] ? `https://drive.google.com/file/d/${f[k]!.id}/view` : '');
  const cellLink = (url: string, label: string): string => (url ? link(url, label) : '');
  const last = input.attempts[input.attempts.length - 1];
  const latest = Math.max(input.createdAt ?? 0, input.stoppedAt ?? 0, ...input.attempts.map((a) => a.endedAt || a.startedAt || 0));
  return [
    link(input.issueUrl, String(input.iid)),
    text(input.title),
    text(indexStatus(input.status, input.merged, input.handedOff)),
    text(last ? `solo · attempt ${last.lap}` : 'solo'),
    text(utcStamp(latest || undefined)),
    cellLink(doc('plan'), 'Plan'),
    '',
    cellLink(sheet('testcases'), 'Test cases'),
    cellLink(file('demo-pdf'), 'Demo PDF'),
    '',
    input.mrUrl ? link(input.mrUrl, input.mrUrl) : '',
    cellLink(input.folderUrl ?? '', 'Folder'),
  ];
}

/**
 * The 1-based sheet row holding `issueUrl`, from column A read with formulas
 * (row 1 is the header). Matched on the issue URL inside the HYPERLINK, never
 * on the label alone: two projects can share an iid, and the URL is the
 * ticket's real identity. Null when the ticket has no row yet.
 */
export function findIndexRow(columnA: string[], issueUrl: string): number | null {
  const want = issueUrl.replace(/\/+$/, '');
  for (let i = 1; i < columnA.length; i++) {
    const m = /^=HYPERLINK\("((?:[^"]|"")*)"/i.exec(String(columnA[i] ?? '').trim());
    if (m && m[1]!.replace(/""/g, '"').replace(/\/+$/, '') === want) return i + 1;
  }
  return null;
}

/**
 * Whether the row as read back (formulas, trailing blanks trimmed by Sheets)
 * already says what `row` would write. The text apostrophe is not part of what
 * Sheets returns, so it is dropped before comparing.
 */
export function sameRow(existing: string[] | undefined, row: string[]): boolean {
  const norm = (r: string[]): string[] => {
    const out = r.map((c) => String(c ?? '').replace(/^'/, ''));
    while (out.length && out[out.length - 1] === '') out.pop();
    return out;
  };
  return JSON.stringify(norm(existing ?? [])) === JSON.stringify(norm(row));
}
