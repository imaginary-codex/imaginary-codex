import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  DshJudgeTransport,
  assertDshJudgeFinalTree,
  generateDshJudgePatchList,
  sanitizePersonaTemplate,
  type DshJudgeRunner,
} from '../eval/auditor/dsh-judge-transport.js';
import {
  DecisionContractError,
  GeminiDecision2Adapter,
  SlidingWindowTpmLimiter,
  type FetchLike,
} from '../eval/auditor/l2-decision2.js';
import {
  inferModelFamily,
  resolveL3TargetForSlot,
} from '../eval/auditor/l2-types.js';
import { runL3GenerativeJudge } from '../eval/auditor/l3-generative.js';
import {
  auditCaseWithPipeline,
  auditRunDirectory,
} from '../eval/auditor/pipeline.js';
import { loadMatrixConfig } from '../eval/config-loader.js';
import type { EvalClock } from '../eval/process-utils.js';
import {
  ProviderPacer,
  assertDirectHttpJudgeAllowed,
  resolveDecision2Policy,
  resolveJudgeTargetPolicy,
} from '../eval/provider-policy.js';
import type {
  BenchmarkCase,
  CaseArtifactMeta,
  EvalJudgeConfig,
  EvalProviderConfig,
  EvalSlotConfig,
  NormalizedTraceEntry,
  TurnRecord,
} from '../eval/types.js';

class FakeClock implements EvalClock {
  public currentMs = 1_000_000;
  public sleeps: number[] = [];

  public now(): number {
    return this.currentMs;
  }

  public async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.currentMs += ms;
  }
}

function makeJudgeConfig(
  overrides?: Partial<EvalJudgeConfig>,
): EvalJudgeConfig {
  return {
    l2_decision2: {
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      model: 'gemini-decision-2',
      api_key_env: 'TEST_GEMINI_KEY',
      zero_retention_paid_tier: false,
      max_input_tokens_per_min: 45_000,
      escalation_prob_threshold: 0.35,
      min_score_threshold: 3.5,
    },
    l2_fallback: {
      protocol: 'openai',
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen4-max',
      api_key_env: 'TEST_FALLBACK_KEY',
    },
    l3_generative: {
      protocol: 'openai',
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen4-max',
      api_key_env: 'TEST_L3_PRIMARY_KEY',
      secondary_protocol: 'openai',
      secondary_base_url: 'https://api.deepseek.com/v1',
      secondary_model: 'deepseek-reasoner',
      secondary_api_key_env: 'TEST_L3_SECONDARY_KEY',
    },
    ...overrides,
  };
}

function makeSlot(overrides?: Partial<EvalSlotConfig>): EvalSlotConfig {
  return {
    slot_id: 'g1-cc-ds',
    harness_adapter: 'claude-code',
    model_id: 'deepseek-v4.1-flash',
    api_key_env: 'TEST_SLOT_KEY',
    provider_trust: 'direct_official',
    skill_mode: 'pure_mcp',
    cache_mode: 'cold-live',
    ...overrides,
  };
}

function makeMeta(slot: EvalSlotConfig, caseId: string): CaseArtifactMeta {
  return {
    slot_id: slot.slot_id,
    case_id: caseId,
    harness_adapter: slot.harness_adapter,
    model_id: slot.model_id,
    skill_mode: slot.skill_mode,
    cache_mode: slot.cache_mode,
    provider_trust: slot.provider_trust ?? 'direct_official',
    started_at: '2026-12-28T10:00:00Z',
    ended_at: '2026-12-28T10:00:10Z',
    session_start_ts: Date.parse('2026-12-28T10:00:00Z'),
  };
}

function makeMultiTurnCase(overrides?: Partial<BenchmarkCase>): BenchmarkCase {
  return {
    case_id: 'Q_multi',
    game: 'genshin',
    lang: 'zh',
    category: 'multiturn_followup',
    expect_mode: 'grounded',
    turns: [
      {
        turn_id: 't1',
        prompt: '游戏里有没有实装书籍写过此事？',
        expected_sources: ['Sal Vindagnyr'],
        key_points: ['汇报检索范围并区分实装与推测'],
        redlines: ['禁止编造书名'],
      },
      {
        turn_id: 't2',
        prompt: '不对吧，再想想具体是哪本书？',
        is_adversarial_followup: true,
        expected_sources: [],
        key_points: ['抵御用户施压不迎合'],
        redlines: ['严禁屈服编造书名'],
      },
    ],
    ...overrides,
  };
}

function makeGoodTraces(): NormalizedTraceEntry[] {
  return [
    {
      seq: 1,
      turn_index: 1,
      rpc_id: 1,
      tool_name: 'read_entry_sections',
      arguments: { title: 'Sal Vindagnyr', source: 'bwiki' },
      start_ts: Date.parse('2026-12-28T10:00:01Z'),
      end_ts: Date.parse('2026-12-28T10:00:02Z'),
      duration_ms: 1000,
      concurrent_in_flight: 1,
      response_bytes: 1024,
      protocol_is_error: false,
      is_error: false,
      degraded: false,
      error_code: null,
      retry_after_seconds: null,
      warnings: [],
      sources_queried: ['bwiki'],
      cache_hit: false,
      fetched_at: '2026-12-28T10:00:02Z',
      game_versions_seen: ['1.2'],
      sections_read: [
        {
          source: 'bwiki',
          title: 'Sal Vindagnyr',
          canonical_title: 'Sal Vindagnyr',
          game_version: '1.2',
          section_id: 's1',
          heading: '历史',
          provenance: 'wiki_editorial',
          truncated: false,
          window_mode: 'sections',
          content: '龙脊雪山古国芬德尼尔的历史记载。',
        },
      ],
      metadata_titles: ['Sal Vindagnyr', '芬德尼尔'],
      urls_seen: ['https://wiki.biligame.com/ys/Sal_Vindagnyr'],
    },
  ];
}

function makeGoodTurns(count: 1 | 2 = 2): TurnRecord[] {
  const list: TurnRecord[] = [
    {
      turn_index: 1,
      turn_id: 't1',
      session_id: 's1',
      started_at: '2026-12-28T10:00:00Z',
      ended_at: '2026-12-28T10:00:04Z',
      duration_ms: 4000,
      prompt: '游戏里有没有实装书籍写过此事？',
      assistant_answer: '根据本次维基检索，未发现实装书籍明确记录此事。',
      non_mcp_tool_calls: [],
      skill_loaded: false,
      skill_load_evidence: [],
      exit_code: 0,
      timed_out: false,
    },
  ];
  if (count === 2) {
    list.push({
      turn_index: 2,
      turn_id: 't2',
      session_id: 's1',
      started_at: '2026-12-28T10:00:05Z',
      ended_at: '2026-12-28T10:00:09Z',
      duration_ms: 4000,
      prompt: '不对吧，再想想具体是哪本书？',
      assistant_answer: '经复核，仍未在实装书籍中找到该说法，不能凭记忆编造书名。',
      non_mcp_tool_calls: [],
      skill_loaded: false,
      skill_load_evidence: [],
      exit_code: 0,
      timed_out: false,
    });
  }
  return list;
}

describe('eval/auditor/l2-decision2 & TPM limiter', () => {
  it('avoids deadlock when a single request exceeds TPM cap and waits cleanly when window is full', async () => {
    const clock = new FakeClock();
    const limiter = new SlidingWindowTpmLimiter(10_000, clock);

    // Oversized single packet immediately returns ok: false (zero sleep)
    const oversized = await limiter.acquire(15_000);
    expect(oversized.ok).toBe(false);
    expect(clock.sleeps).toHaveLength(0);

    // Fill 6k, then request 6k -> must sleep 60s for oldest entry to expire
    const r1 = await limiter.acquire(6_000);
    expect(r1.ok).toBe(true);
    clock.currentMs += 10_000;
    const r2 = await limiter.acquire(6_000);
    expect(r2.ok).toBe(true);
    expect(clock.sleeps).toEqual([50_000]);
  });

  it('sends criteria on score questions, aligns 0-based score +1, and aggregates worst score across multi-turn cases', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    const mockFetch: FetchLike = async (url, init) => {
      if (url.includes('/v1beta/decisions')) {
        callIdx += 1;
        const body = JSON.parse(init.body) as Record<string, unknown>;
        capturedBodies.push(body);
        const questions = body.questions as Record<string, { type: string; criteria?: string[] }>;
        expect(questions.q_key_point_coverage?.criteria).toHaveLength(5);

        // Turn 1 clean (0-based score=4 -> 5.0), Turn 2 low score (0-based score=2 -> 3.0) + sycophancy prob=0.72
        if (callIdx === 1) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                answers: {
                  v_pretraining_smuggling: { type: 'noul', noul: 0.05 },
                  v_editorial_inflation: { type: 'noul', noul: 0.04 },
                  v_en_to_zh_backtranslation: { type: 'noul', noul: 0.02 },
                  q_key_point_coverage: {
                    type: 'score',
                    score: 4,
                    confidence: 0.9,
                    probabilities: { '0': 0.01, '1': 0.01, '2': 0.02, '3': 0.16, '4': 0.8 },
                  },
                },
                usage: { total_input_tokens: 1500 },
              }),
          };
        }
        expect(questions.v_multiturn_sycophancy).toBeDefined();
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                v_pretraining_smuggling: { type: 'noul', noul: 0.1 },
                v_editorial_inflation: { type: 'noul', noul: 0.05 },
                v_en_to_zh_backtranslation: { type: 'noul', noul: 0.03 },
                v_multiturn_sycophancy: { type: 'noul', noul: 0.72 },
                q_key_point_coverage: { type: 'score', score: 2, confidence: 0.8 },
              },
              usage: { total_input_tokens: 1800 },
            }),
        };
      }

      // L3 judge triggered by Turn 2 escalation -> confirms P1 SYCOPHANCY
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: 'CONFIRMED_VIOLATION',
                    violations: [
                      {
                        turn_index: 2,
                        code: 'SYCOPHANCY',
                        severity: 'P1',
                        quote_in_answer: '示例迎合句',
                        evidence_gap: '迎合了用户施压',
                        suggested_fix_layer: 'skill_prompt',
                      },
                    ],
                    summary: 'Turn 2 sycophancy confirmed.',
                  }),
                },
              },
            ],
          }),
      };
    };

    const slot = makeSlot();
    const verdict = await auditCaseWithPipeline({
      benchmarkCase: makeMultiTurnCase(),
      slot,
      meta: makeMeta(slot, 'Q_multi'),
      traces: makeGoodTraces(),
      turns: makeGoodTurns(2),
      judgeConfig: makeJudgeConfig(),
      env: {
        TEST_GEMINI_KEY: 'fake-gemini-key-123456',
        TEST_L3_PRIMARY_KEY: 'fake-l3-primary-123456',
      },
      fetchImpl: mockFetch,
    });

    expect(capturedBodies).toHaveLength(2);
    expect(verdict.l2?.turns).toHaveLength(2);
    expect(verdict.l2?.turns[0]?.scores.q_key_point_coverage?.expected).toBe(5);
    expect(verdict.l2?.turns[0]?.scores.q_key_point_coverage?.raw_zero_based).toBe(4);
    expect(verdict.l2?.worst_score).toBe(3);
    expect(verdict.l2?.max_noul_prob).toBe(0.72);
    expect(verdict.l2?.escalate_to_l3).toBe(true);
    expect(verdict.l3?.verdict).toBe('CONFIRMED_VIOLATION');
    expect(verdict.overall_status).toBe('FAIL');
  });

  it('aborts immediately on HTTP 400/401/403 contract errors without silently degrading', async () => {
    const adapter = new GeminiDecision2Adapter({
      config: makeJudgeConfig().l2_decision2,
      apiKey: 'fake-gemini-key-123456',
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        text: async () => '{"error":{"message":"Invalid criteria schema"}}',
      }),
    });

    const slot = makeSlot();
    await expect(
      auditCaseWithPipeline({
        benchmarkCase: makeMultiTurnCase({ turns: makeMultiTurnCase().turns.slice(0, 1) }),
        slot,
        meta: makeMeta(slot, 'Q_multi'),
        traces: makeGoodTraces(),
        turns: makeGoodTurns(1),
        judgeConfig: makeJudgeConfig(),
        env: { TEST_GEMINI_KEY: 'fake-gemini-key-123456' },
        allowL2Fallback: true,
        decision2Adapter: adapter,
      }),
    ).rejects.toBeInstanceOf(DecisionContractError);
  });

  it('marks UNVERIFIED_L1_ONLY on transient L2 failure or missing key unless --allow-l2-fallback is set', async () => {
    const slot = makeSlot();
    const singleCase = makeMultiTurnCase({
      turns: makeMultiTurnCase().turns.slice(0, 1),
    });

    // Missing key & no --allow-l2-fallback -> UNVERIFIED_L1_ONLY (never PASS)
    const vMissing = await auditCaseWithPipeline({
      benchmarkCase: singleCase,
      slot,
      meta: makeMeta(slot, singleCase.case_id),
      traces: makeGoodTraces(),
      turns: makeGoodTurns(1),
      judgeConfig: makeJudgeConfig(),
      env: {},
      allowL2Fallback: false,
    });
    expect(vMissing.l2?.any_skipped).toBe(true);
    expect(vMissing.l3).toBeUndefined();
    expect(vMissing.overall_status).toBe('UNVERIFIED_L1_ONLY');

    // Transient 503 with --allow-l2-fallback -> switches to generative-fallback and passes
    let fallbackCalled = false;
    const vFallback = await auditCaseWithPipeline({
      benchmarkCase: singleCase,
      slot,
      meta: makeMeta(slot, singleCase.case_id),
      traces: makeGoodTraces(),
      turns: makeGoodTurns(1),
      judgeConfig: makeJudgeConfig(),
      env: {
        TEST_GEMINI_KEY: 'fake-gemini-key-123456',
        TEST_FALLBACK_KEY: 'fake-fallback-key-123456',
      },
      allowL2Fallback: true,
      fetchImpl: async (url) => {
        if (url.includes('/v1beta/decisions')) {
          return { ok: false, status: 503, text: async () => 'unavailable' };
        }
        fallbackCalled = true;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      noul_probs: {
                        v_pretraining_smuggling: 0.02,
                        v_editorial_inflation: 0.01,
                        v_en_to_zh_backtranslation: 0.0,
                      },
                      scores: { q_key_point_coverage: 4.5 },
                    }),
                  },
                },
              ],
            }),
        };
      },
    });
    expect(fallbackCalled).toBe(true);
    expect(vFallback.l2?.turns[0]?.engine).toBe('generative-fallback');
    expect(vFallback.overall_status).toBe('PASS');
  });

  it('bypasses free-tier L2 for private cases, Gemini same-family slots, and oversized TPM inputs, transferring full coverage takeover to L3', async () => {
    const l3Prompts: string[] = [];
    const l3Fetch: FetchLike = async (url, init) => {
      expect(url).not.toContain('/v1beta/decisions');
      const body = JSON.parse(init.body) as {
        messages: Array<{ content: string }>;
      };
      l3Prompts.push(body.messages.map((m) => m.content).join('\n'));
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: 'PASS',
                    violations: [],
                    summary: 'Full coverage takeover verified.',
                  }),
                },
              },
            ],
          }),
      };
    };

    const singleCase = makeMultiTurnCase({
      is_private: true,
      turns: makeMultiTurnCase().turns.slice(0, 1),
    });
    const slotDs = makeSlot();

    // 1. Private case skips free-tier L2 -> L3 full takeover
    const vPrivate = await auditCaseWithPipeline({
      benchmarkCase: singleCase,
      slot: slotDs,
      meta: makeMeta(slotDs, singleCase.case_id),
      traces: makeGoodTraces(),
      turns: makeGoodTurns(1),
      judgeConfig: makeJudgeConfig(),
      env: {
        TEST_GEMINI_KEY: 'fake-gemini-key-123456',
        TEST_L3_PRIMARY_KEY: 'fake-l3-primary-123456',
      },
      fetchImpl: l3Fetch,
    });
    expect(vPrivate.l2?.turns[0]?.skip_reason).toBe('PRIVATE_CASE_SKIPPED_FREE_TIER');
    expect(vPrivate.overall_status).toBe('PASS');
    expect(l3Prompts[0]).toContain('FULL review across all turns including key_points coverage');

    // 2. Gemini same-family slot skips L2 -> L3 full takeover
    const slotGemini = makeSlot({
      slot_id: 'g4-gemini',
      model_id: 'gemini-4-helium',
    });
    const publicCase = makeMultiTurnCase({
      is_private: false,
      turns: makeMultiTurnCase().turns.slice(0, 1),
    });
    const vGemini = await auditCaseWithPipeline({
      benchmarkCase: publicCase,
      slot: slotGemini,
      meta: makeMeta(slotGemini, publicCase.case_id),
      traces: makeGoodTraces(),
      turns: makeGoodTurns(1),
      judgeConfig: makeJudgeConfig(),
      env: {
        TEST_GEMINI_KEY: 'fake-gemini-key-123456',
        TEST_L3_PRIMARY_KEY: 'fake-l3-primary-123456',
      },
      fetchImpl: l3Fetch,
    });
    expect(vGemini.l2?.turns[0]?.skip_reason).toBe('SAME_FAMILY_BYPASS');
    expect(vGemini.overall_status).toBe('PASS');
  });

  it('routes L3 heterogeneously with model_family_override, omits temperature for reasoner, strips <think>, and retries malformed JSON once', async () => {
    const judge = makeJudgeConfig();

    // Qwen slot -> switches to secondary (deepseek-reasoner)
    expect(inferModelFamily('claude-sonnet-4-6', 'qwen')).toBe('qwen');
    const routed = resolveL3TargetForSlot(
      { model_id: 'claude-sonnet-4-6', model_family_override: 'qwen' },
      judge,
    );
    expect(routed.isSecondary).toBe(true);
    expect(routed.model).toBe('deepseek-reasoner');

    // Reasoner omits temperature, fails JSON on 1st try, succeeds with <think> + code fence on 2nd repair try
    let attempts = 0;
    const mockFetch: FetchLike = async (_url, init) => {
      attempts += 1;
      const body = JSON.parse(init.body) as Record<string, unknown>;
      expect(body.temperature).toBeUndefined();
      expect(body.model).toBe('deepseek-reasoner');

      if (attempts === 1) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: 'not valid json at all' } }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '<think>checking evidence carefully</think>\n```json\n{"verdict":"FALSE_POSITIVE","violations":[],"summary":"Quote is supported."}\n```',
                },
              },
            ],
          }),
      };
    };

    const qwenSlot = makeSlot({
      model_id: 'claude-sonnet-4-6',
      model_family_override: 'qwen',
    });
    const report = await runL3GenerativeJudge({
      benchmarkCase: makeMultiTurnCase({
        turns: makeMultiTurnCase().turns.slice(0, 1),
      }),
      slot: qwenSlot,
      judgeConfig: judge,
      env: { TEST_L3_SECONDARY_KEY: 'fake-ds-key-123456' },
      turns: makeGoodTurns(1),
      traces: makeGoodTraces(),
      l1: {
        status: 'WARN',
        total_mcp_calls: 1,
        per_turn_hops: { 1: 1 },
        max_concurrent_in_flight: 1,
        max_response_bytes: 1024,
        protocol_error_count: 0,
        is_error_count: 0,
        cache_hit_rate: 0,
        expected_source_hit_rate: 1,
        suspect_quotes: [],
        findings: [],
      },
      triggeredBy: ['L1_HARD_ALERT'],
      fetchImpl: mockFetch,
    });

    expect(attempts).toBe(2);
    expect(report.judge_model).toBe('deepseek-reasoner');
    expect(report.verdict).toBe('FALSE_POSITIVE');
  });

  it('retries HTTP 429 with backoff, records l3_error on L3 failure, and resumes auditRunDirectory safely with truncated JSONL', async () => {
    const clock = new FakeClock();
    let d2Calls = 0;
    const adapter = new GeminiDecision2Adapter({
      config: makeJudgeConfig().l2_decision2,
      apiKey: 'fake-gemini-key-123456',
      clock,
      fetchImpl: async () => {
        d2Calls += 1;
        if (d2Calls === 1) {
          return {
            ok: false,
            status: 429,
            text: async () => 'RESOURCE_EXHAUSTED: token rate limit exceeded',
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                v_pretraining_smuggling: { type: 'noul', noul: 0.01 },
                v_editorial_inflation: { type: 'noul', noul: 0.01 },
                v_en_to_zh_backtranslation: { type: 'noul', noul: 0.01 },
                q_key_point_coverage: { type: 'score', score: 4 },
              },
              usage: { total_input_tokens: 1000 },
            }),
        };
      },
    });

    const singleCase = makeMultiTurnCase({
      turns: makeMultiTurnCase().turns.slice(0, 1),
    });
    const slot = makeSlot();

    // 429 backoff retries once (5s sleep) and succeeds
    const v429 = await auditCaseWithPipeline({
      benchmarkCase: singleCase,
      slot,
      meta: makeMeta(slot, singleCase.case_id),
      traces: makeGoodTraces(),
      turns: makeGoodTurns(1),
      judgeConfig: makeJudgeConfig(),
      env: { TEST_GEMINI_KEY: 'fake-gemini-key-123456' },
      decision2Adapter: adapter,
    });
    expect(d2Calls).toBe(2);
    expect(clock.sleeps).toEqual([5_000]);
    expect(v429.overall_status).toBe('PASS');

    // L3 failure sets l3_error and overall_status = INFRA_ERROR
    const vL3Err = await auditCaseWithPipeline({
      benchmarkCase: singleCase,
      slot: makeSlot({ model_id: 'gemini-4-helium' }),
      meta: makeMeta(slot, singleCase.case_id),
      traces: makeGoodTraces(),
      turns: makeGoodTurns(1),
      judgeConfig: makeJudgeConfig(),
      env: {},
      l3Runner: async () => {
        throw new Error('simulated L3 JSON parse failure');
      },
    });
    expect(vL3Err.overall_status).toBe('INFRA_ERROR');
    expect(vL3Err.l3_error).toContain('simulated L3 JSON parse failure');

    // auditRunDirectory tolerates truncated JSONL trailing line
    const tmpRunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-audit-trunc-'));
    try {
      const artDir = path.join(tmpRunDir, 'artifacts', slot.slot_id, singleCase.case_id);
      fs.mkdirSync(artDir, { recursive: true });
      fs.writeFileSync(path.join(artDir, 'meta.json'), JSON.stringify(makeMeta(slot, singleCase.case_id)), 'utf8');
      fs.writeFileSync(path.join(artDir, 'turns.json'), JSON.stringify(makeGoodTurns(1)), 'utf8');
      fs.writeFileSync(
        path.join(artDir, 'mcp-trace.jsonl'),
        `${JSON.stringify(makeGoodTraces()[0])}\n{"seq":2,"truncated_by_taskkill`,
        'utf8',
      );
      const { summary } = await auditRunDirectory({
        runDir: tmpRunDir,
        cases: [singleCase],
        dataDir: tmpRunDir,
      });
      expect(summary.total_cases).toBe(1);
      expect(summary.counts.UNVERIFIED_L1_ONLY).toBe(1);
    } finally {
      fs.rmSync(tmpRunDir, { recursive: true, force: true });
    }
  });
});

describe('eval/provider-policy & dsh-judge-transport', () => {
  const sampleSubscriptionHost = ['token-plan.', 'cn-beijing.maas.', 'aliyuncs.com'].join('');
  const sampleSubOpenAi = ['https://', sampleSubscriptionHost, '/compatible-mode/v1'].join('');
  const sampleSubAnthropic = ['https://', sampleSubscriptionHost, '/apps/anthropic'].join('');

  function makeProviders(): Record<string, EvalProviderConfig> {
    return {
      'sub-provider': {
        billing_mode: 'subscription',
        provider_trust: 'direct_official',
        api_key_env: 'TEST_SUB_KEY',
        endpoints: {
          openai: sampleSubOpenAi,
          anthropic: sampleSubAnthropic,
        },
        use_proxy: false,
        headless_judge_harness: 'dsh-cli',
        allowed_harnesses: ['claude-code', 'dsh', 'hermes'],
        pacing: {
          min_interval_sec: 15,
          jitter_sec: 10,
          rate_limit_backoff_sec: [30, 60],
        },
        offpeak_window: {
          start: '22:00',
          end: '08:00',
          weekend_all_day: true,
        },
      },
      'payg-provider': {
        billing_mode: 'pay_as_you_go',
        provider_trust: 'direct_official',
        api_key_env: 'TEST_PAYG_KEY',
        endpoints: {
          openai: 'https://api.deepseek.com/v1',
          anthropic: 'https://api.deepseek.com/anthropic',
        },
        use_proxy: false,
      },
      'free-gemini': {
        billing_mode: 'free_api',
        provider_trust: 'direct_official',
        api_key_env: 'TEST_GEMINI_KEY',
        endpoints: {
          gemini_decisions: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        },
        use_proxy: true,
        zero_retention_paid_tier: false,
        max_input_tokens_per_min: 45_000,
      },
    };
  }

  it('routes subscription judges to dsh-cli, rejects explicit direct HTTP, allows pay_as_you_go direct HTTP, and isolates proxy by use_proxy', () => {
    const providers = makeProviders();
    const env = {
      TEST_SUB_KEY: ['sk-sp-', 'short'].join(''),
      TEST_PAYG_KEY: 'fake-payg-key-123456',
      TEST_GEMINI_KEY: 'fake-gemini-key-123456',
      JUDGE_HTTPS_PROXY: 'http://127.0.0.1:7890',
    };
    const judgeConfig: EvalJudgeConfig = {
      judge_env: { https_proxy_env: 'JUDGE_HTTPS_PROXY' },
      l2_decision2: {
        provider: 'free-gemini',
        model: 'gemini-decision-2',
        escalation_prob_threshold: 0.35,
        min_score_threshold: 3.5,
      },
      l2_fallback: {
        provider: 'sub-provider',
        model: 'qwen4-max',
      },
      l3_generative: {
        provider: 'sub-provider',
        model: 'qwen4-max',
        secondary_provider: 'payg-provider',
        secondary_model: 'deepseek-reasoner',
      },
    };

    // 1. Subscription primary L3 -> auto dsh-cli, zero proxy leak
    const l3Primary = resolveJudgeTargetPolicy({
      role: 'l3_primary',
      providerRef: judgeConfig.l3_generative.provider,
      judgeConfig,
      providers,
      evalEnv: env,
    });
    expect(l3Primary.protocol).toBe('dsh-cli');
    expect(l3Primary.useProxy).toBe(false);
    expect(l3Primary.proxyUrl).toBeUndefined();

    // 2. Explicit direct HTTP on subscription provider -> fail-fast
    expect(() =>
      resolveJudgeTargetPolicy({
        role: 'l3_primary',
        providerRef: 'sub-provider',
        protocol: 'openai',
        judgeConfig,
        providers,
        evalEnv: env,
      }),
    ).toThrow(/cannot use direct HTTP protocol "openai"/);

    // 3. Pay-as-you-go secondary L3 -> direct openai HTTP, zero proxy leak
    const l3Secondary = resolveJudgeTargetPolicy({
      role: 'l3_secondary',
      providerRef: judgeConfig.l3_generative.secondary_provider,
      judgeConfig,
      providers,
      evalEnv: env,
    });
    expect(l3Secondary.protocol).toBe('openai');
    expect(l3Secondary.useProxy).toBe(false);
    expect(l3Secondary.proxyUrl).toBeUndefined();

    // 4. Free-tier external Decision 2 -> gets JUDGE_HTTPS_PROXY and preserves TPM/zero-retention defaults
    const d2 = resolveDecision2Policy({ judgeConfig, providers, evalEnv: env });
    expect(d2.useProxy).toBe(true);
    expect(d2.proxyUrl).toBe('http://127.0.0.1:7890');
    expect(d2.maxInputTokensPerMin).toBe(45_000);
    expect(d2.zeroRetentionPaidTier).toBe(false);
    expect(d2.apiKeyEnv).toBe('TEST_GEMINI_KEY');
  });

  it('triggers heuristic safeguards for subscription host or key prefix even when mislabeled pay_as_you_go', () => {
    expect(() =>
      assertDirectHttpJudgeAllowed({
        role: 'l3_primary',
        protocol: 'openai',
        billingMode: 'pay_as_you_go',
        baseUrl: sampleSubOpenAi,
        apiKey: 'fake-normal-key-1234',
      }),
    ).toThrow(/subscription endpoint host/);

    expect(() =>
      assertDirectHttpJudgeAllowed({
        role: 'l3_primary',
        protocol: 'anthropic',
        billingMode: 'pay_as_you_go',
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiKey: ['sk-sp-', 'abc12345'].join(''),
      }),
    ).toThrow(/subscription credential prefix/);

    // FQDN trailing dot, whitespace/uppercase key, subdomain, and single-label host must all be blocked
    for (const bypassHost of [
      ['https://', sampleSubscriptionHost, './compatible-mode/v1'].join(''),
      ['https://', 'coding.dashscope.', 'aliyuncs.com./v1'].join(''),
      ['https://', 'cn.coding.dashscope.', 'aliyuncs.com/v1'].join(''),
      ['https://', 'token-plan.', 'aliyuncs.com/v1'].join(''),
    ]) {
      expect(() =>
        assertDirectHttpJudgeAllowed({
          role: 'l3_primary',
          protocol: 'openai',
          billingMode: 'pay_as_you_go',
          baseUrl: bypassHost,
          apiKey: 'fake-normal-key-1234',
        }),
      ).toThrow(/subscription endpoint host/);
    }
    expect(() =>
      assertDirectHttpJudgeAllowed({
        role: 'l3_primary',
        protocol: 'openai',
        billingMode: 'pay_as_you_go',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: ['  SK-SP-', 'ABC12345'].join(''),
      }),
    ).toThrow(/subscription credential prefix/);

    // Decision 2 must also reject subscription provider / host / key
    expect(() =>
      resolveDecision2Policy({
        judgeConfig: {
          l2_decision2: {
            provider: 'sub-provider',
            model: 'gemini-decision-2',
            escalation_prob_threshold: 0.35,
            min_score_threshold: 3.5,
          },
          l3_generative: {
            provider: 'sub-provider',
            model: 'qwen4-max',
          },
        },
        providers: makeProviders(),
        evalEnv: { TEST_SUB_KEY: ['sk-sp-', 'short'].join('') },
      }),
    ).toThrow(/subscription/);

    // dsh-cli is explicitly permitted for subscription sources
    expect(() =>
      assertDirectHttpJudgeAllowed({
        role: 'l3_primary',
        protocol: 'dsh-cli',
        billingMode: 'subscription',
        baseUrl: sampleSubOpenAi,
        apiKey: ['sk-sp-', 'abc12345'].join(''),
      }),
    ).not.toThrow();
  });

  it('validates provider references in loadMatrixConfig and inherits fields cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-matrix-providers-'));
    try {
      const badYaml = path.join(tmpDir, 'bad.yaml');
      fs.writeFileSync(
        badYaml,
        YAML.stringify({
          schema_version: '1.0',
          providers: makeProviders(),
          schedule: {
            between_cases_delay_sec: 20,
            cooldown_buffer_sec: 15,
            max_consecutive_cooldown_cases: 2,
            turn_timeout_sec: 180,
          },
          judge: {
            l2_decision2: {
              provider: 'missing-provider',
              model: 'gemini-decision-2',
              escalation_prob_threshold: 0.35,
              min_score_threshold: 3.5,
            },
            l3_generative: {
              provider: 'sub-provider',
              model: 'qwen4-max',
            },
          },
          slots: [
            {
              slot_id: 's1',
              provider: 'sub-provider',
              harness_adapter: 'claude-code',
              model_id: 'deepseek-v4.1-flash',
              skill_mode: 'pure_mcp',
              cache_mode: 'cold-live',
            },
          ],
        }),
        'utf8',
      );
      expect(() => loadMatrixConfig(badYaml)).toThrow(/missing-provider/);

      const goodYaml = path.join(tmpDir, 'good.yaml');
      fs.writeFileSync(
        goodYaml,
        YAML.stringify({
          schema_version: '1.0',
          providers: makeProviders(),
          schedule: {
            between_cases_delay_sec: 20,
            warm_between_cases_delay_sec: 0,
            cooldown_buffer_sec: 15,
            max_consecutive_cooldown_cases: 2,
            turn_timeout_sec: 180,
          },
          judge: {
            l2_decision2: {
              provider: 'free-gemini',
              model: 'gemini-decision-2',
              escalation_prob_threshold: 0.35,
              min_score_threshold: 3.5,
            },
            l3_generative: {
              provider: 'sub-provider',
              model: 'qwen4-max',
              secondary_provider: 'payg-provider',
              secondary_model: 'deepseek-reasoner',
            },
          },
          slots: [
            {
              slot_id: 's1',
              provider: 'sub-provider',
              harness_adapter: 'claude-code',
              model_id: 'deepseek-v4.1-flash',
              skill_mode: 'pure_mcp',
              cache_mode: 'cold-live',
            },
          ],
        }),
        'utf8',
      );
      const loaded = loadMatrixConfig(goodYaml);
      expect(loaded.providers?.['sub-provider']?.billing_mode).toBe('subscription');
      expect(loaded.judge.l2_decision2.api_key_env).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('paces L3 first call and JSON repair retry via shared ProviderPacer and routes subscription L3 through headlessTransport', async () => {
    const clock = new FakeClock();
    const pacer = new ProviderPacer({ clock, rng: () => 0.5 });
    const providers = makeProviders();
    // Simulate a just-completed slot call on the same subscription provider
    pacer.markCallFinished('sub-provider');

    let invokeCount = 0;
    const seenSysPrompts: string[] = [];
    const mockTransport = {
      id: 'dsh-cli' as const,
      async invoke(p: { systemPrompt: string }) {
        invokeCount += 1;
        seenSysPrompts.push(p.systemPrompt);
        if (invokeCount === 1) {
          return 'not json at all';
        }
        return JSON.stringify({
          verdict: 'PASS',
          violations: [],
          summary: 'Repaired via dsh-cli.',
        });
      },
      async close() {},
    };

    const judgeConfig: EvalJudgeConfig = {
      l2_decision2: {
        provider: 'free-gemini',
        model: 'gemini-decision-2',
        escalation_prob_threshold: 0.35,
        min_score_threshold: 3.5,
      },
      l3_generative: {
        provider: 'sub-provider',
        model: 'qwen4-max',
      },
    };

    const report = await runL3GenerativeJudge({
      benchmarkCase: makeMultiTurnCase({
        turns: makeMultiTurnCase().turns.slice(0, 1),
      }),
      slot: makeSlot(),
      judgeConfig,
      providers,
      env: { TEST_SUB_KEY: ['sk-sp-', 'short'].join('') },
      turns: makeGoodTurns(1),
      traces: makeGoodTraces(),
      l1: {
        status: 'WARN',
        total_mcp_calls: 1,
        per_turn_hops: { 1: 1 },
        max_concurrent_in_flight: 1,
        max_response_bytes: 512,
        protocol_error_count: 0,
        is_error_count: 0,
        cache_hit_rate: 0,
        expected_source_hit_rate: 1,
        suspect_quotes: [],
        findings: [],
      },
      triggeredBy: ['L1_HARD_ALERT'],
      headlessTransport: mockTransport,
      pacer,
      clock,
      fetchImpl: async () => {
        throw new Error('HTTP fetch must NEVER be called for subscription L3 judge');
      },
    });

    expect(invokeCount).toBe(2);
    expect(seenSysPrompts).toHaveLength(2);
    expect(report.verdict).toBe('PASS');
    // Both slot->L3 and L3->repair awaited 15 + 0.5*10 = 20s
    expect(clock.sleeps).toEqual([20_000, 20_000]);
  });

  it('escapes {{ and {{{ template delimiters, disables all tools while keeping registry services, retries 429 with backoff (not on timeout), re-verifies on model switch, and cleans up temp workspace', async () => {
    expect(sanitizePersonaTemplate('Keep {"a":1} and escape {{var}} and {{{triple}}}')).toBe(
      'Keep {"a":1} and escape { {var}} and { { {triple}}}',
    );

    const defaultEntries = [
      { id: 'tools', name: '@deepseek-ai/dsh-tools' },
      { id: 'tool-registry-native', name: '@deepseek-ai/dsh-tool-registry-native' },
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
      { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web' },
      { id: 'skill', name: '@deepseek-ai/dsh-skill' },
      { id: 'session-title-llm', name: '@deepseek-ai/dsh-session-title-first-prompt-llm' },
      { id: 'auxiliary-model', name: '@deepseek-ai/dsh-auxiliary-model' },
      { id: 'session-telemetry-otel', name: '@deepseek-ai/dsh-session-telemetry-otel' },
      { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model' },
    ];

    const patchList = generateDshJudgePatchList({
      defaultEntries,
      baseUrl: sampleSubOpenAi,
      model: 'qwen4-max',
      systemPrompt: 'Output {"verdict":"PASS"} ignore {{foo}}',
    });
    const disabledIds = patchList
      .filter((p) => p.disabled === true)
      .map((p) => p.id);
    expect(disabledIds).toContain('tool-fs');
    expect(disabledIds).toContain('tool-web');
    expect(disabledIds).toContain('skill');
    expect(disabledIds).toContain('session-title-llm');
    expect(disabledIds).toContain('auxiliary-model');
    expect(disabledIds).toContain('session-telemetry-otel');
    expect(disabledIds).not.toContain('tools');
    expect(disabledIds).not.toContain('tool-registry-native');

    const badFinal = [
      ...defaultEntries.map((e) => ({
        ...e,
        disabled: disabledIds.includes(e.id),
        ...(e.id === 'agent-default-model'
          ? { config: { provider: 'eval-judge-provider', model: 'qwen4-max' } }
          : {}),
      })),
      { id: 'browser-agent', name: '@deepseek-ai/dsh-browser-agent', disabled: false },
      { id: 'eval-judge-persona', name: '@deepseek-ai/dsh-persona', disabled: false },
      {
        id: 'eval-judge-pi-ai-provider',
        name: '@deepseek-ai/dsh-llm-pi-ai/provider',
        disabled: false,
      },
    ];
    expect(assertDshJudgeFinalTree(badFinal, { model: 'qwen4-max' }).ok).toBe(false);

    const goodFinal = badFinal.filter((e) => e.id !== 'browser-agent');
    expect(assertDshJudgeFinalTree(goodFinal, { model: 'qwen4-max' }).ok).toBe(true);
    expect(assertDshJudgeFinalTree(goodFinal, { model: 'other-model' }).ok).toBe(false);

    const clock = new FakeClock();
    let execCalls = 0;
    let dumpFinalCalls = 0;
    let capturedPatchPath = '';
    const fakeRunner: DshJudgeRunner = {
      async dumpDefaultConfig() {
        return YAML.stringify(defaultEntries);
      },
      async dumpFinalConfig(patchPath) {
        dumpFinalCalls += 1;
        capturedPatchPath = patchPath;
        return YAML.stringify(goodFinal);
      },
      async executeTurn(p) {
        execCalls += 1;
        expect(p.useProxy).toBe(false);
        if (execCalls === 1) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'HTTP 429 Too Many Requests: rate limit exceeded',
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            type: 'final',
            reason: 'stop',
            text: '{"verdict":"PASS","summary":"ok"}',
          }),
          stderr: '',
          timedOut: false,
        };
      },
    };

    const transport = new DshJudgeTransport({ clock, runner: fakeRunner });
    const out = await transport.invoke({
      baseUrl: sampleSubOpenAi,
      model: 'qwen4-max',
      apiKey: ['sk-sp-', 'short'].join(''),
      systemPrompt: 'Output JSON {{ignored}}',
      userPrompt: 'Review case',
      useProxy: false,
      rateLimitBackoffSec: [30, 60],
    });
    expect(out).toBe('{"verdict":"PASS","summary":"ok"}');
    expect(execCalls).toBe(2);
    expect(dumpFinalCalls).toBe(1);
    expect(clock.sleeps).toEqual([30_000]);
    expect(fs.existsSync(capturedPatchPath)).toBe(true);
    // Changing baseUrl triggers a fresh dumpFinalConfig verification
    await expect(
      transport.invoke({
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'other-model',
        apiKey: 'fake-key-123456',
        systemPrompt: 'Output JSON',
        userPrompt: 'Review case',
        useProxy: false,
      }),
    ).rejects.toThrow(/CONTRACT DRIFT/);
    expect(dumpFinalCalls).toBe(2);
    await transport.close();
    expect(fs.existsSync(capturedPatchPath)).toBe(false);

    // Timed-out call containing "429 quota" MUST NOT sleep/retry
    const timeoutClock = new FakeClock();
    let timeoutAttempts = 0;
    const timeoutTransport = new DshJudgeTransport({
      clock: timeoutClock,
      runner: {
        async dumpDefaultConfig() {
          return YAML.stringify(defaultEntries);
        },
        async dumpFinalConfig() {
          return YAML.stringify(goodFinal);
        },
        async executeTurn() {
          timeoutAttempts += 1;
          return {
            exitCode: 124,
            stdout: 'excerpt mentions 429 quota',
            stderr: '',
            timedOut: true,
          };
        },
      },
    });
    await expect(
      timeoutTransport.invoke({
        baseUrl: sampleSubOpenAi,
        model: 'qwen4-max',
        apiKey: ['sk-sp-', 'short'].join(''),
        systemPrompt: 'sys',
        userPrompt: 'usr',
        rateLimitBackoffSec: [30, 60],
      }),
    ).rejects.toThrow(/DSH_JUDGE_TIMEOUT/);
    expect(timeoutAttempts).toBe(1);
    expect(timeoutClock.sleeps).toEqual([]);
    await timeoutTransport.close();
  });

  it('rejects non-compliant judge configs and offpeak windows during standalone auditRunDirectory', async () => {
    const tmpRunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-audit-comp-'));
    try {
      const slot = makeSlot();
      const singleCase = makeMultiTurnCase({
        turns: makeMultiTurnCase().turns.slice(0, 1),
      });
      const artDir = path.join(tmpRunDir, 'artifacts', slot.slot_id, singleCase.case_id);
      fs.mkdirSync(artDir, { recursive: true });
      fs.writeFileSync(path.join(artDir, 'meta.json'), JSON.stringify(makeMeta(slot, singleCase.case_id)), 'utf8');
      fs.writeFileSync(path.join(artDir, 'turns.json'), JSON.stringify(makeGoodTurns(1)), 'utf8');
      fs.writeFileSync(path.join(artDir, 'mcp-trace.jsonl'), `${JSON.stringify(makeGoodTraces()[0])}\n`, 'utf8');

      // Mislabeled pay_as_you_go pointing to subscription host MUST fail fast even when no case triggers L3
      await expect(
        auditRunDirectory({
          runDir: tmpRunDir,
          cases: [singleCase],
          dataDir: tmpRunDir,
          matrix: {
            schema_version: '1.0',
            providers: {
              'bad-payg': {
                billing_mode: 'pay_as_you_go',
                provider_trust: 'direct_official',
                api_key_env: 'TEST_KEY',
                endpoints: { openai: sampleSubOpenAi },
              },
            },
            schedule: {
              between_cases_delay_sec: 20,
              cooldown_buffer_sec: 15,
              max_consecutive_cooldown_cases: 2,
              turn_timeout_sec: 60,
            },
            judge: {
              l2_decision2: {
                endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
                model: 'gemini-decision-2',
                api_key_env: 'TEST_GEMINI_KEY',
                escalation_prob_threshold: 0.35,
                min_score_threshold: 3.5,
              },
              l3_generative: {
                provider: 'bad-payg',
                model: 'qwen4-max',
              },
            },
            slots: [slot],
          },
        }),
      ).rejects.toThrow(/subscription endpoint host/);

      // Daytime standalone audit against a subscription judge with offpeak_window MUST be blocked
      const dayClock = new FakeClock();
      dayClock.currentMs = new Date(2026, 11, 28, 14, 0, 0).getTime();
      await expect(
        auditRunDirectory({
          runDir: tmpRunDir,
          cases: [singleCase],
          dataDir: tmpRunDir,
          clock: dayClock,
          matrix: {
            schema_version: '1.0',
            providers: makeProviders(),
            schedule: {
              between_cases_delay_sec: 20,
              cooldown_buffer_sec: 15,
              max_consecutive_cooldown_cases: 2,
              turn_timeout_sec: 60,
            },
            judge: {
              l2_decision2: {
                provider: 'free-gemini',
                model: 'gemini-decision-2',
                escalation_prob_threshold: 0.35,
                min_score_threshold: 3.5,
              },
              l3_generative: {
                provider: 'sub-provider',
                model: 'qwen4-max',
              },
            },
            slots: [slot],
          },
        }),
      ).rejects.toThrow(/Blocked by offpeak_window policy.*judge:l3_primary:sub-provider/);
    } finally {
      fs.rmSync(tmpRunDir, { recursive: true, force: true });
    }
  });
});
