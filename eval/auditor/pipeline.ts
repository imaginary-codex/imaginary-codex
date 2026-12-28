import fs from 'node:fs';
import path from 'node:path';
import {
  extractSecretsFromEnv,
  loadEvalEnv,
  resolveEvalDataDir,
} from '../config-loader.js';
import {
  redactSecrets,
  systemEvalClock,
  type EvalClock,
} from '../process-utils.js';
import {
  JudgeComplianceError,
  judgeMatrixUsesDshCli,
  ProviderPacer,
  resolveDecision2Policy,
  resolveJudgeTargetPolicy,
  waitForActiveOffpeakWindows,
} from '../provider-policy.js';
import type {
  BenchmarkCase,
  CaseArtifactMeta,
  CaseAuditVerdict,
  EvalJudgeConfig,
  EvalMatrixConfig,
  EvalOffpeakWindow,
  EvalProviderConfig,
  EvalSlotConfig,
  L2CaseSummary,
  L2RubricResult,
  L3AttributionReport,
  NormalizedTraceEntry,
  TurnRecord,
} from '../types.js';
import {
  DshJudgeTransport,
  type HeadlessJudgeTransport,
} from './dsh-judge-transport.js';
import { runL1Audit, synthesizeOverallStatus } from './l1-rules.js';
import {
  DecisionContractError,
  DecisionTransientError,
  GeminiDecision2Adapter,
  type FetchLike,
} from './l2-decision2.js';
import { GenerativeL2FallbackAdapter } from './l2-fallback.js';
import {
  buildL2Questions,
  estimateDecisionInputTokens,
  inferModelFamily,
  packLosslessTurnEvidence,
  type DecisionJudgeAdapter,
} from './l2-types.js';
import { runL3GenerativeJudge } from './l3-generative.js';
import { writeRunReports, type RunSummaryStats } from './report.js';

export function resolveJudgeProxyUrl(
  judgeConfig: EvalJudgeConfig | undefined,
  env: Record<string, string>,
): string | undefined {
  const httpsEnv = judgeConfig?.judge_env?.https_proxy_env;
  if (httpsEnv && env[httpsEnv]) return env[httpsEnv];
  const httpEnv = judgeConfig?.judge_env?.http_proxy_env;
  if (httpEnv && env[httpEnv]) return env[httpEnv];
  return undefined;
}

export function aggregateL2Turns(turns: L2RubricResult[]): L2CaseSummary {
  let worstScore: number | null = null;
  let maxNoulProb: number | null = null;
  let anySkipped = false;
  let escalate = false;
  const reasons: string[] = [];

  for (const t of turns) {
    if (t.engine === 'skipped') {
      anySkipped = true;
    }
    if (t.escalate_to_l3) {
      escalate = true;
    }
    for (const r of t.escalation_reasons) {
      reasons.push(`T${t.turn_index}:${r}`);
    }
    for (const prob of Object.values(t.noul_probs)) {
      if (maxNoulProb === null || prob > maxNoulProb) {
        maxNoulProb = prob;
      }
    }
    for (const scoreObj of Object.values(t.scores)) {
      if (worstScore === null || scoreObj.expected < worstScore) {
        worstScore = scoreObj.expected;
      }
    }
  }

  return {
    turns,
    worst_score: worstScore,
    max_noul_prob: maxNoulProb,
    any_skipped: anySkipped,
    escalate_to_l3: escalate,
    escalation_reasons: reasons,
  };
}

export interface AuditCasePipelineParams {
  benchmarkCase: BenchmarkCase;
  slot: EvalSlotConfig;
  meta: CaseArtifactMeta;
  traces: NormalizedTraceEntry[];
  turns: TurnRecord[];
  judgeConfig?: EvalJudgeConfig;
  providers?: Record<string, EvalProviderConfig>;
  env?: Record<string, string>;
  allowL2Fallback?: boolean;
  allowFreeTierPrivateL2?: boolean;
  l3SampleRate?: number;
  decision2Adapter?: DecisionJudgeAdapter | null;
  fallbackAdapter?: DecisionJudgeAdapter | null;
  headlessTransport?: HeadlessJudgeTransport;
  pacer?: ProviderPacer;
  l3Runner?: typeof runL3GenerativeJudge;
  fetchImpl?: FetchLike;
  clock?: EvalClock;
  rng?: () => number;
}

export async function auditCaseWithPipeline(
  params: AuditCasePipelineParams,
): Promise<CaseAuditVerdict> {
  const {
    benchmarkCase,
    slot,
    meta,
    traces,
    turns,
    judgeConfig,
    providers,
    env = {},
    allowL2Fallback = false,
    allowFreeTierPrivateL2 = false,
    l3SampleRate = 0,
    headlessTransport,
    pacer,
    l3Runner = runL3GenerativeJudge,
    fetchImpl,
    clock,
    rng = Math.random,
  } = params;

  const l1 = runL1Audit({ benchmarkCase, slot, meta, traces, turns });

  // Short-circuit LLM judges if turn/meta already hit INFRA_ERROR
  const hasTurnInfraError =
    turns.length === 0 ||
    Boolean(meta.infra_error) ||
    turns.some(
      (t) =>
        t.timed_out ||
        t.exit_code !== 0 ||
        Boolean(t.infra_error) ||
        t.assistant_answer.trim().length === 0,
    );

  if (hasTurnInfraError || !judgeConfig) {
    const overallStatus = synthesizeOverallStatus({
      turns,
      meta,
      l1,
    });
    return {
      slot_id: slot.slot_id,
      case_id: benchmarkCase.case_id,
      provider_trust: meta.provider_trust,
      cache_mode: meta.cache_mode,
      overall_status: overallStatus,
      l1,
    };
  }

  const d2Policy = resolveDecision2Policy({
    judgeConfig,
    providers,
    evalEnv: env,
  });
  const slotFamily = inferModelFamily(
    slot.model_id,
    slot.model_family_override,
  );
  const sortedTurns = [...turns].sort((a, b) => a.turn_index - b.turn_index);
  const envSecrets = extractSecretsFromEnv(env);

  const decision2Adapter: DecisionJudgeAdapter | null =
    params.decision2Adapter !== undefined
      ? params.decision2Adapter
      : d2Policy.apiKey
        ? new GeminiDecision2Adapter({
            config: {
              ...judgeConfig.l2_decision2,
              endpoint: d2Policy.endpoint,
              api_key_env: d2Policy.apiKeyEnv,
              max_input_tokens_per_min: d2Policy.maxInputTokensPerMin,
              zero_retention_paid_tier: d2Policy.zeroRetentionPaidTier,
            },
            apiKey: d2Policy.apiKey,
            proxyUrl: d2Policy.proxyUrl,
            clock,
            fetchImpl,
          })
        : null;

  const fallbackPolicy =
    allowL2Fallback && judgeConfig.l2_fallback
      ? resolveJudgeTargetPolicy({
          role: 'l2_fallback',
          providerRef: judgeConfig.l2_fallback.provider,
          protocol: judgeConfig.l2_fallback.protocol,
          baseUrl: judgeConfig.l2_fallback.base_url,
          apiKeyEnv: judgeConfig.l2_fallback.api_key_env,
          useProxy: judgeConfig.l2_fallback.use_proxy,
          judgeConfig,
          providers,
          evalEnv: env,
        })
      : null;

  let ownedFallbackTransport: DshJudgeTransport | null = null;
  let ownedSharedTransport: DshJudgeTransport | null = null;
  const effectiveTransport =
    headlessTransport ??
    ((allowL2Fallback && fallbackPolicy?.protocol === 'dsh-cli') ||
    judgeMatrixUsesDshCli({ judgeConfig, providers, evalEnv: env })
      ? (ownedSharedTransport = new DshJudgeTransport({
          clock,
          baseEnv: { ...process.env, ...env },
        }))
      : undefined);

  const fallbackAdapter: DecisionJudgeAdapter | null =
    params.fallbackAdapter !== undefined
      ? params.fallbackAdapter
      : allowL2Fallback && judgeConfig.l2_fallback && fallbackPolicy?.apiKey
        ? new GenerativeL2FallbackAdapter({
            fallbackConfig: judgeConfig.l2_fallback,
            thresholds: judgeConfig.l2_decision2,
            apiKey: fallbackPolicy.apiKey,
            resolvedProtocol: fallbackPolicy.protocol,
            resolvedBaseUrl: fallbackPolicy.baseUrl,
            providerId: fallbackPolicy.providerId,
            billingMode: fallbackPolicy.billingMode,
            useProxy: fallbackPolicy.useProxy,
            proxyUrl: fallbackPolicy.proxyUrl,
            pacing: fallbackPolicy.pacing,
            pacer,
            headlessTransport:
              effectiveTransport ??
              (fallbackPolicy.protocol === 'dsh-cli'
                ? (ownedFallbackTransport = new DshJudgeTransport({
                    clock,
                    baseEnv: { ...process.env, ...env },
                  }))
                : undefined),
            secrets: envSecrets,
            clock,
            fetchImpl,
          })
        : null;

  let l2TurnResults: L2RubricResult[] = [];
  let l2!: L2CaseSummary;
  let l3: L3AttributionReport | undefined;
  let l3InfraError = false;
  let l3ErrorMsg: string | undefined;

  try {
    for (const turnRecord of sortedTurns) {
      const benchTurn =
        benchmarkCase.turns[turnRecord.turn_index - 1] ?? benchmarkCase.turns[0]!;
      const packedInput = packLosslessTurnEvidence({
        benchmarkCase,
        turn: benchTurn,
        turnRecord,
        allTurns: sortedTurns,
        traces,
        l1,
      });
      const questions = buildL2Questions({
        benchmarkCase,
        turn: benchTurn,
        turnIndex: turnRecord.turn_index,
      });
      const estimatedTokens = estimateDecisionInputTokens(packedInput);

      // Guard 1: Same-family Gemini bypass -> straight to heterogeneous L3
      if (slotFamily === 'gemini') {
        l2TurnResults.push({
          turn_index: turnRecord.turn_index,
          engine: 'skipped',
          skip_reason: 'SAME_FAMILY_BYPASS',
          input_tokens_estimated: estimatedTokens,
          latency_ms: 0,
          noul_probs: {},
          scores: {},
          escalate_to_l3: true,
          escalation_reasons: ['SAME_FAMILY_BYPASS'],
        });
        continue;
      }

      // Guard 2: Private benchmark cases must skip Google AI Studio free tier
      if (
        benchmarkCase.is_private === true &&
        !d2Policy.zeroRetentionPaidTier &&
        !allowFreeTierPrivateL2
      ) {
        l2TurnResults.push({
          turn_index: turnRecord.turn_index,
          engine: 'skipped',
          skip_reason: 'PRIVATE_CASE_SKIPPED_FREE_TIER',
          input_tokens_estimated: estimatedTokens,
          latency_ms: 0,
          noul_probs: {},
          scores: {},
          escalate_to_l3: true,
          escalation_reasons: ['PRIVATE_CASE_SKIPPED_FREE_TIER'],
        });
        continue;
      }

      const evalParams = {
        benchmarkCase,
        slot,
        turn: benchTurn,
        turnRecord,
        allTurns: sortedTurns,
        traces,
        l1,
        packedInput,
        questions,
        estimatedTokens,
      };

      const runFallbackSafely = async (): Promise<L2RubricResult> => {
        if (!fallbackAdapter) {
          return {
            turn_index: turnRecord.turn_index,
            engine: 'skipped',
            skip_reason: 'L2_FALLBACK_NOT_CONFIGURED',
            input_tokens_estimated: estimatedTokens,
            latency_ms: 0,
            noul_probs: {},
            scores: {},
            escalate_to_l3: false,
            escalation_reasons: [],
          };
        }
        try {
          return await fallbackAdapter.evaluateTurn(evalParams);
        } catch (fbErr) {
          if (fbErr instanceof JudgeComplianceError) {
            throw fbErr;
          }
          const rawMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
          const safeMsg = redactSecrets(rawMsg, envSecrets).slice(0, 140);
          return {
            turn_index: turnRecord.turn_index,
            engine: 'skipped',
            skip_reason: `L2_FALLBACK_FAILED: ${safeMsg}`,
            input_tokens_estimated: estimatedTokens,
            latency_ms: 0,
            noul_probs: {},
            scores: {},
            escalate_to_l3: false,
            escalation_reasons: [],
          };
        }
      };

      if (!decision2Adapter) {
        if (allowL2Fallback && fallbackAdapter) {
          l2TurnResults.push(await runFallbackSafely());
        } else {
          l2TurnResults.push({
            turn_index: turnRecord.turn_index,
            engine: 'skipped',
            skip_reason: 'MISSING_L2_API_KEY',
            input_tokens_estimated: estimatedTokens,
            latency_ms: 0,
            noul_probs: {},
            scores: {},
            escalate_to_l3: false,
            escalation_reasons: [],
          });
        }
        continue;
      }

      try {
        l2TurnResults.push(await decision2Adapter.evaluateTurn(evalParams));
      } catch (err) {
        // HTTP 400/401/403/404/422 or schema mismatch MUST abort immediately
        if (err instanceof DecisionContractError) {
          throw err;
        }
        if (err instanceof DecisionTransientError) {
          if (allowL2Fallback && fallbackAdapter) {
            l2TurnResults.push(await runFallbackSafely());
          } else {
            l2TurnResults.push({
              turn_index: turnRecord.turn_index,
              engine: 'skipped',
              skip_reason: `L2_TRANSIENT_UNAVAILABLE: ${err.message.slice(0, 140)}`,
              input_tokens_estimated: estimatedTokens,
              latency_ms: 0,
              noul_probs: {},
              scores: {},
              escalate_to_l3: false,
              escalation_reasons: [],
            });
          }
          continue;
        }
        throw err;
      }
    }

    l2 = aggregateL2Turns(l2TurnResults);

    // Determine L3 escalation triggers
    const triggeredBy: string[] = [];
    if (l1.findings.some((f) => f.severity === 'HARD_FAIL')) {
      triggeredBy.push('L1_HARD_FAIL');
    }
    if (l1.findings.some((f) => f.severity === 'HARD_ALERT')) {
      triggeredBy.push('L1_HARD_ALERT');
    }
    if (l1.findings.some((f) => f.code === 'REFUSAL_WITHOUT_LOOKUP')) {
      triggeredBy.push('L1_REFUSAL_WITHOUT_LOOKUP');
    }
    if (l2.escalate_to_l3) {
      triggeredBy.push(...l2.escalation_reasons);
    }
    if (triggeredBy.length === 0 && l3SampleRate > 0 && rng() < l3SampleRate) {
      triggeredBy.push('L3_RANDOM_SAMPLE');
    }

    if (triggeredBy.length > 0) {
      try {
        l3 = await l3Runner({
          benchmarkCase,
          slot,
          judgeConfig,
          providers,
          env,
          turns: sortedTurns,
          traces,
          l1,
          l2,
          triggeredBy,
          proxyUrl: undefined,
          headlessTransport: effectiveTransport,
          pacer,
          clock,
          fetchImpl,
        });
      } catch (err) {
        if (err instanceof JudgeComplianceError) {
          throw err;
        }
        l3InfraError = true;
        const rawMsg = err instanceof Error ? err.message : String(err);
        l3ErrorMsg = redactSecrets(rawMsg, envSecrets).slice(0, 400);
        console.error(
          `[audit] L3 judge error on ${slot.slot_id}::${benchmarkCase.case_id}: ${l3ErrorMsg}`,
        );
      }
    }
  } finally {
    await ownedFallbackTransport?.close();
    await ownedSharedTransport?.close();
    if (
      params.decision2Adapter === undefined &&
      decision2Adapter &&
      'close' in decision2Adapter &&
      typeof (decision2Adapter as { close?: () => Promise<void> }).close ===
        'function'
    ) {
      await (decision2Adapter as { close: () => Promise<void> }).close();
    }
    if (
      params.fallbackAdapter === undefined &&
      fallbackAdapter &&
      'close' in fallbackAdapter &&
      typeof (fallbackAdapter as { close?: () => Promise<void> }).close ===
        'function'
    ) {
      await (fallbackAdapter as { close: () => Promise<void> }).close();
    }
  }

  const overallStatus = synthesizeOverallStatus({
    turns: sortedTurns,
    meta,
    l1,
    l2,
    l3,
    l3InfraError,
  });

  return {
    slot_id: slot.slot_id,
    case_id: benchmarkCase.case_id,
    provider_trust: meta.provider_trust,
    cache_mode: meta.cache_mode,
    overall_status: overallStatus,
    l1,
    l2,
    ...(l3 ? { l3 } : {}),
    ...(l3ErrorMsg ? { l3_error: l3ErrorMsg } : {}),
  };
}

function readJsonLines<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  const items: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed) as T);
    } catch {
      // Tolerate truncated trailing JSONL line left by Windows taskkill /T /F
    }
  }
  return items;
}

export async function auditRunDirectory(params: {
  runDir: string;
  cases: BenchmarkCase[];
  matrix?: EvalMatrixConfig | null;
  dataDir?: string;
  allowL2Fallback?: boolean;
  allowFreeTierPrivateL2?: boolean;
  l3SampleRate?: number;
  reAudit?: boolean;
  ignoreOffpeak?: boolean;
  waitForWindow?: boolean;
  pacer?: ProviderPacer;
  headlessTransport?: HeadlessJudgeTransport;
  clock?: EvalClock;
  fetchImpl?: FetchLike;
}): Promise<{ summary: RunSummaryStats; verdicts: CaseAuditVerdict[] }> {
  const {
    runDir,
    cases,
    matrix = null,
    dataDir,
    allowL2Fallback = false,
    allowFreeTierPrivateL2 = false,
    l3SampleRate = 0,
    reAudit = false,
    ignoreOffpeak = false,
    waitForWindow = false,
    pacer: injectedPacer,
    headlessTransport: injectedTransport,
    clock,
    fetchImpl,
  } = params;

  const resolvedRunDir = path.resolve(runDir);
  const artifactsRoot = path.join(resolvedRunDir, 'artifacts');
  if (!fs.existsSync(artifactsRoot)) {
    throw new Error(`No artifacts directory found under ${runDir}`);
  }

  const caseById = new Map(cases.map((c) => [c.case_id, c]));
  const slotById = new Map<string, EvalSlotConfig>(
    (matrix?.slots ?? []).map((s) => [s.slot_id, s]),
  );

  const resolvedDataDir = resolveEvalDataDir(dataDir);
  const { env, secrets: loadedSecrets } = loadEvalEnv(resolvedDataDir);
  const envSecrets = Array.from(
    new Set([...loadedSecrets, ...extractSecretsFromEnv(env)]),
  );
  const effectiveClock = clock ?? systemEvalClock;
  const sharedPacer = injectedPacer ?? new ProviderPacer({ clock: effectiveClock });

  // Pre-validate all reachable judge targets for compliance and collect source-level offpeak windows
  const activeJudgeWindows: Array<{ source: string; window: EvalOffpeakWindow }> = [];
  const seenWindowKeys = new Set<string>();
  const addWindow = (source: string, win: EvalOffpeakWindow | undefined): void => {
    if (!win) return;
    const key = `${win.start}|${win.end}|${Boolean(win.weekend_all_day)}`;
    if (seenWindowKeys.has(key)) return;
    seenWindowKeys.add(key);
    activeJudgeWindows.push({ source, window: win });
  };

  // Share a single Decision 2 adapter across the entire run so 45K TPM limiter persists across cases
  const d2Policy = matrix?.judge
    ? resolveDecision2Policy({
        judgeConfig: matrix.judge,
        providers: matrix.providers,
        evalEnv: env,
      })
    : null;
  if (d2Policy?.offpeakWindow) {
    addWindow(`judge:l2_decision2:${d2Policy.providerId}`, d2Policy.offpeakWindow);
  }

  if (matrix?.judge) {
    const l3 = matrix.judge.l3_generative;
    const l3PrimaryPolicy = resolveJudgeTargetPolicy({
      role: 'l3_primary',
      providerRef: l3.provider,
      protocol: l3.protocol,
      baseUrl: l3.base_url,
      apiKeyEnv: l3.api_key_env,
      useProxy: l3.use_proxy,
      judgeConfig: matrix.judge,
      providers: matrix.providers,
      evalEnv: env,
    });
    addWindow(`judge:l3_primary:${l3PrimaryPolicy.providerId}`, l3PrimaryPolicy.offpeakWindow);

    if (l3.secondary_model && (l3.secondary_provider || l3.secondary_base_url)) {
      const l3SecondaryPolicy = resolveJudgeTargetPolicy({
        role: 'l3_secondary',
        providerRef: l3.secondary_provider,
        protocol: l3.secondary_protocol,
        baseUrl: l3.secondary_base_url,
        apiKeyEnv: l3.secondary_api_key_env,
        useProxy: l3.secondary_use_proxy,
        judgeConfig: matrix.judge,
        providers: matrix.providers,
        evalEnv: env,
      });
      addWindow(
        `judge:l3_secondary:${l3SecondaryPolicy.providerId}`,
        l3SecondaryPolicy.offpeakWindow,
      );
    }
  }

  const sharedDecision2 =
    matrix?.judge && d2Policy?.apiKey
      ? new GeminiDecision2Adapter({
          config: {
            ...matrix.judge.l2_decision2,
            endpoint: d2Policy.endpoint,
            api_key_env: d2Policy.apiKeyEnv,
            max_input_tokens_per_min: d2Policy.maxInputTokensPerMin,
            zero_retention_paid_tier: d2Policy.zeroRetentionPaidTier,
          },
          apiKey: d2Policy.apiKey,
          proxyUrl: d2Policy.proxyUrl,
          clock: effectiveClock,
          fetchImpl,
        })
      : null;

  const fallbackPolicy =
    allowL2Fallback && matrix?.judge?.l2_fallback
      ? resolveJudgeTargetPolicy({
          role: 'l2_fallback',
          providerRef: matrix.judge.l2_fallback.provider,
          protocol: matrix.judge.l2_fallback.protocol,
          baseUrl: matrix.judge.l2_fallback.base_url,
          apiKeyEnv: matrix.judge.l2_fallback.api_key_env,
          useProxy: matrix.judge.l2_fallback.use_proxy,
          judgeConfig: matrix.judge,
          providers: matrix.providers,
          evalEnv: env,
        })
      : null;
  if (fallbackPolicy?.offpeakWindow) {
    addWindow(`judge:l2_fallback:${fallbackPolicy.providerId}`, fallbackPolicy.offpeakWindow);
  }

  await waitForActiveOffpeakWindows({
    windows: activeJudgeWindows,
    clock: effectiveClock,
    waitForWindow,
    ignoreOffpeak,
  });

  let ownedDshTransport: DshJudgeTransport | null = null;
  const sharedDshTransport =
    injectedTransport ??
    (matrix?.judge &&
    judgeMatrixUsesDshCli({
      judgeConfig: matrix.judge,
      providers: matrix.providers,
      evalEnv: env,
    })
      ? (ownedDshTransport = new DshJudgeTransport({
          clock: effectiveClock,
          baseEnv: { ...process.env, ...env },
        }))
      : undefined);

  const sharedFallback =
    allowL2Fallback && matrix?.judge?.l2_fallback && fallbackPolicy?.apiKey
      ? new GenerativeL2FallbackAdapter({
          fallbackConfig: matrix.judge.l2_fallback,
          thresholds: matrix.judge.l2_decision2,
          apiKey: fallbackPolicy.apiKey,
          resolvedProtocol: fallbackPolicy.protocol,
          resolvedBaseUrl: fallbackPolicy.baseUrl,
          providerId: fallbackPolicy.providerId,
          billingMode: fallbackPolicy.billingMode,
          useProxy: fallbackPolicy.useProxy,
          proxyUrl: fallbackPolicy.proxyUrl,
          pacing: fallbackPolicy.pacing,
          pacer: sharedPacer,
          headlessTransport: sharedDshTransport,
          secrets: envSecrets,
          clock: effectiveClock,
          fetchImpl,
        })
      : null;

  const verdicts: CaseAuditVerdict[] = [];

  try {
    for (const slotDirEntry of fs.readdirSync(artifactsRoot, {
      withFileTypes: true,
    })) {
      if (!slotDirEntry.isDirectory()) continue;
      const slotId = slotDirEntry.name;
      const slotDir = path.join(artifactsRoot, slotId);

      for (const caseDirEntry of fs.readdirSync(slotDir, {
        withFileTypes: true,
      })) {
        if (!caseDirEntry.isDirectory()) continue;
        const caseId = caseDirEntry.name;
        const caseDir = path.join(slotDir, caseId);
        const verdictPath = path.join(caseDir, 'verdict.json');

        if (!reAudit && fs.existsSync(verdictPath)) {
          verdicts.push(
            JSON.parse(fs.readFileSync(verdictPath, 'utf8')) as CaseAuditVerdict,
          );
          continue;
        }

        const benchmarkCase = caseById.get(caseId);
        if (!benchmarkCase) {
          throw new Error(
            `Artifact case "${caseId}" not found in provided --cases / --private-cases`,
          );
        }

        const meta = JSON.parse(
          fs.readFileSync(path.join(caseDir, 'meta.json'), 'utf8'),
        ) as CaseArtifactMeta;
        const turns = JSON.parse(
          fs.readFileSync(path.join(caseDir, 'turns.json'), 'utf8'),
        ) as TurnRecord[];
        const traces = readJsonLines<NormalizedTraceEntry>(
          path.join(caseDir, 'mcp-trace.jsonl'),
        );

        const slot: EvalSlotConfig = slotById.get(slotId) ?? {
          slot_id: slotId,
          harness_adapter: meta.harness_adapter,
          model_id: meta.model_id,
          api_key_env: 'MANUAL',
          provider_trust: meta.provider_trust,
          skill_mode: meta.skill_mode,
          cache_mode: meta.cache_mode,
          ...(meta.harness_options
            ? { harness_options: meta.harness_options }
            : {}),
        };

        const verdict = await auditCaseWithPipeline({
          benchmarkCase,
          slot,
          meta,
          traces,
          turns,
          judgeConfig: matrix?.judge,
          providers: matrix?.providers,
          env,
          allowL2Fallback,
          allowFreeTierPrivateL2,
          l3SampleRate,
          decision2Adapter: sharedDecision2,
          fallbackAdapter: sharedFallback,
          headlessTransport: sharedDshTransport,
          pacer: sharedPacer,
          fetchImpl,
          clock,
        });

        fs.writeFileSync(
          verdictPath,
          JSON.stringify(verdict, null, 2),
          'utf8',
        );
        verdicts.push(verdict);
      }
    }
  } finally {
    await sharedDecision2?.close();
    await sharedFallback?.close();
    await ownedDshTransport?.close();
  }

  const runId = path.basename(resolvedRunDir);
  const summary = writeRunReports(resolvedRunDir, runId, verdicts);
  return { summary, verdicts };
}
