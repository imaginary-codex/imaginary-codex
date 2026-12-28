import { fetch as undiciFetch } from 'undici';
import { z } from 'zod';
import { systemEvalClock, type EvalClock } from '../process-utils.js';
import type { EvalJudgeConfig, L2RubricResult } from '../types.js';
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
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  model: string;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  dispatcher?: unknown;
  fetchImpl: FetchLike;
  timeoutMs?: number;
}): Promise<string> {
  const {
    protocol,
    baseUrl,
    model,
    apiKey,
    systemPrompt,
    userPrompt,
    dispatcher,
    fetchImpl,
    timeoutMs = 120_000,
  } = params;

  const trimmedBase = baseUrl.replace(/\/+$/, '');
  const reasoning = isReasoningModelName(model);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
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
  }
}

export class GenerativeL2FallbackAdapter implements DecisionJudgeAdapter {
  public readonly engine = 'generative-fallback' as const;
  private readonly fallbackConfig: NonNullable<EvalJudgeConfig['l2_fallback']>;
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
    proxyUrl?: string;
    clock?: EvalClock;
    fetchImpl?: FetchLike;
  }) {
    this.fallbackConfig = params.fallbackConfig;
    this.thresholds = params.thresholds;
    this.apiKey = params.apiKey;
    this.dispatcher = createJudgeDispatcher(params.proxyUrl);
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
      protocol: this.fallbackConfig.protocol,
      baseUrl: this.fallbackConfig.base_url,
      model: this.fallbackConfig.model,
      apiKey: this.apiKey,
      systemPrompt,
      userPrompt,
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
