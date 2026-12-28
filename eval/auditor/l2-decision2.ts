import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { z } from 'zod';
import { systemEvalClock, type EvalClock } from '../process-utils.js';
import {
  DEFAULT_DECISION2_ENDPOINT,
  DEFAULT_DECISION2_TPM_CAP,
} from '../provider-policy.js';
import type { EvalJudgeConfig, L2RubricResult } from '../types.js';
import type {
  DecisionJudgeAdapter,
  EvaluateL2TurnParams,
} from './l2-types.js';

export class DecisionContractError extends Error {
  public readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'DecisionContractError';
    this.statusCode = statusCode;
  }
}

export class DecisionTransientError extends Error {
  public readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'DecisionTransientError';
    this.statusCode = statusCode;
  }
}

const DecisionAnswerSchema = z
  .object({
    type: z.string().optional(),
    noul: z.number().min(0).max(1).optional(),
    score: z.number().optional(),
    confidence: z.number().optional(),
    probabilities: z.unknown().optional(),
    legend: z.unknown().optional(),
  })
  .passthrough();

const DecisionResponseSchema = z
  .object({
    answers: z.record(z.string(), DecisionAnswerSchema),
    usage: z
      .object({
        total_input_tokens: z.number().optional(),
        total_output_tokens: z.number().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    dispatcher?: unknown;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export class SlidingWindowTpmLimiter {
  private readonly maxTokensPerMin: number;
  private readonly clock: EvalClock;
  private readonly entries: Array<{ ts: number; tokens: number }> = [];

  constructor(maxTokensPerMin: number, clock: EvalClock = systemEvalClock) {
    this.maxTokensPerMin = maxTokensPerMin;
    this.clock = clock;
  }

  private prune(now: number): void {
    const cutoff = now - 60_000;
    while (this.entries.length > 0 && this.entries[0]!.ts <= cutoff) {
      this.entries.shift();
    }
  }

  private sumTokens(): number {
    let total = 0;
    for (const e of this.entries) total += e.tokens;
    return total;
  }

  /**
   * Reserves TPM budget. If a single request exceeds `maxTokensPerMin`,
   * immediately returns `{ ok: false }` instead of spinning forever on an empty queue.
   */
  public async acquire(
    estimatedTokens: number,
  ): Promise<{ ok: boolean; record?: { ts: number; tokens: number } }> {
    if (estimatedTokens > this.maxTokensPerMin) {
      return { ok: false };
    }

    while (true) {
      const now = this.clock.now();
      this.prune(now);

      if (
        this.entries.length === 0 ||
        this.sumTokens() + estimatedTokens <= this.maxTokensPerMin
      ) {
        const record = { ts: now, tokens: estimatedTokens };
        this.entries.push(record);
        return { ok: true, record };
      }

      const oldest = this.entries[0]!;
      const waitMs = Math.max(50, oldest.ts + 60_000 - now);
      await this.clock.sleep(waitMs);
    }
  }
}

export function createJudgeDispatcher(proxyUrl?: string): unknown {
  if (!proxyUrl || proxyUrl.trim().length === 0) {
    return undefined;
  }
  return new ProxyAgent(proxyUrl.trim());
}

export class GeminiDecision2Adapter implements DecisionJudgeAdapter {
  public readonly engine = 'gemini-decision-2' as const;
  private readonly endpoint: string;
  private readonly maxInputTokensPerMin: number;
  private readonly config: EvalJudgeConfig['l2_decision2'];
  private readonly apiKey: string;
  private readonly limiter: SlidingWindowTpmLimiter;
  private readonly clock: EvalClock;
  private readonly fetchImpl: FetchLike;
  private readonly dispatcher?: unknown;
  private readonly timeoutMs: number;

  constructor(params: {
    config: EvalJudgeConfig['l2_decision2'];
    apiKey: string;
    proxyUrl?: string;
    clock?: EvalClock;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
  }) {
    this.config = params.config;
    this.endpoint = params.config.endpoint ?? DEFAULT_DECISION2_ENDPOINT;
    this.maxInputTokensPerMin =
      params.config.max_input_tokens_per_min ?? DEFAULT_DECISION2_TPM_CAP;
    this.apiKey = params.apiKey;
    this.clock = params.clock ?? systemEvalClock;
    this.limiter = new SlidingWindowTpmLimiter(
      this.maxInputTokensPerMin,
      this.clock,
    );
    this.dispatcher = createJudgeDispatcher(params.proxyUrl);
    this.timeoutMs = params.timeoutMs ?? 60_000;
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
    const { turnRecord, packedInput, questions, estimatedTokens } = params;
    const reservation = await this.limiter.acquire(estimatedTokens);

    if (!reservation.ok) {
      return {
        turn_index: turnRecord.turn_index,
        engine: 'skipped',
        skip_reason: 'INPUT_EXCEEDS_TPM_CAP',
        input_tokens_estimated: estimatedTokens,
        latency_ms: 0,
        noul_probs: {},
        scores: {},
        escalate_to_l3: true,
        escalation_reasons: [
          `INPUT_EXCEEDS_TPM_CAP (${estimatedTokens} > ${this.maxInputTokensPerMin})`,
        ],
      };
    }

    const requestBody = JSON.stringify({
      model: this.config.model,
      input: packedInput,
      questions,
    });

    const backoffMs = [5_000, 15_000, 45_000];
    const startTs = this.clock.now();
    let responseText = '';

    for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
      if (reservation.record) {
        reservation.record.ts = this.clock.now();
      }
      let res: { ok: boolean; status: number; text(): Promise<string> };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        res = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            'x-goog-api-key': this.apiKey,
            'content-type': 'application/json',
          },
          body: requestBody,
          dispatcher: this.dispatcher,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (reservation.record) reservation.record.tokens = 0;
        const msg = err instanceof Error ? err.message : String(err);
        throw new DecisionTransientError(
          `Gemini Decision 2 network/timeout error: ${msg}`,
        );
      } finally {
        clearTimeout(timer);
      }

      responseText = await res.text();

      if (res.ok) {
        break;
      }

      // Hard contract / credential / endpoint errors MUST abort immediately (never silently degrade)
      if (
        res.status === 400 ||
        res.status === 401 ||
        res.status === 403 ||
        res.status === 404 ||
        res.status === 422
      ) {
        if (reservation.record) reservation.record.tokens = 0;
        throw new DecisionContractError(
          `Gemini Decision 2 rejected request with HTTP ${res.status}: ${responseText.slice(0, 400)}`,
          res.status,
        );
      }

      if (res.status === 429) {
        const lowerBody = responseText.toLowerCase();
        const explicitSingleReqCap =
          lowerBody.includes('single request') ||
          lowerBody.includes('request too large');
        if (
          (explicitSingleReqCap ||
            (attempt >= 1 &&
              lowerBody.includes('token') &&
              (lowerBody.includes('exceed') || lowerBody.includes('limit')) &&
              estimatedTokens > this.maxInputTokensPerMin * 0.75))
        ) {
          if (reservation.record) reservation.record.tokens = 0;
          return {
            turn_index: turnRecord.turn_index,
            engine: 'skipped',
            skip_reason: 'INPUT_EXCEEDS_TPM_CAP',
            input_tokens_estimated: estimatedTokens,
            latency_ms: this.clock.now() - startTs,
            noul_probs: {},
            scores: {},
            escalate_to_l3: true,
            escalation_reasons: ['HTTP_429_SINGLE_REQUEST_TOKEN_CAP'],
          };
        }
        if (attempt < backoffMs.length) {
          await this.clock.sleep(backoffMs[attempt]!);
          continue;
        }
        if (reservation.record) reservation.record.tokens = 0;
        throw new DecisionTransientError(
          `Gemini Decision 2 rate-limited (HTTP 429) after ${backoffMs.length} retries: ${responseText.slice(0, 300)}`,
          429,
        );
      }

      // 5xx or other transient status
      if (reservation.record) reservation.record.tokens = 0;
      throw new DecisionTransientError(
        `Gemini Decision 2 returned HTTP ${res.status}: ${responseText.slice(0, 300)}`,
        res.status,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(responseText);
    } catch {
      throw new DecisionContractError(
        `Gemini Decision 2 returned non-JSON body: ${responseText.slice(0, 200)}`,
      );
    }

    const validated = DecisionResponseSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new DecisionContractError(
        `Gemini Decision 2 response schema mismatch: ${validated.error.message}`,
      );
    }

    if (
      reservation.record &&
      typeof validated.data.usage?.total_input_tokens === 'number' &&
      validated.data.usage.total_input_tokens > 0
    ) {
      reservation.record.tokens = validated.data.usage.total_input_tokens;
    }

    const noulProbs: Record<string, number> = {};
    const scores: Record<
      string,
      { expected: number; raw_zero_based?: number; confidence?: number }
    > = {};
    const escalationReasons: string[] = [];

    for (const [qName, spec] of Object.entries(questions)) {
      const ans = validated.data.answers[qName];
      if (!ans) {
        throw new DecisionContractError(
          `Gemini Decision 2 response missing answer for question "${qName}".`,
        );
      }

      if (spec.type === 'noul') {
        if (typeof ans.noul !== 'number') {
          throw new DecisionContractError(
            `Gemini Decision 2 answer "${qName}" missing numeric "noul" field.`,
          );
        }
        noulProbs[qName] = ans.noul;
        if (ans.noul > this.config.escalation_prob_threshold) {
          escalationReasons.push(
            `L2_NOUL:${qName}=${ans.noul.toFixed(3)}>${this.config.escalation_prob_threshold}`,
          );
        }
      } else {
        if (typeof ans.score !== 'number') {
          throw new DecisionContractError(
            `Gemini Decision 2 answer "${qName}" missing numeric "score" field.`,
          );
        }
        const maxZeroBased = (spec.criteria?.length ?? 5) - 1;
        if (ans.score < 0 || ans.score > maxZeroBased + 0.001) {
          throw new DecisionContractError(
            `Gemini Decision 2 score "${qName}" out of expected 0-based range [0, ${maxZeroBased}]: ${ans.score}`,
          );
        }
        // Calibrated in M0-1: Decision 2 returns 0-based [0, 4] score; +1 aligns to 1-5 scale
        const alignedScore = ans.score + 1;
        scores[qName] = {
          expected: alignedScore,
          raw_zero_based: ans.score,
          confidence: ans.confidence,
        };
        if (alignedScore < this.config.min_score_threshold) {
          escalationReasons.push(
            `L2_SCORE:${qName}=${alignedScore.toFixed(2)}<${this.config.min_score_threshold}`,
          );
        }
      }
    }

    return {
      turn_index: turnRecord.turn_index,
      engine: 'gemini-decision-2',
      input_tokens_estimated:
        validated.data.usage?.total_input_tokens ?? estimatedTokens,
      latency_ms: Math.max(0, this.clock.now() - startTs),
      noul_probs: noulProbs,
      scores,
      escalate_to_l3: escalationReasons.length > 0,
      escalation_reasons: escalationReasons,
    };
  }
}
