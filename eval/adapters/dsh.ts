import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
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

const REQUIRED_DSH_HEADLESS_FLAGS = [
  '--json',
  '--session-id',
  '--approval-policy',
] as const;

const DSH_JS_TAG_VALUE = '__dsh_js_expr' as const;

export interface DshJsExprTag {
  [DSH_JS_TAG_VALUE]: string;
}

export interface DshPluginEntry {
  id: string;
  name: string;
  disabled?: unknown;
  config?: Record<string, unknown>;
  inject?: unknown;
  malformed?: boolean;
}

export interface DshRuntimeDiscovery {
  command: string;
  baseArgs: string[];
  dshRoot: string | null;
  shellVersionPath: string | null;
  usesElectronAsNode: boolean;
}

const HOST_LLM_ENVS_TO_STRIP = new Set([
  'dsh_home',
  'dsh_agents_home',
  'dsh_permission_mode',
  'dsh_config',
  'dsh_profile',
  'dsh_patch',
  'dsh_model',
  'dsh_provider',
  'dsh_api_key',
  'eval_dsh_api_key',
  'deepseek_api_key',
  'deepseek_base_url',
  'openai_api_key',
  'openai_base_url',
  'openrouter_api_key',
  'openrouter_base_url',
  'anthropic_api_key',
  'anthropic_auth_token',
  'anthropic_base_url',
  'dashscope_api_key',
  'dashscope_base_url',
  'bailian_token_plan_key',
  'gemini_api_key',
  'mimo_api_key',
  'mimo_base_url',
]);

const DISABLE_PATTERNS_ALWAYS: readonly RegExp[] = [
  // Shell / process execution & sandboxes
  /(?:^|[-/])(?:tool-pwsh|tool-bash|tool-jobs|tool-terminal|bash-sandbox|pwsh-sandbox)(?:$|[-/])/i,
  // Subagent / workflow / goal / todo / schedule
  /(?:^|[-/])(?:tool-subagent|tool-agent-team|tool-workflow|tool-goal|tool-todo|tool-ralph|tool-schedule|subagent|agent-team)(?:$|[-/])/i,
  // Filesystem search & editor (always disabled, even during dsh_prune_stress which only allows read-only tool-fs)
  /(?:^|[-/])(?:tool-fs-search|tool-str-replace-editor)(?:$|[-/])/i,
  // Native web search & fetch
  /(?:^|[-/])(?:web|web-search|web-fetch|web-deepseek|tool-web)(?:$|[-/])/i,
  // Telemetry & hidden auxiliary LLM calls
  /(?:^|[-/])(?:telemetry-otel|session-telemetry-otel|session-title-llm|session-title-first-prompt-llm|session-title-all-prompts-llm|auxiliary-model)(?:$|[-/])/i,
  // External upstream skills (never fetch remote/upstream skills in either A or B)
  /(?:^|[-/])upstream-skills(?:$|[-/])/i,
];

const DISABLE_PATTERNS_FS_CORE: readonly RegExp[] = [
  /(?:^|[-/])tool-fs(?:$|[-/])/i,
];

const DISABLE_PATTERNS_SKILLS_GROUP_A: readonly RegExp[] = [
  /(?:^|[-/])(?:skill|skill-filesystem|tool-skill)(?:$|[-/])/i,
];

// Unanchored segment matcher: catches capability plugins regardless of prefix/suffix naming drift
const CAPABILITY_DOMAIN_PATTERN =
  /(?:^|[-/])(?:tool|tools|web|mcp|skill|skills|shell|bash|pwsh|terminal|exec|browser|cua|subagent|workflow|auxiliary|telemetry|session-title-.*llm)(?:$|[-/])/i;

const CORE_ALLOWLIST_IDS = new Set([
  'tools',
  'tool-registry-native',
  'tool-result-pruner',
  'timeout-policy',
  'repeat-tool-reminder',
  'shell-env',
  'mcp-resources',
  'imaginary-codex-mcp',
]);

const GROUP_B_EXTRA_ALLOWLIST_IDS = new Set([
  'skill',
  'skill-filesystem',
  'tool-skill',
]);

const PRUNE_STRESS_EXTRA_ALLOWLIST_IDS = new Set(['tool-fs']);

const ERROR_FINAL_REASONS = new Set([
  'error',
  'failed',
  'aborted',
  'cancelled',
  'canceled',
  'timeout',
  'interrupted',
]);

export function getEnvCI(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  if (typeof env[name] === 'string' && env[name]!.length > 0) {
    return env[name];
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.length > 0) {
      return v;
    }
  }
  return undefined;
}

export function deleteEnvCI(env: NodeJS.ProcessEnv, name: string): void {
  const target = name.toLowerCase();
  for (const existingKey of Object.keys(env)) {
    if (existingKey.toLowerCase() === target) {
      delete env[existingKey];
    }
  }
}

function setEnvClean(env: NodeJS.ProcessEnv, name: string, value: string): void {
  deleteEnvCI(env, name);
  env[name] = value;
}

function mergeEnvCaseInsensitive(
  base: NodeJS.ProcessEnv,
  overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      setEnvClean(out, k, v);
    }
  }
  return out;
}

function normalizePathForCompare(p: string): string {
  let resolved = path.resolve(p);
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    try {
      const realProbe = fs.realpathSync(probe);
      resolved = path.join(realProbe, path.relative(probe, resolved));
    } catch {
      // keep resolved path
    }
  }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isSameOrInsideDir(target: string, parent: string): boolean {
  const normTarget = normalizePathForCompare(target);
  const normParent = normalizePathForCompare(parent);
  return normTarget === normParent || normTarget.startsWith(`${normParent}/`);
}

/**
 * Checks existence of normal filesystem paths as well as virtual paths inside
 * an Electron `.asar` archive (checking that the `.asar` archive itself exists).
 */
export function pathExistsOrInsideAsar(targetPath: string): boolean {
  if (fs.existsSync(targetPath)) {
    return true;
  }
  const asarMatch = targetPath.match(/^(.*?\.asar)(?:[\\/].+)?$/i);
  if (asarMatch?.[1]) {
    return fs.existsSync(asarMatch[1]);
  }
  return false;
}

export function assertIsolatedDshHome(
  dshHome: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const forbiddenRoots = new Set<string>();
  const userProfile = getEnvCI(env, 'USERPROFILE');
  if (userProfile) {
    forbiddenRoots.add(path.join(userProfile, '.dsh'));
  }
  const homeEnv = getEnvCI(env, 'HOME');
  if (homeEnv) {
    forbiddenRoots.add(path.join(homeEnv, '.dsh'));
  }
  const osHome = os.homedir();
  if (osHome) {
    forbiddenRoots.add(path.join(osHome, '.dsh'));
  }
  const currentDshHome = getEnvCI(env, 'DSH_HOME');
  if (currentDshHome && currentDshHome.trim().length > 0) {
    forbiddenRoots.add(currentDshHome.trim());
  }

  for (const root of forbiddenRoots) {
    if (isSameOrInsideDir(dshHome, root) || isSameOrInsideDir(root, dshHome)) {
      throw new Error(
        `Refusing unsafe DSH_HOME="${dshHome}": overlaps host DSH directory "${root}".`,
      );
    }
  }
}

const dshJsCustomTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve(str: string): DshJsExprTag {
    return { [DSH_JS_TAG_VALUE]: str };
  },
};

const dshJsBangTag = {
  tag: '!js',
  resolve(str: string): DshJsExprTag {
    return { [DSH_JS_TAG_VALUE]: str };
  },
};

export function isDshJsExpr(value: unknown): value is DshJsExprTag {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    DSH_JS_TAG_VALUE in (value as Record<string, unknown>)
  );
}

/**
 * Parses DSH `--dump-default-config` / `--dump-config` YAML output, registering
 * custom `!!js` (`tag:yaml.org,2002:js`) tags so JS loader expressions parse cleanly.
 * Never silently drops anonymous or malformed plugin rows (marks them `malformed: true`
 * so the strict Allowlist assertion fails fast on any active malformed entry).
 */
export function parseDshConfigYaml(rawYaml: string): DshPluginEntry[] {
  const parsed = YAML.parse(rawYaml, {
    customTags: [dshJsCustomTag, dshJsBangTag],
  }) as unknown;

  if (!Array.isArray(parsed)) {
    throw new Error(
      'DSH config YAML did not parse into a top-level plugin entry array.',
    );
  }

  const entries: DshPluginEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      entries.push({
        id: '',
        name: '',
        disabled: false,
        malformed: true,
      });
      continue;
    }
    const rec = item as Record<string, unknown>;
    const hasValidId = typeof rec.id === 'string' && rec.id.trim().length > 0;
    const hasValidName =
      typeof rec.name === 'string' && rec.name.trim().length > 0;
    entries.push({
      id: hasValidId ? (rec.id as string) : '',
      name: hasValidName ? (rec.name as string) : '',
      disabled: rec.disabled,
      config:
        rec.config &&
        typeof rec.config === 'object' &&
        !Array.isArray(rec.config)
          ? (rec.config as Record<string, unknown>)
          : undefined,
      inject: rec.inject,
      ...(hasValidId && hasValidName ? {} : { malformed: true }),
    });
  }
  return entries;
}

function normalizePluginName(name: string): string {
  return name
    .replace(/^@[^/]+\//i, '')
    .replace(/^dsh-/i, '')
    .trim();
}

function stripJsExpressionsDeep(value: unknown): unknown {
  if (isDshJsExpr(value)) return undefined;
  if (Array.isArray(value)) {
    return value
      .map((item) => stripJsExpressionsDeep(item))
      .filter((item) => item !== undefined);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = stripJsExpressionsDeep(v);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return value;
}

function stripJsExpressions(
  obj: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!obj) return {};
  return (stripJsExpressionsDeep(obj) as Record<string, unknown>) ?? {};
}

function matchesAnyPattern(
  entry: DshPluginEntry,
  patterns: readonly RegExp[],
): boolean {
  const normName = normalizePluginName(entry.name);
  return patterns.some((re) => re.test(entry.id) || re.test(normName));
}

function isCapabilityDomainEntry(entry: DshPluginEntry): boolean {
  const normName = normalizePluginName(entry.name);
  return (
    CAPABILITY_DOMAIN_PATTERN.test(entry.id) ||
    CAPABILITY_DOMAIN_PATTERN.test(normName)
  );
}

export function resolveEffectiveDshProviderName(
  slot: Pick<EvalSlotConfig, 'slot_id' | 'provider' | 'provider_name'>,
  resolvedBaseUrl?: string,
): string {
  if (slot.provider_name) {
    if (slot.provider_name === 'deepseek-official' && resolvedBaseUrl) {
      let host = '';
      try {
        host = new URL(resolvedBaseUrl).hostname.toLowerCase().replace(/\.+$/, '');
      } catch {
        host = '';
      }
      if (host !== 'api.deepseek.com') {
        throw new Error(
          `DSH slot "${slot.slot_id}" sets provider_name="deepseek-official" with non-DeepSeek base_url "${resolvedBaseUrl}". Omit provider_name or use a custom provider_name.`,
        );
      }
    }
    return slot.provider_name;
  }
  if (resolvedBaseUrl) {
    let host = '';
    try {
      host = new URL(resolvedBaseUrl).hostname.toLowerCase().replace(/\.+$/, '');
    } catch {
      host = '';
    }
    if (host === 'api.deepseek.com') {
      return 'deepseek-official';
    }
    return slot.provider ?? 'eval-custom-provider';
  }
  return 'deepseek-official';
}

export function detectDshPiAiProtocol(
  baseUrl: string,
): 'anthropic-messages' | 'openai-completions' {
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (
      host.includes('anthropic') ||
      pathname === '/anthropic' ||
      pathname.includes('/anthropic/') ||
      pathname.endsWith('/anthropic')
    ) {
      return 'anthropic-messages';
    }
  } catch {
    if (baseUrl.toLowerCase().includes('anthropic')) {
      return 'anthropic-messages';
    }
  }
  return 'openai-completions';
}

/**
 * Dynamically generates a minimal DSH `--patch` list from the live `--dump-default-config`
 * tree (zero static hardcoded plugin-ID lists).
 */
export function generateDshPatchList(params: {
  defaultEntries: DshPluginEntry[];
  slot: EvalSlotConfig;
  proxyScriptPath: string;
  mcpServerEntryPath: string;
  traceOutPath: string;
  cacheDir: string;
  turnIndex: number;
  seqOffset: number;
  mcpServerEnv: Record<string, string>;
  unsetEnvKeys: string[];
  resolvedBaseUrl?: string;
  endpointProtocol?: 'openai' | 'anthropic';
}): Array<Record<string, unknown>> {
  const {
    defaultEntries,
    slot,
    proxyScriptPath,
    mcpServerEntryPath,
    traceOutPath,
    cacheDir,
    turnIndex,
    seqOffset,
    mcpServerEnv,
    unsetEnvKeys,
    resolvedBaseUrl,
    endpointProtocol,
  } = params;

  const patches: Array<Record<string, unknown>> = [];
  const disabledIds = new Set<string>();
  const pruneStress = slot.harness_options?.dsh_prune_stress === true;
  const isPureMcp = slot.skill_mode === 'pure_mcp';

  const markDisabled = (id: string): void => {
    if (!id || disabledIds.has(id)) return;
    disabledIds.add(id);
    patches.push({ id, disabled: true });
  };

  for (const entry of defaultEntries) {
    if (entry.malformed || !entry.id) continue;
    if (matchesAnyPattern(entry, DISABLE_PATTERNS_ALWAYS)) {
      markDisabled(entry.id);
      continue;
    }
    if (!pruneStress && matchesAnyPattern(entry, DISABLE_PATTERNS_FS_CORE)) {
      markDisabled(entry.id);
      continue;
    }
    if (isPureMcp && matchesAnyPattern(entry, DISABLE_PATTERNS_SKILLS_GROUP_A)) {
      markDisabled(entry.id);
      continue;
    }
  }

  // Relax tool-result-pruner thresholdChars to 32768 unless dsh_prune_stress is enabled
  const prunerEntry = defaultEntries.find((e) => e.id === 'tool-result-pruner');
  if (prunerEntry && !pruneStress) {
    const baseCfg = stripJsExpressions(prunerEntry.config);
    patches.push({
      id: 'tool-result-pruner',
      config: {
        ...baseCfg,
        thresholdChars: 32768,
      },
    });
  }

  const effectiveProviderName = resolveEffectiveDshProviderName(
    slot,
    resolvedBaseUrl,
  );
  if (effectiveProviderName !== 'deepseek-official' && !resolvedBaseUrl) {
    throw new Error(
      `DSH slot "${slot.slot_id}" uses non-default provider "${effectiveProviderName}" without base_url / base_url_env.`,
    );
  }

  const defaultModelEntry = defaultEntries.find(
    (e) => e.id === 'agent-default-model',
  );
  if (defaultModelEntry) {
    patches.push({
      id: 'agent-default-model',
      config: {
        provider: effectiveProviderName,
        model: slot.model_id,
      },
    });
  }

  const serverEnv: Record<string, string> = {
    ...mcpServerEnv,
    IMAGINARY_CODEX_TRACE_OUT: traceOutPath,
    IMAGINARY_CODEX_CACHE_DIR: cacheDir,
    EVAL_TURN_INDEX: String(turnIndex),
    EVAL_SEQ_OFFSET: String(seqOffset),
  };
  if (unsetEnvKeys.length > 0) {
    serverEnv.IMAGINARY_CODEX_UNSET_ENV = unsetEnvKeys.join(',');
  }

  const insertItems: Array<Record<string, unknown>> = [];

  if (effectiveProviderName !== 'deepseek-official' && resolvedBaseUrl) {
    const apiProtocol =
      endpointProtocol === 'anthropic'
        ? 'anthropic-messages'
        : endpointProtocol === 'openai'
          ? 'openai-completions'
          : detectDshPiAiProtocol(resolvedBaseUrl);
    insertItems.push({
      id: 'eval-pi-ai-provider',
      name: '@deepseek-ai/dsh-llm-pi-ai/provider',
      config: {
        provider: effectiveProviderName,
        api: apiProtocol,
        baseURL: resolvedBaseUrl,
        apiKeyEnv: 'EVAL_DSH_API_KEY',
        models: [{ id: slot.model_id }],
      },
    });
  }

  insertItems.push({
    id: 'imaginary-codex-mcp',
    name: '@deepseek-ai/dsh-mcp-client',
    config: {
      transport: 'stdio',
      serverName: 'imaginary-codex',
      command: process.execPath,
      args: [
        proxyScriptPath,
        '--',
        process.execPath,
        mcpServerEntryPath,
      ],
      env: serverEnv,
      startupTimeoutMs: 30_000,
      toolCallTimeoutMs: 120_000,
      failOnStartupError: true,
      toolLoading: 'eager',
    },
  });

  // DSH Cordis patch loader requires `insert` to be an array of plugin entries.
  patches.push({ insert: insertItems });

  return patches;
}

export interface DshAllowlistAssertionResult {
  ok: boolean;
  unexpectedActiveEntries: Array<{ id: string; name: string }>;
  mcpMountedOk: boolean;
  defaultModelOk: boolean;
  details: string[];
}

/**
 * Step 3 strict minimal Allowlist assertion against the composed `--dump-config` tree.
 * Any active (`disabled !== true`, including unevaluated `!!js` expressions) entry that
 * is malformed/anonymous or falls in capability domains outside the strict mode-specific
 * allowlist fails fast with contract drift.
 */
export function assertDshFinalTreeAllowlist(params: {
  finalEntries: DshPluginEntry[];
  skillMode: EvalSlotConfig['skill_mode'];
  dshPruneStress?: boolean;
  expectedProvider?: string;
  expectedModel?: string;
}): DshAllowlistAssertionResult {
  const {
    finalEntries,
    skillMode,
    dshPruneStress = false,
    expectedProvider,
    expectedModel,
  } = params;

  const allowedIds = new Set<string>(CORE_ALLOWLIST_IDS);
  if (skillMode === 'mcp_skill') {
    for (const id of GROUP_B_EXTRA_ALLOWLIST_IDS) allowedIds.add(id);
  }
  if (dshPruneStress) {
    for (const id of PRUNE_STRESS_EXTRA_ALLOWLIST_IDS) allowedIds.add(id);
  }

  const unexpectedActiveEntries: Array<{ id: string; name: string }> = [];
  const details: string[] = [];

  for (const entry of finalEntries) {
    // Only literal boolean `true` counts as disabled; unevaluated !!js expressions are treated as active.
    const isStrictlyDisabled = entry.disabled === true;
    if (isStrictlyDisabled) continue;

    if (entry.malformed || !entry.id || !entry.name) {
      unexpectedActiveEntries.push({
        id: entry.id || '<anonymous>',
        name: entry.name || '<malformed>',
      });
      details.push(
        `Unexpected active anonymous/malformed plugin entry: id="${entry.id}" name="${entry.name}"`,
      );
      continue;
    }

    if (!isCapabilityDomainEntry(entry)) continue;
    if (!allowedIds.has(entry.id)) {
      unexpectedActiveEntries.push({ id: entry.id, name: entry.name });
      details.push(
        `Unexpected active capability plugin outside allowlist: id="${entry.id}" name="${entry.name}"`,
      );
    }
  }

  const mcpEntries = finalEntries.filter((e) => e.id === 'imaginary-codex-mcp');
  const mcpEntry = mcpEntries.length === 1 ? mcpEntries[0] : undefined;
  const mcpArgs = Array.isArray(mcpEntry?.config?.args)
    ? (mcpEntry!.config!.args as unknown[]).map((a) => String(a))
    : [];
  const mcpMountedOk =
    mcpEntries.length === 1 &&
    Boolean(mcpEntry) &&
    mcpEntry!.disabled !== true &&
    mcpArgs.some((arg) =>
      arg.replace(/\\/g, '/').endsWith('mcp-trace-proxy.mjs'),
    );
  if (!mcpMountedOk) {
    details.push(
      mcpEntries.length > 1
        ? `Duplicate imaginary-codex-mcp entries found (${mcpEntries.length})`
        : 'imaginary-codex-mcp is missing, disabled, or its args do not point to mcp-trace-proxy.mjs',
    );
  }

  let defaultModelOk = true;
  if (expectedProvider || expectedModel) {
    const modelEntries = finalEntries.filter(
      (e) => e.id === 'agent-default-model',
    );
    const modelEntry = modelEntries.length === 1 ? modelEntries[0] : undefined;
    const actualProvider = modelEntry?.config?.provider;
    const actualModel = modelEntry?.config?.model;
    if (
      modelEntries.length !== 1 ||
      !modelEntry ||
      modelEntry.disabled === true ||
      (expectedProvider && actualProvider !== expectedProvider) ||
      (expectedModel && actualModel !== expectedModel)
    ) {
      defaultModelOk = false;
      details.push(
        modelEntries.length > 1
          ? `Duplicate agent-default-model entries found (${modelEntries.length})`
          : `agent-default-model mismatch: expected (${expectedProvider ?? '*'}, ${expectedModel ?? '*'}) got (${String(actualProvider)}, ${String(actualModel)})`,
      );
    }
  }

  return {
    ok:
      unexpectedActiveEntries.length === 0 && mcpMountedOk && defaultModelOk,
    unexpectedActiveEntries,
    mcpMountedOk,
    defaultModelOk,
    details,
  };
}

/**
 * Discovers the DeepSeek Harness native Electron executable and bundled cli.js entry
 * (never invoking `.cmd` shell wrappers with spaces in path).
 */
export function discoverDshRuntime(
  env: NodeJS.ProcessEnv = process.env,
): DshRuntimeDiscovery {
  const explicitBin = getEnvCI(env, 'DSH_BIN');
  const explicitCliJs = getEnvCI(env, 'DSH_CLI_JS');
  const explicitRoot = getEnvCI(env, 'DSH_ROOT');

  if (explicitBin) {
    if (!fs.existsSync(explicitBin)) {
      throw new Error(`DSH_BIN points to nonexistent executable: "${explicitBin}"`);
    }
    if (explicitCliJs && !pathExistsOrInsideAsar(explicitCliJs)) {
      throw new Error(
        `DSH_CLI_JS points to nonexistent entry or archive: "${explicitCliJs}"`,
      );
    }
    const root =
      explicitRoot && fs.existsSync(explicitRoot) ? explicitRoot : null;
    const shellVersionPath = root ? path.join(root, 'version') : null;
    return {
      command: explicitBin,
      baseArgs: explicitCliJs ? ['--expose-internals', explicitCliJs] : [],
      dshRoot: root,
      shellVersionPath:
        shellVersionPath && fs.existsSync(shellVersionPath)
          ? shellVersionPath
          : null,
      usesElectronAsNode: Boolean(explicitCliJs),
    };
  }

  const candidateRoots: string[] = [];
  if (explicitRoot && explicitRoot.trim().length > 0) {
    if (!fs.existsSync(explicitRoot.trim())) {
      throw new Error(
        `DSH_ROOT points to nonexistent directory: "${explicitRoot.trim()}"`,
      );
    }
    candidateRoots.push(explicitRoot.trim());
  }
  const localAppData = getEnvCI(env, 'LOCALAPPDATA');
  if (localAppData) {
    candidateRoots.push(
      path.join(localAppData, 'Programs', 'DeepSeek Harness'),
    );
  }

  for (const root of candidateRoots) {
    const exePath = path.join(root, 'DeepSeek Harness.exe');
    const cliJsPath = path.join(
      root,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js',
    );
    if (fs.existsSync(exePath) && pathExistsOrInsideAsar(cliJsPath)) {
      const shellVersionPath = path.join(root, 'version');
      return {
        command: exePath,
        baseArgs: ['--expose-internals', cliJsPath],
        dshRoot: root,
        shellVersionPath: fs.existsSync(shellVersionPath)
          ? shellVersionPath
          : null,
        usesElectronAsNode: true,
      };
    }
  }

  throw new Error(
    'Unable to locate DeepSeek Harness installation. Set DSH_ROOT (or DSH_BIN) or install under %LOCALAPPDATA%\\Programs\\DeepSeek Harness.',
  );
}

export function buildDshIsolatedEnv(params: {
  baseEnv: NodeJS.ProcessEnv;
  dshHome: string;
  agentsHome: string;
  usesElectronAsNode: boolean;
  stripProxyEnv?: boolean;
  extraEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...params.baseEnv };
  for (const key of Object.keys(childEnv)) {
    const lower = key.toLowerCase();
    if (HOST_LLM_ENVS_TO_STRIP.has(lower)) {
      delete childEnv[key];
      continue;
    }
    if (
      params.stripProxyEnv &&
      (lower === 'https_proxy' ||
        lower === 'http_proxy' ||
        lower === 'all_proxy')
    ) {
      delete childEnv[key];
    }
  }
  if (params.usesElectronAsNode) {
    setEnvClean(childEnv, 'ELECTRON_RUN_AS_NODE', '1');
  }
  setEnvClean(childEnv, 'DSH_TELEMETRY_DISABLED', '1');
  setEnvClean(childEnv, 'DSH_HOME', params.dshHome);
  setEnvClean(childEnv, 'DSH_AGENTS_HOME', params.agentsHome);
  if (params.extraEnv) {
    for (const [k, v] of Object.entries(params.extraEnv)) {
      setEnvClean(childEnv, k, v);
    }
  }
  return childEnv;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function countExistingTraceLines(tracePath: string): number {
  if (!fs.existsSync(tracePath)) return 0;
  const raw = fs.readFileSync(tracePath, 'utf8').trim();
  if (!raw) return 0;
  return raw.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
}

function isImaginaryCodexMcpTool(toolName: string): boolean {
  return (
    toolName.startsWith('mcp__imaginary-codex__') ||
    toolName.startsWith('mcp__imaginary_codex__')
  );
}

export interface ParsedDshStreamResult {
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
  finalReason: string | null;
}

export function parseDshJsonStream(
  stdout: string,
  options?: { ignoreImaginaryCodexMcp?: boolean },
): ParsedDshStreamResult {
  const ignoreImaginaryCodexMcp = options?.ignoreImaginaryCodexMcp ?? true;
  let sessionId: string | null = null;
  let finalText: string | null = null;
  let finalReason: string | null = null;
  const textChunks: string[] = [];
  const nonMcpToolCalls: NonMcpToolCall[] = [];
  const skillAttempts: Array<{
    key: string;
    evidence: string;
    errored: boolean;
  }> = [];

  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let sawInput = false;
  let sawOutput = false;
  let sawCacheRead = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;

    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof evt.sessionId === 'string' && evt.sessionId.length > 0) {
      sessionId = evt.sessionId;
    }

    if (evt.type === 'text' && typeof evt.text === 'string') {
      textChunks.push(evt.text);
    } else if (evt.type === 'tool_call' && typeof evt.tool === 'string') {
      const toolName = evt.tool;
      if (ignoreImaginaryCodexMcp && isImaginaryCodexMcpTool(toolName)) {
        continue;
      }
      const inputVal = evt.input;
      let inputObj: Record<string, unknown> = {};
      if (inputVal && typeof inputVal === 'object' && !Array.isArray(inputVal)) {
        inputObj = inputVal as Record<string, unknown>;
      } else if (typeof inputVal === 'string') {
        try {
          const parsedInput = JSON.parse(inputVal) as unknown;
          if (
            parsedInput &&
            typeof parsedInput === 'object' &&
            !Array.isArray(parsedInput)
          ) {
            inputObj = parsedInput as Record<string, unknown>;
          }
        } catch {
          // keep empty inputObj
        }
      }
      const argsSummary =
        typeof inputVal === 'string' ? inputVal : JSON.stringify(inputObj);
      nonMcpToolCalls.push({
        tool_name: toolName,
        args_summary: argsSummary,
      });

      if (
        toolName === 'skill' ||
        toolName === 'load_skill' ||
        toolName === 'read_skill' ||
        toolName.includes('dsh-tool-skill')
      ) {
        const skillName = String(
          inputObj.name ?? inputObj.skill ?? inputObj.skill_name ?? '',
        )
          .trim()
          .toLowerCase();
        if (skillName === 'lore-research') {
          const key =
            typeof evt.callId === 'string' && evt.callId.length > 0
              ? evt.callId
              : `skill#${skillAttempts.length}`;
          skillAttempts.push({
            key,
            evidence: `${toolName}(${skillName})`,
            errored: false,
          });
        }
      }
    } else if (evt.type === 'tool_result' && evt.status === 'error') {
      const callId = typeof evt.callId === 'string' ? evt.callId : null;
      if (callId) {
        for (const attempt of skillAttempts) {
          if (attempt.key === callId) {
            attempt.errored = true;
          }
        }
      }
    } else if (evt.type === 'status' && evt.phase === 'step_end') {
      const usage = evt.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === 'object') {
        if (typeof usage.inputTokens === 'number') {
          totalInput += usage.inputTokens;
          sawInput = true;
        }
        if (typeof usage.outputTokens === 'number') {
          totalOutput += usage.outputTokens;
          sawOutput = true;
        }
        if (typeof usage.cacheReadTokens === 'number') {
          totalCacheRead += usage.cacheReadTokens;
          sawCacheRead = true;
        }
      }
    } else if (evt.type === 'final') {
      if (typeof evt.text === 'string' && evt.text.trim().length > 0) {
        finalText = evt.text;
      }
      if (typeof evt.reason === 'string') {
        finalReason = evt.reason;
      }
    }
  }

  let skillLoaded = false;
  const skillLoadEvidence: string[] = [];
  for (const attempt of skillAttempts) {
    if (!attempt.errored) {
      skillLoaded = true;
      skillLoadEvidence.push(attempt.evidence);
    }
  }

  const assistantAnswer = (finalText ?? textChunks.join('')).trim();
  const tokenUsage =
    sawInput || sawOutput || sawCacheRead
      ? {
          ...(sawInput ? { input: totalInput } : {}),
          ...(sawOutput ? { output: totalOutput } : {}),
          ...(sawCacheRead ? { cache_read: totalCacheRead } : {}),
        }
      : undefined;

  return {
    sessionId,
    assistantAnswer,
    nonMcpToolCalls,
    skillLoaded,
    skillLoadEvidence: Array.from(new Set(skillLoadEvidence)),
    tokenUsage,
    finalReason,
  };
}

export class DshAdapter implements HarnessAdapter {
  public readonly id = 'dsh' as const;
  public readonly tier = 'tier1' as const;

  public async probeVersion(
    _slot?: EvalSlotConfig,
    evalEnv?: Record<string, string>,
  ): Promise<HarnessVersionInfo> {
    const mergedEnv = mergeEnvCaseInsensitive(process.env, evalEnv);
    const runtime = discoverDshRuntime(mergedEnv);

    const probeEnv: NodeJS.ProcessEnv = { ...mergedEnv };
    if (runtime.usesElectronAsNode) {
      setEnvClean(probeEnv, 'ELECTRON_RUN_AS_NODE', '1');
    }
    setEnvClean(probeEnv, 'DSH_TELEMETRY_DISABLED', '1');

    const res = await execFileCapture(
      runtime.command,
      [...runtime.baseArgs, '--version'],
      { env: probeEnv, timeoutMs: 20_000 },
    );
    if (!res.ok) {
      throw new Error(
        `Failed to run DSH --version: ${res.stderr || res.stdout}`,
      );
    }

    const coreVer = res.stdout.trim().split(/\r?\n/)[0]?.trim() ?? 'unknown';
    const shellVer = runtime.shellVersionPath
      ? fs.readFileSync(runtime.shellVersionPath, 'utf8').trim()
      : null;
    const versionFingerprint = shellVer
      ? `shell:${shellVer}/dsh:${coreVer}`
      : `dsh:${coreVer}`;

    return {
      adapter_id: this.id,
      tier: this.tier,
      binary_path: runtime.command,
      version_fingerprint: versionFingerprint,
      upstream_releases_url:
        'https://github.com/deepseek-ai/deepseek-harness/releases',
    };
  }

  public async verifyContract(
    slot?: EvalSlotConfig,
    evalEnv?: Record<string, string>,
  ): Promise<ContractCheckResult> {
    const checkedAt = new Date().toISOString();
    const mergedEnv = mergeEnvCaseInsensitive(process.env, evalEnv);
    const runtime = discoverDshRuntime(mergedEnv);
    const versionInfo = await this.probeVersion(slot, evalEnv);

    const checks: ContractCheckResult['checks'] = [];
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-dsh-contract-'));
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const agentsHome = path.join(tmpRoot, 'agents-home');
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(agentsHome, { recursive: true });

    try {
      assertIsolatedDshHome(dshHome, mergedEnv);
      const isoEnv = buildDshIsolatedEnv({
        baseEnv: mergedEnv,
        dshHome,
        agentsHome,
        usesElectronAsNode: runtime.usesElectronAsNode,
      });

      // 1. Check headless --help flags
      const helpRes = await execFileCapture(
        runtime.command,
        [...runtime.baseArgs, '--profile', 'headless', '--help'],
        { env: isoEnv, timeoutMs: 20_000 },
      );
      checks.push({
        name: 'cli_headless_help_exit_zero',
        ok: helpRes.ok,
        detail: helpRes.ok
          ? 'dsh --profile headless --help exited with 0'
          : `dsh --profile headless --help failed: ${(helpRes.stderr || helpRes.stdout).slice(0, 200)}`,
      });

      const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
      for (const flag of REQUIRED_DSH_HEADLESS_FLAGS) {
        const found = helpText.includes(flag);
        checks.push({
          name: `flag:${flag}`,
          ok: found,
          detail: found
            ? `Found required headless CLI flag ${flag}`
            : `Missing required headless CLI flag ${flag}`,
        });
      }

      // 2. Step 1: Dump default config and parse with !!js tag support
      const dumpDefaultRes = await execFileCapture(
        runtime.command,
        [...runtime.baseArgs, '--profile', 'headless', '--dump-default-config'],
        { env: isoEnv, timeoutMs: 25_000 },
      );
      let defaultEntries: DshPluginEntry[] = [];
      let dumpDefaultOk = dumpDefaultRes.ok;
      let dumpDefaultDetail = dumpDefaultRes.ok
        ? 'dsh --profile headless --dump-default-config succeeded'
        : `dump-default-config failed: ${(dumpDefaultRes.stderr || dumpDefaultRes.stdout).slice(0, 200)}`;

      if (dumpDefaultOk) {
        try {
          defaultEntries = parseDshConfigYaml(dumpDefaultRes.stdout);
          if (defaultEntries.length === 0) {
            dumpDefaultOk = false;
            dumpDefaultDetail = 'dump-default-config returned 0 plugin entries';
          } else {
            dumpDefaultDetail = `Parsed ${defaultEntries.length} default plugin entries (with !!js custom tag support)`;
          }
        } catch (err) {
          dumpDefaultOk = false;
          dumpDefaultDetail = `Failed to parse dump-default-config YAML: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      checks.push({
        name: 'dump_default_config',
        ok: dumpDefaultOk,
        detail: dumpDefaultDetail,
      });

      // 3. Step 2 & Step 3: Verify final-state minimal allowlist for target mode(s)
      if (dumpDefaultOk) {
        const modesToVerify: EvalSlotConfig[] = slot
          ? [slot]
          : [
              {
                slot_id: 'contract-dsh-a',
                harness_adapter: 'dsh',
                provider_name: 'deepseek-official',
                model_id: 'deepseek-flash',
                api_key_env: 'DEEPSEEK_API_KEY',
                provider_trust: 'direct_official',
                skill_mode: 'pure_mcp',
                cache_mode: 'cold-live',
              },
              {
                slot_id: 'contract-dsh-b',
                harness_adapter: 'dsh',
                provider_name: 'deepseek-official',
                model_id: 'deepseek-flash',
                api_key_env: 'DEEPSEEK_API_KEY',
                provider_trust: 'direct_official',
                skill_mode: 'mcp_skill',
                cache_mode: 'warm-live',
              },
            ];

        for (const modeSlot of modesToVerify) {
          const resolvedBaseUrl =
            modeSlot.base_url ??
            (modeSlot.base_url_env
              ? getEnvCI(mergedEnv, modeSlot.base_url_env)
              : undefined);
          const patchList = generateDshPatchList({
            defaultEntries,
            slot: modeSlot,
            proxyScriptPath: 'eval/mcp-trace-proxy.mjs',
            mcpServerEntryPath: 'dist/mcp/cli.js',
            traceOutPath: path.join(tmpRoot, 'trace.jsonl'),
            cacheDir: path.join(tmpRoot, 'cache'),
            turnIndex: 1,
            seqOffset: 0,
            mcpServerEnv: { IMAGINARY_CODEX_SOURCES: 'both' },
            unsetEnvKeys: [],
            resolvedBaseUrl,
            endpointProtocol: modeSlot.endpoint_protocol,
          });
          const patchPath = path.join(
            tmpRoot,
            `contract-patch-${modeSlot.skill_mode}.yml`,
          );
          fs.writeFileSync(patchPath, YAML.stringify(patchList), 'utf8');

          const dumpFinalRes = await execFileCapture(
            runtime.command,
            [
              ...runtime.baseArgs,
              '--profile',
              'headless',
              '--patch',
              patchPath,
              '--dump-config',
            ],
            { env: isoEnv, timeoutMs: 25_000 },
          );
          if (!dumpFinalRes.ok) {
            checks.push({
              name: `allowlist_final_tree:${modeSlot.skill_mode}`,
              ok: false,
              detail: `--dump-config failed: ${(dumpFinalRes.stderr || dumpFinalRes.stdout).slice(0, 250)}`,
            });
            continue;
          }

          try {
            const finalEntries = parseDshConfigYaml(dumpFinalRes.stdout);
            const effectiveProvider = resolveEffectiveDshProviderName(
              modeSlot,
              resolvedBaseUrl,
            );
            const assertion = assertDshFinalTreeAllowlist({
              finalEntries,
              skillMode: modeSlot.skill_mode,
              dshPruneStress:
                modeSlot.harness_options?.dsh_prune_stress === true,
              expectedProvider: effectiveProvider,
              expectedModel: modeSlot.model_id,
            });
            checks.push({
              name: `allowlist_final_tree:${modeSlot.skill_mode}`,
              ok: assertion.ok,
              detail: assertion.ok
                ? `Final tree (${finalEntries.length} entries) passed strict minimal allowlist for ${modeSlot.skill_mode}`
                : assertion.details.join('; '),
            });
          } catch (err) {
            checks.push({
              name: `allowlist_final_tree:${modeSlot.skill_mode}`,
              ok: false,
              detail: `Failed to parse --dump-config YAML: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    const ok = checks.every((c) => c.ok);
    return {
      ok,
      checked_at: checkedAt,
      version_fingerprint: versionInfo.version_fingerprint,
      checks,
      remediation_hint: ok
        ? undefined
        : `Inspect DSH --dump-default-config under "${runtime.dshRoot ?? runtime.command}" and "${versionInfo.upstream_releases_url}", then update eval/adapters/dsh.ts.`,
    };
  }

  public async prepare(ctx: AdapterPrepareContext): Promise<PreparedSession> {
    const mergedEnv = mergeEnvCaseInsensitive(process.env, ctx.evalEnv);
    const runtime = discoverDshRuntime(mergedEnv);

    const dshHome = path.join(ctx.sandboxDir, 'dsh-home');
    const agentsHome = path.join(ctx.sandboxDir, 'agents-home');
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(agentsHome, { recursive: true });
    assertIsolatedDshHome(dshHome, mergedEnv);

    let skillFilePath: string | undefined;
    let skillInitialSha256: string | undefined;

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
      const skillDestDir = path.join(dshHome, 'skills', 'lore-research');
      fs.mkdirSync(skillDestDir, { recursive: true });
      skillFilePath = path.join(skillDestDir, 'SKILL.md');
      fs.copyFileSync(skillSrc, skillFilePath);
      skillInitialSha256 = sha256File(skillFilePath);
    }

    const isoEnv = buildDshIsolatedEnv({
      baseEnv: mergedEnv,
      dshHome,
      agentsHome,
      usesElectronAsNode: runtime.usesElectronAsNode,
    });

    // Step 1: Read current version's default tree
    const dumpDefaultRes = await execFileCapture(
      runtime.command,
      [...runtime.baseArgs, '--profile', 'headless', '--dump-default-config'],
      { env: isoEnv, timeoutMs: 25_000 },
    );
    if (!dumpDefaultRes.ok) {
      throw new Error(
        `DSH prepare failed during --dump-default-config: ${dumpDefaultRes.stderr || dumpDefaultRes.stdout}`,
      );
    }
    const defaultEntries = parseDshConfigYaml(dumpDefaultRes.stdout);

    // Step 2: Generate minimal dynamic patch for turn 1
    const patchPath = path.join(dshHome, 'temp-eval-patch.yml');
    const patchList = generateDshPatchList({
      defaultEntries,
      slot: ctx.slot,
      proxyScriptPath: ctx.proxyScriptPath,
      mcpServerEntryPath: ctx.mcpServerEntryPath,
      traceOutPath: ctx.traceOutPath,
      cacheDir: ctx.cacheDir,
      turnIndex: 1,
      seqOffset: 0,
      mcpServerEnv: ctx.mcpServerEnv,
      unsetEnvKeys: ctx.unsetEnvKeys,
      resolvedBaseUrl: ctx.resolvedBaseUrl,
      endpointProtocol: ctx.endpointProtocol ?? ctx.slot.endpoint_protocol,
    });
    fs.writeFileSync(patchPath, YAML.stringify(patchList), 'utf8');

    // Step 3: Mandatory final-state minimal allowlist assertion before executing any LLM call
    const dumpFinalRes = await execFileCapture(
      runtime.command,
      [
        ...runtime.baseArgs,
        '--profile',
        'headless',
        '--patch',
        patchPath,
        '--dump-config',
      ],
      { env: isoEnv, timeoutMs: 25_000 },
    );
    if (!dumpFinalRes.ok) {
      throw new Error(
        `DSH prepare failed during --dump-config: ${dumpFinalRes.stderr || dumpFinalRes.stdout}`,
      );
    }
    const finalEntries = parseDshConfigYaml(dumpFinalRes.stdout);
    const effectiveProvider = resolveEffectiveDshProviderName(
      ctx.slot,
      ctx.resolvedBaseUrl,
    );
    const assertion = assertDshFinalTreeAllowlist({
      finalEntries,
      skillMode: ctx.slot.skill_mode,
      dshPruneStress: ctx.slot.harness_options?.dsh_prune_stress === true,
      expectedProvider: effectiveProvider,
      expectedModel: ctx.slot.model_id,
    });
    if (!assertion.ok) {
      throw new Error(
        `[CONTRACT DRIFT] DSH final composed config failed allowlist assertion: ${assertion.details.join('; ')}`,
      );
    }

    return {
      adapterState: {
        runtime,
        dshHome,
        agentsHome,
        patchPath,
        defaultEntries,
        skillFilePath,
        skillInitialSha256,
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

    const startedAt = new Date().toISOString();

    // Refuse silent amnesiac fresh session if multi-turn resume lacks previousSessionId
    if (turnIndex >= 2 && !previousSessionId) {
      return {
        turn_index: turnIndex,
        turn_id: turn.turn_id,
        session_id: null,
        started_at: startedAt,
        ended_at: new Date().toISOString(),
        duration_ms: 0,
        prompt: turn.prompt,
        assistant_answer: '',
        non_mcp_tool_calls: [],
        skill_loaded: false,
        skill_load_evidence: [],
        exit_code: 1,
        timed_out: false,
        infra_error: 'MISSING_SESSION_ID_FOR_RESUME',
      };
    }

    const runtime = session.adapterState.runtime as DshRuntimeDiscovery;
    const dshHome = String(session.adapterState.dshHome);
    const agentsHome = String(session.adapterState.agentsHome);
    const patchPath = String(session.adapterState.patchPath);
    const defaultEntries = session.adapterState
      .defaultEntries as DshPluginEntry[];
    const skillFilePath = session.adapterState.skillFilePath as
      | string
      | undefined;
    const skillInitialSha256 = session.adapterState.skillInitialSha256 as
      | string
      | undefined;

    // Refresh patch with updated EVAL_TURN_INDEX and EVAL_SEQ_OFFSET before every turn
    const seqOffset = countExistingTraceLines(ctx.traceOutPath);
    const patchList = generateDshPatchList({
      defaultEntries,
      slot: ctx.slot,
      proxyScriptPath: ctx.proxyScriptPath,
      mcpServerEntryPath: ctx.mcpServerEntryPath,
      traceOutPath: ctx.traceOutPath,
      cacheDir: ctx.cacheDir,
      turnIndex,
      seqOffset,
      mcpServerEnv: ctx.mcpServerEnv,
      unsetEnvKeys: ctx.unsetEnvKeys,
      resolvedBaseUrl: ctx.resolvedBaseUrl,
      endpointProtocol: ctx.endpointProtocol ?? ctx.slot.endpoint_protocol,
    });
    fs.writeFileSync(patchPath, YAML.stringify(patchList), 'utf8');

    const args: string[] = [
      ...runtime.baseArgs,
      '--profile',
      'headless',
      '--patch',
      patchPath,
      '--json',
      '--approval-policy',
      'never',
    ];
    if (previousSessionId && turnIndex >= 2) {
      args.push('--session-id', previousSessionId);
    }
    args.push('-');

    const provider = resolveEffectiveDshProviderName(
      ctx.slot,
      ctx.resolvedBaseUrl,
    );
    const extraEnv: Record<string, string> = {};
    if (ctx.resolvedApiKey) {
      extraEnv.EVAL_DSH_API_KEY = ctx.resolvedApiKey;
      const keyEnvName = ctx.resolvedApiKeyEnv ?? ctx.slot.api_key_env;
      if (keyEnvName) {
        extraEnv[keyEnvName] = ctx.resolvedApiKey;
      }
      if (provider === 'deepseek-official') {
        extraEnv.DEEPSEEK_API_KEY = ctx.resolvedApiKey;
      }
    }
    if (ctx.useProxy === true && ctx.resolvedProxyUrl) {
      extraEnv.HTTPS_PROXY = ctx.resolvedProxyUrl;
      extraEnv.HTTP_PROXY = ctx.resolvedProxyUrl;
    }

    const childEnv = buildDshIsolatedEnv({
      baseEnv: process.env,
      dshHome,
      agentsHome,
      usesElectronAsNode: runtime.usesElectronAsNode,
      stripProxyEnv: true,
      extraEnv,
    });

    const secretsToRedact = Array.from(
      new Set([
        ...ctx.secrets,
        ...(ctx.resolvedApiKey ? [ctx.resolvedApiKey] : []),
      ]),
    );

    const execRes = await spawnWithTimeout({
      command: runtime.command,
      args,
      cwd: ctx.cwd,
      env: childEnv,
      stdinText: turn.prompt,
      timeoutMs: timeoutSec * 1000,
      rawLogStream,
      secrets: secretsToRedact,
    });

    const endedAt = new Date().toISOString();
    const parsed = parseDshJsonStream(execRes.stdout);

    let infraError: string | null = null;
    if (execRes.spawnError) {
      infraError = `SPAWN_ERROR: ${execRes.spawnError}`;
    } else if (execRes.timedOut) {
      infraError = 'TURN_TIMEOUT';
    } else if (
      parsed.finalReason &&
      ERROR_FINAL_REASONS.has(parsed.finalReason.toLowerCase())
    ) {
      infraError = `DSH_FINAL_REASON_${parsed.finalReason.toUpperCase()}`;
    } else if (execRes.exitCode !== 0 && !parsed.assistantAnswer) {
      infraError = `DSH_EXIT_${execRes.exitCode}`;
    }

    // Post-turn Group B sandbox SKILL.md integrity check (guards dsh_prune_stress tool-fs)
    if (skillFilePath && skillInitialSha256) {
      if (
        !fs.existsSync(skillFilePath) ||
        sha256File(skillFilePath) !== skillInitialSha256
      ) {
        infraError = infraError
          ? `${infraError}; SANDBOX_SKILL_TAMPERED`
          : 'SANDBOX_SKILL_TAMPERED';
      }
    }

    const effectiveExitCode =
      execRes.exitCode !== 0 ? execRes.exitCode : infraError ? 1 : 0;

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
      exit_code: effectiveExitCode,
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
