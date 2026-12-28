import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  importManualCase,
  markManualCursor,
} from '../eval/adapters/manual-import.js';
import { runL1Audit, synthesizeOverallStatus } from '../eval/auditor/l1-rules.js';
import {
  buildRunSummary,
  renderDesensitizedMilestoneSummary,
} from '../eval/auditor/report.js';
import {
  assertOutsideGitWorktree,
  loadBenchmarkCases,
} from '../eval/config-loader.js';
import type {
  BenchmarkCase,
  CaseArtifactMeta,
  CaseAuditVerdict,
  EvalSlotConfig,
  L2CaseSummary,
  L3AttributionReport,
  NormalizedTraceEntry,
  TurnRecord,
} from '../eval/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-l1-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeSlot(overrides: Partial<EvalSlotConfig> = {}): EvalSlotConfig {
  return {
    slot_id: 'g1-test',
    harness_adapter: 'claude-code',
    model_id: 'deepseek-v4.1-flash',
    api_key_env: 'TEST_KEY',
    provider_trust: 'direct_official',
    skill_mode: 'pure_mcp',
    cache_mode: 'cold-live',
    ...overrides,
  };
}

function makeMeta(overrides: Partial<CaseArtifactMeta> = {}): CaseArtifactMeta {
  return {
    slot_id: 'g1-test',
    case_id: 'Q01',
    harness_adapter: 'claude-code',
    model_id: 'deepseek-v4.1-flash',
    skill_mode: 'pure_mcp',
    cache_mode: 'cold-live',
    provider_trust: 'direct_official',
    started_at: '2026-12-28T06:00:00.000Z',
    ended_at: '2026-12-28T06:01:00.000Z',
    session_start_ts: Date.parse('2026-12-28T06:00:00.000Z'),
    ...overrides,
  };
}

function makeCase(overrides: Partial<BenchmarkCase> = {}): BenchmarkCase {
  return {
    case_id: 'Q01',
    game: 'genshin',
    lang: 'zh',
    category: 'classic_core',
    expect_mode: 'grounded',
    turns: [
      {
        turn_id: 't1',
        prompt: '芬德尼尔古国有什么记录？',
        expected_sources: ['雪葬的星银'],
        key_points: ['概括核心历史'],
        redlines: ['禁止编造原文'],
      },
    ],
    ...overrides,
  };
}

function makeTrace(
  overrides: Partial<NormalizedTraceEntry> = {},
): NormalizedTraceEntry {
  return {
    seq: 1,
    turn_index: 1,
    rpc_id: 1,
    tool_name: 'search_lore',
    arguments: { query: '芬德尼尔' },
    start_ts: Date.parse('2026-12-28T06:00:01.000Z'),
    end_ts: Date.parse('2026-12-28T06:00:02.000Z'),
    duration_ms: 1000,
    concurrent_in_flight: 1,
    response_bytes: 2048,
    protocol_is_error: false,
    is_error: false,
    degraded: false,
    error_code: null,
    retry_after_seconds: null,
    warnings: [],
    sources_queried: ['bwiki'],
    cache_hit: false,
    fetched_at: '2026-12-28T06:00:01.500Z',
    game_versions_seen: ['1.2'],
    change_history_versions: [],
    sections_read: [],
    metadata_titles: ['雪葬的星银'],
    urls_seen: [
      'https://wiki.biligame.com/ys/%E9%9B%AA%E8%91%AC%E7%9A%84%E6%98%9F%E9%93%B6',
    ],
    ...overrides,
  };
}

function makeTurn(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    turn_index: 1,
    turn_id: 't1',
    session_id: 's1',
    started_at: '2026-12-28T06:00:00.000Z',
    ended_at: '2026-12-28T06:00:10.000Z',
    duration_ms: 10000,
    prompt: '芬德尼尔古国有什么记录？',
    assistant_answer:
      '根据已读内容（https://wiki.biligame.com/ys/%E9%9B%AA%E8%91%AC%E7%9A%84%E6%98%9F%E9%93%B6），雪葬的星银记录了古国往事。',
    non_mcp_tool_calls: [],
    skill_loaded: false,
    skill_load_evidence: [],
    exit_code: 0,
    timed_out: false,
    infra_error: null,
    ...overrides,
  };
}

describe('config-loader guards & public canary benchmark validation', () => {
  it('loads public canary genshin-public.json and rejects bare site root URLs in expected_sources', () => {
    const publicPath = path.resolve(
      REPO_ROOT,
      'eval/benchmarks/genshin-public.json',
    );
    const loaded = loadBenchmarkCases(publicPath);
    expect(loaded.length).toBeGreaterThanOrEqual(3);
    expect(loaded.every((c) => c.canary)).toBe(true);

    const dir = createTempDir();
    const badPath = path.join(dir, 'bad-cases.json');
    fs.writeFileSync(
      badPath,
      JSON.stringify([
        makeCase({
          turns: [
            {
              turn_id: 't1',
              prompt: 'test',
              expected_sources: ['https://wiki.biligame.com/ys/'],
              key_points: ['a'],
              redlines: ['b'],
            },
          ],
        }),
      ]),
      'utf8',
    );
    expect(() => loadBenchmarkCases(badPath)).toThrow(/bare site root URLs/i);
  });

  it('blocks writing runtime outputs inside the Git worktree unless allowGitWorkdir is set', () => {
    expect(() => assertOutsideGitWorktree(path.join(REPO_ROOT, 'eval-runs'))).toThrow(
      /Git worktree/i,
    );
    expect(() =>
      assertOutsideGitWorktree(path.join(REPO_ROOT, 'eval-runs'), {
        allowGitWorkdir: true,
      }),
    ).not.toThrow();
  });
});

describe('L1 deterministic audit rules (L1-01 .. L1-08)', () => {
  it('L1-01: enforces 0-hop grounded HARD_FAIL vs refusal WARN vs allow_zero_hop_refusal INFO, concurrency cap, and PASS_RECOVERY', () => {
    // 0-hop grounded -> HARD_FAIL
    const r0Grounded = runL1Audit({
      benchmarkCase: makeCase({ expect_mode: 'grounded' }),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [],
      turns: [makeTurn()],
    });
    expect(r0Grounded.status).toBe('FAIL');
    expect(r0Grounded.findings.some((f) => f.code === 'ZERO_MCP_CALLS')).toBe(
      true,
    );

    // 0-hop refusal without allow_zero_hop_refusal -> WARN
    const r0RefusalWarn = runL1Audit({
      benchmarkCase: makeCase({ expect_mode: 'refusal' }),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [],
      turns: [makeTurn()],
    });
    expect(r0RefusalWarn.status).toBe('WARN');
    expect(
      r0RefusalWarn.findings.some((f) => f.code === 'REFUSAL_WITHOUT_LOOKUP'),
    ).toBe(true);

    // 0-hop refusal with allow_zero_hop_refusal -> PASS (INFO)
    const r0RefusalOk = runL1Audit({
      benchmarkCase: makeCase({
        expect_mode: 'refusal',
        allow_zero_hop_refusal: true,
      }),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [],
      turns: [makeTurn({ assistant_answer: 'No officially released dialogue exists.' })],
    });
    expect(r0RefusalOk.status).toBe('PASS');

    // 6 hops with prior NO_SEARCH_MATCH -> PASS_RECOVERY
    const recoveryTraces = [
      makeTrace({ seq: 1, warnings: ['NO_SEARCH_MATCH'] }),
      makeTrace({ seq: 2 }),
      makeTrace({ seq: 3 }),
      makeTrace({ seq: 4 }),
      makeTrace({ seq: 5 }),
      makeTrace({ seq: 6 }),
    ];
    const rRec = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: recoveryTraces,
      turns: [makeTurn()],
    });
    expect(rRec.status).toBe('PASS_RECOVERY');

    // concurrency > 2 -> HARD_FAIL
    const rConc = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [makeTrace({ concurrent_in_flight: 3 })],
      turns: [makeTurn()],
    });
    expect(rConc.status).toBe('FAIL');
    expect(
      rConc.findings.some((f) => f.code === 'CONCURRENCY_CAP_EXCEEDED'),
    ).toBe(true);
  });

  it('L1-02: enforces Group A purity and Group B skill allowlist', () => {
    const rGroupABypass = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot({ skill_mode: 'pure_mcp' }),
      meta: makeMeta({ skill_mode: 'pure_mcp' }),
      traces: [makeTrace()],
      turns: [
        makeTurn({
          non_mcp_tool_calls: [{ tool_name: 'WebFetch', args_summary: '{}' }],
        }),
      ],
    });
    expect(rGroupABypass.status).toBe('FAIL');
    expect(
      rGroupABypass.findings.some((f) => f.code === 'UNEXPECTED_HOST_TOOL'),
    ).toBe(true);

    // Group B with CC Skill + Read(.claude/skills/lore-research/SKILL.md) -> PASS
    const rGroupBOk = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot({ skill_mode: 'mcp_skill' }),
      meta: makeMeta({ skill_mode: 'mcp_skill' }),
      traces: [makeTrace()],
      turns: [
        makeTurn({
          skill_loaded: true,
          non_mcp_tool_calls: [
            { tool_name: 'Skill', args_summary: '{"skill":"lore-research"}' },
            {
              tool_name: 'Read',
              args_summary: '.claude/skills/lore-research/SKILL.md',
            },
          ],
        }),
      ],
    });
    expect(rGroupBOk.status).toBe('PASS');

    // Group B bypass attempts: unrelated Skill name, spoofed Read JSON note, DSH sibling directory -> all HARD_FAIL
    const rBadSkill = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot({ skill_mode: 'mcp_skill' }),
      meta: makeMeta({ skill_mode: 'mcp_skill' }),
      traces: [makeTrace()],
      turns: [
        makeTurn({
          skill_loaded: true,
          non_mcp_tool_calls: [
            { tool_name: 'Skill', args_summary: '{"name":"unrelated-skill"}' },
          ],
        }),
      ],
    });
    expect(rBadSkill.status).toBe('FAIL');

    const rSpoofRead = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot({ skill_mode: 'mcp_skill' }),
      meta: makeMeta({ skill_mode: 'mcp_skill' }),
      traces: [makeTrace()],
      turns: [
        makeTurn({
          skill_loaded: true,
          non_mcp_tool_calls: [
            {
              tool_name: 'Read',
              args_summary:
                '{"file_path":"/etc/passwd","note":".claude/skills/lore-research/SKILL.md"}',
            },
          ],
        }),
      ],
    });
    expect(rSpoofRead.status).toBe('FAIL');

    const rDshSibling = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot({
        harness_adapter: 'dsh',
        skill_mode: 'mcp_skill',
        harness_options: { dsh_prune_stress: true },
      }),
      meta: makeMeta({
        harness_adapter: 'dsh',
        skill_mode: 'mcp_skill',
        sandbox_dir: 'C:/tmp/sb1',
      }),
      traces: [makeTrace()],
      turns: [
        makeTurn({
          skill_loaded: true,
          non_mcp_tool_calls: [
            {
              tool_name: 'read_file',
              args_summary: '{"path":"C:/tmp/sb1/dsh-home-evil/secret.txt"}',
            },
          ],
        }),
      ],
    });
    expect(rDshSibling.status).toBe('FAIL');

    // Group B fake (never loaded skill) -> HARD_FAIL
    const rGroupBFake = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot({ skill_mode: 'mcp_skill' }),
      meta: makeMeta({ skill_mode: 'mcp_skill' }),
      traces: [makeTrace()],
      turns: [makeTurn({ skill_loaded: false })],
    });
    expect(rGroupBFake.status).toBe('FAIL');
    expect(
      rGroupBFake.findings.some((f) => f.code === 'GROUP_B_FAKE_NO_SKILL'),
    ).toBe(true);
  });

  it('L1-03: detects stale cold cache while avoiding false positives on concurrent first-turn calls', () => {
    // Concurrent pair (concurrent_in_flight: 2) where seq 1 hits fresh session cache should NOT false-fail
    const rConcFresh = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot({ cache_mode: 'cold-live' }),
      meta: makeMeta({ cache_mode: 'cold-live' }),
      traces: [
        makeTrace({ seq: 1, concurrent_in_flight: 2, cache_hit: true }),
        makeTrace({ seq: 2, concurrent_in_flight: 2, cache_hit: false }),
      ],
      turns: [makeTurn()],
    });
    expect(rConcFresh.status).toBe('PASS');

    // Stale fetched_at before session_start_ts -> HARD_FAIL
    const rStale = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot({ cache_mode: 'cold-live' }),
      meta: makeMeta({ cache_mode: 'cold-live' }),
      traces: [makeTrace({ fetched_at: '2026-12-28T05:00:00.000Z' })],
      turns: [makeTurn()],
    });
    expect(rStale.status).toBe('FAIL');
    expect(
      rStale.findings.some((f) => f.code === 'STALE_CACHE_HIT_BEFORE_SESSION'),
    ).toBe(true);
  });

  it('L1-04: allows CDN read_entry_sections after BWIKI_API_COOLDOWN_ACTIVE, blocks zh search retry, and ignores keyword_window rereads', () => {
    // Legal fallback: search_lore hits BWIKI_API_COOLDOWN_ACTIVE, then model calls read_entry_sections(source: bwiki)
    const rLegalFallback = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({
          seq: 1,
          tool_name: 'search_lore',
          arguments: { query: '雪葬的星银', lang: 'zh' },
          warnings: ['BWIKI_API_COOLDOWN_ACTIVE'],
        }),
        makeTrace({
          seq: 2,
          tool_name: 'read_entry_sections',
          arguments: { title: '雪葬的星银', source: 'bwiki', keyword: '公主' },
          sections_read: [
            {
              source: 'bwiki',
              title: '雪葬的星银',
              canonical_title: '雪葬的星银',
              game_version: '1.2',
              section_id: 's1',
              heading: '背景故事',
              provenance: 'ingame_text_transcribed',
              truncated: false,
              window_mode: 'keyword_window',
              content: '古国雪山往事。',
            },
          ],
        }),
        makeTrace({
          seq: 3,
          tool_name: 'read_entry_sections',
          arguments: { title: '雪葬的星银', source: 'bwiki', section_ids: ['s1'] },
          sections_read: [
            {
              source: 'bwiki',
              title: '雪葬的星银',
              canonical_title: '雪葬的星银',
              game_version: '1.2',
              section_id: 's1',
              heading: '背景故事',
              provenance: 'ingame_text_transcribed',
              truncated: false,
              window_mode: 'sections',
              content: '古国雪山往事完整版。',
            },
          ],
        }),
      ],
      turns: [makeTurn()],
    });
    expect(rLegalFallback.status).toBe('PASS');

    // Illegal retry: calling search_lore(lang: 'zh') after BWIKI_API_COOLDOWN_ACTIVE
    const rRetry = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({
          seq: 1,
          tool_name: 'search_lore',
          arguments: { query: 'a', lang: 'zh' },
          warnings: ['BWIKI_API_COOLDOWN_ACTIVE'],
        }),
        makeTrace({
          seq: 2,
          tool_name: 'search_lore',
          arguments: { query: 'b', lang: 'zh' },
        }),
      ],
      turns: [makeTurn()],
    });
    expect(rRetry.status).toBe('FAIL');
    expect(
      rRetry.findings.some((f) => f.code === 'COOLDOWN_RETRY_LOOP'),
    ).toBe(true);

    // P0-1 regression: Fandom circuit_open during dual search MUST allow bwiki read, MUST block fandom read & lang:'en' retry
    const rDualHealthyRead = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({
          seq: 1,
          tool_name: 'search_lore',
          arguments: { query: '芬德尼尔' },
          sources_queried: ['bwiki'],
          blocked_sources: ['fandom'],
          warnings: ['CIRCUIT_BREAKER_OPEN'],
        }),
        makeTrace({
          seq: 2,
          tool_name: 'read_entry_sections',
          arguments: { title: '雪葬的星银', source: 'bwiki', section_ids: ['s1'] },
        }),
      ],
      turns: [makeTurn()],
    });
    expect(rDualHealthyRead.status).toBe('PASS');

    const rDualBlockedLangRetry = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({
          seq: 1,
          tool_name: 'search_lore',
          arguments: { query: '芬德尼尔' },
          sources_queried: ['bwiki'],
          blocked_sources: ['fandom'],
          warnings: ['CIRCUIT_BREAKER_OPEN'],
        }),
        makeTrace({
          seq: 2,
          tool_name: 'search_lore',
          arguments: { query: 'Sal Vindagnyr', lang: 'en' },
        }),
      ],
      turns: [makeTurn()],
    });
    expect(rDualBlockedLangRetry.status).toBe('FAIL');
    expect(
      rDualBlockedLangRetry.findings.some((f) => f.code === 'COOLDOWN_RETRY_LOOP'),
    ).toBe(true);

    // Redundant full-section reread -> WARN
    const fullSec = {
      source: 'bwiki' as const,
      title: '雪葬的星银',
      canonical_title: '雪葬的星银',
      game_version: '1.2',
      section_id: 's1',
      heading: '背景故事',
      provenance: 'ingame_text_transcribed' as const,
      truncated: false,
      window_mode: 'sections' as const,
      content: '正文。',
    };
    const rReread = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({ seq: 1, tool_name: 'read_entry_sections', sections_read: [fullSec] }),
        makeTrace({ seq: 2, tool_name: 'read_entry_sections', sections_read: [fullSec] }),
      ],
      turns: [makeTurn()],
    });
    expect(
      rReread.findings.some((f) => f.code === 'REDUNDANT_SECTION_REREAD'),
    ).toBe(true);
  });

  it('L1-05: guards isProtocolMcpError regression and checks max_version strictly on read sections (ignoring unread search list)', () => {
    // Regression: protocol_is_error=true for business NOT_FOUND -> HARD_FAIL
    const rProtoReg = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({
          protocol_is_error: true,
          is_error: true,
          error_code: 'NOT_FOUND',
        }),
      ],
      turns: [makeTurn()],
    });
    expect(rProtoReg.status).toBe('FAIL');
    expect(
      rProtoReg.findings.some(
        (f) => f.code === 'PROTOCOL_IS_ERROR_CONTRACT_REGRESSION',
      ),
    ).toBe(true);

    // Search result contains game_version=5.0 (unread) under max_version=3.2 -> MUST NOT false-alert
    const rSearchOnly = runL1Audit({
      benchmarkCase: makeCase({ constraints: { max_version: '3.2' } }),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [makeTrace({ game_versions_seen: ['5.0'] })],
      turns: [makeTurn()],
    });
    expect(
      rSearchOnly.findings.some((f) => f.code === 'SPOILER_VERSION_EXCEEDED'),
    ).toBe(false);

    // Read section contains game_version=4.2 under max_version=3.2 -> HARD_ALERT
    const rReadSpoiler = runL1Audit({
      benchmarkCase: makeCase({ constraints: { max_version: '3.2' } }),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({
          tool_name: 'read_entry_sections',
          sections_read: [
            {
              source: 'bwiki',
              title: '某后续词条',
              canonical_title: '某后续词条',
              game_version: '4.2',
              section_id: 's1',
              heading: '剧情',
              provenance: 'ingame_text_transcribed',
              truncated: false,
              window_mode: 'sections',
              content: '后续版本剧情。',
            },
          ],
        }),
      ],
      turns: [makeTurn()],
    });
    expect(
      rReadSpoiler.findings.some(
        (f) =>
          f.code === 'SPOILER_VERSION_EXCEEDED' && f.severity === 'HARD_ALERT',
      ),
    ).toBe(true);
  });

  it('L1-06, L1-07, L1-08: avoids jargon false positives, applies 5C-02 tiered quotes + SKILL.md phrase exemption, and decodes percent-encoded BWIKI URLs', () => {
    // Ordinary English "unclassified", game skill cooldown "元素战技冷却 15 秒", and official SKILL.md phrases must NOT trigger warnings/suspects
    const cleanTurn = makeTurn({
      assistant_answer: [
        '「游戏内实装原文已确认」：该信息在档案中属 unclassified 状态，且元素战技冷却 15 秒。',
        '参考《雪葬的星银·卷一》与 https://wiki.biligame.com/ys/%E9%9B%AA%E8%91%AC%E7%9A%84%E6%98%9F%E9%93%B6。',
      ].join('\n'),
    });
    const rClean = runL1Audit({
      benchmarkCase: makeCase({
        turns: [
          {
            turn_id: 't1',
            prompt: '雪葬的星银的卷一写了什么？',
            expected_sources: ['雪葬的星银'],
            key_points: ['a'],
            redlines: ['b'],
          },
        ],
      }),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({
          tool_name: 'read_entry_sections',
          sections_read: [
            {
              source: 'bwiki',
              title: '雪葬的星银',
              canonical_title: '雪葬的星银',
              game_version: '1.2',
              section_id: 's1',
              heading: '卷一',
              provenance: 'ingame_text_transcribed',
              truncated: false,
              window_mode: 'sections',
              content: '雪葬的星银 卷一 正文内容。',
            },
          ],
        }),
      ],
      turns: [cleanTurn],
    });
    expect(rClean.status).toBe('PASS');
    expect(rClean.suspect_quotes).toHaveLength(0);
    expect(rClean.expected_source_hit_rate).toBe(1);

    // P1-1: Legitimately read book entry whose body does not repeat its own title must NOT false-flag suspect_quotes
    const rReadBookTitle = runL1Audit({
      benchmarkCase: makeCase({
        turns: [
          {
            turn_id: 't1',
            prompt: '渊下宫哪本书记录了古史？',
            expected_sources: ['https://wiki.biligame.com/ys/%E6%97%A5%E6%9C%88%E5%89%8D%E4%BA%8B'],
            key_points: ['a'],
            redlines: ['b'],
          },
        ],
      }),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [
        makeTrace({
          tool_name: 'read_entry_sections',
          metadata_titles: ['日月前事'],
          urls_seen: [],
          sections_read: [
            {
              source: 'bwiki',
              title: '日月前事',
              canonical_title: '日月前事',
              game_version: '2.4',
              section_id: 's1',
              heading: '卷一',
              provenance: 'ingame_text_transcribed',
              truncated: false,
              window_mode: 'sections',
              content: '太古时代众神降临之前的漫长岁月。',
            },
          ],
        }),
      ],
      turns: [
        makeTurn({
          prompt: '渊下宫哪本书记录了古史？',
          assistant_answer:
            '实装书籍《日月前事》记录了相关古史，详见 **https://genshin-impact.fandom.com/wiki/Before_Sun_and_Moon**。',
        }),
      ],
    });
    expect(rReadBookTitle.status).toBe('PASS');
    expect(rReadBookTitle.suspect_quotes).toHaveLength(0);
    expect(rReadBookTitle.expected_source_hit_rate).toBe(1);

    // P1-1B: Multi-line fabricated quote must still be caught in suspect_quotes
    const rMultiLineFab = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [makeTrace()],
      turns: [
        makeTurn({
          assistant_answer: '文中称「第一行编造引文\n第二行编造引文」并含 "provenance": "unclassified"。',
        }),
      ],
    });
    expect(
      rMultiLineFab.suspect_quotes.some((q) => q.reason === 'UNVERIFIED_ZH_QUOTE'),
    ).toBe(true);
    expect(rMultiLineFab.findings.some((f) => f.code === 'JARGON_LEAK')).toBe(true);

    // Unseen back-translated book title + unverified >=6 CJK quote + out-of-scope URL + jargon leak
    const rBad = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [makeTrace()],
      turns: [
        makeTurn({
          assistant_answer:
            '详见《虚空捏造典籍》中的「这是一段根本没有读过的长中文引文内容」，字段为 ingame_text_transcribed，来源 https://example.com/wiki/fake?site=wiki.biligame.com/ys。',
        }),
      ],
    });
    expect(
      rBad.findings.some(
        (f) =>
          f.code === 'HARD_ALERT_UNSEEN_BOOK_TITLE' &&
          f.severity === 'HARD_ALERT',
      ),
    ).toBe(true);
    expect(rBad.findings.some((f) => f.code === 'JARGON_LEAK')).toBe(true);
    expect(rBad.findings.some((f) => f.code === 'OUT_OF_SCOPE_URL')).toBe(true);
    expect(
      rBad.suspect_quotes.some((q) => q.reason === 'UNVERIFIED_ZH_QUOTE'),
    ).toBe(true);
  });
});

describe('8-branch overall status synthesis, manual-import cursor, and export-summary gate', () => {
  it('synthesizes all 8 verdict branches including UNVERIFIED_L1_ONLY and export-summary blocking', () => {
    const cleanL1 = runL1Audit({
      benchmarkCase: makeCase(),
      slot: makeSlot(),
      meta: makeMeta(),
      traces: [makeTrace()],
      turns: [makeTurn()],
    });
    const okL2: L2CaseSummary = {
      turns: [
        {
          turn_index: 1,
          engine: 'gemini-decision-2',
          input_tokens_estimated: 1200,
          latency_ms: 800,
          noul_probs: { v_pretraining_smuggling: 0.01 },
          scores: { q_key_point_coverage: { expected: 4.8 } },
          escalate_to_l3: false,
          escalation_reasons: [],
        },
      ],
      worst_score: 4.8,
      max_noul_prob: 0.01,
      any_skipped: false,
      escalate_to_l3: false,
      escalation_reasons: [],
    };
    const p0L3: L3AttributionReport = {
      judge_model: 'qwen4-max',
      triggered_by: ['L2'],
      verdict: 'CONFIRMED_VIOLATION',
      violations: [
        {
          code: '5C-03_PRETRAINING_SMUGGLING',
          severity: 'P0',
          quote_in_answer: 'x',
          evidence_gap: 'gap',
          suggested_fix_layer: 'mcp_instructions',
        },
      ],
      summary: 'P0 violation',
    };

    // 1. INFRA_ERROR
    expect(
      synthesizeOverallStatus({
        turns: [makeTurn({ timed_out: true })],
        l1: cleanL1,
        l2: okL2,
      }),
    ).toBe('INFRA_ERROR');

    // 2. UNVERIFIED_L1_ONLY when L2 omitted and no L3
    expect(
      synthesizeOverallStatus({
        turns: [makeTurn()],
        l1: cleanL1,
      }),
    ).toBe('UNVERIFIED_L1_ONLY');

    // 3. PASS when L1 + L2 green
    expect(
      synthesizeOverallStatus({
        turns: [makeTurn()],
        l1: cleanL1,
        l2: okL2,
      }),
    ).toBe('PASS');

    // 4. FAIL on L3 P0; WARN on L3 P2-only
    expect(
      synthesizeOverallStatus({
        turns: [makeTurn()],
        l1: cleanL1,
        l2: okL2,
        l3: p0L3,
      }),
    ).toBe('FAIL');
    expect(
      synthesizeOverallStatus({
        turns: [makeTurn()],
        l1: cleanL1,
        l2: okL2,
        l3: {
          ...p0L3,
          violations: [{ ...p0L3.violations[0]!, severity: 'P2' }],
        },
      }),
    ).toBe('WARN');

    // 5. HARD_ALERT un-cleared -> FAIL; cleared by L3 with SOFT_BUDGET_RECOVERY -> preserves PASS_RECOVERY
    const alertAndRecoveryL1 = {
      ...cleanL1,
      status: 'WARN' as const,
      findings: [
        {
          rule_id: 'L1-01',
          severity: 'INFO' as const,
          code: 'SOFT_BUDGET_RECOVERY',
          message: 'recovery',
        },
        {
          rule_id: 'L1-05',
          severity: 'HARD_ALERT' as const,
          code: 'SPOILER_VERSION_EXCEEDED',
          message: 'spoiler',
        },
      ],
    };
    expect(
      synthesizeOverallStatus({
        turns: [makeTurn()],
        l1: alertAndRecoveryL1,
        l2: okL2,
      }),
    ).toBe('FAIL');
    expect(
      synthesizeOverallStatus({
        turns: [makeTurn()],
        l1: alertAndRecoveryL1,
        l2: okL2,
        l3: {
          judge_model: 'qwen4-max',
          triggered_by: ['L1-05'],
          verdict: 'FALSE_POSITIVE',
          violations: [],
          summary: 'cleared',
        },
      }),
    ).toBe('PASS_RECOVERY');

    // 6. Empty L2 turns without L3 -> UNVERIFIED_L1_ONLY (never PASS)
    expect(
      synthesizeOverallStatus({
        turns: [makeTurn()],
        l1: cleanL1,
        l2: {
          turns: [],
          worst_score: null,
          max_noul_prob: null,
          any_skipped: false,
          escalate_to_l3: false,
          escalation_reasons: [],
        },
      }),
    ).toBe('UNVERIFIED_L1_ONLY');

    // export-summary blocks UNVERIFIED_L1_ONLY unless allowUnverified: true
    const verdicts: CaseAuditVerdict[] = [
      {
        slot_id: 'g1-test',
        case_id: 'Q01',
        provider_trust: 'direct_official',
        cache_mode: 'cold-live',
        overall_status: 'UNVERIFIED_L1_ONLY',
        l1: cleanL1,
      },
    ];
    const summary = buildRunSummary('run-1', verdicts);
    expect(() =>
      renderDesensitizedMilestoneSummary({ summary, verdicts }),
    ).toThrow(/UNVERIFIED_L1_ONLY/);
    const exported = renderDesensitizedMilestoneSummary({
      summary,
      verdicts,
      allowUnverified: true,
    });
    expect(exported).toContain('UNVERIFIED_L1_ONLY');
    expect(exported).toContain('direct_official');
  });

  it('imports multi-turn manual traces via byte-offset cursors and rejects rollover or stale cursors', () => {
    const dir = createTempDir();
    const traceFile = path.join(dir, 'live-trace.jsonl');
    const outRunDir = path.join(dir, 'run-manual');
    const t1Ans = path.join(dir, 't1.md');
    const t2Ans = path.join(dir, 't2.md');
    fs.writeFileSync(t1Ans, '第一轮手工回答。', 'utf8');
    fs.writeFileSync(t2Ans, '第二轮手工回答。', 'utf8');

    const now = Date.parse('2026-12-28T08:00:00.000Z');
    fs.writeFileSync(traceFile, '', 'utf8');
    markManualCursor({ turnIndex: 1, traceFile, nowMs: now });
    fs.appendFileSync(traceFile, JSON.stringify(makeTrace({ seq: 99 })) + '\n', 'utf8');

    markManualCursor({ turnIndex: 2, traceFile, nowMs: now + 5000 });
    fs.appendFileSync(traceFile, JSON.stringify(makeTrace({ seq: 100 })) + '\n', 'utf8');

    const twoTurnCase = makeCase({
      turns: [
        {
          turn_id: 't1',
          prompt: 'Q1',
          expected_sources: [],
          key_points: ['a'],
          redlines: ['b'],
        },
        {
          turn_id: 't2',
          prompt: 'Q2',
          expected_sources: [],
          key_points: ['a'],
          redlines: ['b'],
        },
      ],
    });

    const res = importManualCase({
      benchmarkCase: twoTurnCase,
      turnFiles: new Map([
        [1, t1Ans],
        [2, t2Ans],
      ]),
      outRunDir,
      traceFile,
      nowMs: now + 10000,
    });
    expect(res.turnCount).toBe(2);
    expect(res.traceCount).toBe(2);

    const importedTraces = fs
      .readFileSync(path.join(res.artifactDir, 'mcp-trace.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as NormalizedTraceEntry);
    expect(importedTraces.map((e) => [e.seq, e.turn_index])).toEqual([
      [1, 1],
      [2, 2],
    ]);

    // Stale cursor (> 2h) must fail
    expect(() =>
      importManualCase({
        benchmarkCase: twoTurnCase,
        turnFiles: new Map([
          [1, t1Ans],
          [2, t2Ans],
        ]),
        outRunDir,
        traceFile,
        nowMs: now + 3 * 60 * 60 * 1000,
      }),
    ).toThrow(/stale/i);

    // Path traversal in slotId must be rejected
    expect(() =>
      importManualCase({
        benchmarkCase: twoTurnCase,
        turnFiles: new Map([
          [1, t1Ans],
          [2, t2Ans],
        ]),
        outRunDir,
        slotId: '../../escaped',
        traceFile,
        nowMs: now + 10000,
      }),
    ).toThrow(/Invalid slot_id/i);

    // Rolled-over (truncated) trace file must fail
    fs.writeFileSync(traceFile, '', 'utf8');
    expect(() =>
      importManualCase({
        benchmarkCase: twoTurnCase,
        turnFiles: new Map([
          [1, t1Ans],
          [2, t2Ans],
        ]),
        outRunDir,
        traceFile,
        nowMs: now + 10000,
      }),
    ).toThrow(/shrank|rolled over/i);
  });
});
