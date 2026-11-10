/**
 * The record of what each dispatched agent was asked and what it answered, and
 * the digest a later session starts from.
 *
 * The conductor writes the ledger, not the model: one section per handoff with
 * the brief, the report and the facts the conductor appended (git, reviewers).
 * A session that begins after a retry, a returning ticket or a compaction has
 * lost the conversation, so it is handed a digest rendered from this file
 * instead of a summary the model wrote about itself.
 *
 * Briefs and reports are agent text, so every body line is indented four
 * spaces. The only un-indented lines in the file are then the ledger's own,
 * and text that looks like a heading (`## 3 · x · y`, `### Report`) cannot
 * start a new entry or section when the file is read back.
 */

/** One dispatch: the brief that went out, the report that came back, and what the conductor added. */
export interface LedgerEntry {
  n: number; agent: string; description: string; status: string;
  startedAt: number; endedAt: number;
  brief: string; report: string; facts: string;
}

const BODY_INDENT = '    ';
const ENTRY_HEADER = /^## (\d+) · (\S+) · (.*)$/;
const TIMES_LINE = /^(\S+) → (\S+) · (.*)$/;
const SECTION_HEADER = /^### (Brief|Report|Facts)$/;
const DEFAULT_ROUTING_LINES = 20;
const ROUTING_LINE = /^(?:(?:wrote|assumed|could not|verdict|evidence|migrations|commit|lint|tests|cases|pass|fail|pre-existing|mr):|step \d+ \||\[(?:BLOCKER|SUGGESTION|NITPICK)\])/i;
const NO_ROUTING_LINES = '(no routing lines in its report)';

const indented = (body: string): string => body.split('\n').map((line) => BODY_INDENT + line).join('\n');

const section = (title: string, body: string): string => `### ${title}\n${indented(body)}\n\n`;

/**
 * One ledger section. The description comes from a model, so any run of
 * whitespace containing a line break becomes one space: a description must not
 * be able to start a line of its own.
 */
export function renderEntry(e: LedgerEntry): string {
  const description = e.description.replace(/\s*[\r\n]\s*/g, ' ');
  const times = `${new Date(e.startedAt).toISOString()} → ${new Date(e.endedAt).toISOString()} · ${e.status}`;
  return `## ${e.n} · ${e.agent} · ${description}\n${times}\n\n`
    + section('Brief', e.brief) + section('Report', e.report) + (e.facts ? section('Facts', e.facts) : '');
}

type Body = 'brief' | 'report' | 'facts';

/** The entries of a ledger file, in file order. Lines outside an entry's indented bodies are ignored. */
export function parseLedger(text: string): LedgerEntry[] {
  const entries: LedgerEntry[] = [];
  const bodies = new Map<LedgerEntry, Record<Body, string[]>>();
  let current: LedgerEntry | undefined;
  let open: Body | undefined;
  let expectTimes = false;
  for (const line of text.split('\n')) {
    if (line.startsWith(BODY_INDENT)) {
      if (current && open) bodies.get(current)![open].push(line.slice(BODY_INDENT.length));
      continue;
    }
    const header = ENTRY_HEADER.exec(line);
    if (header) {
      current = { n: Number(header[1]), agent: header[2]!, description: header[3]!, status: '', startedAt: 0, endedAt: 0, brief: '', report: '', facts: '' };
      entries.push(current);
      bodies.set(current, { brief: [], report: [], facts: [] });
      open = undefined;
      expectTimes = true;
      continue;
    }
    if (!current) continue;
    if (expectTimes) {
      expectTimes = false;
      const times = TIMES_LINE.exec(line);
      if (times) {
        current.startedAt = Date.parse(times[1]!);
        current.endedAt = Date.parse(times[2]!);
        current.status = times[3]!;
      }
      continue;
    }
    const heading = SECTION_HEADER.exec(line);
    if (heading) open = heading[1]!.toLowerCase() as Body;
  }
  for (const entry of entries) {
    const lines = bodies.get(entry)!;
    entry.brief = lines.brief.join('\n');
    entry.report = lines.report.join('\n');
    entry.facts = lines.facts.join('\n');
  }
  return entries;
}

/**
 * The lines of a report the orchestrator's rules act on (artifact paths,
 * commits, findings, verdicts, case results), trimmed and in order. Prose is
 * left out so a digest stays short however much an agent wrote.
 */
export function routingLines(report: string, max = DEFAULT_ROUTING_LINES): string[] {
  return report.split('\n').map((line) => line.trim()).filter((line) => ROUTING_LINE.test(line)).slice(0, max);
}

const ENDED_CLEANLY = 'finished';

/**
 * The text a later session starts from: each handoff with the lines that
 * matter, what is on disk and on the branch, and how an earlier run ended.
 * Empty when there is no handoff to report, so a fresh ticket gets no preamble.
 */
export function digestOf(entries: LedgerEntry[], disk: { artifacts: string[]; commits: string[] }, earlier?: string): string {
  if (entries.length === 0) return '';
  const lines = ['## Handoffs so far'];
  for (const e of entries) {
    lines.push(`${e.n}. ${e.agent} — ${e.description} — ${e.status}`);
    const routing = routingLines(e.report);
    const detail = [...(routing.length > 0 ? routing : [NO_ROUTING_LINES]), ...e.facts.split('\n').filter(Boolean)];
    for (const line of detail) lines.push(`   ${line}`);
  }
  lines.push(`On disk: ${disk.artifacts.length > 0 ? disk.artifacts.join(', ') : 'nothing yet'}`);
  lines.push(`Commits on the branch: ${disk.commits.length > 0 ? disk.commits.join(', ') : 'none'}`);
  if (earlier !== undefined) {
    lines.push(earlier === ENDED_CLEANLY ? 'The earlier run finished; its MR is open.' : `The earlier run stopped: ${earlier}`);
  }
  lines.push('Carry on from here by your rules.');
  return lines.join('\n');
}
