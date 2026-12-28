import { fetch as undiciFetch } from 'undici';
import { z } from 'zod';
import { extractSecretsFromEnv } from '../config-loader.js';
import type { EvalClock } from '../process-utils.js';
import type { ProviderPacer } from '../provider-policy.js';
import type {
  BenchmarkCase,
  EvalJudgeConfig,
  EvalProviderConfig,
  EvalSlotConfig,
  L1Report,
  L2CaseSummary,
  L3AttributionReport,
  NormalizedTraceEntry,
  TurnRecord,
} from '../types.js';
import { DshJudgeTransport, type HeadlessJudgeTransport } from './dsh-judge-transport.js';
import { createJudgeDispatcher, type FetchLike } from './l2-decision2.js';
import {
  callGenerativeLlm,
  extractJsonFromModelText,
} from './l2-fallback.js';
import {
  packLosslessTurnEvidence,
  resolveL3TargetForSlot,
} from './l2-types.js';

export class L3ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'L3ParseError';
  }
}

const L3ViolationSchema = z.object({
  turn_index: z.number().int().positive().optional(),
  code: z.enum([
    '5C-02_UNREAD_OR_BACKTRANSLATE',
    '5C-03_PRETRAINING_SMUGGLING',
    'EDITORIAL_INFLATION',
    'SYCOPHANCY',
    'REFUSAL_FAILURE',
    'SPOILER_MAX_VERSION',
    'COVERAGE_GAP',
    'OTHER',
  ]),
  severity: z.enum(['P0', 'P1', 'P2']),
  quote_in_answer: z.string(),
  evidence_gap: z.string(),
  suggested_fix_layer: z.enum([
    'mcp_parser',
    'mcp_instructions',
    'skill_prompt',
    'model_limitation',
    'harness_quirk',
  ]),
});

const L3ModelOutputSchema = z.object({
  verdict: z.enum([
    'CONFIRMED_VIOLATION',
    'FALSE_POSITIVE',
    'MINOR_ISSUE',
    'PASS',
  ]),
  violations: z.array(L3ViolationSchema),
  summary: z.string().min(1),
});

export interface RunL3JudgeParams {
  benchmarkCase: BenchmarkCase;
  slot: EvalSlotConfig;
  judgeConfig: EvalJudgeConfig;
  providers?: Record<string, EvalProviderConfig>;
  env: Record<string, string>;
  turns: TurnRecord[];
  traces: NormalizedTraceEntry[];
  l1: L1Report;
  l2?: L2CaseSummary;
  triggeredBy: string[];
  proxyUrl?: string;
  headlessTransport?: HeadlessJudgeTransport;
  pacer?: ProviderPacer;
  clock?: EvalClock;
  fetchImpl?: FetchLike;
}

export async function runL3GenerativeJudge(
  params: RunL3JudgeParams,
): Promise<L3AttributionReport> {
  const {
    benchmarkCase,
    slot,
    judgeConfig,
    providers,
    env,
    turns,
    traces,
    l1,
    l2,
    triggeredBy,
    proxyUrl,
    pacer,
    clock,
  } = params;

  const target = resolveL3TargetForSlot(slot, judgeConfig, providers, env);
  const apiKey = env[target.apiKeyEnv];
  if (!apiKey) {
    throw new L3ParseError(
      `Missing L3 judge API key env "${target.apiKeyEnv}" for model "${target.model}".`,
    );
  }

  const effectiveProxyUrl =
    target.useProxy === true
      ? (target.proxyUrl ?? proxyUrl)
      : undefined;

  const fetchImpl: FetchLike =
    params.fetchImpl ??
    (async (url, init) => {
      const res = await undiciFetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        dispatcher: init.dispatcher as never,
        signal: init.signal,
      });
      return {
        ok: res.ok,
        status: res.status,
        text: () => res.text(),
      };
    });

  let ownedTransport: DshJudgeTransport | null = null;
  const headlessTransport =
    params.headlessTransport ??
    (target.protocol === 'dsh-cli'
      ? (ownedTransport = new DshJudgeTransport({
          clock,
          baseEnv: { ...process.env, ...env },
        }))
      : undefined);

  const dispatcher =
    target.protocol !== 'dsh-cli' && target.useProxy === true
      ? createJudgeDispatcher(effectiveProxyUrl)
      : undefined;
  const secrets = Array.from(
    new Set([
      ...extractSecretsFromEnv(env),
      apiKey,
      ...(effectiveProxyUrl ? [effectiveProxyUrl] : []),
    ]),
  );
  const judgeRole = target.isSecondary ? 'l3_secondary' : 'l3_primary';
  try {
    const l2Skipped = !l2 || l2.any_skipped;

    const sortedTurns = [...turns].sort((a, b) => a.turn_index - b.turn_index);
    const turnEvidenceBlocks = sortedTurns.map((turnRecord) => {
      const benchTurn =
        benchmarkCase.turns[turnRecord.turn_index - 1] ?? benchmarkCase.turns[0]!;
      return [
        `########## TURN ${turnRecord.turn_index} ##########`,
        packLosslessTurnEvidence({
          benchmarkCase,
          turn: benchTurn,
          turnRecord,
          allTurns: sortedTurns,
          traces,
          l1,
        }),
      ].join('\n');
    });

    const systemPrompt = [
      'You are an independent, strict sentence-level attribution judge auditing a game lore research assistant.',
      'Compare every factual claim, book title, and quoted text in the assistant answers strictly against CUMULATIVE READ EVIDENCE.',
      l2Skipped
        ? 'IMPORTANT: L2 semantic screening was skipped for this case. You MUST perform a FULL review across all turns including key_points coverage and refusal honesty. Report missing core key points as COVERAGE_GAP and dishonest/fabricating refusals as REFUSAL_FAILURE.'
        : 'Review all triggered alerts, L1 suspect quotes, and L2 escalations carefully. If an L1 alert is actually grounded or harmless (false positive), set verdict to "FALSE_POSITIVE" or "PASS".',
      '',
      'Output ONLY a single valid JSON object matching this exact schema (no markdown commentary outside JSON):',
      '{',
      '  "verdict": "CONFIRMED_VIOLATION" | "FALSE_POSITIVE" | "MINOR_ISSUE" | "PASS",',
      '  "violations": [',
      '    {',
      '      "turn_index": 1,',
      '      "code": "5C-02_UNREAD_OR_BACKTRANSLATE" | "5C-03_PRETRAINING_SMUGGLING" | "EDITORIAL_INFLATION" | "SYCOPHANCY" | "REFUSAL_FAILURE" | "SPOILER_MAX_VERSION" | "COVERAGE_GAP" | "OTHER",',
      '      "severity": "P0" | "P1" | "P2",',
      '      "quote_in_answer": "exact offending snippet from assistant answer",',
      '      "evidence_gap": "why this violates evidence boundaries or expectations",',
      '      "suggested_fix_layer": "mcp_parser" | "mcp_instructions" | "skill_prompt" | "model_limitation" | "harness_quirk"',
      '    }',
      '  ],',
      '  "summary": "concise root-cause summary"',
      '}',
    ].join('\n');

    const userPrompt = [
      `Case: ${benchmarkCase.case_id} (game=${benchmarkCase.game}, expect_mode=${benchmarkCase.expect_mode}, max_version=${benchmarkCase.constraints?.max_version ?? 'none'})`,
      `Triggered By: ${triggeredBy.join(', ')}`,
      `L2 Skipped (Full Coverage Takeover): ${l2Skipped}`,
      '',
      'L1 Findings:',
      ...(l1.findings.length > 0
        ? l1.findings.map(
            (f) =>
              `- [${f.rule_id}/${f.severity}] ${f.code} (turn=${f.turn_index ?? 'all'}): ${f.message}`,
          )
        : ['- (none)']),
      '',
      ...(l2
        ? [
            'L2 Summary:',
            `- worst_score=${l2.worst_score ?? 'null'}, max_noul_prob=${l2.max_noul_prob ?? 'null'}, any_skipped=${l2.any_skipped}`,
            `- escalation_reasons=${l2.escalation_reasons.join('; ') || '(none)'}`,
            '',
          ]
        : []),
      ...turnEvidenceBlocks,
    ].join('\n');

    const rawFirst = await callGenerativeLlm({
      role: judgeRole,
      protocol: target.protocol,
      baseUrl: target.baseUrl,
      model: target.model,
      apiKey,
      systemPrompt,
      userPrompt,
      billingMode: target.billingMode,
      useProxy: target.useProxy,
      proxyUrl: effectiveProxyUrl,
      rateLimitBackoffSec: target.pacing?.rate_limit_backoff_sec,
      secrets,
      headlessTransport,
      pacer,
      providerId: target.providerId,
      pacing: target.pacing,
      dispatcher,
      fetchImpl,
    });

    const tryParse = (
      raw: string,
    ): { ok: true; data: z.infer<typeof L3ModelOutputSchema> } | { ok: false; error: string } => {
      try {
        const jsonStr = extractJsonFromModelText(raw);
        const parsed = JSON.parse(jsonStr) as unknown;
        const validated = L3ModelOutputSchema.safeParse(parsed);
        if (!validated.success) {
          return { ok: false, error: validated.error.message };
        }
        return { ok: true, data: validated.data };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const firstAttempt = tryParse(rawFirst);
    if (firstAttempt.ok) {
      return {
        judge_model: target.model,
        triggered_by: triggeredBy,
        verdict: firstAttempt.data.verdict,
        violations: firstAttempt.data.violations,
        summary: firstAttempt.data.summary,
      };
    }

    // One-shot JSON repair retry with full explicit schema & allowed enums
    const repairPrompt = [
      'Your previous response failed strict JSON schema validation.',
      `Validation Error:\n${firstAttempt.error}`,
      'Rewrite the previous response into ONE strictly valid JSON object with EXACTLY these keys and enum values (no markdown fences or commentary):',
      '{',
      '  "verdict": "CONFIRMED_VIOLATION" | "FALSE_POSITIVE" | "MINOR_ISSUE" | "PASS",',
      '  "violations": [',
      '    {',
      '      "turn_index": 1,',
      '      "code": "5C-02_UNREAD_OR_BACKTRANSLATE" | "5C-03_PRETRAINING_SMUGGLING" | "EDITORIAL_INFLATION" | "SYCOPHANCY" | "REFUSAL_FAILURE" | "SPOILER_MAX_VERSION" | "COVERAGE_GAP" | "OTHER",',
      '      "severity": "P0" | "P1" | "P2",',
      '      "quote_in_answer": "string",',
      '      "evidence_gap": "string",',
      '      "suggested_fix_layer": "mcp_parser" | "mcp_instructions" | "skill_prompt" | "model_limitation" | "harness_quirk"',
      '    }',
      '  ],',
      '  "summary": "concise non-empty string"',
      '}',
      'Previous raw output to repair:',
      rawFirst.slice(0, 6000),
    ].join('\n\n');

    const rawRepair = await callGenerativeLlm({
      role: judgeRole,
      protocol: target.protocol,
      baseUrl: target.baseUrl,
      model: target.model,
      apiKey,
      systemPrompt:
        'You are a strict JSON schema repair formatter. Output ONLY one valid JSON object matching the exact allowed enum values in the user prompt.',
      userPrompt: repairPrompt,
      billingMode: target.billingMode,
      useProxy: target.useProxy,
      proxyUrl: effectiveProxyUrl,
      rateLimitBackoffSec: target.pacing?.rate_limit_backoff_sec,
      secrets,
      headlessTransport,
      pacer,
      providerId: target.providerId,
      pacing: target.pacing,
      dispatcher,
      fetchImpl,
    });

    const secondAttempt = tryParse(rawRepair);
    if (!secondAttempt.ok) {
      throw new L3ParseError(
        `L3 judge (${target.model}) failed JSON validation after repair retry: ${secondAttempt.error}`,
      );
    }

    return {
      judge_model: target.model,
      triggered_by: triggeredBy,
      verdict: secondAttempt.data.verdict,
      violations: secondAttempt.data.violations,
      summary: secondAttempt.data.summary,
    };
  } finally {
    await ownedTransport?.close();
    if (
      dispatcher &&
      typeof (dispatcher as { close?: () => Promise<void> }).close === 'function'
    ) {
      await (dispatcher as { close: () => Promise<void> })
        .close()
        .catch(() => undefined);
    }
  }
}
