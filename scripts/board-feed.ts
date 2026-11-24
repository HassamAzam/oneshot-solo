/**
 * `tsx scripts/board-feed.ts <command> [args]` — what the Solo board shows, read and done the
 * way the old dashboard (scripts/serve.ts) read and did it.
 *
 * The Solo board (the oneshot-board app with BOARD_FLAVOR=solo, on :3101) is Solo's one
 * operator UI on the server. It runs this script per request and draws the answer, so the
 * runs index, the run page and the Run box are still served by telemetry.ts, report.ts,
 * queue.ts and serve.ts — nothing of Solo's is re-implemented in the board.
 *
 *   runs                                every run (live first), the queue, the conductor, the Jam identity
 *   queue <iid>                         queue a ticket for the conductor (serve.ts handleRun)
 *   conductor-start                     start the conductor in the background (queue.ts startConductor)
 *   report <iid> [archived] [host:port] one run's page (report.ts), its top bar naming the board's address
 *
 * The answer is one line on stdout, `@@FEED@@ <json>`, so a module that logs on import cannot
 * corrupt it. ONESHOT_ENV_FILE (the server's /etc/oneshot-solo/solo.env) is loaded before any
 * Solo module is imported, because config.ts reads the environment as it loads.
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config as loadEnvFile } from 'dotenv';

export const MARK = '@@FEED@@';

export type Command =
  | { cmd: 'runs' }
  | { cmd: 'queue'; iid: number }
  | { cmd: 'conductor-start' }
  | { cmd: 'report'; iid: number; archived: string | null; host: string | null; port: number | null };

const iidOf = (raw: string | undefined): number => {
  if (!raw || !/^\d{1,9}$/.test(raw) || Number(raw) <= 0) throw new Error(`not a ticket number: ${raw ?? '(none)'}`);
  return Number(raw);
};

/**
 * An archived run's directory name as archiveRun writes it, `<iid>-<runId>`: a plain name
 * that belongs to this ticket. Anything else could name a directory outside RUNS_ARCHIVE.
 */
export function archiveName(iid: number, raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  if (raw !== basename(raw) || raw.includes('..') || !raw.startsWith(`${iid}-`) || !/^[A-Za-z0-9._-]+$/.test(raw)) {
    throw new Error('bad archive name');
  }
  return raw;
}

/** `host:port` as the browser addressed the board, for the report's top bar; null when unreadable. */
export function hostPort(raw: string | undefined): { host: string; port: number } | null {
  const m = /^([A-Za-z0-9.-]{1,253}|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(raw ?? '');
  return m ? { host: m[1]!, port: Number(m[2]) } : null;
}

/** argv after the script name → a command, or an error naming what was wrong. */
export function parse(argv: string[]): Command {
  const [cmd, a, b, c] = argv;
  switch (cmd) {
    case 'runs': return { cmd };
    case 'conductor-start': return { cmd };
    case 'queue': return { cmd, iid: iidOf(a) };
    case 'report': {
      const iid = iidOf(a);
      const hp = hostPort(c);
      return { cmd, iid, archived: archiveName(iid, b), host: hp?.host ?? null, port: hp?.port ?? null };
    }
    default: throw new Error(`unknown command: ${cmd ?? '(none)'} — runs | queue | conductor-start | report`);
  }
}

export async function answer(c: Command): Promise<unknown> {
  if (c.cmd === 'report' && c.host && c.port) {
    // report.ts draws the Jam top bar from these; the board, not the old dashboard, is the address now.
    process.env.ONESHOT_DASHBOARD_HOST = c.host;
    process.env.ONESHOT_DASHBOARD_PORT = String(c.port);
  }
  const config = await import('../src/lib/config.js');
  switch (c.cmd) {
    case 'runs': {
      const { allRuns } = await import('../src/lib/telemetry.js');
      const { conductorLive, queued } = await import('../src/lib/queue.js');
      const { DASHBOARD } = await import('../src/lib/dashboardid.js');
      const all = allRuns();
      let entryLabel = 'Loop';
      try { entryLabel = config.projectConfig().labels.entry; } catch { /* the index still renders */ }
      return {
        runs: [...all.filter((r) => r.live), ...all.filter((r) => !r.live)],
        queued: queued(),
        conductor: conductorLive(),
        tickMs: config.TICK_MS,
        identity: DASHBOARD,
        entryLabel,
      };
    }
    case 'queue': {
      const { handleRun } = await import('./serve.js');
      const out = await handleRun(`iid=${c.iid}`);
      return out.code === 303 ? { queued: c.iid } : { refused: out.body ?? `refused (${out.code})`, code: out.code };
    }
    case 'conductor-start': return (await import('../src/lib/queue.js')).startConductor();
    case 'report': {
      const { buildReportModel, renderHtml } = await import('../src/lib/report.js');
      const dir = c.archived ? join(config.RUNS_ARCHIVE, c.archived) : config.runDir(c.iid);
      const model = existsSync(dir) ? buildReportModel(dir) : null;
      return model ? { code: 200, html: renderHtml(model) } : { code: 404, html: '' };
    }
  }
}

async function main(): Promise<void> {
  const envFile = process.env.ONESHOT_ENV_FILE;
  if (envFile && existsSync(envFile)) loadEnvFile({ path: envFile, quiet: true });
  try {
    const data = await answer(parse(process.argv.slice(2)));
    process.stdout.write(`\n${MARK} ${JSON.stringify({ ok: true, data })}\n`);
  } catch (err) {
    process.stdout.write(`\n${MARK} ${JSON.stringify({ ok: false, error: (err as Error).message })}\n`);
    process.exitCode = 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(entry)).href; } catch { return false; }
}

if (isMain()) void main();
