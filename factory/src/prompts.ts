import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import { parse } from 'yaml';
import { ROOT } from './config.ts';

export type AgentName = 'planner' | 'implementer' | 'reviewer' | 'merger';

/** Agent settings, read from the frontmatter of `factory/prompts/<agent>/system.md`. */
export type AgentSettings = {
  model: string;
  effort?: EffortLevel;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** Built-in tools the agent may not use, such as `Write` for a read-only agent. */
  disallowedTools?: string[];
  /** AI Gateway provider options for gateway models (`provider/model`), sent as CLAUDE_CODE_EXTRA_BODY. */
  providerOptions?: Record<string, unknown>;
};

export type AgentPrompt = AgentSettings & { name: AgentName; system: string };

/** A model ID written as `provider/model`, such as `google/gemini-4-neon`, is served by the Vercel AI Gateway. */
export function isGatewayModel(model: string): boolean {
  return model.includes('/');
}

export const PROMPTS_DIR = resolve(ROOT, 'factory/prompts');

export function splitFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { data: {}, body: text.trim() };
  return { data: (parse(match[1]!) as Record<string, unknown>) ?? {}, body: text.slice(match[0].length).trim() };
}

export function loadAgentPrompt(name: AgentName): AgentPrompt {
  const file = resolve(PROMPTS_DIR, name, 'system.md');
  const { data, body } = splitFrontmatter(readFileSync(file, 'utf8'));
  if (typeof data.model !== 'string') throw new Error(`${file}: frontmatter needs a \`model\``);
  return { ...(data as AgentSettings), name, system: body };
}

/**
 * Renders `factory/prompts/<agent>/<template>.md`. `{{name}}` and `{{name.path}}`
 * are replaced with values from `vars`; a missing value fails loudly so a typo in a
 * prompt never reaches an agent as an empty string.
 */
export function renderTask(name: AgentName, template: string, vars: Record<string, unknown>): string {
  const file = resolve(PROMPTS_DIR, name, `${template}.md`);
  if (!existsSync(file)) throw new Error(`Missing prompt template ${file}`);
  const { body } = splitFrontmatter(readFileSync(file, 'utf8'));
  return body.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
    let value: unknown = vars;
    for (const key of path.split('.')) value = (value as Record<string, unknown> | undefined)?.[key];
    if (value === undefined || value === null) throw new Error(`${file}: no value for {{${path}}}`);
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  });
}
