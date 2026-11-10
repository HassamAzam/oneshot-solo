/**
 * Who the orchestrator may dispatch, and which of them a set of changed files
 * calls for.
 *
 * The orchestrator's only tool is the agent dispatch, so its allowlist is the
 * roster: the six stage agents this tool ships, the implement agents and the
 * reviewers the target project's config names. Path patterns come from that
 * same config, which is why the lookups live beside the roster.
 */
import type { AgentsConfig } from '../lib/config.js';

export const ORCHESTRATOR = 'solo-orchestrator';

export const STAGE_AGENTS = ['solo-reproduce', 'solo-design', 'solo-plan', 'solo-cases', 'solo-verify', 'solo-mr'] as const;
export type StageAgent = (typeof STAGE_AGENTS)[number];

/** Every dispatchable agent: the stage agents, then implement agents, then reviewers, each once. */
export function roster(cfg: AgentsConfig): string[] {
  const all = [...STAGE_AGENTS, ...Object.values(cfg.implement), ...cfg.review.map((r) => r.agent)];
  return [...new Set<string>(all)];
}

/** The roster agents this tool does not define in code: the session needs an agent file for each. */
export function fileDefinedAgents(cfg: AgentsConfig): string[] {
  const own: readonly string[] = STAGE_AGENTS;
  return roster(cfg).filter((agent) => !own.includes(agent));
}

/** The orchestrator's complete tool list: the dispatch tool allowlisted to the roster, and its output channel. */
export function orchestratorTools(cfg: AgentsConfig): string[] {
  return [`Agent(${roster(cfg).join(', ')})`, 'StructuredOutput'];
}

/** Glob match on a repo-relative path: `**` crosses directories, `*` stays within one segment. */
export function matchesPattern(path: string, pattern: string): boolean {
  const source = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*/g, (token) => (token === '**/' ? '(?:.*/)?' : token === '**' ? '.*' : '[^/]*'));
  return new RegExp(`^${source}$`).test(path);
}

/** The layer a path belongs to; a path no layer claims goes to the first layer listed. */
export function layerOf(path: string, cfg: AgentsConfig): string {
  const layers = Object.entries(cfg.layers);
  const hit = layers.find(([, patterns]) => patterns.some((p) => matchesPattern(path, p)));
  const [name] = hit ?? layers[0] ?? [''];
  return name;
}

export function isImplementAgent(agent: string, cfg: AgentsConfig): boolean {
  return Object.values(cfg.implement).includes(agent);
}

/** The reviewers whose paths match at least one changed file, in config order. */
export function reviewersFor(changed: string[], cfg: AgentsConfig): string[] {
  return cfg.review
    .filter((r) => changed.some((file) => r.paths.some((p) => matchesPattern(file, p))))
    .map((r) => r.agent);
}
