/**
 * Who this dashboard is. Two harnesses run on one server, each with a
 * dashboard: this one is Solo's, where one Fable orchestrator improvises the
 * handoffs from the agents' reports — a jam. oneshot's is Score: seventeen
 * phases in a fixed order. Every page opens with the name, the character and
 * the host and port it is bound to, so :8787 and :8788 are never confused.
 * The name is one constant, and the operator's to change.
 */
import { envOr } from './config.js';

export const DASHBOARD = {
  name: 'Jam',
  character: 'non-deterministic · one orchestrator',
  accent: '#b7791f',
} as const;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export function topBar(host: string, port: number): string {
  const shown = LOOPBACK.has(host) ? 'localhost' : host;
  return `<div class="topbar">${DASHBOARD.name} · ${DASHBOARD.character} · ${shown}:${port}</div>`;
}

/** The bar for the host and port this process is configured to bind. */
export function currentTopBar(): string {
  return topBar(envOr('ONESHOT_DASHBOARD_HOST', '127.0.0.1'), Number(envOr('ONESHOT_DASHBOARD_PORT', '8787')) || 8787);
}

/** The CSS both pages share for the bar and the amber accent. */
export const TOPBAR_STYLE = `
  :root { --accent: ${DASHBOARD.accent} }
  .topbar { font: 600 .8rem/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .02em; padding: .45rem .75rem;
            margin: 0 0 1.25rem; border-radius: 6px; border-left: 4px solid var(--accent);
            background: color-mix(in srgb, var(--accent) 12%, transparent) }
  .warn { color: var(--accent); font-weight: 600 }`;
