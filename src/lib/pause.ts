/**
 * The worker's stop switch: `state/PAUSE`. While it exists the worker claims
 * nothing (src/conductor/worker.ts); the watcher keeps queueing. An operator
 * touches it by hand; the conductor writes it, with the reason, when a problem
 * is the machine's or the account's rather than a ticket's — every ticket would
 * hit it, so running the next one would only fail it too. A person fixes the
 * machine and removes the file.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PAUSE } from './config.js';
import { log } from './log.js';

/** Pause the worker, saying why. */
export function pauseWorker(reason: string): void {
  mkdirSync(dirname(PAUSE), { recursive: true });
  writeFileSync(PAUSE, `${new Date().toISOString()} ${reason}\n`);
  log.error(`worker paused (state/PAUSE): ${reason} — remove the file once the machine is fixed`);
}

/** Why the worker is paused, or null when it is not. An empty file — a bare `touch` — reads as `paused`. */
export function pauseReason(): string | null {
  if (!existsSync(PAUSE)) return null;
  let text = '';
  try { text = readFileSync(PAUSE, 'utf8').trim(); } catch { /* unreadable: still paused */ }
  return text.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, '') || 'paused';
}
