/**
 * The Slack voice — the part of oneshot's that Solo needs.
 *
 * Solo posts no per-phase status card: a run is one session, and its record is
 * the ticket note and the dashboard. What it does post are the needs-action
 * alerts (src/lib/actionalert.ts) and the disk alert (src/lib/diskalert.ts),
 * both to ONESHOT_ACTION_CHANNEL, with the people they concern @mentioned by
 * Slack handle. So this file is oneshot's `slack.ts` cut down to `postTo`, the
 * handle and email lookups, and `verifyAuth` for doctor. Same token variable,
 * same app: one Slack app serves both harnesses.
 *
 * Every function no-ops without SLACK_BOT_TOKEN, so the conductor runs exactly
 * the same with Slack unconfigured — alerts just stay on the console.
 */
import { envOr } from './config.js';
import { log } from './log.js';

const API = 'https://slack.com/api';

/**
 * Every call here sits AWAITED on the path of a run's ending, so an
 * unresponsive slack.com must not hold the conductor on a channel nobody is
 * reading. Reporting must never be able to cost more than the work it reports on.
 */
const CALL_TIMEOUT_MS = 15_000;

/** Warn once per outage, not once per alert. */
let unreachable = false;

function token(): string { return envOr('SLACK_BOT_TOKEN'); }
/** A bot token is set — enough for member lookups and posts to a named channel. */
export function slackTokenSet(): boolean { return Boolean(token()); }

async function call(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CALL_TIMEOUT_MS);
  try {
    // Form-encoded, not JSON: Slack's read-oriented Web API methods parse form
    // bodies only, and chat.postMessage accepts form encoding too, so one
    // encoding covers every method here.
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) {
      if (v === undefined || v === null) continue;
      form.set(k, String(v));
    }
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token()}`,
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: form,
      signal: ctl.signal,
    });
    const json = (await res.json()) as Record<string, unknown>;
    unreachable = false;
    // Report the error CODE only. Slack echoes request fields on some errors,
    // and this line goes to a log file.
    if (!json.ok) log.warn(`slack ${method} failed`, { error: json.error });
    return json;
  } catch (err) {
    // Degrade to exactly the no-token shape: callers already handle a Slack
    // that is not configured, so a Slack that is not answering is the same
    // situation and the run carries on with the console as its only channel.
    if (!unreachable) {
      unreachable = true;
      log.warn('slack is unreachable — alerts stay on this console', { error: (err as Error).message });
    }
    return { ok: false, error: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A Slack member id for a work email, or null. Needs `users:read.email` on the
 * bot token; without it Slack answers `missing_scope`, `call()` logs the code
 * and this returns null, so the alert still posts, unaddressed.
 *
 * Cached per process, INCLUDING the misses: a scope not granted or an address
 * not in the workspace does not change while the conductor is up. A miss
 * caused by the network being down is not cached.
 */
const emailIds = new Map<string, string | null>();

export async function userIdForEmail(email: string): Promise<string | null> {
  if (!slackTokenSet() || !email) return null;
  const key = email.toLowerCase();
  const cached = emailIds.get(key);
  if (cached !== undefined) return cached;
  const res = await call('users.lookupByEmail', { email: key });
  const user = res.user as Record<string, unknown> | undefined;
  const id = res.ok === true && user && typeof user.id === 'string' ? user.id : null;
  if (id !== null || res.error !== 'unreachable') emailIds.set(key, id);
  return id;
}

/**
 * Slack handle (`@name`) → member id, for the whole workspace, built once.
 *
 * The PRIMARY way a person gets mentioned, because at Arbisoft a person's Slack
 * handle is character-identical to their GitLab username, which makes it an
 * exact key needing no scope beyond `users:read`. Handles ONLY: display and
 * real names are never matched, since a fuzzy match mentions the wrong person,
 * which is worse than mentioning nobody.
 *
 * One `users.list` walk per process, shared by every caller in flight (an
 * alert resolves several people at once through Promise.all), and cleared on
 * failure so a later alert retries rather than inheriting a partial roster.
 */
let rosterWalk: Promise<Map<string, string>> | null = null;

async function walkRoster(): Promise<Map<string, string>> {
  const built = new Map<string, string>();
  let cursor = '';
  do {
    const res = await call('users.list', { limit: 200, cursor: cursor || undefined });
    if (res.ok !== true) throw new Error(`users.list: ${String(res.error)}`);
    for (const m of (res.members as Array<Record<string, unknown>>) ?? []) {
      if (m.deleted === true || m.is_bot === true) continue;
      if (typeof m.name === 'string' && typeof m.id === 'string') built.set(m.name.toLowerCase(), m.id);
    }
    const meta = res.response_metadata as Record<string, unknown> | undefined;
    cursor = typeof meta?.next_cursor === 'string' ? meta.next_cursor : '';
  } while (cursor);
  return built;
}

function handleRoster(): Promise<Map<string, string>> {
  if (!rosterWalk) {
    rosterWalk = walkRoster().catch((err) => {
      rosterWalk = null;
      log.warn('could not read the Slack member list — nobody will be @mentioned', { error: (err as Error).message });
      return new Map<string, string>();
    });
  }
  return rosterWalk;
}

export async function userIdForHandle(handle: string): Promise<string | null> {
  if (!slackTokenSet() || !handle) return null;
  return (await handleRoster()).get(handle.toLowerCase()) ?? null;
}

/**
 * One message to a named channel, or a reply in one of its threads. Returns
 * the message's ts, or null when it did not post.
 */
export async function postTo(target: string, text: string, threadTs?: string): Promise<string | null> {
  if (!slackTokenSet() || !target) return null;
  const res = await call('chat.postMessage', {
    channel: target, text, thread_ts: threadTs, unfurl_links: false, unfurl_media: false,
  });
  return res.ok === true && typeof res.ts === 'string' ? res.ts : null;
}

export async function verifyAuth(): Promise<{ ok: boolean; team?: string; user?: string }> {
  if (!token()) return { ok: false };
  const res = await call('auth.test', {});
  return {
    ok: res.ok === true,
    team: typeof res.team === 'string' ? res.team : undefined,
    user: typeof res.user === 'string' ? res.user : undefined,
  };
}
