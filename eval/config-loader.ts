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

const EvalOffpeakWindowSchema = z
  .object({
    start: z.string().regex(HHMM_REGEX, 'Expected HH:MM'),
    end: z.string().regex(HHMM_REGEX, 'Expected HH:MM'),
    weekend_all_day: z.boolean().optional(),
  })
  .strict();

const EvalProviderPacingSchema = z
  .object({
    min_interval_sec: z.number().nonnegative(),
    jitter_sec: z.number().nonnegative().optional(),
    rate_limit_backoff_sec: z.array(z.number().nonnegative()).optional(),
  })
  .strict();

const EvalProviderSchema = z
  .object({
    billing_mode: z.enum(['subscription', 'pay_as_you_go', 'free_api']),
    provider_trust: z.enum(['direct_official', 'third_party_relay']),
    api_key_env: z.string().min(1),
    endpoints: z
      .object({
        openai: z.string().url().optional(),
        openai_env: z.string().min(1).optional(),
        anthropic: z.string().url().optional(),
        anthropic_env: z.string().min(1).optional(),
        gemini_decisions: z.string().url().optional(),
      })
      .strict()
      .refine(
        (eps) => Object.values(eps).some((v) => typeof v === 'string' && v.length > 0),
        'providers.<id>.endpoints must define at least one endpoint',
      )
      .optional(),
    use_proxy: z.boolean().optional(),
    proxy_env: z.string().min(1).optional(),
    zero_retention_paid_tier: z.boolean().optional(),
    max_input_tokens_per_min: z.number().int().positive().optional(),
    headless_judge_harness: z.enum(['dsh-cli']).optional(),
    allowed_harnesses: z
      .array(z.enum(['claude-code', 'dsh', 'hermes', 'manual-import']))
      .optional(),
    pacing: EvalProviderPacingSchema.optional(),
    offpeak_window: EvalOffpeakWindowSchema.optional(),
  })
  .strict();

const EvalJudgeProtocolSchema = z.enum(['openai', 'anthropic', 'dsh-cli']);

const EvalSlotSchema = z.object({
  slot_id: SafeIdSchema,
  provider: z.string().min(1).optional(),
  endpoint_protocol: z.enum(['openai', 'anthropic']).optional(),
  harness_adapter: z.enum(['claude-code', 'dsh', 'hermes', 'manual-import']),
  model_id: z.string().min(1),
  model_family_override: z.string().min(1).optional(),
  provider_name: z.string().min(1).optional(),
  base_url: z.string().url().optional(),
  base_url_env: z.string().min(1).optional(),
  api_key_env: z.string().min(1).optional(),
  provider_trust: z.enum(['direct_official', 'third_party_relay']).optional(),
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
  warm_between_cases_delay_sec: z.number().nonnegative().optional(),
  between_cases_jitter_sec: z.number().nonnegative().optional(),
  cooldown_buffer_sec: z.number().nonnegative().default(15),
  max_consecutive_cooldown_cases: z.number().int().positive().default(2),
  turn_timeout_sec: z.number().int().positive().default(180),
  offpeak_window: EvalOffpeakWindowSchema.optional(),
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
    provider: z.string().min(1).optional(),
    endpoint: z.string().url().optional(),
    model: z.string().min(1).default('gemini-decision-2'),
    api_key_env: z.string().min(1).optional(),
    use_proxy: z.boolean().optional(),
    zero_retention_paid_tier: z.boolean().optional(),
    max_input_tokens_per_min: z.number().int().positive().optional(),
    escalation_prob_threshold: z.number().min(0).max(1).default(0.35),
    min_score_threshold: z.number().min(1).max(5).default(3.5),
  }).strict(),
  l2_fallback: z
    .object({
      provider: z.string().min(1).optional(),
      protocol: EvalJudgeProtocolSchema.optional(),
      base_url: z.string().url().optional(),
      model: z.string().min(1),
      api_key_env: z.string().min(1).optional(),
      use_proxy: z.boolean().optional(),
    })
    .strict()
    .optional(),
  l3_generative: z
    .object({
      provider: z.string().min(1).optional(),
      protocol: EvalJudgeProtocolSchema.optional(),
      base_url: z.string().url().optional(),
      model: z.string().min(1),
      api_key_env: z.string().min(1).optional(),
      use_proxy: z.boolean().optional(),
      secondary_provider: z.string().min(1).optional(),
      secondary_protocol: EvalJudgeProtocolSchema.optional(),
      secondary_base_url: z.string().url().optional(),
      secondary_model: z.string().min(1).optional(),
      secondary_api_key_env: z.string().min(1).optional(),
      secondary_use_proxy: z.boolean().optional(),
    })
    .strict(),
}).strict();

const EvalMatrixSchema = z
  .object({
    schema_version: z.literal('1.0'),
    providers: z.record(SafeIdSchema, EvalProviderSchema).optional(),
    schedule: EvalScheduleSchema,
    judge: EvalJudgeSchema,
    slots: z.array(EvalSlotSchema).min(1),
  })
  .strict()
  .superRefine((matrix, ctx) => {
    const providers = matrix.providers ?? {};
    const assertProviderExists = (ref: string | undefined, p: (string | number)[]): void => {
      if (ref && !Object.prototype.hasOwnProperty.call(providers, ref)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: p,
          message: `Unknown provider reference "${ref}" (not declared in top-level "providers").`,
        });
      }
    };

    for (let i = 0; i < matrix.slots.length; i++) {
      const slot = matrix.slots[i]!;
      assertProviderExists(slot.provider, ['slots', i, 'provider']);
      if (slot.provider && providers[slot.provider]) {
        const prov = providers[slot.provider]!;
        if (
          slot.harness_adapter !== 'manual-import' &&
          prov.allowed_harnesses &&
          prov.allowed_harnesses.length > 0 &&
          !prov.allowed_harnesses.includes(slot.harness_adapter)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['slots', i, 'harness_adapter'],
            message: `Slot "${slot.slot_id}" uses harness "${slot.harness_adapter}" not allowed by provider "${slot.provider}".`,
          });
        }
      }
      if (!slot.provider) {
        if (!slot.api_key_env) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['slots', i, 'api_key_env'],
            message: `Slot "${slot.slot_id}" must specify either "provider" or inline "api_key_env".`,
          });
        }
        if (!slot.provider_trust) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['slots', i, 'provider_trust'],
            message: `Slot "${slot.slot_id}" must specify either "provider" or inline "provider_trust".`,
          });
        }
      }
    }

    assertProviderExists(matrix.judge.l2_decision2.provider, [
      'judge',
      'l2_decision2',
      'provider',
    ]);
    if (
      matrix.judge.l2_decision2.provider &&
      providers[matrix.judge.l2_decision2.provider]?.billing_mode ===
        'subscription'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['judge', 'l2_decision2', 'provider'],
        message: `judge.l2_decision2 cannot use subscription provider "${matrix.judge.l2_decision2.provider}" (direct HTTP only supports free_api or pay_as_you_go).`,
      });
    }

    if (matrix.judge.l2_fallback) {
      const fb = matrix.judge.l2_fallback;
      assertProviderExists(fb.provider, ['judge', 'l2_fallback', 'provider']);
      if (
        fb.provider &&
        providers[fb.provider]?.billing_mode === 'subscription' &&
        (fb.protocol === 'openai' || fb.protocol === 'anthropic')
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['judge', 'l2_fallback', 'protocol'],
          message: `judge.l2_fallback uses subscription provider "${fb.provider}" and cannot specify direct HTTP protocol "${fb.protocol}".`,
        });
      }
      if (!fb.provider) {
        if (!fb.protocol) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['judge', 'l2_fallback', 'protocol'],
            message: 'l2_fallback must specify either "provider" or "protocol".',
          });
        }
        if (!fb.base_url) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['judge', 'l2_fallback', 'base_url'],
            message: 'l2_fallback must specify either "provider" or "base_url".',
          });
        }
        if (!fb.api_key_env) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['judge', 'l2_fallback', 'api_key_env'],
            message:
              'l2_fallback must specify either "provider" or "api_key_env".',
          });
        }
      }
    }

    const l3 = matrix.judge.l3_generative;
    assertProviderExists(l3.provider, ['judge', 'l3_generative', 'provider']);
    if (
      l3.provider &&
      providers[l3.provider]?.billing_mode === 'subscription' &&
      (l3.protocol === 'openai' || l3.protocol === 'anthropic')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['judge', 'l3_generative', 'protocol'],
        message: `judge.l3_generative uses subscription provider "${l3.provider}" and cannot specify direct HTTP protocol "${l3.protocol}".`,
      });
    }
    if (!l3.provider) {
      if (!l3.protocol) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['judge', 'l3_generative', 'protocol'],
          message: 'l3_generative must specify either "provider" or "protocol".',
        });
      }
      if (!l3.base_url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['judge', 'l3_generative', 'base_url'],
          message: 'l3_generative must specify either "provider" or "base_url".',
        });
      }
      if (!l3.api_key_env) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['judge', 'l3_generative', 'api_key_env'],
          message:
            'l3_generative must specify either "provider" or "api_key_env".',
        });
      }
    }

    assertProviderExists(l3.secondary_provider, [
      'judge',
      'l3_generative',
      'secondary_provider',
    ]);
    if (l3.secondary_provider && !l3.secondary_model) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['judge', 'l3_generative', 'secondary_model'],
        message:
          'l3_generative.secondary_provider requires "secondary_model" to be specified.',
      });
    }
    if (
      l3.secondary_provider &&
      providers[l3.secondary_provider]?.billing_mode === 'subscription' &&
      (l3.secondary_protocol === 'openai' ||
        l3.secondary_protocol === 'anthropic')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['judge', 'l3_generative', 'secondary_protocol'],
        message: `judge.l3_generative secondary uses subscription provider "${l3.secondary_provider}" and cannot specify direct HTTP protocol "${l3.secondary_protocol}".`,
      });
    }
    if (l3.secondary_model && !l3.secondary_provider) {
      if (!l3.secondary_base_url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['judge', 'l3_generative', 'secondary_base_url'],
          message:
            'l3_generative.secondary_model requires either "secondary_provider" or "secondary_base_url".',
        });
      }
      if (!l3.secondary_api_key_env) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['judge', 'l3_generative', 'secondary_api_key_env'],
          message:
            'l3_generative.secondary_model requires either "secondary_provider" or "secondary_api_key_env".',
        });
      }
    }
  });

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

const SECRET_ENV_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PROXY)/i;

export function extractSecretsFromEnv(
  env: Record<string, string | undefined>,
): string[] {
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value === 'string' &&
      value.length >= 8 &&
      !value.includes('REPLACE_ME') &&
      SECRET_ENV_KEY_PATTERN.test(key)
    ) {
      secrets.add(value);
    }
  }
  return Array.from(secrets);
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

  const secrets = new Set<string>([
    ...extractSecretsFromEnv(fileVars),
    ...extractSecretsFromEnv(process.env),
  ]);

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
