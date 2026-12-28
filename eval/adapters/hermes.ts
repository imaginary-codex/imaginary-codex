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

const REQUIRED_HERMES_CHAT_FLAGS = [
  '--cli',
  '--query-file',
  '--oneshot',
  '--format',
  'stream-json',
  '--in',
  '--source',
  '--model',
  '--provider',
  '--base-url',
  '--reasoning',
  '--max-turns',
  '--ignore-rules',
  '--skills',
  '--resume',
] as const;

const PROVIDER_NATIVE_KEY_ENV: Record<string, string> = {
  deepseek: 'DEEPSEEK_API_KEY',
  xiaomi: 'XIAOMI_API_KEY',
  dashscope: 'DASHSCOPE_API_KEY',
  'alibaba-token-plan': 'ALIBABA_TOKEN_PLAN_API_KEY',
  'alibaba-token-plan-cn': 'ALIBABA_TOKEN_PLAN_CN_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  glm: 'GLM_API_KEY',
  kimi: 'KIMI_API_KEY',
};

const HOST_KEY_ENVS_TO_STRIP = new Set([
  'hermes_home',
  'hermes_profile',
  'hermes_config',
  'hermes_config_path',
  'hermes_env',
  'hermes_env_path',
  'hermes_tui_gateway_url',
  'hermes_model',
  'hermes_provider',
  'hermes_base_url',
  'hermes_api_key',
  'hermes_eval_api_key',
  'openai_api_key',
  'openai_base_url',
  'openrouter_api_key',
  'openrouter_base_url',
  'anthropic_api_key',
  'anthropic_auth_token',
  'anthropic_token',
  'deepseek_api_key',
  'deepseek_base_url',
  'dashscope_api_key',
  'dashscope_base_url',
  'xiaomi_api_key',
  'xiaomi_base_url',
  'alibaba_token_plan_api_key',
  'alibaba_token_plan_cn_api_key',
  'bailian_token_plan_key',
  'mimo_api_key',
  'mimo_base_url',
  'gemini_api_key',
  'google_api_key',
  'glm_api_key',
  'kimi_api_key',
  'model_api_key',
  'nous_api_key',
  'nous_base_url',
]);

export interface HermesRuntimeDiscovery {
  hermesBin: string;
  isolatedCommand: string;
  isolatedBaseArgs: string[];
  usedCommittedVenv: boolean;
}

function getEnvCI(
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

function deleteEnvCI(env: NodeJS.ProcessEnv, name: string): void {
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

function buildHermesIsolatedEnv(params: {
  baseEnv: NodeJS.ProcessEnv;
  hermesHome: string;
  stripProxyEnv?: boolean;
  extraEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...params.baseEnv };
  for (const existingKey of Object.keys(childEnv)) {
    const lower = existingKey.toLowerCase();
    if (HOST_KEY_ENVS_TO_STRIP.has(lower)) {
      delete childEnv[existingKey];
      continue;
    }
    if (
      params.stripProxyEnv &&
      (lower === 'https_proxy' ||
        lower === 'http_proxy' ||
        lower === 'all_proxy')
    ) {
      delete childEnv[existingKey];
    }
  }
  setEnvClean(childEnv, 'HERMES_HOME', params.hermesHome);
  setEnvClean(childEnv, 'PYTHONUTF8', '1');
  if (params.extraEnv) {
    for (const [k, v] of Object.entries(params.extraEnv)) {
      setEnvClean(childEnv, k, v);
    }
  }
  return childEnv;
}

/**
 * Ensures sandbox HERMES_HOME is strictly disjoint from default host Hermes home directories
 * (neither inside nor an ancestor of them) and has no sticky `active_profile` file.
 */
export function assertIsolatedHermesHome(
  hermesHome: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const forbiddenRoots = new Set<string>();
  const localAppData = getEnvCI(env, 'LOCALAPPDATA');
  if (localAppData) {
    forbiddenRoots.add(path.join(localAppData, 'hermes'));
  }
  const userProfile = getEnvCI(env, 'USERPROFILE');
  if (userProfile) {
    forbiddenRoots.add(path.join(userProfile, '.hermes'));
  }
  const homeEnv = getEnvCI(env, 'HOME');
  if (homeEnv) {
    forbiddenRoots.add(path.join(homeEnv, '.hermes'));
  }
  const osHome = os.homedir();
  if (osHome) {
    forbiddenRoots.add(path.join(osHome, '.hermes'));
  }
  const xdgConfig = getEnvCI(env, 'XDG_CONFIG_HOME');
  if (xdgConfig) {
    forbiddenRoots.add(path.join(xdgConfig, 'hermes'));
  }
  const currentHermesHome = getEnvCI(env, 'HERMES_HOME');
  if (currentHermesHome && currentHermesHome.trim().length > 0) {
    forbiddenRoots.add(currentHermesHome.trim());
  }

  for (const root of forbiddenRoots) {
    if (isSameOrInsideDir(hermesHome, root) || isSameOrInsideDir(root, hermesHome)) {
      throw new Error(
        `Refusing unsafe HERMES_HOME="${hermesHome}": overlaps host Hermes directory "${root}".`,
      );
    }
  }

  const activeProfilePath = path.join(hermesHome, 'active_profile');
  if (fs.existsSync(activeProfilePath)) {
    throw new Error(
      `Unsafe Hermes sandbox "${hermesHome}": found sticky active_profile file (${activeProfilePath}).`,
    );
  }
}

function discoverCommittedVenvPython(
  hermesBin: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const explicitPython = getEnvCI(env, 'HERMES_PYTHON_BIN');
  if (explicitPython) {
    if (!fs.existsSync(explicitPython)) {
      throw new Error(
        `HERMES_PYTHON_BIN points to nonexistent executable: "${explicitPython}"`,
      );
    }
    return explicitPython;
  }

  const candidateRoots: string[] = [];
  const hermesHome = getEnvCI(env, 'HERMES_HOME');
  if (hermesHome && hermesHome.trim().length > 0) {
    candidateRoots.push(hermesHome.trim());
  }
  const localAppData = getEnvCI(env, 'LOCALAPPDATA');
  if (localAppData) {
    candidateRoots.push(path.join(localAppData, 'hermes'));
  }
  const homeDir = getEnvCI(env, 'USERPROFILE') ?? getEnvCI(env, 'HOME') ?? os.homedir();
  if (homeDir) {
    candidateRoots.push(path.join(homeDir, '.hermes'));
  }

  const pyRelPath =
    process.platform === 'win32'
      ? path.join('Scripts', 'python.exe')
      : path.join('bin', 'python');

  const candidates: Array<{ pythonPath: string; mtimeMs: number }> = [];
  for (const root of new Set(candidateRoots)) {
    // Only bind a committed venv from the same install root as hermesBin (prevents version skew)
    if (!isSameOrInsideDir(hermesBin, root)) {
      continue;
    }
    const installsDir = path.join(root, 'installs');
    if (!fs.existsSync(installsDir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(installsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const factsPath = path.join(installsDir, entry.name, 'facts.json');
      if (!fs.existsSync(factsPath)) continue;
      try {
        const facts = JSON.parse(fs.readFileSync(factsPath, 'utf8')) as {
          packages?: { venv?: { environment?: string } };
        };
        const venvDir = facts.packages?.venv?.environment;
        if (!venvDir) continue;
        const pythonPath = path.join(venvDir, pyRelPath);
        if (fs.existsSync(pythonPath)) {
          candidates.push({
            pythonPath,
            mtimeMs: fs.statSync(factsPath).mtimeMs,
          });
        }
      } catch {
        // ignore malformed facts.json
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.pythonPath ?? null;
}

/**
 * Discovers the Hermes CLI binary and (when hermesBin belongs to a Hermes PM install
 * root with `installs/<id>/facts.json`) its committed venv Python so isolated HERMES_HOME
 * runs start in ~1s without triggering per-sandbox Python dependency downloads.
 */
export function discoverHermesRuntime(
  env: NodeJS.ProcessEnv = process.env,
): HermesRuntimeDiscovery {
  const explicitHermesBin = getEnvCI(env, 'HERMES_BIN');
  let hermesBin: string | null = null;

  if (explicitHermesBin) {
    if (!fs.existsSync(explicitHermesBin)) {
      throw new Error(
        `HERMES_BIN points to nonexistent executable: "${explicitHermesBin}"`,
      );
    }
    hermesBin = explicitHermesBin;
  } else {
    const directCandidates: string[] = [];
    const localAppData = getEnvCI(env, 'LOCALAPPDATA');
    if (localAppData) {
      directCandidates.push(
        path.join(localAppData, 'hermes', 'bin', 'hermes.exe'),
      );
    }
    const homeDir =
      getEnvCI(env, 'USERPROFILE') ?? getEnvCI(env, 'HOME') ?? os.homedir();
    if (homeDir) {
      directCandidates.push(
        path.join(
          homeDir,
          '.local',
          'bin',
          process.platform === 'win32' ? 'hermes.exe' : 'hermes',
        ),
      );
    }
    for (const candidate of directCandidates) {
      if (fs.existsSync(candidate)) {
        hermesBin = candidate;
        break;
      }
    }
  }

  if (!hermesBin) {
    const pathVal = getEnvCI(env, 'PATH') ?? '';
    const exeName = process.platform === 'win32' ? 'hermes.exe' : 'hermes';
    for (const rawDir of pathVal.split(path.delimiter)) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (!dir) continue;
      const candidate = path.join(dir, exeName);
      try {
        if (fs.statSync(candidate).isFile()) {
          hermesBin = candidate;
          break;
        }
      } catch {
        // not found
      }
    }
  }

  if (!hermesBin) {
    throw new Error(
      'Unable to locate native Hermes CLI binary. Set HERMES_BIN or ensure %LOCALAPPDATA%\\hermes\\bin\\hermes.exe is installed.',
    );
  }

  const explicitPython = getEnvCI(env, 'HERMES_PYTHON_BIN');
  const committedPython =
    explicitHermesBin && !explicitPython
      ? null
      : discoverCommittedVenvPython(hermesBin, env);

  if (committedPython) {
    return {
      hermesBin,
      isolatedCommand: committedPython,
      isolatedBaseArgs: ['-m', 'hermes_cli.main'],
      usedCommittedVenv: true,
    };
  }

  return {
    hermesBin,
    isolatedCommand: hermesBin,
    isolatedBaseArgs: [],
    usedCommittedVenv: false,
  };
}

export function parseHermesVersionFingerprint(
  stdout: string,
  stderr = '',
): string {
  const extract = (text: string): string | null => {
    const verMatch = text.match(/v?(\d+\.\d+\.\d+(?:[-+.\w]*)?)/i);
    const hashMatch = text.match(/\blocal\s+([0-9a-f]{7,40})\b/i);
    if (verMatch?.[1] && hashMatch?.[1]) {
      return `${verMatch[1]}@${hashMatch[1].slice(0, 12)}`;
    }
    if (verMatch?.[1]) {
      return verMatch[1];
    }
    return null;
  };

  const firstStdoutLine = stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
  return (
    extract(firstStdoutLine) ??
    extract(stdout) ??
    extract(stderr) ??
    (firstStdoutLine || 'unknown')
  );
}

function hasCliFlagInHelp(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s,({])${escaped}(?:$|[\\s,)}:=])`).test(helpText);
}

export function buildHermesConfigObject(params: {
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
  skillsReadonlyDir?: string;
  runBudgetSec?: number;
}): Record<string, unknown> {
  const {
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
    skillsReadonlyDir,
    runBudgetSec,
  } = params;

  const provider = slot.provider_name ?? 'custom';
  const pruneMinChars = slot.harness_options?.hermes_prune_min_chars ?? 32768;
  const skillDelivery = slot.harness_options?.hermes_skill_delivery ?? 'preload';
  const effectiveRunBudgetSec =
    runBudgetSec ?? slot.harness_options?.run_budget_sec;

  const cliToolsets: string[] = ['imaginary-codex'];
  if (slot.harness_options?.allow_terminal_probe === true) {
    cliToolsets.push('terminal');
  }
  if (slot.skill_mode === 'mcp_skill' && skillDelivery === 'discover') {
    cliToolsets.push('skills');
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

  const modelBlock: Record<string, unknown> = {
    provider,
    default: slot.model_id,
  };
  if (resolvedBaseUrl) {
    modelBlock.base_url = resolvedBaseUrl;
  }
  if (provider === 'custom' || resolvedBaseUrl) {
    modelBlock.key_env = 'HERMES_EVAL_API_KEY';
  }

  // Deliberately omit `_config_version` so Hermes performs in-memory migration cleanly across upgrades.
  return {
    ...(typeof effectiveRunBudgetSec === 'number' && effectiveRunBudgetSec > 0
      ? {
          agent: {
            run_budget_seconds: effectiveRunBudgetSec,
          },
        }
      : {}),
    auth: {
      adopt_external_logins: false,
    },
    updates: {
      check: false,
    },
    curator: {
      enabled: false,
    },
    memory: {
      memory_enabled: false,
      user_profile_enabled: false,
      nudge_interval: 0,
    },
    compression: {
      proactive_prune_min_result_chars: pruneMinChars,
    },
    skills: {
      creation_nudge_interval: 0,
      external_dirs:
        slot.skill_mode === 'mcp_skill' && skillsReadonlyDir
          ? [skillsReadonlyDir]
          : [],
    },
    model: modelBlock,
    platform_toolsets: {
      cli: cliToolsets,
    },
    mcp_servers: {
      'imaginary-codex': {
        command: process.execPath,
        args: [
          proxyScriptPath,
          '--',
          process.execPath,
          mcpServerEntryPath,
        ],
        env: serverEnv,
        timeout: 120,
        connect_timeout: 60,
        lazy: false,
      },
    },
  };
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readHermesBundledSkillNames(skillsDir: string): Set<string> {
  const manifestPath = path.join(skillsDir, '.bundled_manifest');
  if (!fs.existsSync(manifestPath)) return new Set();
  const names = new Set<string>();
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const colonIdx = trimmed.indexOf(':');
      const name = (colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed).trim();
      if (name.length > 0) {
        names.add(name.toLowerCase());
      }
    }
  } catch {
    return new Set();
  }
  return names;
}

function readSkillFrontmatterName(skillFilePath: string): string | null {
  try {
    const raw = fs.readFileSync(skillFilePath, 'utf8').slice(0, 2048);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm?.[1]) return null;
    const nameMatch = fm[1].match(/^\s*name:\s*["']?([^"'\r\n]+)["']?\s*$/m);
    return nameMatch?.[1]?.trim().toLowerCase() ?? null;
  } catch {
    return null;
  }
}

export function findSelfGeneratedSkillFiles(hermesHome: string): string[] {
  const skillsDir = path.join(hermesHome, 'skills');
  if (!fs.existsSync(skillsDir)) return [];
  const bundledNames = readHermesBundledSkillNames(skillsDir);
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        (entry.isFile() || entry.isSymbolicLink()) &&
        entry.name.toLowerCase() === 'skill.md'
      ) {
        if (bundledNames.size > 0) {
          const parentName = path.basename(path.dirname(full)).toLowerCase();
          const frontmatterName = readSkillFrontmatterName(full);
          if (
            bundledNames.has(parentName) ||
            (frontmatterName !== null && bundledNames.has(frontmatterName))
          ) {
            continue;
          }
        }
        found.push(full);
      }
    }
  };
  walk(skillsDir);
  return found;
}

function countExistingTraceLines(tracePath: string): number {
  if (!fs.existsSync(tracePath)) return 0;
  const raw = fs.readFileSync(tracePath, 'utf8').trim();
  if (!raw) return 0;
  return raw.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
}

function isImaginaryCodexMcpTool(toolName: string): boolean {
  return (
    toolName.startsWith('mcp__imaginary_codex__') ||
    toolName.startsWith('mcp__imaginary-codex__')
  );
}

/**
 * Hermes v1.1.1 exposes read-only in-session schema discovery bridge tools
 * (`tool_search` / `tool_describe`) for deferred MCP tool schemas.
 * - `tool_describe` is treated as MCP bridge metadata lookup only when every requested
 *   tool name belongs to `imaginary-codex`.
 * - `tool_search` is a read-only catalog search over the session's active toolset
 *   (never executes a tool).
 */
function isHermesMcpSchemaBridgeLookup(
  toolName: string,
  inputObj: Record<string, unknown>,
): boolean {
  if (toolName === 'tool_search') {
    return true;
  }
  if (toolName === 'tool_describe') {
    const rawNames = Array.isArray(inputObj.names)
      ? inputObj.names
      : typeof inputObj.name === 'string'
        ? [inputObj.name]
        : [];
    return (
      rawNames.length > 0 &&
      rawNames.every(
        (n) => typeof n === 'string' && isImaginaryCodexMcpTool(n),
      )
    );
  }
  return false;
}

export interface ParsedHermesStreamResult {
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
  resultExitCode?: number;
  resultErrorText?: string;
  sawSystemInit: boolean;
}

function extractErrorText(rawError: unknown): string | undefined {
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    return rawError.trim().slice(0, 300);
  }
  if (rawError && typeof rawError === 'object') {
    const rec = rawError as Record<string, unknown>;
    const msg = rec.message ?? rec.detail ?? rec.error;
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg.trim().slice(0, 300);
    }
    return JSON.stringify(rawError).slice(0, 300);
  }
  return undefined;
}

export function parseHermesStreamJson(params: {
  stdout: string;
  stderr?: string;
  skillMode: EvalSlotConfig['skill_mode'];
  skillDelivery: 'preload' | 'discover';
  turnIndex: number;
}): ParsedHermesStreamResult {
  const { stdout, stderr = '', skillMode, skillDelivery, turnIndex } = params;

  let sessionId: string | null = null;
  let finalResultText: string | null = null;
  const textChunks: string[] = [];
  const nonMcpToolCalls: NonMcpToolCall[] = [];
  const skillViewAttempts: Array<{
    key: string;
    evidence: string;
    errored: boolean;
  }> = [];
  let tokenUsage: ParsedHermesStreamResult['tokenUsage'];
  let resultExitCode: number | undefined;
  let resultErrorText: string | undefined;
  let sawSystemInit = false;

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

    if (evt.type === 'system' && evt.subtype === 'init') {
      sawSystemInit = true;
    } else if (evt.type === 'text' && typeof evt.text === 'string') {
      textChunks.push(evt.text);
    } else if (evt.type === 'error') {
      const errText =
        extractErrorText(evt.error) ?? extractErrorText(evt.message);
      if (errText) {
        resultErrorText = errText;
      }
    } else if (evt.type === 'tool_use' && typeof evt.name === 'string') {
      const toolName = evt.name;
      if (isImaginaryCodexMcpTool(toolName)) {
        continue;
      }
      const inputObj =
        evt.input && typeof evt.input === 'object' && !Array.isArray(evt.input)
          ? (evt.input as Record<string, unknown>)
          : {};
      if (isHermesMcpSchemaBridgeLookup(toolName, inputObj)) {
        continue;
      }
      nonMcpToolCalls.push({
        tool_name: toolName,
        args_summary: JSON.stringify(inputObj),
      });

      if (toolName === 'skill_view') {
        const target = String(
          inputObj.name ?? inputObj.skill ?? inputObj.skill_name ?? '',
        )
          .trim()
          .toLowerCase();
        if (target === 'lore-research') {
          const key =
            typeof evt.tool_call_id === 'string' && evt.tool_call_id.length > 0
              ? evt.tool_call_id
              : `skill_view#${skillViewAttempts.length}`;
          skillViewAttempts.push({
            key,
            evidence: `skill_view(${target})`,
            errored: false,
          });
        }
      }
    } else if (evt.type === 'tool_result' && evt.is_error === true) {
      const callId =
        typeof evt.tool_call_id === 'string' ? evt.tool_call_id : null;
      if (callId) {
        for (const attempt of skillViewAttempts) {
          if (attempt.key === callId) {
            attempt.errored = true;
          }
        }
      } else if (evt.name === 'skill_view' && skillViewAttempts.length > 0) {
        skillViewAttempts[skillViewAttempts.length - 1]!.errored = true;
      }
    } else if (evt.type === 'result') {
      if (typeof evt.text === 'string' && evt.text.trim().length > 0) {
        finalResultText = evt.text;
      }
      if (typeof evt.exit_code === 'number') {
        resultExitCode = evt.exit_code;
      }
      const errText = extractErrorText(evt.error);
      if (errText) {
        resultErrorText = errText;
      }
      const tokens = evt.tokens as Record<string, unknown> | undefined;
      if (tokens && typeof tokens === 'object') {
        tokenUsage = {
          input: typeof tokens.input === 'number' ? tokens.input : undefined,
          output: typeof tokens.output === 'number' ? tokens.output : undefined,
          cache_read:
            typeof tokens.cache_read === 'number'
              ? tokens.cache_read
              : undefined,
        };
      }
    }
  }

  if (!sessionId && stderr) {
    const m = stderr.match(/^\s*session_id:\s*(\S+)\s*$/m);
    if (m?.[1]) {
      sessionId = m[1];
    }
  }

  const assistantAnswer = (finalResultText ?? textChunks.join('')).trim();

  let skillLoaded = false;
  const skillLoadEvidence: string[] = [];

  for (const attempt of skillViewAttempts) {
    if (!attempt.errored) {
      skillLoaded = true;
      skillLoadEvidence.push(attempt.evidence);
    }
  }

  const stderrMissingSkill =
    /(?:skill[^\n]*lore-research[^\n]*not found|unknown skill[^\n]*lore-research|failed to load skill[^\n]*lore-research)/i.test(
      stderr,
    );
  const runSucceeded =
    !resultErrorText &&
    (resultExitCode === undefined || resultExitCode === 0);

  if (
    skillMode === 'mcp_skill' &&
    skillDelivery === 'preload' &&
    turnIndex === 1 &&
    runSucceeded &&
    !stderrMissingSkill &&
    (sawSystemInit || assistantAnswer.length > 0)
  ) {
    skillLoaded = true;
    skillLoadEvidence.push('preload:--skills lore-research');
  }

  return {
    sessionId,
    assistantAnswer,
    nonMcpToolCalls,
    skillLoaded,
    skillLoadEvidence: Array.from(new Set(skillLoadEvidence)),
    tokenUsage,
    resultExitCode,
    resultErrorText,
    sawSystemInit,
  };
}

/**
 * Serializes key/value pairs for Hermes `.env` safely: rejects control characters
 * (\r/\n) and escapes `\`, `"`, and `$` so `python-dotenv` never performs `$VAR`
 * interpolation on secret values.
 */
export function buildHermesDotEnvContent(
  entries: Record<string, string>,
): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(entries)) {
    if (!k || !v) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`Invalid .env key name "${k}" for Hermes sandbox.`);
    }
    if (/[\r\n\0]/.test(v)) {
      throw new Error(
        `Refusing to write multiline/control-character secret for key "${k}" into Hermes .env.`,
      );
    }
    const escaped = v
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\$/g, '\\$');
    lines.push(`${k}="${escaped}"`);
  }
  return `${lines.join('\n')}\n`;
}

export class HermesAdapter implements HarnessAdapter {
  public readonly id = 'hermes' as const;
  public readonly tier = 'tier1' as const;

  public async probeVersion(
    _slot?: EvalSlotConfig,
    evalEnv?: Record<string, string>,
  ): Promise<HarnessVersionInfo> {
    const mergedEnv = mergeEnvCaseInsensitive(process.env, evalEnv);
    const runtime = discoverHermesRuntime(mergedEnv);
    const res = await execFileCapture(runtime.hermesBin, ['--version'], {
      env: mergedEnv,
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      throw new Error(
        `Failed to run "${runtime.hermesBin} --version": ${res.stderr || res.stdout}`,
      );
    }
    const fingerprint = parseHermesVersionFingerprint(res.stdout, res.stderr);
    return {
      adapter_id: this.id,
      tier: this.tier,
      binary_path: runtime.hermesBin,
      version_fingerprint: fingerprint,
      upstream_releases_url:
        'https://github.com/NousResearch/hermes-agent/releases',
    };
  }

  public async verifyContract(
    slot?: EvalSlotConfig,
    evalEnv?: Record<string, string>,
  ): Promise<ContractCheckResult> {
    const checkedAt = new Date().toISOString();
    const mergedEnv = mergeEnvCaseInsensitive(process.env, evalEnv);
    const runtime = discoverHermesRuntime(mergedEnv);
    const versionInfo = await this.probeVersion(slot, evalEnv);

    const checks: ContractCheckResult['checks'] = [];

    const tmpHermesHome = fs.mkdtempSync(
      path.join(os.tmpdir(), 'ic-hermes-contract-'),
    );
    const tmpSkillsDir = path.join(tmpHermesHome, 'external-skills');
    fs.mkdirSync(tmpSkillsDir, { recursive: true });

    try {
      assertIsolatedHermesHome(tmpHermesHome, mergedEnv);

      const isoEnv = buildHermesIsolatedEnv({
        baseEnv: mergedEnv,
        hermesHome: tmpHermesHome,
      });

      // 1. Check `chat --help` via isolatedCommand + isoEnv (verifies flags & isolated runtime parity)
      const helpRes = await execFileCapture(
        runtime.isolatedCommand,
        [...runtime.isolatedBaseArgs, 'chat', '--help'],
        { env: isoEnv, timeoutMs: 20_000 },
      );
      checks.push({
        name: 'cli_chat_help_exit_zero',
        ok: helpRes.ok,
        detail: helpRes.ok
          ? 'hermes chat --help exited with 0 in isolated runtime'
          : `hermes chat --help failed: ${(helpRes.stderr || helpRes.stdout).slice(0, 200)}`,
      });

      const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
      for (const flag of REQUIRED_HERMES_CHAT_FLAGS) {
        const found = hasCliFlagInHelp(helpText, flag);
        checks.push({
          name: `flag:${flag}`,
          ok: found,
          detail: found
            ? `Found required CLI flag ${flag}`
            : `Missing required CLI flag ${flag} in hermes chat --help`,
        });
      }

      // 2. Zero-LLM isolated HERMES_HOME config check & config get verification
      const dummySlot: EvalSlotConfig = slot ?? {
        slot_id: 'contract-hermes',
        harness_adapter: 'hermes',
        model_id: 'contract-model',
        provider_name: 'custom',
        api_key_env: 'CONTRACT_KEY',
        provider_trust: 'direct_official',
        skill_mode: 'mcp_skill',
        cache_mode: 'cold-live',
      };
      const cfgObj = buildHermesConfigObject({
        slot: { ...dummySlot, skill_mode: 'mcp_skill' },
        proxyScriptPath: 'eval/mcp-trace-proxy.mjs',
        mcpServerEntryPath: 'dist/mcp/cli.js',
        traceOutPath: path.join(tmpHermesHome, 'trace.jsonl'),
        cacheDir: path.join(tmpHermesHome, 'cache'),
        turnIndex: 1,
        seqOffset: 0,
        mcpServerEnv: { IMAGINARY_CODEX_SOURCES: 'both' },
        unsetEnvKeys: [],
        resolvedBaseUrl: 'https://example.test/v1',
        skillsReadonlyDir: tmpSkillsDir,
      });
      fs.writeFileSync(
        path.join(tmpHermesHome, 'config.yaml'),
        YAML.stringify(cfgObj),
        'utf8',
      );

      const checkRes = await execFileCapture(
        runtime.isolatedCommand,
        [...runtime.isolatedBaseArgs, 'config', 'check'],
        { env: isoEnv, timeoutMs: 20_000 },
      );
      checks.push({
        name: 'isolated_config_check',
        ok: checkRes.ok,
        detail: checkRes.ok
          ? 'Isolated HERMES_HOME config check succeeded without _config_version hardcoding'
          : `Isolated config check failed: ${(checkRes.stderr || checkRes.stdout).slice(0, 200)}`,
      });

      const toolsetsRes = await execFileCapture(
        runtime.isolatedCommand,
        [...runtime.isolatedBaseArgs, 'config', 'get', 'platform_toolsets'],
        { env: isoEnv, timeoutMs: 20_000 },
      );
      const toolsetsOut = `${toolsetsRes.stdout}\n${toolsetsRes.stderr}`;
      const toolsetsOk =
        toolsetsRes.ok && toolsetsOut.includes('imaginary-codex');
      checks.push({
        name: 'isolated_platform_toolsets_effective',
        ok: toolsetsOk,
        detail: toolsetsOk
          ? 'platform_toolsets.cli resolved with imaginary-codex'
          : `platform_toolsets.cli missing imaginary-codex: ${toolsetsOut.slice(0, 200)}`,
      });

      const mcpRes = await execFileCapture(
        runtime.isolatedCommand,
        [...runtime.isolatedBaseArgs, 'config', 'get', 'mcp_servers'],
        { env: isoEnv, timeoutMs: 20_000 },
      );
      const mcpOut = `${mcpRes.stdout}\n${mcpRes.stderr}`;
      const mcpOk =
        mcpRes.ok &&
        mcpOut.includes('imaginary-codex') &&
        mcpOut.includes('mcp-trace-proxy.mjs');
      checks.push({
        name: 'isolated_mcp_server_effective',
        ok: mcpOk,
        detail: mcpOk
          ? 'mcp_servers.imaginary-codex mounted via mcp-trace-proxy.mjs'
          : `mcp_servers.imaginary-codex invalid: ${mcpOut.slice(0, 200)}`,
      });

      const skillsRes = await execFileCapture(
        runtime.isolatedCommand,
        [...runtime.isolatedBaseArgs, 'config', 'get', 'skills'],
        { env: isoEnv, timeoutMs: 20_000 },
      );
      const skillsOut = `${skillsRes.stdout}\n${skillsRes.stderr}`;
      const skillsOk =
        skillsRes.ok &&
        skillsOut.includes('external_dirs') &&
        skillsOut.includes('external-skills');
      checks.push({
        name: 'isolated_skills_external_dirs_effective',
        ok: skillsOk,
        detail: skillsOk
          ? 'skills.external_dirs resolved to isolated sandbox directory'
          : `skills.external_dirs verification failed: ${skillsOut.slice(0, 200)}`,
      });
    } finally {
      fs.rmSync(tmpHermesHome, { recursive: true, force: true });
    }

    const ok = checks.every((c) => c.ok);
    return {
      ok,
      checked_at: checkedAt,
      version_fingerprint: versionInfo.version_fingerprint,
      checks,
      remediation_hint: ok
        ? undefined
        : `Inspect "${runtime.hermesBin} chat --help" and "${versionInfo.upstream_releases_url}", then update eval/adapters/hermes.ts.`,
    };
  }

  public async prepare(ctx: AdapterPrepareContext): Promise<PreparedSession> {
    const mergedEnv = mergeEnvCaseInsensitive(process.env, ctx.evalEnv);
    const runtime = discoverHermesRuntime(mergedEnv);

    const hermesHome = path.join(ctx.sandboxDir, 'hermes-home');
    fs.mkdirSync(hermesHome, { recursive: true });
    assertIsolatedHermesHome(hermesHome, mergedEnv);

    let skillsReadonlyDir: string | undefined;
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
      skillsReadonlyDir = path.join(ctx.sandboxDir, 'skills-readonly');
      const skillDestDir = path.join(skillsReadonlyDir, 'lore-research');
      fs.mkdirSync(skillDestDir, { recursive: true });
      skillFilePath = path.join(skillDestDir, 'SKILL.md');
      fs.copyFileSync(skillSrc, skillFilePath);
      skillInitialSha256 = sha256File(skillFilePath);
    }

    const provider = ctx.slot.provider_name ?? 'custom';
    const envEntries: Record<string, string> = {};
    if (ctx.resolvedApiKey) {
      envEntries.HERMES_EVAL_API_KEY = ctx.resolvedApiKey;
      const keyEnvName = ctx.resolvedApiKeyEnv ?? ctx.slot.api_key_env;
      if (keyEnvName) {
        envEntries[keyEnvName] = ctx.resolvedApiKey;
      }
      const nativeEnv = PROVIDER_NATIVE_KEY_ENV[provider.toLowerCase()];
      if (nativeEnv) {
        envEntries[nativeEnv] = ctx.resolvedApiKey;
      }
    }
    const dotEnvPath = path.join(hermesHome, '.env');
    fs.writeFileSync(
      dotEnvPath,
      buildHermesDotEnvContent(envEntries),
      'utf8',
    );

    const cfgObj = buildHermesConfigObject({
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
      skillsReadonlyDir,
    });
    fs.writeFileSync(
      path.join(hermesHome, 'config.yaml'),
      YAML.stringify(cfgObj),
      'utf8',
    );

    return {
      adapterState: {
        isolatedCommand: runtime.isolatedCommand,
        isolatedBaseArgs: runtime.isolatedBaseArgs,
        hermesHome,
        dotEnvPath,
        skillsReadonlyDir,
        skillFilePath,
        skillInitialSha256,
        envEntries,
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

    const isolatedCommand = String(session.adapterState.isolatedCommand);
    const isolatedBaseArgs =
      (session.adapterState.isolatedBaseArgs as string[] | undefined) ?? [];
    const hermesHome = String(session.adapterState.hermesHome);
    const skillsReadonlyDir = session.adapterState.skillsReadonlyDir as
      | string
      | undefined;
    const skillFilePath = session.adapterState.skillFilePath as
      | string
      | undefined;
    const skillInitialSha256 = session.adapterState.skillInitialSha256 as
      | string
      | undefined;
    const envEntries =
      (session.adapterState.envEntries as Record<string, string> | undefined) ??
      {};

    const mergedEnv = mergeEnvCaseInsensitive(process.env, ctx.evalEnv);
    assertIsolatedHermesHome(hermesHome, mergedEnv);

    const turnEnvEntries: Record<string, string> = { ...envEntries };
    if (ctx.useProxy === true && ctx.resolvedProxyUrl) {
      turnEnvEntries.HTTPS_PROXY = ctx.resolvedProxyUrl;
      turnEnvEntries.HTTP_PROXY = ctx.resolvedProxyUrl;
    }
    const childEnv = buildHermesIsolatedEnv({
      baseEnv: process.env,
      hermesHome,
      stripProxyEnv: true,
      extraEnv: turnEnvEntries,
    });

    // For Turn 2+, stop any idle isolated gateway from the previous turn so the updated
    // config.yaml (with new EVAL_TURN_INDEX / EVAL_SEQ_OFFSET) is loaded cleanly on resume.
    if (turnIndex >= 2) {
      await execFileCapture(
        isolatedCommand,
        [...isolatedBaseArgs, 'gateway', 'stop'],
        { env: childEnv, timeoutMs: 15_000 },
      ).catch(() => undefined);
    }

    // Pre-turn check: no self-generated SKILL.md inside sandbox hermes-home/skills/
    const preGeneratedSkills = findSelfGeneratedSkillFiles(hermesHome);
    if (preGeneratedSkills.length > 0) {
      return {
        turn_index: turnIndex,
        turn_id: turn.turn_id,
        session_id: previousSessionId,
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
        infra_error: `HERMES_SELF_GENERATED_SKILL_DETECTED: ${preGeneratedSkills.join(', ')}`,
      };
    }

    // Rewrite config.yaml with updated EVAL_TURN_INDEX, EVAL_SEQ_OFFSET, and agent.run_budget_seconds
    const seqOffset = countExistingTraceLines(ctx.traceOutPath);
    const cfgObj = buildHermesConfigObject({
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
      skillsReadonlyDir,
      runBudgetSec: ctx.slot.harness_options?.run_budget_sec ?? timeoutSec,
    });
    fs.writeFileSync(
      path.join(hermesHome, 'config.yaml'),
      YAML.stringify(cfgObj),
      'utf8',
    );

    const provider = ctx.slot.provider_name ?? 'custom';
    const maxTurns = ctx.slot.harness_options?.max_turns ?? 12;
    const skillDelivery =
      ctx.slot.harness_options?.hermes_skill_delivery ?? 'preload';

    // Never pass --api-key on CLI (prevent Win32_Process.CommandLine secret exposure).
    // Hermes v1.1.1 canonical gateway_chat rejects --no-restore-cwd and --run-budget
    // (use --in <cwd> and config.yaml agent.run_budget_seconds instead), and on --resume
    // retains the session's frozen launch route without repeating creation flags.
    const args: string[] = [
      ...isolatedBaseArgs,
      'chat',
      '--cli',
      '--query-file',
      '-',
      '--oneshot',
      '--format',
      'stream-json',
    ];

    if (previousSessionId && turnIndex >= 2) {
      args.push('--resume', previousSessionId);
    } else {
      args.push(
        '--in',
        ctx.cwd,
        '--source',
        'tool',
        '--model',
        ctx.slot.model_id,
        '--provider',
        provider,
        '--max-turns',
        String(maxTurns),
      );
      if (ctx.resolvedBaseUrl) {
        args.push('--base-url', ctx.resolvedBaseUrl);
      }
      if (ctx.slot.harness_options?.reasoning_effort) {
        args.push('--reasoning', ctx.slot.harness_options.reasoning_effort);
      }
      // Note: Hermes `--ignore-rules` also disables preloaded skills, so it is applied to Group A only.
      // Group B runs inside an isolated sandbox cwd outside any Git repository.
      if (ctx.slot.skill_mode === 'pure_mcp') {
        args.push('--ignore-rules');
      } else if (skillDelivery === 'preload' && turnIndex === 1) {
        args.push('--skills', 'lore-research');
      }
    }

    const secretsToRedact = Array.from(
      new Set([
        ...ctx.secrets,
        ...(ctx.resolvedApiKey ? [ctx.resolvedApiKey] : []),
      ]),
    );

    const execRes = await spawnWithTimeout({
      command: isolatedCommand,
      args,
      cwd: ctx.cwd,
      env: childEnv,
      stdinText: turn.prompt,
      timeoutMs: timeoutSec * 1000,
      rawLogStream,
      secrets: secretsToRedact,
    });

    const endedAt = new Date().toISOString();
    const parsed = parseHermesStreamJson({
      stdout: execRes.stdout,
      stderr: execRes.stderr,
      skillMode: ctx.slot.skill_mode,
      skillDelivery,
      turnIndex,
    });

    let infraError: string | null = null;
    if (execRes.spawnError) {
      infraError = `SPAWN_ERROR: ${execRes.spawnError}`;
    } else if (execRes.timedOut) {
      infraError = 'TURN_TIMEOUT';
    } else if (parsed.resultErrorText) {
      infraError = `HERMES_RESULT_ERROR: ${parsed.resultErrorText}`;
    } else if (
      typeof parsed.resultExitCode === 'number' &&
      parsed.resultExitCode !== 0
    ) {
      infraError = `HERMES_RESULT_EXIT_${parsed.resultExitCode}`;
    }

    // Post-turn Group B sandbox SKILL.md integrity check (SHA-256 instead of chmod 0o444)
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

    // Post-turn check: ensure no self-generated SKILL.md was written into hermes-home/skills
    const postGeneratedSkills = findSelfGeneratedSkillFiles(hermesHome);
    if (postGeneratedSkills.length > 0) {
      infraError = infraError
        ? `${infraError}; HERMES_SELF_GENERATED_SKILL_DETECTED`
        : 'HERMES_SELF_GENERATED_SKILL_DETECTED';
    }

    const effectiveExitCode =
      execRes.exitCode !== 0
        ? execRes.exitCode
        : typeof parsed.resultExitCode === 'number' && parsed.resultExitCode !== 0
          ? parsed.resultExitCode
          : infraError
            ? 1
            : 0;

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
    ctx: AdapterPrepareContext,
    session: PreparedSession,
  ): Promise<void> {
    // Stop any idle isolated sandbox gateway before releasing sandbox files (prevents Windows EBUSY)
    const isolatedCommand = session.adapterState.isolatedCommand;
    const isolatedBaseArgs =
      (session.adapterState.isolatedBaseArgs as string[] | undefined) ?? [];
    const hermesHome = session.adapterState.hermesHome;
    if (
      typeof isolatedCommand === 'string' &&
      typeof hermesHome === 'string' &&
      fs.existsSync(hermesHome)
    ) {
      const mergedEnv = mergeEnvCaseInsensitive(process.env, ctx.evalEnv);
      try {
        assertIsolatedHermesHome(hermesHome, mergedEnv);
        const stopEnv = buildHermesIsolatedEnv({
          baseEnv: process.env,
          hermesHome,
          stripProxyEnv: true,
        });
        await execFileCapture(
          isolatedCommand,
          [...isolatedBaseArgs, 'gateway', 'stop'],
          { env: stopEnv, timeoutMs: 15_000 },
        );
      } catch {
        // best-effort cleanup
      }
    }

    // Always remove plaintext .env even when --keep-sandbox is enabled
    const dotEnvPath = session.adapterState.dotEnvPath;
    if (typeof dotEnvPath === 'string' && fs.existsSync(dotEnvPath)) {
      fs.rmSync(dotEnvPath, { force: true });
    }
  }
}
