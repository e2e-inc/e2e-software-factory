import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { CommandExitError, Sandbox, type CommandHandle } from 'e2b';
import type { FactoryConfig } from './config.ts';

export type ExecResult = { exitCode: number; stdout: string; stderr: string };

const SANDBOX_CLAUDE = '/usr/local/bin/claude';
// Environment the host must never forward into the sandbox's Claude Code process.
const HOST_ONLY_ENV = new Set(['PATH', 'HOME', 'PWD', 'OLDPWD', 'SHELL', 'TMPDIR', 'USER', 'LOGNAME', 'TERM']);

export function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** One E2B sandbox holding a clone of the repository. */
export class Workspace {
  readonly sandbox: Sandbox;
  readonly repoDir: string;
  readonly appUrl: string;
  private readonly config: FactoryConfig;
  private readonly githubToken: string;
  private readonly repo: string;

  private constructor(sandbox: Sandbox, config: FactoryConfig, repo: string, githubToken: string) {
    this.sandbox = sandbox;
    this.config = config;
    this.repoDir = config.sandbox.repoDir;
    this.repo = repo;
    this.githubToken = githubToken;
    this.appUrl =
      config.e2e.browsers === 'e2b'
        ? `https://${sandbox.getHost(config.e2e.appPort)}`
        : `http://localhost:${config.e2e.appPort}`;
  }

  static async create(options: {
    config: FactoryConfig;
    repo: string;
    githubToken: string;
    metadata: Record<string, string>;
  }): Promise<Workspace> {
    const sandbox = await Sandbox.create(options.config.sandbox.template, {
      timeoutMs: options.config.sandbox.timeoutMs,
      metadata: options.metadata,
      // The app's URL stays private: the e2e browser sends the traffic access token with each request.
      network: { allowPublicTraffic: false },
    });
    return new Workspace(sandbox, options.config, options.repo, options.githubToken);
  }

  /** Header value that lets a browser outside the sandbox reach the app through its private URL. */
  get trafficToken(): string {
    return this.sandbox.trafficAccessToken ?? '';
  }

  get id(): string {
    return this.sandbox.sandboxId;
  }

  /** Only the browser, private app and verification model settings needed by e2e. */
  get e2eEnv(): Record<string, string> {
    const { appPort, browsers } = this.config.e2e;
    return {
      APP_URL: this.appUrl,
      APP_PORT: String(appPort),
      APP_TRAFFIC_TOKEN: this.trafficToken,
      E2E_BROWSER: browsers,
      AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY ?? '',
      ...(browsers === 'e2b' ? { E2B_API_KEY: process.env.E2B_API_KEY ?? '' } : {}),
    };
  }

  /** Run the same uncached suite for smoke tests and pull request verification. */
  async runE2e() {
    await this.refreshTimeout(this.config.sandbox.timeoutMs);
    const command = `${this.config.e2e.command} --no-cache`;
    const result = await this.exec(command, { timeoutMs: 20 * 60 * 1000, envs: this.e2eEnv });
    return { command, ...result };
  }

  /** Runs a shell command in the sandbox and returns its output without throwing on a non-zero exit. */
  async exec(
    command: string,
    options: { cwd?: string; envs?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    try {
      const result = await this.sandbox.commands.run(command, {
        cwd: options.cwd ?? this.repoDir,
        envs: options.envs,
        timeoutMs: options.timeoutMs ?? 10 * 60 * 1000,
      });
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      if (error instanceof CommandExitError) {
        return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
      }
      throw error;
    }
  }

  async execOrThrow(command: string, options: { cwd?: string; envs?: Record<string, string> } = {}): Promise<string> {
    const result = await this.exec(command, options);
    if (result.exitCode !== 0) {
      const output = tail(result.stderr || result.stdout);
      throw new Error(`\`${this.redact(command)}\` exited with ${result.exitCode}\n${this.redact(output)}`);
    }
    return result.stdout;
  }

  private get gitAuth(): string {
    const basic = Buffer.from(`x-access-token:${this.githubToken}`).toString('base64');
    return `-c http.https://github.com/.extraheader=${shellQuote(`AUTHORIZATION: basic ${basic}`)}`;
  }

  /** Hides the credentials that commands in this sandbox receive. */
  redact(text: string): string {
    const basic = Buffer.from(`x-access-token:${this.githubToken}`).toString('base64');
    const { AI_GATEWAY_API_KEY = '', E2B_API_KEY = '' } = this.e2eEnv;
    return (
      [basic, this.githubToken, AI_GATEWAY_API_KEY, E2B_API_KEY, this.trafficToken]
        // Clients trim their keys, so a command can print one without the newline it was configured with.
        .flatMap((secret) => [secret, secret.trim()])
        .filter(Boolean)
        .reduce((clean, secret) => clean.replaceAll(secret, '***'), text)
    );
  }

  /**
   * Runs a git command that talks to GitHub. The token goes into this one command only,
   * so the agents, which share the sandbox, never see it in their environment or git config.
   */
  async gitRemote(args: string): Promise<string> {
    return this.execOrThrow(`git ${this.gitAuth} ${args}`);
  }

  async clone(branch: string): Promise<void> {
    await this.execOrThrow(
      `git ${this.gitAuth} clone --branch ${shellQuote(branch)} https://github.com/${this.repo}.git ${shellQuote(this.repoDir)}`,
      { cwd: '/home/user' },
    );
  }

  async refreshTimeout(timeoutMs: number): Promise<void> {
    await this.sandbox.setTimeout(timeoutMs).catch(() => undefined);
  }

  /** Copies a directory out of the sandbox into a local directory. */
  async download(paths: string[], localDir: string): Promise<boolean> {
    const existing: string[] = [];
    for (const path of paths) {
      if ((await this.exec(`test -e ${shellQuote(path)}`)).exitCode === 0) existing.push(path);
    }
    if (existing.length === 0) return false;
    const archive = `/tmp/factory-download-${Date.now()}.tgz`;
    await this.execOrThrow(`tar czf ${archive} ${existing.map(shellQuote).join(' ')}`);
    const bytes = await this.sandbox.files.read(archive, { format: 'bytes' });
    mkdirSync(localDir, { recursive: true });
    const localArchive = join(localDir, '.download.tgz');
    writeFileSync(localArchive, bytes);
    execFileSync('tar', ['xzf', localArchive, '-C', localDir]);
    execFileSync('rm', [localArchive]);
    return true;
  }

  async readFile(path: string): Promise<Uint8Array> {
    return this.sandbox.files.read(path.startsWith('/') ? path : `${this.repoDir}/${path}`, { format: 'bytes' });
  }

  async kill(): Promise<void> {
    await this.sandbox.kill().catch(() => undefined);
  }

  /**
   * Adapter for the Agent SDK's `spawnClaudeCodeProcess`: the SDK stays on the host
   * (so tracing, structured output, and in-process MCP tools work as usual), while
   * the Claude Code process, and every tool call it makes, runs inside the sandbox.
   */
  claudeSpawner(onStderr?: (data: string) => void): (options: SpawnOptions) => SpawnedProcess {
    return (options) => new SandboxProcess(this.sandbox, options, this.repoDir, onStderr);
  }
}

class SandboxProcess extends EventEmitter implements SpawnedProcess {
  readonly stdout = new PassThrough();
  readonly stdin: Writable;
  exitCode: number | null = null;
  killed = false;
  private readonly started: Promise<CommandHandle>;

  constructor(sandbox: Sandbox, options: SpawnOptions, repoDir: string, onStderr?: (data: string) => void) {
    super();
    const envs: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env)) {
      if (value !== undefined && !HOST_ONLY_ENV.has(key)) envs[key] = value;
    }
    const commandLine = [SANDBOX_CLAUDE, ...options.args].map(shellQuote).join(' ');

    this.started = sandbox.commands.run(commandLine, {
      background: true,
      stdin: true,
      cwd: options.cwd ?? repoDir,
      envs,
      timeoutMs: 0,
      onStdout: (data) => {
        this.stdout.write(data);
      },
      onStderr: (data) => onStderr?.(data),
    });

    void this.watch();

    // Writable calls write() one chunk at a time, so stdin keeps the SDK's message order.
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        this.started
          .then((handle) => sandbox.commands.sendStdin(handle.pid, new Uint8Array(chunk)))
          .then(() => callback(), callback);
      },
      final: (callback) => {
        this.started
          .then((handle) => sandbox.commands.closeStdin(handle.pid))
          .then(
            () => callback(),
            () => callback(),
          );
      },
    });
    this.stdin.on('error', () => undefined);

    options.signal.addEventListener('abort', () => this.kill('SIGTERM'), { once: true });
  }

  private async watch(): Promise<void> {
    let handle: CommandHandle;
    try {
      handle = await this.started;
    } catch (error) {
      this.emit('error', error instanceof Error ? error : new Error(String(error)));
      this.finish(1, null);
      return;
    }
    try {
      this.finish((await handle.wait()).exitCode, null);
    } catch (error) {
      this.finish(error instanceof CommandExitError ? error.exitCode : 1, null);
    }
  }

  kill(_signal: NodeJS.Signals): boolean {
    if (this.exitCode !== null) return false;
    this.killed = true;
    void this.started.then((handle) => handle.kill()).catch(() => undefined);
    return true;
  }

  private finish(code: number, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.emit('exit', code, signal);
  }
}

export function tail(text: string, lines = 80): string {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}
