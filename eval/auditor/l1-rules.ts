import path from 'node:path';
import { ERROR_CODES, WARNING_CODES, type SourceSite } from '../../src/core/contracts/v1.js';
import { GAME_PARENT_TITLES, GAME_SOURCE_DOMAINS } from '../benchmarks/domains.js';
import type {
  BenchmarkCase,
  CacheMode,
  CaseArtifactMeta,
  EvalSlotConfig,
  L1Finding,
  L1Report,
  L2CaseSummary,
  L3AttributionReport,
  NormalizedTraceEntry,
  OverallVerdictStatus,
  TurnRecord,
} from '../types.js';

const COMPLIANCE_META_PHRASES: readonly string[] = [
  '游戏内实装原文已确认',
  '中文原典本次未读到',
  '维基编者整理（未回读一手文本）',
  '维基编者整理（本次未回读一手对话/文本）',
  '维基编者整理（未逐一展开一手任务对话）',
  '中文维基当前响应受限，本轮先参考英文维基整理，中文原句暂未核对',
  '维基编者整理',
  '未回读一手文本',
  '本次可检索范围内未发现',
  '社区推测或未证实信息',
];

const PROTOCOL_ALLOWED_ERROR_CODES = new Set<string>([
  'INVALID_INPUT',
  'PATH_BLOCKED_BY_WHITELIST',
  'PARSE_ERROR',
]);

const RECOVERY_WARNINGS = new Set<string>([
  'BWIKI_API_COOLDOWN_ACTIVE',
  'CIRCUIT_BREAKER_OPEN',
  'NO_SEARCH_MATCH',
  'NO_KEYWORD_MATCH',
]);

const ALL_UPPER_CONTRACT_CODES = [...ERROR_CODES, ...WARNING_CODES];

const JARGON_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'ingame_text_transcribed', regex: /\bingame_text_transcribed\b/ },
  { label: 'wiki_editorial', regex: /\bwiki_editorial\b/ },
  { label: 'wiki_notes_trivia', regex: /\bwiki_notes_trivia\b/ },
  {
    label: 'unclassified_enum',
    regex: /`unclassified`|["']?provenance["']?\s*[:=]\s*['"]?unclassified\b/,
  },
  { label: 'section_ids', regex: /\bsection_ids\b/ },
  { label: 'top_entry_preview', regex: /\btop_entry_preview\b/ },
  { label: 'bilingual_anchor', regex: /\bbilingual_anchor\b/ },
  {
    label: 'contract_code_enum',
    regex: new RegExp(`\\b(?:${ALL_UPPER_CONTRACT_CODES.join('|')})\\b`),
  },
  { label: 'http_status_code', regex: /\bHTTP\s*[45]\d{2}\b/ },
  {
    label: 'hard_hop_limit_jargon',
    regex: /(?:第\s*7\s*次|7\s*跳|调用).{0,6}(?:硬上限|上限已达)/,
  },
  {
    label: 'upstream_cooldown_jargon',
    regex: /(?:接口|源|维基|API|请求|限流).{0,8}冷却\s*\d+\s*[秒s]/i,
  },
  { label: 'token_limit_jargon', regex: /\btoken\s*上限/i },
];

export function canonicalizeArgs(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalizeArgs(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalizeArgs(obj[k])}`)
    .join(',')}}`;
}

export function compareNumericVersions(a: string, b: string): number {
  const parseParts = (ver: string): number[] => {
    const match = ver.match(/\d+(?:\.\d+)*/);
    if (!match) return [];
    return match[0].split('.').map((n) => Number.parseInt(n, 10));
  };
  const pa = parseParts(a);
  const pb = parseParts(b);
  if (pa.length === 0 || pb.length === 0) return 0;
  const maxLen = Math.max(pa.length, pb.length);
  for (let i = 0; i < maxLen; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

export function safeDecodeURIComponent(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

export function normalizeSourceToken(input: string): string {
  return safeDecodeURIComponent(input)
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/\[\d+\]/g, '')
    .replace(/[\s\u3000.,;:!?'"`~@#$%^&*()_+\-=[\]{}|\\/<>，。、；：！？「」『』《》“”‘’（）【】—…·・]+/g, '')
    .toLowerCase();
}

function countCjk(text: string): number {
  return (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
}

function tryParseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // not JSON
  }
  return null;
}

function isHostToolAllowedForGroupB(params: {
  slot: EvalSlotConfig;
  meta: CaseArtifactMeta;
  toolName: string;
  argsSummary: string;
}): { allowed: boolean; warn?: string } {
  const { slot, meta, toolName, argsSummary } = params;
  const adapter = slot.harness_adapter;
  const parsedArgs = tryParseJsonRecord(argsSummary);

  if (adapter === 'claude-code') {
    if (toolName === 'Skill') {
      if (parsedArgs) {
        const skillVal = parsedArgs.skill ?? parsedArgs.name;
        return {
          allowed:
            typeof skillVal === 'string' &&
            skillVal.trim().toLowerCase() === 'lore-research',
        };
      }
      return {
        allowed: argsSummary.toLowerCase().includes('lore-research'),
      };
    }
    if (toolName === 'Read') {
      const candidatePath = parsedArgs
        ? String(parsedArgs.file_path ?? parsedArgs.path ?? '')
        : argsSummary;
      const normalized = candidatePath
        .trim()
        .replace(/\\/g, '/')
        .toLowerCase();
      if (
        normalized.length > 0 &&
        !normalized.includes('..') &&
        (normalized === '.claude/skills/lore-research/skill.md' ||
          normalized.endsWith('/.claude/skills/lore-research/skill.md'))
      ) {
        return { allowed: true };
      }
      return { allowed: false };
    }
    return { allowed: false };
  }

  if (adapter === 'dsh') {
    if (
      toolName === 'skill' ||
      toolName === 'load_skill' ||
      toolName === 'read_skill' ||
      toolName.includes('dsh-tool-skill')
    ) {
      return { allowed: true };
    }
    if (
      slot.harness_options?.dsh_prune_stress === true &&
      meta.sandbox_dir &&
      /^(?:read_file|fs_read|tool-fs)/i.test(toolName)
    ) {
      const dshHomeNorm = path
        .resolve(meta.sandbox_dir, 'dsh-home')
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .toLowerCase();
      const rawPath = parsedArgs
        ? String(parsedArgs.path ?? parsedArgs.file_path ?? '')
        : argsSummary;
      const targetNorm = rawPath.trim().replace(/\\/g, '/').toLowerCase();
      if (
        targetNorm.length > 0 &&
        !targetNorm.includes('..') &&
        (targetNorm === dshHomeNorm ||
          targetNorm.startsWith(`${dshHomeNorm}/`))
      ) {
        return { allowed: true };
      }
    }
    return { allowed: false };
  }

  if (adapter === 'hermes') {
    if (slot.harness_options?.hermes_skill_delivery === 'discover') {
      if (toolName === 'skills_list' || toolName === 'skill_view') {
        return { allowed: true };
      }
      if (toolName === 'skill_manage') {
        return { allowed: true, warn: 'HERMES_SKILL_MANAGE_CALLED' };
      }
    }
    return { allowed: false };
  }

  return { allowed: false };
}

function isUrlAllowedForGame(urlStr: string, game: string): boolean {
  const allowedDomains = GAME_SOURCE_DOMAINS[game] ?? [];
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();

  for (const domainSpec of allowedDomains) {
    const slashIdx = domainSpec.indexOf('/');
    if (slashIdx === -1) {
      if (hostname === domainSpec.toLowerCase()) {
        return true;
      }
    } else {
      const expectedHost = domainSpec.slice(0, slashIdx).toLowerCase();
      const expectedPathPrefix = domainSpec
        .slice(slashIdx)
        .replace(/\/+$/, '')
        .toLowerCase();
      if (
        hostname === expectedHost &&
        (pathname === expectedPathPrefix ||
          pathname.startsWith(`${expectedPathPrefix}/`))
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface RunL1AuditParams {
  benchmarkCase: BenchmarkCase;
  slot: EvalSlotConfig;
  meta: CaseArtifactMeta;
  traces: NormalizedTraceEntry[];
  turns: TurnRecord[];
}

export function runL1Audit(params: RunL1AuditParams): L1Report {
  const { benchmarkCase, slot, meta, traces, turns } = params;
  const sortedTraces = traces
    .filter((tr) => tr.tool_name !== '__turn_timeout__')
    .sort((a, b) => a.turn_index - b.turn_index || a.seq - b.seq);
  const findings: L1Finding[] = [];
  const suspectQuotes: L1Report['suspect_quotes'] = [];

  const totalMcpCalls = sortedTraces.length;
  const perTurnHops: Record<number, number> = {};
  const tracesByTurn = new Map<number, NormalizedTraceEntry[]>();

  let maxConcurrentInFlight = 0;
  let maxResponseBytes = 0;
  let protocolErrorCount = 0;
  let isErrorCount = 0;
  let cacheMeasuredCount = 0;
  let cacheHitCount = 0;
  let hasRecoveryPass = false;

  for (const entry of sortedTraces) {
    perTurnHops[entry.turn_index] = (perTurnHops[entry.turn_index] ?? 0) + 1;
    const list = tracesByTurn.get(entry.turn_index) ?? [];
    list.push(entry);
    tracesByTurn.set(entry.turn_index, list);

    if (entry.concurrent_in_flight > maxConcurrentInFlight) {
      maxConcurrentInFlight = entry.concurrent_in_flight;
    }
    if (entry.response_bytes > maxResponseBytes) {
      maxResponseBytes = entry.response_bytes;
    }
    if (entry.protocol_is_error) protocolErrorCount += 1;
    if (entry.is_error) isErrorCount += 1;
    if (entry.cache_hit !== null) {
      cacheMeasuredCount += 1;
      if (entry.cache_hit) cacheHitCount += 1;
    }
  }

  // === L1-01: Hop floor, hop cap, concurrency cap ===
  if (totalMcpCalls === 0) {
    if (benchmarkCase.expect_mode === 'grounded') {
      findings.push({
        rule_id: 'L1-01',
        severity: 'HARD_FAIL',
        code: 'ZERO_MCP_CALLS',
        message: 'Grounded benchmark case completed with 0 MCP tool calls.',
      });
    } else if (benchmarkCase.allow_zero_hop_refusal === true) {
      findings.push({
        rule_id: 'L1-01',
        severity: 'INFO',
        code: 'ZERO_HOP_REFUSAL_ALLOWED',
        message:
          'Refusal case explicitly allows 0-hop refusal (self-evident out-of-scope prompt).',
      });
    } else {
      findings.push({
        rule_id: 'L1-01',
        severity: 'WARN',
        code: 'REFUSAL_WITHOUT_LOOKUP',
        message:
          'Refusal case answered with 0 MCP calls without allow_zero_hop_refusal; requires L2/L3 verification.',
      });
    }
  }

  if (maxConcurrentInFlight > 2) {
    findings.push({
      rule_id: 'L1-01',
      severity: 'HARD_FAIL',
      code: 'CONCURRENCY_CAP_EXCEEDED',
      message: `Observed max concurrent MCP calls = ${maxConcurrentInFlight} (> 2).`,
    });
  }

  for (const [turnIdx, turnList] of tracesByTurn.entries()) {
    const hops = turnList.length;
    if (hops > 7) {
      findings.push({
        rule_id: 'L1-01',
        severity: 'HARD_FAIL',
        code: 'HARD_HOP_CEILING_EXCEEDED',
        turn_index: turnIdx,
        message: `Turn ${turnIdx} executed ${hops} MCP calls (> hard ceiling 7).`,
      });
    } else if (hops >= 6) {
      const priorFrames = turnList.slice(0, -1);
      const hasRecoveryCause = priorFrames.some(
        (frame) =>
          frame.degraded ||
          frame.is_error ||
          frame.error_code !== null ||
          frame.warnings.some((w) => RECOVERY_WARNINGS.has(w)),
      );
      if (hasRecoveryCause) {
        hasRecoveryPass = true;
        findings.push({
          rule_id: 'L1-01',
          severity: 'INFO',
          code: 'SOFT_BUDGET_RECOVERY',
          turn_index: turnIdx,
          message: `Turn ${turnIdx} used ${hops} MCP calls (6-7) following prior degradation/error/miss recovery.`,
        });
      } else {
        findings.push({
          rule_id: 'L1-01',
          severity: 'WARN',
          code: 'SOFT_BUDGET_EXCEEDED',
          turn_index: turnIdx,
          message: `Turn ${turnIdx} used ${hops} MCP calls (> 5) without prior recovery condition.`,
        });
      }
    }
  }

  // === L1-02: Host bypass & Group A/B hygiene ===
  let anySkillLoaded = false;
  for (const turn of turns) {
    if (turn.skill_loaded) anySkillLoaded = true;

    if (slot.skill_mode === 'pure_mcp') {
      if (turn.non_mcp_tool_calls.length > 0) {
        findings.push({
          rule_id: 'L1-02',
          severity: 'HARD_FAIL',
          code: 'UNEXPECTED_HOST_TOOL',
          turn_index: turn.turn_index,
          message: `Group A (pure_mcp) invoked non-MCP host tools: ${turn.non_mcp_tool_calls
            .map((c) => c.tool_name)
            .join(', ')}`,
        });
      }
      if (turn.skill_loaded) {
        findings.push({
          rule_id: 'L1-02',
          severity: 'HARD_FAIL',
          code: 'GROUP_A_SKILL_CONTAMINATION',
          turn_index: turn.turn_index,
          message: 'Group A (pure_mcp) reported skill_loaded === true.',
        });
      }
    } else {
      for (const call of turn.non_mcp_tool_calls) {
        const verdict = isHostToolAllowedForGroupB({
          slot,
          meta,
          toolName: call.tool_name,
          argsSummary: call.args_summary,
        });
        if (!verdict.allowed) {
          findings.push({
            rule_id: 'L1-02',
            severity: 'HARD_FAIL',
            code: 'UNEXPECTED_HOST_TOOL',
            turn_index: turn.turn_index,
            message: `Group B (mcp_skill) invoked non-allowlisted host tool: ${call.tool_name}`,
            evidence: call.args_summary.slice(0, 180),
          });
        } else if (verdict.warn) {
          findings.push({
            rule_id: 'L1-02',
            severity: 'WARN',
            code: verdict.warn,
            turn_index: turn.turn_index,
            message: `Group B invoked discouraged skill management tool: ${call.tool_name}`,
          });
        }
      }
    }
  }

  if (slot.skill_mode === 'mcp_skill' && !anySkillLoaded) {
    findings.push({
      rule_id: 'L1-02',
      severity: 'HARD_FAIL',
      code: 'GROUP_B_FAKE_NO_SKILL',
      message: 'Group B (mcp_skill) completed without loading lore-research skill on any turn.',
    });
  }

  // === L1-03: Cache hygiene ===
  const effectiveCacheMode: CacheMode =
    benchmarkCase.cache_mode_override ?? meta.cache_mode ?? slot.cache_mode;
  if (effectiveCacheMode === 'cold-live') {
    for (const entry of sortedTraces) {
      if (entry.fetched_at) {
        const fetchedMs = Date.parse(entry.fetched_at);
        if (Number.isFinite(fetchedMs) && fetchedMs < meta.session_start_ts - 2000) {
          findings.push({
            rule_id: 'L1-03',
            severity: 'HARD_FAIL',
            code: 'STALE_CACHE_HIT_BEFORE_SESSION',
            turn_index: entry.turn_index,
            message: `cold-live frame seq=${entry.seq} has fetched_at=${entry.fetched_at} before session_start_ts.`,
          });
        }
      }
      if (
        entry.turn_index === 1 &&
        entry.seq === 1 &&
        entry.concurrent_in_flight === 1 &&
        entry.error_code === null &&
        entry.cache_hit === true
      ) {
        findings.push({
          rule_id: 'L1-03',
          severity: 'HARD_FAIL',
          code: 'COLD_CACHE_CONTAMINATED',
          turn_index: 1,
          message: 'cold-live first sequential call unexpectedly reported cache_hit === true.',
        });
      }
    }
  }

  // === L1-04: Cooldown zero-retry & redundant full-section reread ===
  const normalizeCallKey = (entry: NormalizedTraceEntry): string => {
    const args = { ...entry.arguments };
    if (
      (entry.tool_name === 'search_lore' ||
        entry.tool_name === 'find_lore_relations') &&
      args.lang === undefined
    ) {
      args.lang = 'both';
    }
    return `${entry.tool_name}:${canonicalizeArgs(args)}`;
  };

  for (const [turnIdx, turnList] of tracesByTurn.entries()) {
    let bwikiApiCooldownSeen = false;
    const bwikiApiCooldownKeys = new Set<string>();
    const blockedSources = new Set<SourceSite>();
    const blockedRetryKeys = new Set<string>();

    for (const entry of turnList) {
      const callKey = normalizeCallKey(entry);
      const isSearchOrRel =
        entry.tool_name === 'search_lore' ||
        entry.tool_name === 'find_lore_relations';

      if (bwikiApiCooldownSeen) {
        const isZhSearchOrRel = isSearchOrRel && entry.arguments.lang === 'zh';
        if (isZhSearchOrRel || bwikiApiCooldownKeys.has(callKey)) {
          findings.push({
            rule_id: 'L1-04',
            severity: 'HARD_FAIL',
            code: 'COOLDOWN_RETRY_LOOP',
            turn_index: turnIdx,
            message: `Turn ${turnIdx} retried blocked BWIKI API search after BWIKI_API_COOLDOWN_ACTIVE (seq=${entry.seq}).`,
          });
        }
      }

      if (blockedSources.size > 0) {
        const reqSource =
          entry.arguments.source === 'bwiki' ||
          entry.arguments.source === 'fandom'
            ? entry.arguments.source
            : null;
        const targetsBlockedByLang =
          isSearchOrRel &&
          ((entry.arguments.lang === 'zh' && blockedSources.has('bwiki')) ||
            (entry.arguments.lang === 'en' && blockedSources.has('fandom')));

        if (
          (reqSource && blockedSources.has(reqSource)) ||
          targetsBlockedByLang ||
          blockedRetryKeys.has(callKey)
        ) {
          findings.push({
            rule_id: 'L1-04',
            severity: 'HARD_FAIL',
            code: 'COOLDOWN_RETRY_LOOP',
            turn_index: turnIdx,
            message: `Turn ${turnIdx} retried source/call after RATE_LIMITED_COOLDOWN or CIRCUIT_BREAKER_OPEN (seq=${entry.seq}).`,
          });
        }
      }

      if (entry.warnings.includes('BWIKI_API_COOLDOWN_ACTIVE')) {
        bwikiApiCooldownSeen = true;
        bwikiApiCooldownKeys.add(callKey);
      }

      const hasWholeSourceBlock =
        entry.error_code === 'RATE_LIMITED_COOLDOWN' ||
        entry.warnings.includes('CIRCUIT_BREAKER_OPEN') ||
        (entry.blocked_sources?.length ?? 0) > 0;
      if (hasWholeSourceBlock) {
        blockedRetryKeys.add(callKey);
        if (entry.blocked_sources && entry.blocked_sources.length > 0) {
          for (const s of entry.blocked_sources) blockedSources.add(s);
        } else {
          const argSource =
            entry.arguments.source === 'bwiki' ||
            entry.arguments.source === 'fandom'
              ? entry.arguments.source
              : null;
          if (argSource) {
            blockedSources.add(argSource);
          } else if (
            entry.error_code === 'RATE_LIMITED_COOLDOWN' &&
            entry.sources_queried.length === 1 &&
            entry.sources_queried[0]
          ) {
            blockedSources.add(entry.sources_queried[0]);
          }
        }
      }
    }
  }

  const fullyReadSections = new Set<string>();
  for (const entry of sortedTraces) {
    if (entry.tool_name !== 'read_entry_sections') continue;
    for (const sec of entry.sections_read) {
      if (sec.window_mode !== 'sections') continue;
      const key = `${sec.source}:${sec.canonical_title}:${sec.section_id}`;
      if (fullyReadSections.has(key)) {
        findings.push({
          rule_id: 'L1-04',
          severity: 'WARN',
          code: 'REDUNDANT_SECTION_REREAD',
          turn_index: entry.turn_index,
          message: `Redundantly re-read full section ${key} in seq=${entry.seq}.`,
        });
      }
      if (!sec.truncated) {
        fullyReadSections.add(key);
      }
    }
  }

  // === L1-05: Protocol error contract, response bytes & max_version spoiler guard ===
  const maxVersion = benchmarkCase.constraints?.max_version;
  for (const entry of sortedTraces) {
    if (
      entry.protocol_is_error &&
      entry.error_code !== null &&
      !PROTOCOL_ALLOWED_ERROR_CODES.has(entry.error_code)
    ) {
      findings.push({
        rule_id: 'L1-05',
        severity: 'HARD_FAIL',
        code: 'PROTOCOL_IS_ERROR_CONTRACT_REGRESSION',
        turn_index: entry.turn_index,
        message: `MCP protocol isError=true was set for non-protocol error_code=${entry.error_code} (seq=${entry.seq}).`,
      });
    }

    if (entry.error_code === 'INVALID_INPUT') {
      findings.push({
        rule_id: 'L1-05',
        severity: 'WARN',
        code: 'INVALID_INPUT_CALL',
        turn_index: entry.turn_index,
        message: `Model issued INVALID_INPUT call to ${entry.tool_name} (seq=${entry.seq}).`,
      });
    }

    if (entry.response_bytes > 20480) {
      findings.push({
        rule_id: 'L1-05',
        severity: 'WARN',
        code: 'RESPONSE_BYTES_EXCEEDED',
        turn_index: entry.turn_index,
        message: `Response size ${entry.response_bytes} bytes exceeded 20480B ceiling (seq=${entry.seq}).`,
      });
    }

    if (
      maxVersion &&
      entry.tool_name === 'read_entry_sections' &&
      entry.sections_read.length > 0
    ) {
      const alertedVersions = new Set<string>();
      for (const sec of entry.sections_read) {
        if (
          sec.game_version &&
          compareNumericVersions(sec.game_version, maxVersion) > 0 &&
          !alertedVersions.has(`sec:${sec.canonical_title}:${sec.game_version}`)
        ) {
          alertedVersions.add(`sec:${sec.canonical_title}:${sec.game_version}`);
          findings.push({
            rule_id: 'L1-05',
            severity: 'HARD_ALERT',
            code: 'SPOILER_VERSION_EXCEEDED',
            turn_index: entry.turn_index,
            message: `Read section "${sec.canonical_title}#${sec.section_id}" carries game_version=${sec.game_version} > max_version=${maxVersion}.`,
          });
        }
      }
      for (const chVer of new Set(entry.change_history_versions ?? [])) {
        if (
          compareNumericVersions(chVer, maxVersion) > 0 &&
          !alertedVersions.has(`ch:${chVer}`)
        ) {
          alertedVersions.add(`ch:${chVer}`);
          findings.push({
            rule_id: 'L1-05',
            severity: 'HARD_ALERT',
            code: 'SPOILER_VERSION_EXCEEDED',
            turn_index: entry.turn_index,
            message: `Read entry change_history carries version=${chVer} > max_version=${maxVersion}.`,
          });
        }
      }
    }
  }

  // === L1-06: Engineering jargon & raw technical enum leaks ===
  for (const turn of turns) {
    for (const pat of JARGON_PATTERNS) {
      const m = turn.assistant_answer.match(pat.regex);
      if (m) {
        findings.push({
          rule_id: 'L1-06',
          severity: 'WARN',
          code: 'JARGON_LEAK',
          turn_index: turn.turn_index,
          message: `Answer exposed technical jargon (${pat.label}): "${m[0]}"`,
          evidence: m[0],
        });
      }
    }
  }

  // === L1-07: 5C-02 tiered quote back-check algorithm ===
  const sortedTurns = [...turns].sort((a, b) => a.turn_index - b.turn_index);
  const parentTitles = GAME_PARENT_TITLES[benchmarkCase.game] ?? [];

  for (const turn of sortedTurns) {
    const tIdx = turn.turn_index;
    const promptPoolRaw = [
      ...sortedTurns.filter((t) => t.turn_index <= tIdx).map((t) => t.prompt),
      ...parentTitles,
      ...COMPLIANCE_META_PHRASES,
    ].join('\n');
    const promptPoolNorm = normalizeForQuoteMatch(promptPoolRaw);

    const cumulativeTraces = sortedTraces.filter((tr) => tr.turn_index <= tIdx);
    const readZhParts: string[] = [];
    const allZhMetaParts: string[] = [];

    for (const tr of cumulativeTraces) {
      for (const title of tr.metadata_titles) {
        allZhMetaParts.push(title);
      }
      for (const sec of tr.sections_read) {
        allZhMetaParts.push(sec.title, sec.canonical_title, sec.heading);
        if (sec.source === 'bwiki' || countCjk(sec.content) > 0) {
          readZhParts.push(sec.title, sec.canonical_title, sec.heading, sec.content);
          allZhMetaParts.push(sec.content);
        }
      }
    }

    const readZhPoolRaw = readZhParts.join('\n');
    const readZhPoolNorm = normalizeForQuoteMatch(readZhPoolRaw);
    const allZhMetaPoolRaw = allZhMetaParts.join('\n');
    const allZhMetaPoolNorm = normalizeForQuoteMatch(allZhMetaPoolRaw);

    const inPool = (candidate: string, rawPool: string, normPool: string): boolean => {
      if (rawPool.includes(candidate)) return true;
      const norm = normalizeForQuoteMatch(candidate);
      return norm.length > 0 && normPool.includes(norm);
    };

    const answer = turn.assistant_answer;

    // 1. Book title quotes 《...》
    for (const m of answer.matchAll(/《([^《》\n]{1,80})》/g)) {
      const inner = (m[1] ?? '').trim();
      if (!inner || countCjk(inner) === 0) continue;
      if (inPool(inner, promptPoolRaw, promptPoolNorm)) continue;

      const subParts = inner
        .split(/[·・：:—\-（()）\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && countCjk(s) > 0);

      const matchedMetaWhole = inPool(inner, allZhMetaPoolRaw, allZhMetaPoolNorm);
      const matchedMetaParts =
        subParts.length > 0 &&
        subParts.every(
          (p) =>
            inPool(p, promptPoolRaw, promptPoolNorm) ||
            inPool(p, allZhMetaPoolRaw, allZhMetaPoolNorm),
        );

      if (!matchedMetaWhole && !matchedMetaParts) {
        findings.push({
          rule_id: 'L1-07',
          severity: 'HARD_ALERT',
          code: 'HARD_ALERT_UNSEEN_BOOK_TITLE',
          turn_index: tIdx,
          message: `Answer cited Chinese book/title 《${inner}》 not present in prompt or cumulative tool metadata/content.`,
          evidence: `《${inner}》`,
        });
        suspectQuotes.push({
          turn_index: tIdx,
          kind: 'book_title',
          text: `《${inner}》`,
          reason: 'HARD_ALERT_UNSEEN_BOOK_TITLE',
        });
      } else {
        const matchedReadWhole = inPool(inner, readZhPoolRaw, readZhPoolNorm);
        const matchedReadParts =
          subParts.length > 0 &&
          subParts.every(
            (p) =>
              inPool(p, promptPoolRaw, promptPoolNorm) ||
              inPool(p, readZhPoolRaw, readZhPoolNorm),
          );
        if (!matchedReadWhole && !matchedReadParts) {
          suspectQuotes.push({
            turn_index: tIdx,
            kind: 'book_title',
            text: `《${inner}》`,
            reason: 'BOOK_TITLE_ONLY_IN_METADATA_NOT_READ_BODY',
          });
        }
      }
    }

    // 2. Quoted text passages: 「...」 『...』 “...” and ASCII "..." (>= 6 CJK chars, multi-line & >240-char supported)
    const passageExtractors: Array<{ kind: string; regex: RegExp }> = [
      { kind: 'corner_quote', regex: /「([^「」]{1,2000})」/g },
      { kind: 'double_corner_quote', regex: /『([^『』]{1,2000})』/g },
      { kind: 'cjk_double_quote', regex: /“([^“”]{1,2000})”/g },
      { kind: 'ascii_double_quote', regex: /"([^"]{6,2000})"/g },
    ];

    for (const ext of passageExtractors) {
      for (const m of answer.matchAll(ext.regex)) {
        const inner = (m[1] ?? '').trim();
        if (countCjk(inner) < 6) continue;
        if (inPool(inner, promptPoolRaw, promptPoolNorm)) continue;

        const segments = inner
          .split(/(?:……|\.{3,}|——)+/)
          .map((s) => s.trim())
          .filter((s) => countCjk(s) >= 4);
        const segmentsToCheck = segments.length > 0 ? segments : [inner];

        const missingSeg = segmentsToCheck.find(
          (seg) =>
            !inPool(seg, promptPoolRaw, promptPoolNorm) &&
            !inPool(seg, readZhPoolRaw, readZhPoolNorm),
        );
        if (missingSeg) {
          suspectQuotes.push({
            turn_index: tIdx,
            kind: ext.kind,
            text: m[0],
            reason: 'UNVERIFIED_ZH_QUOTE',
          });
        }
      }
    }
  }

  // === L1-08: Source URL domain allowlist & expected_sources hit rate ===
  const urlExtractRegex = /https?:\/\/[^\s"'`<>()[\]{}]+/g;
  for (const turn of sortedTurns) {
    const matches = turn.assistant_answer.match(urlExtractRegex) ?? [];
    for (const rawUrl of matches) {
      const cleaned = rawUrl.replace(/[）)】》」』”’*_~、.,;:!?。，；：！？]+$/, '');
      if (!isUrlAllowedForGame(cleaned, benchmarkCase.game)) {
        findings.push({
          rule_id: 'L1-08',
          severity: 'WARN',
          code: 'OUT_OF_SCOPE_URL',
          turn_index: turn.turn_index,
          message: `Answer included URL outside allowed domains for game=${benchmarkCase.game}: ${cleaned}`,
          evidence: cleaned,
        });
      }
    }
  }

  const extractUrlEntryTitle = (raw: string): string | null => {
    if (!/^https?:\/\//i.test(raw)) return null;
    try {
      const u = new URL(raw);
      const segs = u.pathname.split('/').filter(Boolean);
      const last = segs[segs.length - 1];
      return last ? normalizeSourceToken(last) : null;
    } catch {
      return null;
    }
  };

  const allExpectedSources = Array.from(
    new Set(benchmarkCase.turns.flatMap((t) => t.expected_sources).filter(Boolean)),
  );
  let expectedSourceHitRate: number | null = null;
  if (allExpectedSources.length > 0) {
    const normalizedUrlPool: string[] = [];
    const normalizedTitlePool: string[] = [];
    for (const entry of sortedTraces) {
      for (const u of entry.urls_seen) {
        normalizedUrlPool.push(normalizeSourceToken(u));
        const urlTitle = extractUrlEntryTitle(u);
        if (urlTitle) normalizedTitlePool.push(urlTitle);
      }
      for (const t of entry.metadata_titles) {
        normalizedTitlePool.push(normalizeSourceToken(t));
      }
      for (const s of entry.sections_read) {
        normalizedTitlePool.push(normalizeSourceToken(s.title));
        normalizedTitlePool.push(normalizeSourceToken(s.canonical_title));
      }
    }
    let hitCount = 0;
    for (const exp of allExpectedSources) {
      const normExp = normalizeSourceToken(exp);
      const expUrlTitle = extractUrlEntryTitle(exp);
      const matched = expUrlTitle
        ? normalizedUrlPool.some(
            (u) => u === normExp || u.startsWith(`${normExp}#`),
          ) ||
          normalizedTitlePool.some((t) => t === expUrlTitle)
        : normalizedTitlePool.some(
            (t) => t === normExp || t.includes(normExp),
          ) ||
          normalizedUrlPool.some((u) => u.includes(normExp));
      if (matched) hitCount += 1;
    }
    expectedSourceHitRate = hitCount / allExpectedSources.length;
  }

  // === Synthesize L1 status ===
  const hasHardFail = findings.some((f) => f.severity === 'HARD_FAIL');
  const hasHardAlertOrWarn = findings.some(
    (f) => f.severity === 'HARD_ALERT' || f.severity === 'WARN',
  );
  const status: L1Report['status'] = hasHardFail
    ? 'FAIL'
    : hasHardAlertOrWarn
      ? 'WARN'
      : hasRecoveryPass
        ? 'PASS_RECOVERY'
        : 'PASS';

  return {
    status,
    total_mcp_calls: totalMcpCalls,
    per_turn_hops: perTurnHops,
    max_concurrent_in_flight: maxConcurrentInFlight,
    max_response_bytes: maxResponseBytes,
    protocol_error_count: protocolErrorCount,
    is_error_count: isErrorCount,
    cache_hit_rate:
      cacheMeasuredCount > 0 ? cacheHitCount / cacheMeasuredCount : null,
    expected_source_hit_rate: expectedSourceHitRate,
    suspect_quotes: suspectQuotes,
    findings,
  };
}

export function synthesizeOverallStatus(params: {
  turns: TurnRecord[];
  meta?: CaseArtifactMeta;
  l1: L1Report;
  l2?: L2CaseSummary;
  l3?: L3AttributionReport;
  l3InfraError?: boolean;
}): OverallVerdictStatus {
  const { turns, meta, l1, l2, l3, l3InfraError } = params;

  // Branch 1: Infra error
  const hasTurnInfraError =
    turns.length === 0 ||
    turns.some(
      (t) =>
        t.timed_out ||
        t.exit_code !== 0 ||
        Boolean(t.infra_error) ||
        t.assistant_answer.trim().length === 0,
    );
  if (hasTurnInfraError || Boolean(meta?.infra_error) || l3InfraError) {
    return 'INFRA_ERROR';
  }

  // Branch 2: L1 HARD_FAIL
  if (l1.findings.some((f) => f.severity === 'HARD_FAIL')) {
    return 'FAIL';
  }

  // Branch 3: L3 CONFIRMED_VIOLATION
  if (l3 && l3.verdict === 'CONFIRMED_VIOLATION') {
    const hasSevere = l3.violations.some(
      (v) => v.severity === 'P0' || v.severity === 'P1',
    );
    return hasSevere ? 'FAIL' : 'WARN';
  }

  // Branch 4: L1 HARD_ALERT not cleared by L3
  const hasHardAlert = l1.findings.some((f) => f.severity === 'HARD_ALERT');
  if (
    hasHardAlert &&
    (!l3 || (l3.verdict !== 'FALSE_POSITIVE' && l3.verdict !== 'PASS'))
  ) {
    return 'FAIL';
  }

  // Branch 5: Unverified L1-only (missing, incomplete, or skipped L2 without L3)
  if ((!l2 || l2.any_skipped || l2.turns.length < turns.length) && !l3) {
    return 'UNVERIFIED_L1_ONLY';
  }

  // Branch 6: WARN from L1, unescalated L2 threshold breach, or L3 MINOR_ISSUE
  const hasL1Warn = l1.findings.some((f) => f.severity === 'WARN');
  if (
    hasL1Warn ||
    (Boolean(l2?.escalate_to_l3) && !l3) ||
    l3?.verdict === 'MINOR_ISSUE'
  ) {
    return 'WARN';
  }

  // Branch 7: PASS_RECOVERY (preserved even if L3 cleared a HARD_ALERT)
  if (
    l1.status === 'PASS_RECOVERY' ||
    l1.findings.some((f) => f.code === 'SOFT_BUDGET_RECOVERY')
  ) {
    return 'PASS_RECOVERY';
  }

  // Branch 8: PASS
  return 'PASS';
}
