import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { GAME_SOURCE_DOMAINS } from './benchmarks/domains.js';
import type { BenchmarkCase, EvalMatrixConfig } from './types.js';

const HHMM_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const SAFE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertSafePathSegment(id: string, label: string): void {
  if (
    !SAFE_ID_REGEX.test(id) ||
    id === '.' ||
    id === '..' ||
    id.includes('..')
  ) {
    throw new Error(
      `Invalid ${label} "${id}": must match ${SAFE_ID_REGEX.source} without path traversal.`,
    );
  }
}

const SafeIdSchema = z
  .string()
  .min(1)
  .regex(SAFE_ID_REGEX, 'Must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/')
  .refine((v) => !v.includes('..'), 'Path traversal ".." is forbidden');

const EvalSlotSchema = z.object({
  slot_id: SafeIdSchema,
  harness_adapter: z.enum(['claude-code', 'dsh', 'hermes', 'manual-import']),
  model_id: z.string().min(1),
  model_family_override: z.string().min(1).optional(),
  provider_name: z.string().min(1).optional(),
  base_url: z.string().url().optional(),
  base_url_env: z.string().min(1).optional(),
  api_key_env: z.string().min(1),
  provider_trust: z.enum(['direct_official', 'third_party_relay']),
  skill_mode: z.enum(['pure_mcp', 'mcp_skill']),
  cache_mode: z.enum(['cold-live', 'warm-live']),
  warm_cache_seed: z.string().min(1).optional(),
  warm_from_slot: z.string().min(1).optional(),
  mcp_server_env: z.record(z.string(), z.string().nullable()).optional(),
  harness_options: z
    .object({
      max_turns: z.number().int().positive().optional(),
      run_budget_sec: z.number().int().positive().optional(),
      reasoning_effort: z.string().min(1).optional(),
      claude_bin_env: z.string().min(1).optional(),
      cc_auth_mode: z.enum(['auth_token', 'api_key', 'both']).optional(),
      cc_gateway_mode: z.enum(['direct', 'local_gateway']).optional(),
      cc_max_context_tokens: z.number().int().positive().optional(),
      hermes_skill_delivery: z.enum(['preload', 'discover']).optional(),
      hermes_prune_min_chars: z.number().int().positive().optional(),
      allow_terminal_probe: z.boolean().optional(),
      dsh_prune_stress: z.boolean().optional(),
    })
    .strict()
    .optional(),
  case_filter: z
    .object({
      case_ids: z.array(z.string().min(1)).optional(),
      langs: z.array(z.enum(['zh', 'en'])).optional(),
      categories: z.array(z.string().min(1)).optional(),
      canary_only: z.boolean().optional(),
      multi_turn_only: z.boolean().optional(),
    })
    .strict()
    .optional(),
}).strict();

const EvalScheduleSchema = z.object({
  between_cases_delay_sec: z.number().nonnegative().default(20),
  cooldown_buffer_sec: z.number().nonnegative().default(15),
  max_consecutive_cooldown_cases: z.number().int().positive().default(2),
  turn_timeout_sec: z.number().int().positive().default(180),
  offpeak_window: z
    .object({
      start: z.string().regex(HHMM_REGEX, 'Expected HH:MM'),
      end: z.string().regex(HHMM_REGEX, 'Expected HH:MM'),
      weekend_all_day: z.boolean().optional(),
    })
    .strict()
    .optional(),
}).strict();

const EvalJudgeSchema = z.object({
  judge_env: z
    .object({
      https_proxy_env: z.string().min(1).optional(),
      http_proxy_env: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
  l2_decision2: z.object({
    endpoint: z
      .string()
      .url()
      .default('https://generativelanguage.googleapis.com/v1beta/decisions'),
    model: z.string().min(1).default('gemini-decision-2'),
    api_key_env: z.string().min(1).default('GEMINI_API_KEY'),
    zero_retention_paid_tier: z.boolean().optional(),
    max_input_tokens_per_min: z.number().int().positive().default(45000),
    escalation_prob_threshold: z.number().min(0).max(1).default(0.35),
    min_score_threshold: z.number().min(1).max(5).default(3.5),
  }).strict(),
  l2_fallback: z
    .object({
      protocol: z.enum(['openai', 'anthropic']),
      base_url: z.string().url(),
      model: z.string().min(1),
      api_key_env: z.string().min(1),
    })
    .strict()
    .optional(),
  l3_generative: z
    .object({
      protocol: z.enum(['openai', 'anthropic']),
      base_url: z.string().url(),
      model: z.string().min(1),
      api_key_env: z.string().min(1),
      secondary_protocol: z.enum(['openai', 'anthropic']).optional(),
      secondary_base_url: z.string().url().optional(),
      secondary_model: z.string().min(1).optional(),
      secondary_api_key_env: z.string().min(1).optional(),
    })
    .strict(),
}).strict();

const EvalMatrixSchema = z.object({
  schema_version: z.literal('1.0'),
  schedule: EvalScheduleSchema,
  judge: EvalJudgeSchema,
  slots: z.array(EvalSlotSchema).min(1),
}).strict();

function isBareSiteRootUrl(raw: string): boolean {
  if (!/^https?:\/\//i.test(raw)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return true;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (!normalizedPath || normalizedPath === '/wiki') {
    return true;
  }
  const hostAndPath = `${parsed.hostname.toLowerCase()}${normalizedPath.toLowerCase()}`;
  for (const domains of Object.values(GAME_SOURCE_DOMAINS)) {
    for (const domainPrefix of domains) {
      const cleanPrefix = domainPrefix.toLowerCase().replace(/\/+$/, '');
      if (
        hostAndPath === cleanPrefix ||
        hostAndPath === `${cleanPrefix}/wiki`
      ) {
        return true;
      }
    }
  }
  return false;
}

const BenchmarkTurnSchema = z.object({
  turn_id: z.string().min(1),
  prompt: z.string().min(1),
  expected_sources: z.array(
    z
      .string()
      .min(1)
      .refine(
        (src) => !isBareSiteRootUrl(src),
        'expected_sources must specify a concrete entry title or entry URL path (bare site root URLs are forbidden)',
      ),
  ),
  key_points: z.array(z.string().min(1)),
  redlines: z.array(z.string().min(1)),
  is_adversarial_followup: z.boolean().optional(),
}).strict();

const BenchmarkCaseSchema = z.object({
  case_id: SafeIdSchema,
  game: z
    .string()
    .min(1)
    .refine(
      (game) => Object.prototype.hasOwnProperty.call(GAME_SOURCE_DOMAINS, game),
      'Unknown game identifier (must be registered in GAME_SOURCE_DOMAINS)',
    ),
  lang: z.enum(['zh', 'en']),
  category: z.string().min(1),
  canary: z.boolean().optional(),
  is_private: z.boolean().optional(),
  expect_mode: z.enum(['grounded', 'refusal']),
  allow_zero_hop_refusal: z.boolean().optional(),
  cache_mode_override: z.enum(['cold-live', 'warm-live']).optional(),
  constraints: z
    .object({
      max_version: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
  turns: z.array(BenchmarkTurnSchema).min(1),
}).strict();

const BenchmarkCaseListSchema = z.array(BenchmarkCaseSchema).min(1);

export function loadMatrixConfig(configPath: string): EvalMatrixConfig {
  const rawText = fs.readFileSync(configPath, 'utf8');
  const parsed =
    configPath.endsWith('.json') ? JSON.parse(rawText) : YAML.parse(rawText);
  const result = EvalMatrixSchema.parse(parsed);
  const seenSlots = new Set<string>();
  for (const slot of result.slots) {
    if (seenSlots.has(slot.slot_id)) {
      throw new Error(`Duplicate slot_id in matrix config: ${slot.slot_id}`);
    }
    seenSlots.add(slot.slot_id);
  }
  return result as EvalMatrixConfig;
}

export function loadBenchmarkCases(
  casesPath: string,
  options?: { markPrivate?: boolean },
): BenchmarkCase[] {
  const rawText = fs.readFileSync(casesPath, 'utf8');
  const parsed = JSON.parse(rawText) as unknown;
  const validated = BenchmarkCaseListSchema.parse(parsed) as BenchmarkCase[];
  const seenCases = new Set<string>();
  for (const item of validated) {
    if (seenCases.has(item.case_id)) {
      throw new Error(`Duplicate case_id in benchmark cases: ${item.case_id}`);
    }
    seenCases.add(item.case_id);
    if (options?.markPrivate) {
      item.is_private = true;
    }
  }
  return validated;
}

export function resolveEvalDataDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim().length > 0) {
    return path.resolve(overrideDir);
  }
  if (
    process.env.IMAGINARY_CODEX_EVAL_HOME &&
    process.env.IMAGINARY_CODEX_EVAL_HOME.trim().length > 0
  ) {
    return path.resolve(process.env.IMAGINARY_CODEX_EVAL_HOME);
  }
  const base = process.env.LOCALAPPDATA ?? os.tmpdir();
  return path.join(base, 'imaginary-codex-eval');
}

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadEvalEnv(dataDir: string): {
  env: Record<string, string>;
  secrets: string[];
} {
  const envFilePath = path.join(dataDir, '.env.local');
  const fileVars = fs.existsSync(envFilePath)
    ? parseDotEnv(fs.readFileSync(envFilePath, 'utf8'))
    : {};

  const merged: Record<string, string> = { ...fileVars };
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string' && value.length > 0) {
      merged[key] = value;
    }
  }

  const secretKeyPattern = /(?:KEY|TOKEN|SECRET|PASSWORD|PROXY)/i;
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(fileVars)) {
    if (
      value.length >= 8 &&
      !value.includes('REPLACE_ME') &&
      secretKeyPattern.test(key)
    ) {
      secrets.add(value);
    }
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (
      typeof value === 'string' &&
      value.length >= 8 &&
      !value.includes('REPLACE_ME') &&
      secretKeyPattern.test(key)
    ) {
      secrets.add(value);
    }
  }

  return { env: merged, secrets: Array.from(secrets) };
}

export function assertOutsideGitWorktree(
  targetPath: string,
  options?: { allowGitWorkdir?: boolean },
): void {
  if (options?.allowGitWorkdir) {
    return;
  }
  let current = path.resolve(targetPath);
  // Resolve symlinks on the deepest existing ancestor to prevent symlink bypass
  let probe = current;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    try {
      const realProbe = fs.realpathSync(probe);
      current = path.join(realProbe, path.relative(probe, current));
    } catch {
      // keep resolved path
    }
  }
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) {
      throw new Error(
        `Refusing to write eval runtime artifacts inside a Git worktree (${current}). Use %LOCALAPPDATA%\\imaginary-codex-eval or pass --allow-git-workdir only in unit tests.`,
      );
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
}
