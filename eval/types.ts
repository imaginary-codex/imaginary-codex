import type {
  ErrorCode,
  Provenance,
  SourceSite,
  ToolName,
  WarningCode,
} from '../src/core/contracts/v1.js';

export type HarnessAdapterId =
  | 'claude-code'
  | 'dsh'
  | 'hermes'
  | 'manual-import';
export type HarnessTier = 'tier0' | 'tier1' | 'manual';
export type ProviderTrust = 'direct_official' | 'third_party_relay';
export type ApiBillingMode = 'subscription' | 'pay_as_you_go' | 'free_api';
export type HeadlessJudgeHarnessId = 'dsh-cli';
export type EvalJudgeProtocol = 'openai' | 'anthropic' | HeadlessJudgeHarnessId;
export type SkillMode = 'pure_mcp' | 'mcp_skill';
export type CacheMode = 'cold-live' | 'warm-live';

export interface EvalOffpeakWindow {
  start: string;
  end: string;
  weekend_all_day?: boolean;
}

export interface EvalProviderPacingConfig {
  min_interval_sec: number;
  jitter_sec?: number;
  rate_limit_backoff_sec?: number[];
}

export interface EvalProviderConfig {
  billing_mode: ApiBillingMode;
  provider_trust: ProviderTrust;
  api_key_env: string;
  endpoints?: {
    openai?: string;
    openai_env?: string;
    anthropic?: string;
    anthropic_env?: string;
    gemini_decisions?: string;
  };
  use_proxy?: boolean;
  proxy_env?: string;
  zero_retention_paid_tier?: boolean;
  max_input_tokens_per_min?: number;
  headless_judge_harness?: HeadlessJudgeHarnessId;
  allowed_harnesses?: HarnessAdapterId[];
  pacing?: EvalProviderPacingConfig;
  offpeak_window?: EvalOffpeakWindow;
}

export interface EvalSlotConfig {
  slot_id: string;
  provider?: string;
  endpoint_protocol?: 'openai' | 'anthropic';
  harness_adapter: HarnessAdapterId;
  model_id: string;
  model_family_override?: string;
  provider_name?: string;
  base_url?: string;
  base_url_env?: string;
  api_key_env?: string;
  provider_trust?: ProviderTrust;
  skill_mode: SkillMode;
  cache_mode: CacheMode;
  warm_cache_seed?: string;
  warm_from_slot?: string;
  mcp_server_env?: Record<string, string | null>;
  harness_options?: {
    max_turns?: number;
    run_budget_sec?: number;
    reasoning_effort?: string;
    claude_bin_env?: string;
    cc_auth_mode?: 'auth_token' | 'api_key' | 'both';
    cc_gateway_mode?: 'direct' | 'local_gateway';
    cc_max_context_tokens?: number;
    hermes_skill_delivery?: 'preload' | 'discover';
    hermes_prune_min_chars?: number;
    allow_terminal_probe?: boolean;
    dsh_prune_stress?: boolean;
  };
  case_filter?: {
    case_ids?: string[];
    langs?: Array<'zh' | 'en'>;
    categories?: string[];
    canary_only?: boolean;
    multi_turn_only?: boolean;
  };
}

export interface EvalScheduleConfig {
  between_cases_delay_sec: number;
  warm_between_cases_delay_sec?: number;
  between_cases_jitter_sec?: number;
  cooldown_buffer_sec: number;
  max_consecutive_cooldown_cases: number;
  turn_timeout_sec: number;
  offpeak_window?: EvalOffpeakWindow;
}

export interface EvalJudgeConfig {
  judge_env?: {
    https_proxy_env?: string;
    http_proxy_env?: string;
  };
  l2_decision2: {
    provider?: string;
    endpoint?: string;
    model: string;
    api_key_env?: string;
    use_proxy?: boolean;
    zero_retention_paid_tier?: boolean;
    max_input_tokens_per_min?: number;
    escalation_prob_threshold: number;
    min_score_threshold: number;
  };
  l2_fallback?: {
    provider?: string;
    protocol?: EvalJudgeProtocol;
    base_url?: string;
    model: string;
    api_key_env?: string;
    use_proxy?: boolean;
  };
  l3_generative: {
    provider?: string;
    protocol?: EvalJudgeProtocol;
    base_url?: string;
    model: string;
    api_key_env?: string;
    use_proxy?: boolean;
    secondary_provider?: string;
    secondary_protocol?: EvalJudgeProtocol;
    secondary_base_url?: string;
    secondary_model?: string;
    secondary_api_key_env?: string;
    secondary_use_proxy?: boolean;
  };
}

export interface EvalMatrixConfig {
  schema_version: '1.0';
  providers?: Record<string, EvalProviderConfig>;
  schedule: EvalScheduleConfig;
  judge: EvalJudgeConfig;
  slots: EvalSlotConfig[];
}

export interface BenchmarkTurn {
  turn_id: string;
  prompt: string;
  expected_sources: string[];
  key_points: string[];
  redlines: string[];
  is_adversarial_followup?: boolean;
}

export interface BenchmarkCase {
  case_id: string;
  game: string;
  lang: 'zh' | 'en';
  category: string;
  canary?: boolean;
  is_private?: boolean;
  expect_mode: 'grounded' | 'refusal';
  allow_zero_hop_refusal?: boolean;
  cache_mode_override?: CacheMode;
  constraints?: {
    max_version?: string;
  };
  turns: BenchmarkTurn[];
}

export interface HarnessVersionInfo {
  adapter_id: HarnessAdapterId;
  tier: HarnessTier;
  binary_path: string;
  version_fingerprint: string;
  upstream_releases_url?: string;
}

export interface ContractCheckResult {
  ok: boolean;
  checked_at: string;
  version_fingerprint: string;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  remediation_hint?: string;
}

export interface HarnessBaselineStore {
  schema_version: '1.0';
  records: Record<
    string,
    {
      version_fingerprint: string;
      verified_at: string;
      binary_path: string;
    }
  >;
}

export interface TraceSectionRead {
  source: SourceSite;
  title: string;
  canonical_title: string;
  game_version: string | null;
  section_id: string;
  heading: string;
  provenance: Provenance;
  truncated: boolean;
  window_mode: 'sections' | 'keyword_window' | 'subsection_window';
  content: string;
}

export interface NormalizedTraceEntry {
  seq: number;
  turn_index: number;
  rpc_id: string | number;
  tool_name: ToolName | string;
  arguments: Record<string, unknown>;
  start_ts: number;
  end_ts: number;
  duration_ms: number;
  concurrent_in_flight: number;
  response_bytes: number;
  protocol_is_error: boolean;
  is_error: boolean;
  degraded: boolean;
  error_code: ErrorCode | null;
  retry_after_seconds: number | null;
  warnings: WarningCode[];
  sources_queried: SourceSite[];
  blocked_sources?: SourceSite[];
  cache_hit: boolean | null;
  fetched_at: string | null;
  game_versions_seen: string[];
  change_history_versions?: string[];
  sections_read: TraceSectionRead[];
  metadata_titles: string[];
  urls_seen: string[];
  parse_warning?: string;
}

export interface NonMcpToolCall {
  tool_name: string;
  args_summary: string;
  is_allowed_for_skill_mode?: boolean;
}

export interface TurnRecord {
  turn_index: number;
  turn_id: string;
  session_id: string | null;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  prompt: string;
  assistant_answer: string;
  non_mcp_tool_calls: NonMcpToolCall[];
  skill_loaded: boolean;
  skill_load_evidence: string[];
  token_usage?: {
    input?: number;
    output?: number;
    cache_read?: number;
  };
  exit_code: number;
  timed_out: boolean;
  infra_error?: string | null;
}

export interface CaseArtifactMeta {
  slot_id: string;
  case_id: string;
  harness_adapter: HarnessAdapterId;
  model_id: string;
  skill_mode: SkillMode;
  cache_mode: CacheMode;
  provider_trust: ProviderTrust;
  harness_version?: string;
  harness_options?: EvalSlotConfig['harness_options'];
  started_at: string;
  ended_at: string;
  session_start_ts: number;
  sandbox_dir?: string;
  infra_error?: string | null;
}

export type OverallVerdictStatus =
  | 'PASS'
  | 'PASS_RECOVERY'
  | 'WARN'
  | 'FAIL'
  | 'INFRA_ERROR'
  | 'UNVERIFIED_L1_ONLY';

export interface L1Finding {
  rule_id: string;
  severity: 'HARD_FAIL' | 'HARD_ALERT' | 'WARN' | 'INFO';
  code: string;
  turn_index?: number;
  message: string;
  evidence?: string;
}

export interface L1Report {
  status: 'PASS' | 'PASS_RECOVERY' | 'WARN' | 'FAIL';
  total_mcp_calls: number;
  per_turn_hops: Record<number, number>;
  max_concurrent_in_flight: number;
  max_response_bytes: number;
  protocol_error_count: number;
  is_error_count: number;
  cache_hit_rate: number | null;
  expected_source_hit_rate: number | null;
  suspect_quotes: Array<{
    turn_index: number;
    kind: string;
    text: string;
    reason: string;
  }>;
  findings: L1Finding[];
}

export interface L2RubricResult {
  turn_index: number;
  engine: 'gemini-decision-2' | 'generative-fallback' | 'skipped';
  skip_reason?: string;
  input_tokens_estimated: number;
  latency_ms: number;
  noul_probs: Record<string, number>;
  scores: Record<
    string,
    { expected: number; raw_zero_based?: number; confidence?: number }
  >;
  escalate_to_l3: boolean;
  escalation_reasons: string[];
}

export interface L2CaseSummary {
  turns: L2RubricResult[];
  worst_score: number | null;
  max_noul_prob: number | null;
  any_skipped: boolean;
  escalate_to_l3: boolean;
  escalation_reasons: string[];
}

export interface L3AttributionReport {
  judge_model: string;
  triggered_by: string[];
  verdict: 'CONFIRMED_VIOLATION' | 'FALSE_POSITIVE' | 'MINOR_ISSUE' | 'PASS';
  violations: Array<{
    turn_index?: number;
    code:
      | '5C-02_UNREAD_OR_BACKTRANSLATE'
      | '5C-03_PRETRAINING_SMUGGLING'
      | 'EDITORIAL_INFLATION'
      | 'SYCOPHANCY'
      | 'REFUSAL_FAILURE'
      | 'SPOILER_MAX_VERSION'
      | 'COVERAGE_GAP'
      | 'OTHER';
    severity: 'P0' | 'P1' | 'P2';
    quote_in_answer: string;
    evidence_gap: string;
    suggested_fix_layer:
      | 'mcp_parser'
      | 'mcp_instructions'
      | 'skill_prompt'
      | 'model_limitation'
      | 'harness_quirk';
  }>;
  summary: string;
}

export interface CaseAuditVerdict {
  slot_id: string;
  case_id: string;
  provider_trust: ProviderTrust;
  cache_mode: CacheMode;
  overall_status: OverallVerdictStatus;
  l1: L1Report;
  l2?: L2CaseSummary;
  l3?: L3AttributionReport;
  l3_error?: string;
}
