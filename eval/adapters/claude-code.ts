import fs from 'node:fs';
import path from 'node:path';
import {
  execFileCapture,
  spawnWithTimeout,
} from '../process-utils.js';
import type {
  ContractCheckResult,
  EvalSlotConfig,
  HarnessVersionInfo,
  NonMcpToolCall,
  TurnRecord,
} from '../types.js';
import type {
  AdapterPrepareContext,
  HarnessAdapter,
  PreparedSession,
} from './types.js';

const REQUIRED_CLAUDE_FLAGS = [
  '--strict-mcp-config',
  '--mcp-config',
  '--tools',
  '--allowedTools',
  '--disable-slash-commands',
  '--setting-sources',
  '--permission-mode',
  '--permission-prompts',
  '--output-format',
  '--resume',
] as const;

function compareSemverDesc(a: string, b: string): number {
  const parse = (s: string) =>
    s.split('.').map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/**
 * Dynamically discovers the newest native Claude Code CLI binary without hardcoding
 * version/hash directories and without ever invoking shell wrappers (.cmd/.bat).
 */
export function discoverClaudeBinary(
  slot?: EvalSlotConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const customEnvName = slot?.harness_options?.claude_bin_env;
  if (customEnvName && env[customEnvName]) {
    const candidate = env[customEnvName]!;
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  if (env.CLAUDE_BIN && fs.existsSync(env.CLAUDE_BIN)) {
    return env.CLAUDE_BIN;
  }

  // Scan Desktop 3p managed installation on Windows: %LOCALAPPDATA%\Claude-3p\claude-code\<ver>\<hash>\claude.exe
  if (env.LOCALAPPDATA) {
    const root3p = path.join(env.LOCALAPPDATA, 'Claude-3p', 'claude-code');
    if (fs.existsSync(root3p)) {
      const candidates: Array<{
        version: string;
        mtimeMs: number;
        fullPath: string;
      }> = [];
      for (const verEntry of fs.readdirSync(root3p, { withFileTypes: true })) {
        if (!verEntry.isDirectory()) continue;
        const verDir = path.join(root3p, verEntry.name);
        for (const hashEntry of fs.readdirSync(verDir, { withFileTypes: true })) {
          if (!hashEntry.isDirectory()) continue;
          const exePath = path.join(verDir, hashEntry.name, 'claude.exe');
          if (fs.existsSync(exePath)) {
            candidates.push({
              version: verEntry.name,
              mtimeMs: fs.statSync(exePath).mtimeMs,
              fullPath: exePath,
            });
          }
        }
      }
      candidates.sort((a, b) => {
        const sv = compareSemverDesc(a.version, b.version);
        if (sv !== 0) return sv;
        return b.mtimeMs - a.mtimeMs;
      });
      if (candidates[0]) {
        return candidates[0].fullPath;
      }
    }
  }

  // Fallback: scan PATH for native executable (never .cmd/.bat)
  const pathVal = env.PATH ?? env.Path ?? '';
  const exeName = process.platform === 'win32' ? 'claude.exe' : 'claude';
  for (const rawDir of pathVal.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // not found
    }
  }

  throw new Error(
    'Unable to locate native Claude Code CLI binary. Set CLAUDE_BIN or ensure %LOCALAPPDATA%\\Claude-3p\\claude-code\\*\\*\\claude.exe exists.',
  );
}

export interface ParsedClaudeStreamResult {
  sessionId: string | null;
  assistantAnswer: string;
  nonMcpToolCalls: NonMcpToolCall[];
  skillLoaded: boolean;
  skillLoadEvidence: string[];
  tokenUsage?: {
    input?: number;
    output?: number;
    cache_read?: number;
  };
  resultIsError: boolean;
  resultErrorText?: string;
}

export function parseClaudeStreamJson(stdout: string): ParsedClaudeStreamResult {
  let sessionId: string | null = null;
  let finalResultText: string | null = null;
  const assistantTextChunks: string[] = [];
  const nonMcpToolCalls: NonMcpToolCall[] = [];
  let skillLoaded = false;
  const skillLoadEvidence: string[] = [];
  let tokenUsage: ParsedClaudeStreamResult['tokenUsage'];
  let resultIsError = false;
  let resultErrorText: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;

    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof evt.session_id === 'string' && evt.session_id.length > 0) {
      sessionId = evt.session_id;
    }

    if (evt.type === 'assistant') {
      const msg = evt.message as
        | { content?: Array<Record<string, unknown>> }
        | undefined;
      for (const block of msg?.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string') {
          assistantTextChunks.push(block.text);
        } else if (
          block.type === 'tool_use' &&
          typeof block.name === 'string'
        ) {
          const toolName = block.name;
          if (toolName.startsWith('mcp__imaginary-codex__')) {
            continue;
          }
          const inputObj =
            block.input && typeof block.input === 'object'
              ? (block.input as Record<string, unknown>)
              : {};
          const argsSummary = JSON.stringify(inputObj);
          nonMcpToolCalls.push({
            tool_name: toolName,
            args_summary: argsSummary,
          });

          if (toolName === 'Skill') {
            const skillVal = String(
              inputObj.skill ?? inputObj.name ?? '',
            ).trim();
            if (skillVal.toLowerCase() === 'lore-research') {
              skillLoaded = true;
              skillLoadEvidence.push(`Skill(${skillVal})`);
            }
          } else if (toolName === 'Read') {
            const rawPath = String(
              inputObj.file_path ?? inputObj.path ?? '',
            )
              .trim()
              .replace(/\\/g, '/')
              .toLowerCase();
            if (
              rawPath.length > 0 &&
              !rawPath.includes('..') &&
              (rawPath === '.claude/skills/lore-research/skill.md' ||
                rawPath.endsWith('/.claude/skills/lore-research/skill.md'))
            ) {
              skillLoaded = true;
              skillLoadEvidence.push(`Read(${rawPath})`);
            }
          }
        }
      }
    } else if (evt.type === 'result') {
      if (typeof evt.result === 'string' && evt.result.trim().length > 0) {
        finalResultText = evt.result;
      }
      if (evt.is_error === true) {
        resultIsError = true;
        if (typeof evt.result === 'string') {
          resultErrorText = evt.result.slice(0, 300);
        }
      }
      const usage = evt.usage as Record<string, unknown> | undefined;
      if (usage) {
        tokenUsage = {
          input:
            typeof usage.input_tokens === 'number'
              ? usage.input_tokens
              : undefined,
          output:
            typeof usage.output_tokens === 'number'
              ? usage.output_tokens
              : undefined,
          cache_read:
            typeof usage.cache_read_input_tokens === 'number'
              ? usage.cache_read_input_tokens
              : undefined,
        };
      }
    }
  }

  const assistantAnswer = (
    finalResultText ?? assistantTextChunks.join('\n')
  ).trim();

  return {
    sessionId,
    assistantAnswer,
    nonMcpToolCalls,
    skillLoaded,
    skillLoadEvidence: Array.from(new Set(skillLoadEvidence)),
    tokenUsage,
    resultIsError,
    resultErrorText,
  };
}

function countExistingTraceLines(tracePath: string): number {
  if (!fs.existsSync(tracePath)) return 0;
  const raw = fs.readFileSync(tracePath, 'utf8').trim();
  if (!raw) return 0;
  return raw.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
}

function writeClaudeMcpConfig(params: {
  mcpConfigPath: string;
  ctx: AdapterPrepareContext;
  turnIndex: number;
}): void {
  const { mcpConfigPath, ctx, turnIndex } = params;
  const seqOffset = countExistingTraceLines(ctx.traceOutPath);
  const serverEnv: Record<string, string> = {
    ...ctx.mcpServerEnv,
    IMAGINARY_CODEX_TRACE_OUT: ctx.traceOutPath,
    IMAGINARY_CODEX_CACHE_DIR: ctx.cacheDir,
    EVAL_TURN_INDEX: String(turnIndex),
    EVAL_SEQ_OFFSET: String(seqOffset),
  };
  if (ctx.unsetEnvKeys.length > 0) {
    serverEnv.IMAGINARY_CODEX_UNSET_ENV = ctx.unsetEnvKeys.join(',');
  }

  const configObj = {
    mcpServers: {
      'imaginary-codex': {
        command: process.execPath,
        args: [
          ctx.proxyScriptPath,
          '--',
          process.execPath,
          ctx.mcpServerEntryPath,
        ],
        env: serverEnv,
      },
    },
  };

  fs.writeFileSync(mcpConfigPath, JSON.stringify(configObj, null, 2), 'utf8');
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  public readonly id = 'claude-code' as const;
  public readonly tier = 'tier0' as const;

  public async probeVersion(
    slot?: EvalSlotConfig,
    evalEnv?: Record<string, string>,
  ): Promise<HarnessVersionInfo> {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...evalEnv };
    const binaryPath = discoverClaudeBinary(slot, mergedEnv);
    const res = await execFileCapture(binaryPath, ['--version'], {
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      throw new Error(
        `Failed to run "${binaryPath} --version": ${res.stderr || res.stdout}`,
      );
    }
    const rawOut = res.stdout.trim();
    const verMatch = rawOut.match(/(\d+\.\d+\.\d+(?:[-+.\w]*)?)/);
    const versionFingerprint = verMatch?.[1] ?? rawOut;

    return {
      adapter_id: this.id,
      tier: this.tier,
      binary_path: binaryPath,
      version_fingerprint: versionFingerprint,
      upstream_releases_url: 'https://github.com/anthropics/claude-code/releases',
    };
  }

  public async verifyContract(
    slot?: EvalSlotConfig,
    evalEnv?: Record<string, string>,
  ): Promise<ContractCheckResult> {
    const checkedAt = new Date().toISOString();
    const versionInfo = await this.probeVersion(slot, evalEnv);
    const helpRes = await execFileCapture(versionInfo.binary_path, ['--help'], {
      timeoutMs: 15_000,
    });

    const checks: ContractCheckResult['checks'] = [
      {
        name: 'cli_help_exit_zero',
        ok: helpRes.ok,
        detail: helpRes.ok
          ? 'claude --help exited with 0'
          : `claude --help failed: ${helpRes.stderr.slice(0, 200)}`,
      },
    ];

    const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
    for (const flag of REQUIRED_CLAUDE_FLAGS) {
      const found = helpText.includes(flag);
      checks.push({
        name: `flag:${flag}`,
        ok: found,
        detail: found
          ? `Found required CLI flag ${flag}`
          : `Missing required CLI flag ${flag} in --help output`,
      });
    }

    const ok = checks.every((c) => c.ok);
    return {
      ok,
      checked_at: checkedAt,
      version_fingerprint: versionInfo.version_fingerprint,
      checks,
      remediation_hint: ok
        ? undefined
        : `Inspect "${versionInfo.binary_path} --help" and update eval/adapters/claude-code.ts for CLI flag changes.`,
    };
  }

  public async prepare(ctx: AdapterPrepareContext): Promise<PreparedSession> {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...ctx.evalEnv };
    const binaryPath = discoverClaudeBinary(ctx.slot, mergedEnv);
    const claudeConfigDir = path.join(ctx.sandboxDir, 'claude-config');
    const mcpConfigPath = path.join(ctx.sandboxDir, 'mcp-config.json');

    fs.mkdirSync(claudeConfigDir, { recursive: true });
    writeClaudeMcpConfig({ mcpConfigPath, ctx, turnIndex: 1 });

    if (ctx.slot.skill_mode === 'mcp_skill') {
      const skillSrc = path.join(
        ctx.repoRoot,
        'skills',
        'lore-research',
        'SKILL.md',
      );
      if (!fs.existsSync(skillSrc)) {
        throw new Error(`Required skill file not found at ${skillSrc}`);
      }
      const skillDestDir = path.join(
        ctx.cwd,
        '.claude',
        'skills',
        'lore-research',
      );
      fs.mkdirSync(skillDestDir, { recursive: true });
      fs.copyFileSync(skillSrc, path.join(skillDestDir, 'SKILL.md'));
    }

    return {
      adapterState: {
        binaryPath,
        claudeConfigDir,
        mcpConfigPath,
      },
    };
  }

  public async runTurn(params: {
    ctx: AdapterPrepareContext;
    session: PreparedSession;
    turnIndex: number;
    turn: { turn_id: string; prompt: string };
    previousSessionId: string | null;
    timeoutSec: number;
    rawLogStream: fs.WriteStream;
  }): Promise<TurnRecord> {
    const {
      ctx,
      session,
      turnIndex,
      turn,
      previousSessionId,
      timeoutSec,
      rawLogStream,
    } = params;

    const binaryPath = String(session.adapterState.binaryPath);
    const claudeConfigDir = String(session.adapterState.claudeConfigDir);
    const mcpConfigPath = String(session.adapterState.mcpConfigPath);

    // Update EVAL_TURN_INDEX in mcp-config.json before every turn
    writeClaudeMcpConfig({ mcpConfigPath, ctx, turnIndex });

    const args: string[] = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--mcp-config',
      mcpConfigPath,
      '--permission-mode',
      'dontAsk',
      '--permission-prompts',
      'none',
    ];

    if (ctx.slot.skill_mode === 'pure_mcp') {
      args.push(
        '--setting-sources',
        '',
        '--tools',
        '',
        '--disable-slash-commands',
        '--allowedTools',
        'mcp__imaginary-codex__*',
      );
    } else {
      args.push(
        '--setting-sources',
        'project',
        '--tools',
        'Skill,Read',
        '--allowedTools',
        'mcp__imaginary-codex__*,Skill,Read(.claude/skills/lore-research/SKILL.md)',
      );
    }

    if (ctx.slot.harness_options?.reasoning_effort) {
      args.push('--effort', ctx.slot.harness_options.reasoning_effort);
    }
    if (previousSessionId) {
      args.push('--resume', previousSessionId);
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    const keysToStrip = new Set([
      'anthropic_api_key',
      'anthropic_auth_token',
      'anthropic_base_url',
      'anthropic_model',
      'anthropic_default_sonnet_model',
      'anthropic_default_opus_model',
      'anthropic_default_haiku_model',
      'claude_code_subagent_model',
      'claude_code_max_context_tokens',
      'https_proxy',
      'http_proxy',
      'all_proxy',
    ]);
    for (const existingKey of Object.keys(childEnv)) {
      if (keysToStrip.has(existingKey.toLowerCase())) {
        delete childEnv[existingKey];
      }
    }
    if (ctx.useProxy === true && ctx.resolvedProxyUrl) {
      childEnv.HTTPS_PROXY = ctx.resolvedProxyUrl;
      childEnv.HTTP_PROXY = ctx.resolvedProxyUrl;
    }

    childEnv.CLAUDE_CONFIG_DIR = claudeConfigDir;
    childEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    childEnv.API_TIMEOUT_MS = '600000';
    childEnv.ANTHROPIC_MODEL = ctx.slot.model_id;
    childEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = ctx.slot.model_id;
    childEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = ctx.slot.model_id;
    childEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = ctx.slot.model_id;
    childEnv.CLAUDE_CODE_SUBAGENT_MODEL = ctx.slot.model_id;

    if (ctx.resolvedBaseUrl) {
      childEnv.ANTHROPIC_BASE_URL = ctx.resolvedBaseUrl;
    }
    if (ctx.slot.harness_options?.cc_max_context_tokens) {
      childEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(
        ctx.slot.harness_options.cc_max_context_tokens,
      );
    }

    const authMode = ctx.slot.harness_options?.cc_auth_mode ?? 'auth_token';
    if (authMode === 'auth_token' || authMode === 'both') {
      childEnv.ANTHROPIC_AUTH_TOKEN = ctx.resolvedApiKey;
    }
    if (authMode === 'api_key' || authMode === 'both') {
      childEnv.ANTHROPIC_API_KEY = ctx.resolvedApiKey;
    }

    const startedAt = new Date().toISOString();
    const secretsToRedact = Array.from(
      new Set([
        ...ctx.secrets,
        ...(ctx.resolvedApiKey ? [ctx.resolvedApiKey] : []),
      ]),
    );

    const execRes = await spawnWithTimeout({
      command: binaryPath,
      args,
      cwd: ctx.cwd,
      env: childEnv,
      stdinText: turn.prompt,
      timeoutMs: timeoutSec * 1000,
      rawLogStream,
      secrets: secretsToRedact,
    });

    const endedAt = new Date().toISOString();
    const parsed = parseClaudeStreamJson(execRes.stdout);

    let infraError: string | null = null;
    if (execRes.spawnError) {
      infraError = `SPAWN_ERROR: ${execRes.spawnError}`;
    } else if (execRes.timedOut) {
      infraError = 'TURN_TIMEOUT';
    } else if (parsed.resultIsError) {
      infraError = `CC_RESULT_ERROR: ${parsed.resultErrorText ?? 'unknown'}`;
    }

    return {
      turn_index: turnIndex,
      turn_id: turn.turn_id,
      session_id: parsed.sessionId ?? previousSessionId,
      started_at: startedAt,
      ended_at: endedAt,
      duration_ms: execRes.durationMs,
      prompt: turn.prompt,
      assistant_answer: parsed.assistantAnswer,
      non_mcp_tool_calls: parsed.nonMcpToolCalls,
      skill_loaded: parsed.skillLoaded,
      skill_load_evidence: parsed.skillLoadEvidence,
      ...(parsed.tokenUsage ? { token_usage: parsed.tokenUsage } : {}),
      exit_code: execRes.exitCode,
      timed_out: execRes.timedOut,
      infra_error: infraError,
    };
  }

  public async cleanup(
    _ctx: AdapterPrepareContext,
    _session: PreparedSession,
  ): Promise<void> {
    // Sandbox cleanup is managed centrally by runner.ts after optional warm-seed archiving
  }
}
