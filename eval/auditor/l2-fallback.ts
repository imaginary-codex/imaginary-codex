import { fetch as undiciFetch } from 'undici';
import { z } from 'zod';
import { systemEvalClock, type EvalClock } from '../process-utils.js';
import {
  assertDirectHttpJudgeAllowed,
  type ProviderPacer,
} from '../provider-policy.js';
import type {
  ApiBillingMode,
  EvalJudgeConfig,
  EvalJudgeProtocol,
  EvalProviderPacingConfig,
  L2RubricResult,
} from '../types.js';
import type { HeadlessJudgeTransport } from './dsh-judge-transport.js';
import {
  createJudgeDispatcher,
  type FetchLike,
} from './l2-decision2.js';
import type {
  DecisionJudgeAdapter,
  EvaluateL2TurnParams,
} from './l2-types.js';

const FallbackOutputSchema = z.object({
  noul_probs: z.record(z.string(), z.number().min(0).max(1)),
  scores: z.record(z.string(), z.number().min(1).max(5)),
});

export function extractJsonFromModelText(raw: string): string {
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    cleaned = fenceMatch[1].trim();
  }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1);
  }
  return cleaned;
}

export function isReasoningModelName(modelId: string): boolean {
  return /(?:reasoner|\br1\b|\bqwq\b|\bo[134](?:-|\b)|thinking|-pro\b)/i.test(
    modelId,
  );
}

export async function callGenerativeLlm(params: {
  role?: string;
  protocol: EvalJudgeProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  billingMode?: ApiBillingMode;
  useProxy?: boolean;
  proxyUrl?: string;
  rateLimitBackoffSec?: number[];
  secrets?: string[];
  headlessTransport?: HeadlessJudgeTransport;
  pacer?: ProviderPacer;
  providerId?: string;
  pacing?: EvalProviderPacingConfig;
  dispatcher?: unknown;
  fetchImpl: FetchLike;
  timeoutMs?: number;
}): Promise<string> {
  const {
    role = 'generative-judge',
    protocol,
    baseUrl,
    model,
    apiKey,
    systemPrompt,
    userPrompt,
    billingMode,
    useProxy,
    proxyUrl,
    rateLimitBackoffSec,
    secrets,
    headlessTransport,
    pacer,
    providerId,
    pacing,
    dispatcher,
    fetchImpl,
    timeoutMs = 120_000,
  } = params;

  if (protocol !== 'dsh-cli') {
    assertDirectHttpJudgeAllowed({
      role,
      protocol,
      billingMode,
      providerId,
      baseUrl,
      apiKey,
    });
  }

  if (pacer && providerId) {
    await pacer.waitBeforeCall(providerId, pacing);
  }

  const trimmedBase = baseUrl.replace(/\/+$/, '');
  const reasoning = isReasoningModelName(model);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (protocol === 'dsh-cli') {
      if (!headlessTransport) {
        throw new Error(
          `Judge "${role}" requires headless transport "dsh-cli" for provider "${providerId ?? 'unknown'}", but none was provided.`,
        );
      }
      return await headlessTransport.invoke({
        baseUrl,
        model,
        apiKey,
        systemPrompt,
        userPrompt,
        useProxy: useProxy === true,
        proxyUrl,
        timeoutMs,
        rateLimitBackoffSec,
        secrets,
      });
    }

    if (protocol === 'anthropic') {
      const endpoint = trimmedBase.endsWith('/v1/messages')
        ? trimmedBase
        : trimmedBase.endsWith('/v1')
          ? `${trimmedBase}/messages`
          : `${trimmedBase}/v1/messages`;
      const bodyObj: Record<string, unknown> = {
        model,
        max_tokens: 4096,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      };
      if (!reasoning) {
        bodyObj.temperature = 0;
      }
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(bodyObj),
        dispatcher,
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(
          `Anthropic judge API HTTP ${res.status}: ${text.slice(0, 350)}`,
        );
      }
      const parsed = JSON.parse(text) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const joined = (parsed.content ?? [])
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!)
        .join('\n');
      return joined;
    }

    // OpenAI-compatible protocol
    const endpoint = trimmedBase.endsWith('/chat/completions')
      ? trimmedBase
      : `${trimmedBase}/chat/completions`;
    const bodyObj: Record<string, unknown> = {
      model,
      max_tokens: 4096,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };
    if (!reasoning) {
      bodyObj.temperature = 0;
    }

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(bodyObj),
      dispatcher,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `OpenAI judge API HTTP ${res.status}: ${text.slice(0, 350)}`,
      );
    }
    const parsed = JSON.parse(text) as {
      choices?: Array<{
        message?: { content?: string | null };
      }>;
    };
    return parsed.choices?.[0]?.message?.content ?? '';
  } finally {
    clearTimeout(timer);
    if (pacer && providerId) {
      pacer.markCallFinished(providerId);
    }
  }
}

export class GenerativeL2FallbackAdapter implements DecisionJudgeAdapter {
  public readonly engine = 'generative-fallback' as const;
  private readonly fallbackConfig: NonNullable<EvalJudgeConfig['l2_fallback']>;
  private readonly resolvedProtocol: EvalJudgeProtocol;
  private readonly resolvedBaseUrl: string;
  private readonly providerId?: string;
  private readonly billingMode?: ApiBillingMode;
  private readonly useProxy: boolean;
  private readonly proxyUrl?: string;
  private readonly pacing?: EvalProviderPacingConfig;
  private readonly pacer?: ProviderPacer;
  private readonly headlessTransport?: HeadlessJudgeTransport;
  private readonly secrets?: string[];
  private readonly thresholds: Pick<
    EvalJudgeConfig['l2_decision2'],
    'escalation_prob_threshold' | 'min_score_threshold'
  >;
  private readonly apiKey: string;
  private readonly dispatcher?: unknown;
  private readonly clock: EvalClock;
  private readonly fetchImpl: FetchLike;

  constructor(params: {
    fallbackConfig: NonNullable<EvalJudgeConfig['l2_fallback']>;
    thresholds: Pick<
      EvalJudgeConfig['l2_decision2'],
      'escalation_prob_threshold' | 'min_score_threshold'
    >;
    apiKey: string;
    resolvedProtocol?: EvalJudgeProtocol;
    resolvedBaseUrl?: string;
    providerId?: string;
    billingMode?: ApiBillingMode;
    useProxy?: boolean;
    proxyUrl?: string;
    pacing?: EvalProviderPacingConfig;
    pacer?: ProviderPacer;
    headlessTransport?: HeadlessJudgeTransport;
    secrets?: string[];
    clock?: EvalClock;
    fetchImpl?: FetchLike;
  }) {
    this.fallbackConfig = params.fallbackConfig;
    this.resolvedProtocol =
      params.resolvedProtocol ?? params.fallbackConfig.protocol ?? 'openai';
    this.resolvedBaseUrl =
      params.resolvedBaseUrl ?? params.fallbackConfig.base_url ?? '';
    this.providerId = params.providerId;
    this.billingMode = params.billingMode;
    this.useProxy = params.useProxy ?? Boolean(params.proxyUrl);
    this.proxyUrl = this.useProxy ? params.proxyUrl : undefined;
    this.pacing = params.pacing;
    this.pacer = params.pacer;
    this.headlessTransport = params.headlessTransport;
    this.secrets = params.secrets;
    this.thresholds = params.thresholds;
    this.apiKey = params.apiKey;
    this.dispatcher =
      this.resolvedProtocol !== 'dsh-cli' && this.useProxy
        ? createJudgeDispatcher(params.proxyUrl)
        : undefined;
    this.clock = params.clock ?? systemEvalClock;
    this.fetchImpl =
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
  }

  public async close(): Promise<void> {
    if (
      this.dispatcher &&
      typeof (this.dispatcher as { close?: () => Promise<void> }).close ===
        'function'
    ) {
      await (this.dispatcher as { close: () => Promise<void> })
        .close()
        .catch(() => undefined);
    }
  }

  public async evaluateTurn(
    params: EvaluateL2TurnParams,
  ): Promise<L2RubricResult> {
    const startTs = this.clock.now();
    const noulKeys = Object.entries(params.questions)
      .filter(([, q]) => q.type === 'noul')
      .map(([k, q]) => `- ${k}: ${q.instructions}`);
    const scoreKeys = Object.entries(params.questions)
      .filter(([, q]) => q.type === 'score')
      .map(
        ([k, q]) =>
          `- ${k}: ${q.instructions}\n  Scale 1..5:\n${(q.criteria ?? [])
            .map((c) => `    * ${c}`)
            .join('\n')}`,
      );

    const systemPrompt = [
      'You are a strict evidence-grounding auditor for a game lore MCP evaluation harness.',
      'Return ONLY a single valid JSON object with exact schema:',
      '{ "noul_probs": { "<key>": <float 0..1> }, "scores": { "<key>": <float 1..5> } }',
      'For noul_probs, higher means higher probability of violation (0 = clean, 1 = definite violation).',
      'For scores, 1 is worst and 5 is best.',
    ].join('\n');

    const userPrompt = [
      params.packedInput,
      '',
      '=== QUESTIONS ===',
      'Noul violation probability keys (0.0 to 1.0):',
      ...noulKeys,
      '',
      'Score keys (1.0 to 5.0):',
      ...scoreKeys,
      '',
      'Return ONLY JSON.',
    ].join('\n');

    const rawText = await callGenerativeLlm({
      role: 'l2_fallback',
      protocol: this.resolvedProtocol,
      baseUrl: this.resolvedBaseUrl,
      model: this.fallbackConfig.model,
      apiKey: this.apiKey,
      systemPrompt,
      userPrompt,
      billingMode: this.billingMode,
      useProxy: this.useProxy,
      proxyUrl: this.proxyUrl,
      rateLimitBackoffSec: this.pacing?.rate_limit_backoff_sec,
      secrets: this.secrets,
      headlessTransport: this.headlessTransport,
      pacer: this.pacer,
      providerId: this.providerId,
      pacing: this.pacing,
      dispatcher: this.dispatcher,
      fetchImpl: this.fetchImpl,
    });

    const jsonText = extractJsonFromModelText(rawText);
    const parsed = FallbackOutputSchema.parse(JSON.parse(jsonText));

    const scores: L2RubricResult['scores'] = {};
    const escalationReasons: string[] = [];

    for (const [k, spec] of Object.entries(params.questions)) {
      if (spec.type === 'noul') {
        const prob = parsed.noul_probs[k];
        if (typeof prob !== 'number') {
          throw new Error(
            `L2 fallback response missing required noul_probs key "${k}".`,
          );
        }
        if (prob > this.thresholds.escalation_prob_threshold) {
          escalationReasons.push(
            `L2_FALLBACK_NOUL:${k}=${prob.toFixed(3)}>${this.thresholds.escalation_prob_threshold}`,
          );
        }
      } else {
        const val = parsed.scores[k];
        if (typeof val !== 'number') {
          throw new Error(
            `L2 fallback response missing required scores key "${k}".`,
          );
        }
        scores[k] = { expected: val };
        if (val < this.thresholds.min_score_threshold) {
          escalationReasons.push(
            `L2_FALLBACK_SCORE:${k}=${val.toFixed(2)}<${this.thresholds.min_score_threshold}`,
          );
        }
      }
    }

    return {
      turn_index: params.turnRecord.turn_index,
      engine: 'generative-fallback',
      input_tokens_estimated: params.estimatedTokens,
      latency_ms: Math.max(0, this.clock.now() - startTs),
      noul_probs: parsed.noul_probs,
      scores,
      escalate_to_l3: escalationReasons.length > 0,
      escalation_reasons: escalationReasons,
    };
  }
}
