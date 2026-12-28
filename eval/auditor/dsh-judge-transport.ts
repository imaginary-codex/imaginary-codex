import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  assertIsolatedDshHome,
  buildDshIsolatedEnv,
  detectDshPiAiProtocol,
  discoverDshRuntime,
  parseDshConfigYaml,
  parseDshJsonStream,
  type DshPluginEntry,
  type DshRuntimeDiscovery,
} from '../adapters/dsh.js';
import {
  execFileCapture,
  redactSecrets,
  spawnWithTimeout,
  systemEvalClock,
  type EvalClock,
} from '../process-utils.js';
import { DEFAULT_SUBSCRIPTION_BACKOFF_SEC } from '../provider-policy.js';
import type { ContractCheckResult, HeadlessJudgeHarnessId } from '../types.js';

export interface HeadlessJudgeInvokeParams {
  baseUrl: string;
  model: string;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  apiProtocol?: 'openai' | 'anthropic';
  useProxy?: boolean;
  proxyUrl?: string;
  timeoutMs?: number;
  rateLimitBackoffSec?: number[];
  secrets?: string[];
}

export interface HeadlessJudgeTransport {
  readonly id: HeadlessJudgeHarnessId;
  invoke(params: HeadlessJudgeInvokeParams): Promise<string>;
  close(): Promise<void>;
}

export interface DshJudgeRunner {
  dumpDefaultConfig(): Promise<string>;
  dumpFinalConfig(patchPath: string): Promise<string>;
  executeTurn(params: {
    patchPath: string;
    cwd: string;
    userPrompt: string;
    apiKey: string;
    useProxy: boolean;
    proxyUrl?: string;
    timeoutMs: number;
    secrets: readonly string[];
  }): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    spawnError?: string;
  }>;
}

// Step 0 live-verified on DSH v0.4.0-rc.1:
// `agent-loop` and `spill-policy` require the empty tool registry services (`tools`,
// `tool-registry-native`) to boot, while all callable tools/sandboxes/web/skills/MCP/
// auxiliary/title-LLM/telemetry plugins are strictly disabled.
export const JUDGE_KEEP_SERVICE_IDS = new Set([
  'tools',
  'tool-registry-native',
]);

const JUDGE_DISABLE_PATTERN =
  /(?:^|[-/])(?:tool|tools|bash-sandbox|pwsh-sandbox|web|skill|skills|upstream-skills|subagent|agent-team|goal|command-goal|plan-mode|agent-instructions|mcp|auxiliary|telemetry|session-title-.*llm|persona|browser|cua|shell-exec|workflow|sandbox|fs|editor|plugin-manager|memory|cron|schedule|todo)(?:$|[-/])/i;

const JUDGE_ASSERT_PATTERN =
  /(?:^|[-/])(?:tool|tools|bash|pwsh|shell|terminal|exec|browser|cua|web|skill|skills|upstream-skills|subagent|agent-team|goal|command-goal|plan-mode|agent-instructions|mcp|auxiliary|telemetry|session-title-.*llm|workflow|sandbox|fs|editor|plugin-manager|memory|cron|schedule|todo)(?:$|[-/])/i;

const JUDGE_ALLOWED_NON_DISABLED_IDS = new Set([
  ...JUDGE_KEEP_SERVICE_IDS,
  'shell-env',
  'eval-judge-persona',
  'eval-judge-pi-ai-provider',
]);

const RATE_LIMIT_PATTERN =
  /\b429\b|rate[\s_-]*limit|too many requests|\bquota\b/i;

const ERROR_FINAL_REASONS = new Set([
  'error',
  'failed',
  'aborted',
  'cancelled',
  'canceled',
  'timeout',
  'interrupted',
]);

function normalizePluginName(name: string): string {
  return name
    .replace(/^@[^/]+\//i, '')
    .replace(/^dsh-/i, '')
    .trim();
}

function matchesJudgeDisablePattern(entry: DshPluginEntry): boolean {
  const normName = normalizePluginName(entry.name);
  return (
    JUDGE_DISABLE_PATTERN.test(entry.id) ||
    JUDGE_DISABLE_PATTERN.test(normName)
  );
}

/**
 * Escapes every `{` that is followed by another `{` so `@deepseek-ai/dsh-persona`
 * does not interpret `{{...}}` or `{{{...}}}` as template variable delimiters,
 * while preserving single-brace JSON schemas intact.
 */
export function sanitizePersonaTemplate(text: string): string {
  return text.replace(/\{(?=\{)/g, '{ ');
}

export function isRateLimitErrorMessage(msg: string): boolean {
  return RATE_LIMIT_PATTERN.test(msg);
}

export function generateDshJudgePatchList(params: {
  defaultEntries: DshPluginEntry[];
  baseUrl: string;
  model: string;
  systemPrompt: string;
  apiProtocol?: 'openai' | 'anthropic';
}): Array<Record<string, unknown>> {
  const { defaultEntries, baseUrl, model, systemPrompt, apiProtocol: explicitProto } = params;
  const patches: Array<Record<string, unknown>> = [];
  const disabledIds = new Set<string>();

  for (const entry of defaultEntries) {
    if (entry.malformed || !entry.id) continue;
    if (JUDGE_ALLOWED_NON_DISABLED_IDS.has(entry.id)) continue;
    if (
      (matchesJudgeDisablePattern(entry) ||
        JUDGE_ASSERT_PATTERN.test(entry.id) ||
        JUDGE_ASSERT_PATTERN.test(normalizePluginName(entry.name))) &&
      !disabledIds.has(entry.id)
    ) {
      disabledIds.add(entry.id);
      patches.push({ id: entry.id, disabled: true });
    }
  }

  if (defaultEntries.some((e) => e.id === 'agent-default-model')) {
    patches.push({
      id: 'agent-default-model',
      config: {
        provider: 'eval-judge-provider',
        model,
      },
    });
  }

  const apiProtocol =
    explicitProto === 'anthropic'
      ? 'anthropic-messages'
      : explicitProto === 'openai'
        ? 'openai-completions'
        : detectDshPiAiProtocol(baseUrl);
  patches.push({
    insert: [
      {
        id: 'eval-judge-pi-ai-provider',
        name: '@deepseek-ai/dsh-llm-pi-ai/provider',
        config: {
          provider: 'eval-judge-provider',
          api: apiProtocol,
          baseURL: baseUrl,
          apiKeyEnv: 'EVAL_DSH_API_KEY',
          models: [{ id: model }],
        },
      },
      {
        id: 'eval-judge-persona',
        name: '@deepseek-ai/dsh-persona',
        config: {
          prefix: sanitizePersonaTemplate(systemPrompt),
          complete: true,
          includeRuntimeContext: false,
        },
      },
    ],
  });

  return patches;
}

export interface DshJudgeFinalTreeCheckResult {
  ok: boolean;
  details: string[];
}

export function assertDshJudgeFinalTree(
  finalEntries: DshPluginEntry[],
  expected?: { model?: string; baseUrl?: string; apiProtocol?: string },
): DshJudgeFinalTreeCheckResult {
  const details: string[] = [];

  for (const entry of finalEntries) {
    if (entry.disabled === true) continue;
    if (entry.malformed || !entry.id || !entry.name) {
      details.push(
        `Unexpected active anonymous/malformed plugin entry in judge tree: id="${entry.id}" name="${entry.name}"`,
      );
      continue;
    }
    if (JUDGE_ALLOWED_NON_DISABLED_IDS.has(entry.id)) continue;
    const normName = normalizePluginName(entry.name);
    if (
      matchesJudgeDisablePattern(entry) ||
      JUDGE_ASSERT_PATTERN.test(entry.id) ||
      JUDGE_ASSERT_PATTERN.test(normName)
    ) {
      details.push(
        `Unexpected active capability/telemetry/auxiliary plugin in zero-tool judge tree: id="${entry.id}" name="${entry.name}"`,
      );
    }
  }

  const personaEntries = finalEntries.filter(
    (e) => e.id === 'eval-judge-persona' && e.disabled !== true,
  );
  if (personaEntries.length !== 1) {
    details.push(
      `Expected exactly 1 active eval-judge-persona entry, found ${personaEntries.length}`,
    );
  }

  const providerEntries = finalEntries.filter(
    (e) => e.id === 'eval-judge-pi-ai-provider' && e.disabled !== true,
  );
  if (providerEntries.length !== 1) {
    details.push(
      `Expected exactly 1 active eval-judge-pi-ai-provider entry, found ${providerEntries.length}`,
    );
  } else if (expected?.baseUrl || expected?.apiProtocol) {
    const provCfg = providerEntries[0]?.config;
    if (expected.baseUrl && provCfg?.baseURL !== undefined && provCfg.baseURL !== expected.baseUrl) {
      details.push(
        `eval-judge-pi-ai-provider baseURL mismatch: expected "${expected.baseUrl}", got "${String(provCfg.baseURL)}"`,
      );
    }
    if (expected.apiProtocol && provCfg?.api !== undefined && provCfg.api !== expected.apiProtocol) {
      details.push(
        `eval-judge-pi-ai-provider api mismatch: expected "${expected.apiProtocol}", got "${String(provCfg.api)}"`,
      );
    }
  }

  const modelEntries = finalEntries.filter(
    (e) => e.id === 'agent-default-model' && e.disabled !== true,
  );
  if (modelEntries.length !== 1) {
    details.push(
      `Expected exactly 1 active agent-default-model entry, found ${modelEntries.length}`,
    );
  } else if (modelEntries[0]?.config) {
    const mCfg = modelEntries[0].config;
    if (mCfg.provider !== 'eval-judge-provider') {
      details.push(
        `agent-default-model provider mismatch: expected "eval-judge-provider", got "${String(mCfg.provider)}"`,
      );
    }
    if (expected?.model && mCfg.model !== expected.model) {
      details.push(
        `agent-default-model model mismatch: expected "${expected.model}", got "${String(mCfg.model)}"`,
      );
    }
  }

  return { ok: details.length === 0, details };
}

function setEnvClean(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string,
): void {
  const target = name.toLowerCase();
  for (const existing of Object.keys(env)) {
    if (existing.toLowerCase() === target) {
      delete env[existing];
    }
  }
  env[name] = value;
}

export class DshJudgeTransport implements HeadlessJudgeTransport {
  public readonly id = 'dsh-cli' as const;
  private readonly clock: EvalClock;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly injectedRunner?: DshJudgeRunner;
  private runtime: DshRuntimeDiscovery | null = null;
  private tmpRoot: string | null = null;
  private dshHome: string | null = null;
  private agentsHome: string | null = null;
  private cwd: string | null = null;
  private defaultEntries: DshPluginEntry[] | null = null;
  private readonly verifiedTreeKeys = new Set<string>();
  private invokeSeq = 0;
  private pendingOp: Promise<unknown> = Promise.resolve();

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.pendingOp.then(fn, fn);
    this.pendingOp = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  constructor(options?: {
    clock?: EvalClock;
    baseEnv?: NodeJS.ProcessEnv;
    runner?: DshJudgeRunner;
  }) {
    this.clock = options?.clock ?? systemEvalClock;
    this.baseEnv = options?.baseEnv ?? process.env;
    this.injectedRunner = options?.runner;
  }

  private ensureWorkspace(): {
    dshHome: string;
    agentsHome: string;
    cwd: string;
  } {
    if (this.tmpRoot && this.dshHome && this.agentsHome && this.cwd) {
      return {
        dshHome: this.dshHome,
        agentsHome: this.agentsHome,
        cwd: this.cwd,
      };
    }
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-dsh-judge-'));
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const agentsHome = path.join(tmpRoot, 'agents-home');
    const cwd = path.join(tmpRoot, 'cwd');
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(agentsHome, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    if (!this.injectedRunner) {
      assertIsolatedDshHome(dshHome, this.baseEnv);
    }
    this.tmpRoot = tmpRoot;
    this.dshHome = dshHome;
    this.agentsHome = agentsHome;
    this.cwd = cwd;
    return { dshHome, agentsHome, cwd };
  }

  private getDefaultRunner(ws: {
    dshHome: string;
    agentsHome: string;
  }): DshJudgeRunner {
    if (this.injectedRunner) {
      return this.injectedRunner;
    }
    if (!this.runtime) {
      this.runtime = discoverDshRuntime(this.baseEnv);
    }
    const runtime = this.runtime;
    const baseEnv = this.baseEnv;
    const baseIsoEnv = buildDshIsolatedEnv({
      baseEnv,
      dshHome: ws.dshHome,
      agentsHome: ws.agentsHome,
      usesElectronAsNode: runtime.usesElectronAsNode,
      stripProxyEnv: true,
    });

    return {
      async dumpDefaultConfig(): Promise<string> {
        const res = await execFileCapture(
          runtime.command,
          [
            ...runtime.baseArgs,
            '--profile',
            'headless',
            '--dump-default-config',
          ],
          { env: baseIsoEnv, timeoutMs: 25_000 },
        );
        if (!res.ok) {
          throw new Error(
            `DSH judge --dump-default-config failed: ${res.stderr || res.stdout}`,
          );
        }
        return res.stdout;
      },
      async dumpFinalConfig(patchPath: string): Promise<string> {
        const res = await execFileCapture(
          runtime.command,
          [
            ...runtime.baseArgs,
            '--profile',
            'headless',
            '--patch',
            patchPath,
            '--dump-config',
          ],
          { env: baseIsoEnv, timeoutMs: 25_000 },
        );
        if (!res.ok) {
          throw new Error(
            `DSH judge --dump-config failed: ${res.stderr || res.stdout}`,
          );
        }
        return res.stdout;
      },
      async executeTurn(turnParams) {
        const extraEnv: Record<string, string> = {
          EVAL_DSH_API_KEY: turnParams.apiKey,
        };
        const turnEnv = buildDshIsolatedEnv({
          baseEnv,
          dshHome: ws.dshHome,
          agentsHome: ws.agentsHome,
          usesElectronAsNode: runtime.usesElectronAsNode,
          stripProxyEnv: true,
          extraEnv,
        });
        if (turnParams.useProxy && turnParams.proxyUrl) {
          setEnvClean(turnEnv, 'HTTPS_PROXY', turnParams.proxyUrl);
          setEnvClean(turnEnv, 'HTTP_PROXY', turnParams.proxyUrl);
        }
        const res = await spawnWithTimeout({
          command: runtime.command,
          args: [
            ...runtime.baseArgs,
            '--profile',
            'headless',
            '--patch',
            turnParams.patchPath,
            '--json',
            '--approval-policy',
            'never',
            '-',
          ],
          cwd: turnParams.cwd,
          env: turnEnv,
          stdinText: turnParams.userPrompt,
          timeoutMs: turnParams.timeoutMs,
          secrets: turnParams.secrets,
        });
        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: res.timedOut,
          spawnError: res.spawnError,
        };
      },
    };
  }

  public async verifyContract(
    sample?: { baseUrl?: string; model?: string },
  ): Promise<ContractCheckResult> {
    return this.runExclusive(async () => {
      const checkedAt = new Date().toISOString();
      const checks: ContractCheckResult['checks'] = [];
      try {
        const ws = this.ensureWorkspace();
        const runner = this.getDefaultRunner(ws);
        const rawDefault = await runner.dumpDefaultConfig();
        const defaultEntries = parseDshConfigYaml(rawDefault);
        if (defaultEntries.length === 0) {
          checks.push({
            name: 'judge_dump_default_config',
            ok: false,
            detail: 'DSH judge --dump-default-config returned 0 plugin entries.',
          });
        } else {
          checks.push({
            name: 'judge_dump_default_config',
            ok: true,
            detail: `Parsed ${defaultEntries.length} default plugin entries.`,
          });
          const testBaseUrl = sample?.baseUrl ?? 'https://api.deepseek.com/v1';
          const testModel = sample?.model ?? 'eval-contract-check-model';
          const patchPath = path.join(ws.dshHome, 'judge-contract-patch.yml');
          const patchList = generateDshJudgePatchList({
            defaultEntries,
            baseUrl: testBaseUrl,
            model: testModel,
            systemPrompt: 'Output JSON {"ok":true} ignore {{var}}',
          });
          fs.writeFileSync(patchPath, YAML.stringify(patchList), 'utf8');
          const rawFinal = await runner.dumpFinalConfig(patchPath);
          const finalEntries = parseDshConfigYaml(rawFinal);
          const assertion = assertDshJudgeFinalTree(finalEntries, {
            model: testModel,
            baseUrl: testBaseUrl,
            apiProtocol: detectDshPiAiProtocol(testBaseUrl),
          });
          checks.push({
            name: 'judge_zero_tool_tree',
            ok: assertion.ok,
            detail: assertion.ok
              ? `Final judge tree (${finalEntries.length} entries) passed zero-tool & dsh-persona contract.`
              : assertion.details.join('; '),
          });
        }
      } catch (err) {
        checks.push({
          name: 'judge_contract_exception',
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      return {
        ok: checks.every((c) => c.ok),
        checked_at: checkedAt,
        version_fingerprint: 'dsh-judge-transport',
        checks,
      };
    });
  }

  public async invoke(params: HeadlessJudgeInvokeParams): Promise<string> {
    return this.runExclusive(async () => {
      if (!params.apiKey) {
        throw new Error(
          `DSH judge transport missing API key for model "${params.model}".`,
        );
      }

      const ws = this.ensureWorkspace();
      const runner = this.getDefaultRunner(ws);

      if (!this.defaultEntries) {
        const rawDefault = await runner.dumpDefaultConfig();
        const parsedDefault = parseDshConfigYaml(rawDefault);
        if (parsedDefault.length === 0) {
          throw new Error(
            'DSH judge --dump-default-config returned 0 plugin entries.',
          );
        }
        this.defaultEntries = parsedDefault;
      }

      const apiProtocol =
        params.apiProtocol === 'anthropic'
          ? 'anthropic-messages'
          : params.apiProtocol === 'openai'
            ? 'openai-completions'
            : detectDshPiAiProtocol(params.baseUrl);
      const treeKey = `${apiProtocol}|${params.baseUrl}|${params.model}`;

      this.invokeSeq += 1;
      const patchPath = path.join(ws.dshHome, `judge-patch-${this.invokeSeq}.yml`);
      const patchList = generateDshJudgePatchList({
        defaultEntries: this.defaultEntries,
        baseUrl: params.baseUrl,
        model: params.model,
        systemPrompt: params.systemPrompt,
        apiProtocol: params.apiProtocol,
      });
      fs.writeFileSync(patchPath, YAML.stringify(patchList), 'utf8');

      if (!this.verifiedTreeKeys.has(treeKey)) {
        const rawFinal = await runner.dumpFinalConfig(patchPath);
        const finalEntries = parseDshConfigYaml(rawFinal);
        const check = assertDshJudgeFinalTree(finalEntries, {
          model: params.model,
          baseUrl: params.baseUrl,
          apiProtocol,
        });
        if (!check.ok) {
          throw new Error(
            `[CONTRACT DRIFT] DSH judge final config failed zero-tool assertion: ${check.details.join('; ')}`,
          );
        }
        this.verifiedTreeKeys.add(treeKey);
      }

      const backoffSec =
        params.rateLimitBackoffSec && params.rateLimitBackoffSec.length > 0
          ? params.rateLimitBackoffSec
          : DEFAULT_SUBSCRIPTION_BACKOFF_SEC;
      const timeoutMs = params.timeoutMs ?? 120_000;
      const secrets = Array.from(
        new Set([
          ...(params.secrets ?? []),
          params.apiKey,
          ...(params.proxyUrl ? [params.proxyUrl] : []),
        ]),
      );

      let lastError = 'DSH judge invocation failed';
      for (let attempt = 0; attempt <= backoffSec.length; attempt++) {
        const res = await runner.executeTurn({
          patchPath,
          cwd: ws.cwd,
          userPrompt: params.userPrompt,
          apiKey: params.apiKey,
          useProxy: params.useProxy === true,
          proxyUrl: params.proxyUrl,
          timeoutMs,
          secrets,
        });

        const parsed = parseDshJsonStream(res.stdout, {
          ignoreImaginaryCodexMcp: false,
        });
        const combinedDiag = `${res.stderr}\n${res.stdout}`;

        const hasFatalReason =
          parsed.finalReason !== null &&
          ERROR_FINAL_REASONS.has(parsed.finalReason.toLowerCase());
        const failed =
          Boolean(res.spawnError) ||
          res.timedOut ||
          hasFatalReason ||
          res.exitCode !== 0 ||
          parsed.assistantAnswer.trim().length === 0;

        if (!failed) {
          if (parsed.nonMcpToolCalls.length > 0) {
            throw new Error(
              `DSH judge emitted unexpected tool call(s): ${parsed.nonMcpToolCalls.map((c) => c.tool_name).join(', ')}`,
            );
          }
          return parsed.assistantAnswer;
        }

        const safeDiag = redactSecrets(
          (res.stderr || res.stdout).slice(0, 300),
          secrets,
        );
        lastError = res.spawnError
          ? `SPAWN_ERROR: ${redactSecrets(res.spawnError, secrets)}`
          : res.timedOut
            ? 'DSH_JUDGE_TIMEOUT'
            : hasFatalReason
              ? `DSH_JUDGE_FINAL_REASON_${parsed.finalReason!.toUpperCase()}`
              : res.exitCode !== 0
                ? `DSH_JUDGE_EXIT_${res.exitCode}: ${safeDiag}`
                : 'DSH_JUDGE_EMPTY_RESPONSE';

        if (
          !res.spawnError &&
          !res.timedOut &&
          isRateLimitErrorMessage(combinedDiag) &&
          attempt < backoffSec.length
        ) {
          const waitMs = Math.max(0, backoffSec[attempt]! * 1000);
          if (waitMs > 0) {
            await this.clock.sleep(waitMs);
          }
          continue;
        }

        break;
      }

      throw new Error(
        `DSH judge transport failed (${params.model}): ${redactSecrets(lastError, secrets)}`,
      );
    });
  }

  public async close(): Promise<void> {
    await this.runExclusive(async () => {
      if (this.tmpRoot) {
        const root = this.tmpRoot;
        this.tmpRoot = null;
        this.dshHome = null;
        this.agentsHome = null;
        this.cwd = null;
        try {
          fs.rmSync(root, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          });
        } catch {
          // Best-effort cleanup on Windows where child handles may release late
        }
      }
    });
  }
}
