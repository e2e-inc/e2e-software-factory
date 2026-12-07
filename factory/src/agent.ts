import { query, type McpServerConfig, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { FactoryConfig } from './config.ts';
import { isGatewayModel, type AgentPrompt, type AgentSettings } from './prompts.ts';
import type { Workspace } from './sandbox.ts';
import type { StageTrace } from './trace/recorder.ts';

export type AgentRun<T> = { sessionId: string; output: T; result: SDKResultMessage };

export class AgentError extends Error {
  readonly sessionId: string | undefined;
  constructor(message: string, sessionId: string | undefined) {
    super(message);
    this.sessionId = sessionId;
  }
}

/**
 * How Claude Code reaches a Claude model ID such as `claude-opus-5-5`: an Anthropic API key, an explicit base URL and token,
 * or, with neither, the Vercel AI Gateway's Anthropic-compatible endpoint.
 */
export function claudeAuthEnv(): Record<string, string> {
  const { ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, AI_GATEWAY_API_KEY } = process.env;
  if (ANTHROPIC_API_KEY) return { ANTHROPIC_API_KEY, ...(ANTHROPIC_BASE_URL ? { ANTHROPIC_BASE_URL } : {}) };
  if (ANTHROPIC_AUTH_TOKEN) {
    return { ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY: '', ...(ANTHROPIC_BASE_URL ? { ANTHROPIC_BASE_URL } : {}) };
  }
  if (AI_GATEWAY_API_KEY) {
    return {
      ANTHROPIC_BASE_URL: 'https://ai-gateway.vercel.sh',
      ANTHROPIC_AUTH_TOKEN: AI_GATEWAY_API_KEY,
      ANTHROPIC_API_KEY: '',
    };
  }
  throw new Error('Set ANTHROPIC_API_KEY, or AI_GATEWAY_API_KEY to reach Claude through the Vercel AI Gateway');
}

/** The AI Gateway's Claude Code endpoint, which serves any `provider/model` ID through Anthropic's API shape. */
export const GATEWAY_CLAUDE_CODE_URL = 'https://ai-gateway.vercel.sh/claude-code';

/**
 * How Claude Code reaches an agent's model. A gateway model (`provider/model`, such as GPT or
 * Gemini) always goes through the AI Gateway's `/claude-code` endpoint, even when
 * ANTHROPIC_API_KEY is set, since Anthropic cannot serve it; its `providerOptions` are sent as
 * CLAUDE_CODE_EXTRA_BODY. A Claude model ID uses `claudeAuthEnv()`.
 */
export function agentAuthEnv(agent: AgentSettings): Record<string, string> {
  if (!isGatewayModel(agent.model)) return claudeAuthEnv();
  const key = process.env.AI_GATEWAY_API_KEY;
  if (!key) throw new Error(`Set AI_GATEWAY_API_KEY: ${agent.model} runs through the Vercel AI Gateway`);
  return {
    ANTHROPIC_BASE_URL: GATEWAY_CLAUDE_CODE_URL,
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_API_KEY: '',
    // Non-Anthropic providers (Vertex, Bedrock, OpenAI, ...) reject Anthropic's beta headers.
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    ...(agent.providerOptions
      ? { CLAUDE_CODE_EXTRA_BODY: JSON.stringify({ providerOptions: agent.providerOptions }) }
      : {}),
  };
}

/**
 * Runs one agent: Claude Code, on a Claude model or a gateway model (see `agentAuthEnv`). The Agent SDK runs on the host, the Claude Code process runs in
 * the E2B sandbox, and every message is recorded on the stage's trace.
 */
export async function runAgent<T>(options: {
  agent: AgentPrompt;
  task: string;
  workspace: Workspace;
  config: FactoryConfig;
  stage: StageTrace;
  schema: Record<string, unknown>;
  /** Continue an earlier session of this agent in the same sandbox. */
  resume?: string;
  /** In-process MCP servers whose tools run on the host, for actions that need credentials. */
  tools?: Record<string, McpServerConfig>;
}): Promise<AgentRun<T>> {
  const { agent, workspace, config, stage } = options;
  stage.update({ agent: agent.name, model: agent.model, effort: agent.effort, sandboxId: workspace.id });
  await workspace.refreshTimeout(config.sandbox.timeoutMs);

  const env: Record<string, string> = {
    ...agentAuthEnv(agent),
    // GPT-6 Luna, through the Vercel AI Gateway, runs the agent steps of the e2e tests.
    AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY ?? '',
    APP_URL: workspace.appUrl,
    APP_TRAFFIC_TOKEN: workspace.trafficToken,
    APP_PORT: String(config.e2e.appPort),
    E2E_BROWSER: config.e2e.browsers,
    IS_SANDBOX: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'e2e-software-factory',
    ...(config.e2e.browsers === 'e2b' ? { E2B_API_KEY: process.env.E2B_API_KEY ?? '' } : {}),
    ...stage.run.telemetry.claudeEnv(stage.span, {
      'factory.run_id': stage.run.data.id,
      'factory.issue': String(stage.run.data.issue.number),
      'factory.agent': agent.name,
      'factory.stage': stage.data.id,
    }),
  };

  let sessionId = options.resume;
  let result: SDKResultMessage | undefined;
  const run = query({
    prompt: options.task,
    options: {
      model: agent.model,
      effort: agent.effort,
      maxTurns: agent.maxTurns,
      maxBudgetUsd: agent.maxBudgetUsd,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: agent.system },
      cwd: workspace.repoDir,
      // Load the repository's CLAUDE.md, AGENTS.md pointer, and skills (the e2e skill among them).
      settingSources: ['project'],
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      disallowedTools: agent.disallowedTools,
      strictMcpConfig: true,
      mcpServers: {
        // A live session on the app: screenshots, recordings, and test lines.
        e2e: { type: 'stdio', command: 'pnpm', args: ['exec', 'e2e', 'mcp'] },
        ...options.tools,
      },
      outputFormat: { type: 'json_schema', schema: options.schema },
      resume: options.resume,
      env,
      spawnClaudeCodeProcess: workspace.claudeSpawner((data) => stage.log(`[stderr] ${data}`)),
    },
  });

  try {
    for await (const message of run) {
      stage.record(message);
      if (message.type === 'system' && message.subtype === 'init') sessionId = message.session_id;
      if (message.type === 'result') result = message;
    }
  } catch (error) {
    // After an error result, query() throws; the result itself explains the failure.
    if (!result) throw new AgentError(`${agent.name} crashed: ${(error as Error).message}`, sessionId);
  }

  if (!result) throw new AgentError(`${agent.name} ended without a result`, sessionId);
  if (result.subtype !== 'success') {
    throw new AgentError(`${agent.name} failed: ${result.subtype} ${result.errors.join('; ')}`, sessionId);
  }
  if (result.structured_output === undefined) {
    throw new AgentError(`${agent.name} returned no structured output`, sessionId);
  }
  return { sessionId: result.session_id, output: result.structured_output as T, result };
}
