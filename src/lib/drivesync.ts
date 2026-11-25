/**
 * Keep a ticket's Google Drive folder in step with its run directory.
 *
 * It is code, not a phase, and it RECONCILES: a pass maps the run's artifacts
 * to the files the folder should hold (`drivepack.ts`), hashes each one, and
 * uploads only what is new or changed since the hash recorded in
 * `journal.drive`. A re-run that rewrites the plan replaces the plan Doc in
 * place (Drive keeps the old one as a revision); a pass with nothing new makes
 * no Drive call past the folder lookup it has already cached.
 *
 * Identity lives in Drive, not only in the journal: the ticket folder carries
 * `appProperties.oneshotTicket = <project>:<iid>` and each file `oneshotKey`.
 * A ticket's second run starts with a fresh journal (`archiveRun` moves the
 * first aside) and still finds the same folder and the same files, so a re-run
 * never duplicates — and a ticket oneshot ran too shares its folder, with the
 * README naming which harness wrote the current contents.
 *
 * Solo has one session per ticket, so the conductor syncs once, when the run
 * ends (src/ticket/run.ts); `npm run drive:sync` does it by hand. Off unless
 * both ONESHOT_GDRIVE_ROOT and ONESHOT_GDRIVE_CREDENTIALS are set, and never
 * throws: Drive is a shelf for people to browse, so a refused upload is logged
 * and the run's outcome stands.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { DRY_RUN, PROJECT_TARGET, artifactDir, artifactFiles, envOr, expandPath, runDir, type ArtifactFiles } from './config.js';
import { EVALS_FILE, readEvals } from './evalsrecord.js';
import { buildReportModel, renderHtml } from './report.js';
import { Drive, DriveError } from './gdrive.js';
import {
  FILES_FOLDER, GOOGLE_SHEET, INDEX_HEADER, INDEX_NAME, SHOTS_FOLDER, demoPdfHtml, findIndexRow, indexRow, packEntries, sameRow,
  shotCaption, ticketFolderName,
  type CaseRow, type DemoMeta, type DriveEntry, type PackInput, type Shot,
} from './drivepack.js';
import { readJournal, updateJournal, type DriveLedger, type RunJournal } from './journal.js';
import { log } from './log.js';

export type { DriveLedger } from './journal.js';

export function driveConfig(): { root: string; credentials: string } | null {
  const root = envOr('ONESHOT_GDRIVE_ROOT').trim();
  const cred = envOr('ONESHOT_GDRIVE_CREDENTIALS').trim();
  if (!root || !cred) return null;
  return { root, credentials: expandPath(cred) };
}

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

const readText = (path: string): string | null => {
  try { return existsSync(path) ? readFileSync(path, 'utf8') : null; } catch { return null; }
};

const readJson = <T>(path: string): T | null => {
  const text = readText(path);
  if (text === null) return null;
  try { return JSON.parse(text) as T; } catch { return null; }
};

const SHOT_FILE = /\.(png|jpe?g)$/i;

/**
 * The screenshots in the run's artifacts dir, in name order, each captioned by
 * its case when the name says which. A dotfile is never a screenshot: a run dir
 * carried over from a Mac brings `._name.png` resource forks along.
 */
function shotsOf(dir: string, cases: CaseRow[] | null): Shot[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => SHOT_FILE.test(f) && !f.startsWith('.')).sort()
    .map((file) => ({ file, path: join(dir, file), ...shotCaption(file, cases) }));
}

/**
 * Every file under the artifacts dir that no numbered entry or screenshot
 * already carries, by path relative to the dir, in name order: what the agents
 * wrote besides the contract's files (test data, timings, a recording). Skipped:
 * any path with a dotted segment (`.DS_Store`, `._x.png` resource forks from a
 * Mac), the named artifact files, and top-level screenshots (shotsOf has them).
 */
export function othersOf(dir: string, files: ArtifactFiles): Array<{ rel: string; path: string; bytes: number }> {
  if (!existsSync(dir)) return [];
  const named = new Set(Object.values(files).map((p) => basename(p)));
  const out: Array<{ rel: string; path: string; bytes: number }> = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      if (name.startsWith('.')) continue;
      const path = join(at, name);
      let st;
      try { st = statSync(path); } catch { continue; }
      if (st.isDirectory()) { walk(path); continue; }
      if (!st.isFile()) continue;
      const top = at === dir;
      if (top && (named.has(name) || SHOT_FILE.test(name))) continue;
      out.push({ rel: relative(dir, path).split(sep).join('/'), path, bytes: st.size });
    }
  };
  walk(dir);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

const renderReport = (iid: number): string | null => {
  const model = buildReportModel(runDir(iid));
  return model ? renderHtml(model) : null;
};

/** The run's report page, or null when it cannot be built — never a reason to stop the pass. */
export function reportOf(iid: number, render: (iid: number) => string | null = renderReport): string | null {
  try {
    return render(iid);
  } catch (err) {
    log.warn(`drive: run report for #${iid} not built`, { error: (err as Error).message.slice(0, 160) });
    return null;
  }
}

/** Every artifact the run left behind, read from `state/runs/<iid>/` for `packEntries`. */
export function packInputFor(j: RunJournal): PackInput {
  const iid = j.iid;
  const dir = artifactDir(iid);
  const files = artifactFiles(dir, iid);
  const rawCases = readJson<unknown>(files.cases);
  const cases = Array.isArray(rawCases) ? rawCases.filter((c): c is CaseRow => !!c && typeof c === 'object') : null;
  const evals = readEvals(runDir(iid));
  const rawResult = readJson<unknown>(files.result);
  return {
    iid,
    title: j.title,
    issueUrl: j.url,
    status: j.status,
    blockedWhy: j.blockedWhy,
    branch: j.branch,
    mrUrl: j.mrUrl,
    mrIid: j.mrIid,
    merged: j.merged,
    attempts: j.phases ?? [],
    ticketMd: readText(files.ticket),
    reproMd: readText(files.repro),
    designMd: readText(files.design),
    planMd: readText(files.plan),
    cases,
    verifyMd: readText(files.verify),
    result: rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult) ? rawResult as Record<string, unknown> : null,
    ledgerMd: readText(files.ledger),
    evals: evals && evals !== 'unreadable' ? evals : null,
    shots: shotsOf(dir, cases),
    others: othersOf(dir, files),
    evalsPath: existsSync(join(runDir(iid), EVALS_FILE)) ? join(runDir(iid), EVALS_FILE) : null,
    reportHtml: reportOf(iid),
    handedOff: j.handedOff,
    handoffFindings: j.handoffFindings,
  };
}

function hashOf(e: DriveEntry): string {
  const s = e.source;
  if (s.kind === 'text') return sha(s.text);
  if (s.kind === 'file') return sha(readFileSync(s.path));
  return sha(JSON.stringify({
    meta: s.meta,
    shots: s.shots.map((x) => [x.file, x.caption, x.caseId ?? '', sha(readFileSync(x.path))]),
  }));
}

/** Render the screenshot demo to PDF in a headless browser. Null on any failure — the pass carries on. */
async function buildPdf(meta: DemoMeta, shots: Shot[]): Promise<Buffer | null> {
  let browser: { close(): Promise<void> } | null = null;
  try {
    const { chromium } = await import('playwright');
    const b = await chromium.launch();
    browser = b;
    const page = await b.newPage();
    const html = demoPdfHtml(meta, shots.map((s) => ({
      src: `data:${s.file.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg'};base64,${readFileSync(s.path).toString('base64')}`,
      caption: s.caption, file: s.file, caseId: s.caseId,
    })));
    await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
    return await page.pdf({ printBackground: true, preferCSSPageSize: true });
  } catch (err) {
    log.warn('drive: demo PDF not built', { error: (err as Error).message.slice(0, 160) });
    return null;
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

async function bytesOf(e: DriveEntry): Promise<Buffer | null> {
  const s = e.source;
  if (s.kind === 'text') return Buffer.from(s.text, 'utf8');
  if (s.kind === 'file') return readFileSync(s.path);
  return buildPdf(s.meta, s.shots);
}

async function ensureFolder(
  drive: Drive, parent: string, cachedId: string | undefined, key: string, value: string, name: string, description?: string,
): Promise<{ id: string; url?: string; created: boolean }> {
  if (cachedId) return { id: cachedId, created: false };
  const found = await drive.findByProperty(parent, key, value);
  if (found) return { id: found.id, url: found.webViewLink, created: false };
  const made = await drive.createFolder(parent, name, { [key]: value }, description);
  return { id: made.id, url: made.webViewLink, created: true };
}

/** The index spreadsheet's id, once found or made — it lives at the root, not in any one journal. */
let indexId: string | undefined;

/** Column letter of the index's last column (12 columns → L). */
const LAST_COL = String.fromCharCode(64 + INDEX_HEADER.length);

/**
 * Upsert ticket `j`'s row in the root's index spreadsheet. The sheet is made by
 * this app (a Drive upload converted to a Sheet), which is what keeps it inside
 * the `drive.file` scope. A row that already says the same thing is not
 * rewritten, so a quiet pass reads two ranges and writes nothing.
 */
async function updateIndex(drive: Drive, root: string, j: RunJournal, ledger: DriveLedger): Promise<void> {
  if (!indexId) {
    const found = await drive.findByProperty(root, 'oneshotKey', 'ticket-index');
    indexId = found?.id ?? (await drive.upload({
      parent: root, name: INDEX_NAME, mime: 'text/csv', convertTo: GOOGLE_SHEET,
      props: { oneshotKey: 'ticket-index' }, content: Buffer.from(`${INDEX_HEADER.join(',')}\n`),
    })).id;
  }
  const row = indexRow({
    iid: j.iid, title: j.title, issueUrl: j.url, status: j.status, merged: j.merged, handedOff: j.handedOff,
    attempts: j.phases ?? [], createdAt: j.createdAt, stoppedAt: j.stoppedAt,
    mrUrl: j.mrUrl, folderUrl: ledger.folderUrl, files: ledger.files,
  });
  const colA = (await drive.sheetRead(indexId, 'A:A')).map((r) => r[0] ?? '');
  const at = findIndexRow(colA, j.url);
  if (at === null) {
    await drive.sheetAppend(indexId, `A:${LAST_COL}`, [row]);
    return;
  }
  const range = `A${at}:${LAST_COL}${at}`;
  if (sameRow((await drive.sheetRead(indexId, range))[0], row)) return;
  await drive.sheetWrite(indexId, range, [row]);
}

/** Consecutive upload failures after which a pass gives up — a bad credential fails every call alike. */
const GIVE_UP_AFTER = 3;

/**
 * Bring ticket `iid`'s Drive folder up to date with its run directory.
 * Never throws; returns the folder URL when it has one (for the CLI and logs).
 */
export async function syncDrive(iid: number): Promise<string | null> {
  const cfg = driveConfig();
  if (!cfg) return null;
  if (DRY_RUN) return null;
  const j = readJournal(iid);
  if (!j) return null;
  const ledger: DriveLedger = { files: {}, ...(j.drive ?? {}) };
  const save = (): void => { updateJournal(iid, { drive: ledger }); };
  try {
    if (!existsSync(cfg.credentials) || !statSync(cfg.credentials).isFile()) {
      log.warn('drive: ONESHOT_GDRIVE_CREDENTIALS does not name a readable file — skipping');
      return null;
    }
    const drive = new Drive(cfg.credentials);
    const name = ticketFolderName(iid, j.title);
    const project = j.project ?? PROJECT_TARGET;
    const folder = await ensureFolder(drive, cfg.root, ledger.folderId, 'oneshotTicket', `${project}:${iid}`, name, j.url);
    if (!ledger.folderId) {
      ledger.folderId = folder.id;
      ledger.folderUrl = folder.url ?? (await drive.get(folder.id)).webViewLink;
      ledger.folderName = name;
      save();
      if (folder.created) log.ok(`drive: folder for #${iid} → ${ledger.folderUrl}`);
    } else if (ledger.folderName !== name) {
      await drive.patchMeta(ledger.folderId, { name, description: j.url });
      ledger.folderName = name;
      save();
    }

    let failures = 0;
    let uploaded = 0;
    for (const e of packEntries(packInputFor(j))) {
      if (failures >= GIVE_UP_AFTER) break;
      try {
        const hash = hashOf(e);
        const prev = ledger.files[e.key];
        if (prev?.hash === hash) continue;
        const content = await bytesOf(e);
        if (!content) continue;
        let parent = ledger.folderId!;
        if (e.folder === 'shots') {
          const shots = await ensureFolder(drive, parent, ledger.shotsFolderId, 'oneshotKey', 'shots', SHOTS_FOLDER);
          if (ledger.shotsFolderId !== shots.id) { ledger.shotsFolderId = shots.id; save(); }
          parent = shots.id;
        } else if (e.folder === 'files') {
          const files = await ensureFolder(drive, parent, ledger.filesFolderId, 'oneshotKey', 'files', FILES_FOLDER);
          if (ledger.filesFolderId !== files.id) { ledger.filesFolderId = files.id; save(); }
          parent = files.id;
        }
        const id = prev?.id ?? (await drive.findByProperty(parent, 'oneshotKey', e.key))?.id;
        const opts = { parent, name: e.name, mime: e.mime, convertTo: e.convertTo, props: { oneshotKey: e.key }, content };
        let file;
        try {
          file = await drive.upload({ ...opts, id });
        } catch (err) {
          // Someone deleted the file by hand: recreate it rather than fail forever on a dead id.
          if (!(id && err instanceof DriveError && err.status === 404)) throw err;
          file = await drive.upload(opts);
        }
        ledger.files[e.key] = { id: file.id, hash };
        save();
        uploaded += 1;
        failures = 0;
      } catch (err) {
        failures += 1;
        log.warn(`drive: ${e.key} not uploaded`, { iid, error: (err as Error).message.slice(0, 200) });
      }
    }
    if (uploaded) log.ok(`drive: #${iid} — ${uploaded} file(s) updated`, { folder: ledger.folderUrl });
    // Its own try: a Sheets refusal (the API not enabled on the client's
    // project, say) must not read as the folder having failed.
    try {
      await updateIndex(drive, cfg.root, j, ledger);
    } catch (err) {
      // Deleted by hand: forget it, and the next pass finds or makes another.
      if (err instanceof DriveError && err.status === 404) indexId = undefined;
      log.warn('drive: ticket index not updated', { iid, error: (err as Error).message.slice(0, 200) });
    }
    return ledger.folderUrl ?? null;
  } catch (err) {
    log.warn('drive: sync pass failed', { iid, error: (err as Error).message.slice(0, 200) });
    return ledger.folderUrl ?? null;
  }
}
