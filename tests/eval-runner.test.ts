import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverClaudeBinary,
  parseClaudeStreamJson,
} from '../eval/adapters/claude-code.js';
import { resolveEffectiveDshProviderName } from '../eval/adapters/dsh.js';
import { waitForActiveOffpeakWindows } from '../eval/provider-policy.js';
import type {
  AdapterPrepareContext,
  HarnessAdapter,
  PreparedSession,
} from '../eval/adapters/types.js';
import {
  acquireRunnerLock,
  redactSecrets,
  spawnWithTimeout,
  type EvalClock,
} from '../eval/process-utils.js';
import {
  evaluateOffpeakWindow,
  prepareWarmCacheSandbox,
  runEvalMatrix,
} from '../eval/runner.js';
import {
  checkAdapterWithSentinel,
  loadHarnessBaselines,
} from '../eval/sentinel.js';
import type {
  BenchmarkCase,
  ContractCheckResult,
  EvalMatrixConfig,
  EvalSlotConfig,
  HarnessAdapterId,
  HarnessVersionInfo,
  NormalizedTraceEntry,
  TurnRecord,
} from '../eval/types.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class FakeClock implements EvalClock {
  public currentMs: number;
  public sleeps: number[] = [];

  constructor(startMs: number) {
    this.currentMs = startMs;
  }

  public now(): number {
    return this.currentMs;
  }

  public async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.currentMs += ms;
  }
}

function makeFakeRepoFixture(options?: { staleDist?: boolean }): {
  repoRoot: string;
  distEntryPath: string;
  srcDirPath: string;
} {
  const repoRoot = makeTempDir('eval-repo-fixture-');
  const srcDirPath = path.join(repoRoot, 'src');
  const distDir = path.join(repoRoot, 'dist', 'mcp');
  fs.mkdirSync(srcDirPath, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  const srcFile = path.join(srcDirPath, 'index.ts');
  const distEntryPath = path.join(distDir, 'cli.js');
  fs.writeFileSync(srcFile, 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(distEntryPath, 'console.log("ok");\n', 'utf8');

  const nowSec = Date.now() / 1000;
  if (options?.staleDist) {
    fs.utimesSync(distEntryPath, nowSec - 120, nowSec - 120);
    fs.utimesSync(srcFile, nowSec, nowSec);
  } else {
    fs.utimesSync(srcFile, nowSec - 120, nowSec - 120);
    fs.utimesSync(distEntryPath, nowSec, nowSec);
  }

  return { repoRoot, distEntryPath, srcDirPath };
}

function makeSampleCases(): BenchmarkCase[] {
  return [
    {
      case_id: 'C1_basic',
      game: 'genshin',
      lang: 'zh',
      category: 'classic_core',
      canary: true,
      expect_mode: 'grounded',
      turns: [
        {
          turn_id: 't1',
          prompt: 'Test prompt 1',
          expected_sources: ['Sal Vindagnyr'],
          key_points: ['Point 1'],
          redlines: ['Redline 1'],
        },
      ],
    },
    {
      case_id: 'C2_second',
      game: 'genshin',
      lang: 'zh',
      category: 'classic_core',
      canary: true,
      expect_mode: 'grounded',
      turns: [
        {
          turn_id: 't1',
          prompt: 'Test prompt 2',
          expected_sources: ['Before Sun and Moon'],
          key_points: ['Point 2'],
          redlines: ['Redline 2'],
        },
      ],
    },
    {
      case_id: 'C3_third',
      game: 'genshin',
      lang: 'zh',
      category: 'classic_core',
      canary: true,
      expect_mode: 'grounded',
      turns: [
        {
          turn_id: 't1',
          prompt: 'Test prompt 3',
          expected_sources: ['Istaroth'],
          key_points: ['Point 3'],
          redlines: ['Redline 3'],
        },
      ],
    },
  ];
}

function makeBaseMatrix(slots: EvalSlotConfig[]): EvalMatrixConfig {
  return {
    schema_version: '1.0',
    schedule: {
      between_cases_delay_sec: 10,
      cooldown_buffer_sec: 15,
      max_consecutive_cooldown_cases: 2,
      turn_timeout_sec: 60,
    },
    judge: {
      l2_decision2: {
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        model: 'gemini-decision-2',
        api_key_env: 'TEST_GEMINI_KEY',
        max_input_tokens_per_min: 45000,
        escalation_prob_threshold: 0.35,
        min_score_threshold: 3.5,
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
    },
    slots,
  };
}

function writeEnvLocal(dataDir: string, entries: Record<string, string>): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const content = Object.entries(entries)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  fs.writeFileSync(path.join(dataDir, '.env.local'), content, 'utf8');
}

function makeMockAdapter(params: {
  id?: HarnessAdapterId;
  version?: string;
  contractOk?: boolean;
  onRunTurn: (args: {
    ctx: AdapterPrepareContext;
    turnIndex: number;
    turn: { turn_id: string; prompt: string };
  }) => Promise<TurnRecord>;
}): HarnessAdapter & { verifyCalls: number } {
  let verifyCalls = 0;
  const id = params.id ?? 'claude-code';
  return {
    id,
    tier: 'tier0',
    get verifyCalls() {
      return verifyCalls;
    },
    async probeVersion(): Promise<HarnessVersionInfo> {
      return {
        adapter_id: id,
        tier: 'tier0',
        binary_path: '/mock/claude',
        version_fingerprint: params.version ?? '2.1.358',
        upstream_releases_url: 'https://github.com/example/releases',
      };
    },
    async verifyContract(): Promise<ContractCheckResult> {
      verifyCalls += 1;
      const ok = params.contractOk ?? true;
      return {
        ok,
        checked_at: new Date().toISOString(),
        version_fingerprint: params.version ?? '2.1.358',
        checks: [
          {
            name: 'mock_flag_check',
            ok,
            detail: ok ? 'all flags present' : 'missing --tools flag',
          },
        ],
        remediation_hint: ok ? undefined : 'Update adapter CLI flags',
      };
    },
    async prepare(): Promise<PreparedSession> {
      return { adapterState: {} };
    },
    async runTurn({ ctx, turnIndex, turn }) {
      return params.onRunTurn({ ctx, turnIndex, turn });
    },
    async cleanup() {},
  };
}

function makeTraceEntry(
  overrides: Partial<NormalizedTraceEntry>,
): NormalizedTraceEntry {
  return {
    seq: 1,
    turn_index: 1,
    rpc_id: 1,
    tool_name: 'search_lore',
    arguments: { query: 'test' },
    start_ts: 1000,
    end_ts: 1100,
    duration_ms: 100,
    concurrent_in_flight: 1,
    response_bytes: 512,
    protocol_is_error: false,
    is_error: false,
    degraded: false,
    error_code: null,
    retry_after_seconds: null,
    warnings: [],
    sources_queried: ['bwiki'],
    cache_hit: false,
    fetched_at: new Date().toISOString(),
    game_versions_seen: [],
    sections_read: [],
    metadata_titles: [],
    urls_seen: [],
    ...overrides,
  };
}

describe('eval/process-utils', () => {
  it('redacts secrets in length-descending literal order without regex crashes', () => {
    const baseSecret = 'fake-secret-token+1234';
    const longerSecret = 'fake-secret-token+1234-extended$$$';
    const proxyWithCreds = ['http://', 'user', ':', 'pass$word!', '@127.0.0.1:7890'].join('');
    const raw = `key1=${longerSecret} key2=${baseSecret} proxy=${proxyWithCreds} short=12345`;

    const redacted = redactSecrets(raw, [
      baseSecret,
      longerSecret,
      proxyWithCreds,
      '12345',
      'REPLACE_ME_PLACEHOLDER',
    ]);
    expect(redacted).not.toContain(longerSecret);
    expect(redacted).not.toContain(baseSecret);
    expect(redacted).not.toContain(proxyWithCreds);
    expect(redacted).toContain('key1=[REDACTED_SECRET]');
    expect(redacted).toContain('key2=[REDACTED_SECRET]');
    expect(redacted).toContain('proxy=[REDACTED_SECRET]');
    expect(redacted).toContain('short=12345');
  });

  it('invokes killTreeFn on process timeout', async () => {
    let killedPid: number | null = null;
    const res = await spawnWithTimeout({
      command: process.execPath,
      args: [
        '-e',
        'process.on("SIGTERM", () => {}); setInterval(() => {}, 5000);',
      ],
      timeoutMs: 120,
      killGraceMs: 40,
      killTreeFn: async (pid) => {
        killedPid = pid;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      },
    });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(killedPid).not.toBeNull();
  });

  it('reclaims stale lock when PID is reused by a non-eval process and blocks active eval lock', async () => {
    const dataDir = makeTempDir('eval-lock-');
    const lockPath = path.join(dataDir, 'eval-runner.lock');

    // Case 1: PID alive, but reused by unrelated process -> auto reclaim
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99991, startedAt: '2026-12-28T00:00:00Z' }),
      'utf8',
    );
    const handle1 = await acquireRunnerLock({
      dataDir,
      inspectProcessFn: async () => ({
        alive: true,
        commandLine: 'notepad.exe C:\\notes.txt',
      }),
    });
    expect(handle1.payload.pid).toBe(process.pid);

    // Case 2: Active eval process holds lock -> must reject without --force-unlock
    await expect(
      acquireRunnerLock({
        dataDir,
        inspectProcessFn: async () => ({
          alive: true,
          commandLine: 'node tsx eval/cli.ts run',
        }),
      }),
    ).rejects.toThrow(/Another eval runner lock is active/);

    // Case 3: --force-unlock overrides active lock
    const handle2 = await acquireRunnerLock({
      dataDir,
      forceUnlock: true,
    });
    handle2.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});

describe('eval/sentinel', () => {
  it('runs zero-LLM verifyContract on initial run and version drift, skips when unchanged, and fails fast on drift failure', async () => {
    const dataDir = makeTempDir('eval-sentinel-');

    const adapterV1 = makeMockAdapter({
      version: '2.1.358',
      contractOk: true,
      onRunTurn: async () => {
        throw new Error('should not execute LLM turns');
      },
    });

    const r1 = await checkAdapterWithSentinel({
      adapter: adapterV1,
      dataDir,
    });
    expect(r1.status).toBe('initial_verified');
    expect(adapterV1.verifyCalls).toBe(1);
    expect(loadHarnessBaselines(dataDir).records['claude-code']?.version_fingerprint).toBe('2.1.358');

    // Same version -> unchanged, zero verifyContract calls
    const r2 = await checkAdapterWithSentinel({
      adapter: adapterV1,
      dataDir,
    });
    expect(r2.status).toBe('unchanged');
    expect(adapterV1.verifyCalls).toBe(1);

    // Drifted version with failing contract -> Fail-Fast and preserve old baseline
    const adapterV2Broken = makeMockAdapter({
      version: '2.2.0',
      contractOk: false,
      onRunTurn: async () => {
        throw new Error('should not execute LLM turns');
      },
    });
    const r3 = await checkAdapterWithSentinel({
      adapter: adapterV2Broken,
      dataDir,
    });
    expect(r3.status).toBe('drift_failed');
    expect(r3.drift_message).toContain('[CONTRACT DRIFT] claude-code: 2.1.358 -> 2.2.0');
    expect(r3.drift_message).toContain('missing --tools flag');
    expect(loadHarnessBaselines(dataDir).records['claude-code']?.version_fingerprint).toBe('2.1.358');
  });
});

describe('eval/runner', () => {
  it('evaluates overnight offpeak_window and weekend_all_day correctly', () => {
    const win = { start: '22:00', end: '08:00', weekend_all_day: true };

    // Monday 15:00 local -> blocked, 7 hours until 22:00
    const monAfternoon = new Date(2026, 11, 28, 15, 0, 0);
    const res1 = evaluateOffpeakWindow(win, monAfternoon);
    expect(res1.allowed).toBe(false);
    expect(res1.msUntilNextWindow).toBe(7 * 60 * 60 * 1000);

    // Monday 23:30 local -> allowed
    const monNight = new Date(2026, 11, 28, 23, 30, 0);
    expect(evaluateOffpeakWindow(win, monNight).allowed).toBe(true);

    // Tuesday 07:15 local -> allowed (overnight wrap)
    const tueEarly = new Date(2026, 11, 29, 7, 15, 0);
    expect(evaluateOffpeakWindow(win, tueEarly).allowed).toBe(true);

    // Sunday 14:00 local -> allowed via weekend_all_day
    const sunAfternoon = new Date(2026, 11, 27, 14, 0, 0);
    expect(evaluateOffpeakWindow(win, sunAfternoon).allowed).toBe(true);
  });

  it('renews warm cache sandbox expiresAt without mutating createdAt and rejects empty warm seeds', () => {
    const seedDir = makeTempDir('eval-warm-seed-');
    const pagesDir = path.join(seedDir, 'pages');
    fs.mkdirSync(pagesDir, { recursive: true });

    const originalCreatedAt = Date.parse('2026-12-20T00:00:00Z');
    const expiredAt = Date.parse('2026-12-21T00:00:00Z');
    const cacheFile = path.join(pagesDir, 'abc123.json');
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        version: 2,
        schemaVersion: 'v2',
        namespace: 'pages',
        key: 'bwiki:test',
        createdAt: originalCreatedAt,
        lastAccessedAt: originalCreatedAt,
        expiresAt: expiredAt,
        ttlSeconds: 86400,
        value: { title: 'Test' },
      }),
      'utf8',
    );

    const targetCache = makeTempDir('eval-target-cache-');
    const nowMs = Date.parse('2026-12-28T12:00:00Z');
    const res = prepareWarmCacheSandbox({
      sourceDir: seedDir,
      targetCacheDir: targetCache,
      nowMs,
    });
    expect(res.ok).toBe(true);
    expect(res.validEntryCount).toBe(1);

    const copied = JSON.parse(
      fs.readFileSync(path.join(targetCache, 'pages', 'abc123.json'), 'utf8'),
    ) as { createdAt: number; expiresAt: number };
    expect(copied.createdAt).toBe(originalCreatedAt);
    expect(copied.expiresAt).toBe(nowMs + 86400 * 1000);

    // Empty seed dir must fail
    const emptySeed = makeTempDir('eval-empty-seed-');
    const emptyTarget = makeTempDir('eval-empty-target-');
    const emptyRes = prepareWarmCacheSandbox({
      sourceDir: emptySeed,
      targetCacheDir: emptyTarget,
      nowMs,
    });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.validEntryCount).toBe(0);
  });

  it('rejects stale dist/, enforces Git worktree guard, and enforces --resume-run fingerprint consistency', async () => {
    const staleFixture = makeFakeRepoFixture({ staleDist: true });
    const dataDir = makeTempDir('eval-data-');
    writeEnvLocal(dataDir, {
      TEST_SLOT_KEY: 'fake-slot-key-123456',
      TEST_L3_PRIMARY_KEY: 'fake-l3-primary-key-123456',
    });

    const slot: EvalSlotConfig = {
      slot_id: 'slot-a',
      harness_adapter: 'claude-code',
      model_id: 'deepseek-v4.1-flash',
      api_key_env: 'TEST_SLOT_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'pure_mcp',
      cache_mode: 'cold-live',
    };
    const matrix = makeBaseMatrix([slot]);
    const adapter = makeMockAdapter({
      onRunTurn: async ({ turnIndex, turn }) => ({
        turn_index: turnIndex,
        turn_id: turn.turn_id,
        session_id: 's1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        duration_ms: 10,
        prompt: turn.prompt,
        assistant_answer: 'ok',
        non_mcp_tool_calls: [],
        skill_loaded: false,
        skill_load_evidence: [],
        exit_code: 0,
        timed_out: false,
      }),
    });

    // 1. Stale dist rejected
    await expect(
      runEvalMatrix({
        matrix,
        cases: makeSampleCases().slice(0, 1),
        adapters: new Map([['claude-code', adapter]]),
        repoRoot: staleFixture.repoRoot,
        distEntryPath: staleFixture.distEntryPath,
        srcDirPath: staleFixture.srcDirPath,
        dataDir,
        gitShaOverride: 'abc1234',
        gitDirtyOverride: false,
      }),
    ).rejects.toThrow(/older than src/);

    // 2. Git worktree guard rejects writing inside fake repo with .git dir
    fs.mkdirSync(path.join(staleFixture.repoRoot, '.git'), { recursive: true });
    const freshFixture = makeFakeRepoFixture({ staleDist: false });
    await expect(
      runEvalMatrix({
        matrix,
        cases: makeSampleCases().slice(0, 1),
        adapters: new Map([['claude-code', adapter]]),
        repoRoot: freshFixture.repoRoot,
        distEntryPath: freshFixture.distEntryPath,
        srcDirPath: freshFixture.srcDirPath,
        dataDir: path.join(staleFixture.repoRoot, 'inside-git-out'),
        gitShaOverride: 'abc1234',
        gitDirtyOverride: false,
      }),
    ).rejects.toThrow(/Git worktree/);

    // 3. Successful run then --resume-run with mismatched git SHA is blocked unless overridden
    const res1 = await runEvalMatrix({
      matrix,
      cases: makeSampleCases().slice(0, 1),
      adapters: new Map([['claude-code', adapter]]),
      repoRoot: freshFixture.repoRoot,
      distEntryPath: freshFixture.distEntryPath,
      srcDirPath: freshFixture.srcDirPath,
      dataDir,
      runId: 'run-fp-test',
      noAudit: true,
      gitShaOverride: 'aaa1111',
      gitDirtyOverride: false,
    });
    expect(res1.exitCode).toBe(0);

    await expect(
      runEvalMatrix({
        matrix,
        cases: makeSampleCases().slice(0, 1),
        adapters: new Map([['claude-code', adapter]]),
        repoRoot: freshFixture.repoRoot,
        distEntryPath: freshFixture.distEntryPath,
        srcDirPath: freshFixture.srcDirPath,
        dataDir,
        resumeRunId: 'run-fp-test',
        noAudit: true,
        gitShaOverride: 'bbb2222',
        gitDirtyOverride: false,
      }),
    ).rejects.toThrow(/Resume fingerprint mismatch/);
  });

  it('handles per-turn cooldown sleep, self-healing counter reset, consecutive abort + checkpoint resume, and warm_from_slot archiving / MISSING_WARM_SEED', async () => {
    const fixture = makeFakeRepoFixture({ staleDist: false });
    const dataDir = makeTempDir('eval-cooldown-');
    writeEnvLocal(dataDir, {
      TEST_SLOT_KEY: 'fake-slot-key-123456',
      TEST_L3_PRIMARY_KEY: 'fake-l3-primary-key-123456',
    });

    const clock = new FakeClock(Date.parse('2026-12-28T23:00:00Z'));

    // Scenario A: C1 cooldown -> C2 healthy (resets counter!) -> C3 cooldown -> should NOT abort (counter=1 < 2)
    const slotA: EvalSlotConfig = {
      slot_id: 'slot-a',
      harness_adapter: 'claude-code',
      model_id: 'deepseek-v4.1-flash',
      api_key_env: 'TEST_SLOT_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'pure_mcp',
      cache_mode: 'cold-live',
    };
    const slotB: EvalSlotConfig = {
      slot_id: 'slot-b',
      harness_adapter: 'claude-code',
      model_id: 'deepseek-v4.1-flash',
      api_key_env: 'TEST_SLOT_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'mcp_skill',
      cache_mode: 'warm-live',
      warm_from_slot: 'slot-a',
    };

    const matrix = makeBaseMatrix([slotA, slotB]);
    const executedLog: string[] = [];

    const adapter = makeMockAdapter({
      onRunTurn: async ({ ctx, turnIndex, turn }) => {
        const key = `${ctx.slot.slot_id}:${ctx.benchmarkCase.case_id}`;
        executedLog.push(key);

        // Slot A produces a valid cache file for C1 and C2, but NOT C3 (to test MISSING_WARM_SEED on slot-b C3)
        if (ctx.slot.slot_id === 'slot-a' && ctx.benchmarkCase.case_id !== 'C3_third') {
          const pagesDir = path.join(ctx.cacheDir, 'pages');
          fs.mkdirSync(pagesDir, { recursive: true });
          fs.writeFileSync(
            path.join(pagesDir, 'entry.json'),
            JSON.stringify({
              version: 2,
              schemaVersion: 'v2',
              namespace: 'pages',
              key: 'bwiki:sample',
              createdAt: clock.now() - 1000,
              lastAccessedAt: clock.now() - 1000,
              expiresAt: clock.now() - 500, // intentionally expired to verify renewal
              ttlSeconds: 3600,
              value: { ok: true },
            }),
            'utf8',
          );
        }

        // Trigger cooldown on slot-a C1 and slot-a C3, but NOT C2 -> self-heals counter!
        if (
          ctx.slot.slot_id === 'slot-a' &&
          (ctx.benchmarkCase.case_id === 'C1_basic' ||
            ctx.benchmarkCase.case_id === 'C3_third')
        ) {
          fs.appendFileSync(
            ctx.traceOutPath,
            `${JSON.stringify(
              makeTraceEntry({
                warnings: ['BWIKI_API_COOLDOWN_ACTIVE'],
                retry_after_seconds: 30,
              }),
            )}\n`,
            'utf8',
          );
        }

        return {
          turn_index: turnIndex,
          turn_id: turn.turn_id,
          session_id: 'sess-1',
          started_at: new Date(clock.now()).toISOString(),
          ended_at: new Date(clock.now()).toISOString(),
          duration_ms: 50,
          prompt: turn.prompt,
          assistant_answer: 'Grounded answer',
          non_mcp_tool_calls: [],
          skill_loaded: ctx.slot.skill_mode === 'mcp_skill',
          skill_load_evidence: [],
          exit_code: 0,
          timed_out: false,
        };
      },
    });

    const res = await runEvalMatrix({
      matrix,
      cases: makeSampleCases(),
      adapters: new Map([['claude-code', adapter]]),
      repoRoot: fixture.repoRoot,
      distEntryPath: fixture.distEntryPath,
      srcDirPath: fixture.srcDirPath,
      dataDir,
      runId: 'run-heal-and-warm',
      noAudit: true,
      clock,
      gitShaOverride: 'sha111',
      gitDirtyOverride: false,
    });

    expect(res.exitCode).toBe(0);
    expect(res.paused).toBe(false);
    // Cooldown sleep was (30 + 15) * 1000 = 45000ms
    expect(clock.sleeps).toContain(45_000);
    // Slot B C3 had no valid v2 seed -> explicitly marked MISSING_WARM_SEED and never invoked adapter
    expect(res.missingWarmSeedKeys).toEqual(['slot-b::C3_third']);
    expect(executedLog).not.toContain('slot-b:C3_third');
    expect(executedLog).toContain('slot-b:C1_basic');
    expect(executedLog).toContain('slot-b:C2_second');

    // Scenario B: 2 consecutive cooldown cases -> abort with exitCode 2, then --resume-run finishes C3
    const clock2 = new FakeClock(Date.parse('2026-12-28T23:00:00Z'));
    const matrixSingle = makeBaseMatrix([slotA]);
    const runCalls: string[] = [];
    const cooldownAdapter = makeMockAdapter({
      onRunTurn: async ({ ctx, turnIndex, turn }) => {
        runCalls.push(ctx.benchmarkCase.case_id);
        if (ctx.benchmarkCase.case_id !== 'C3_third') {
          fs.appendFileSync(
            ctx.traceOutPath,
            `${JSON.stringify(
              makeTraceEntry({
                error_code: 'RATE_LIMITED_COOLDOWN',
                retry_after_seconds: 25,
              }),
            )}\n`,
            'utf8',
          );
        }
        return {
          turn_index: turnIndex,
          turn_id: turn.turn_id,
          session_id: 's',
          started_at: new Date(clock2.now()).toISOString(),
          ended_at: new Date(clock2.now()).toISOString(),
          duration_ms: 20,
          prompt: turn.prompt,
          assistant_answer: 'ok',
          non_mcp_tool_calls: [],
          skill_loaded: false,
          skill_load_evidence: [],
          exit_code: 0,
          timed_out: false,
        };
      },
    });

    const pausedRes = await runEvalMatrix({
      matrix: matrixSingle,
      cases: makeSampleCases(),
      adapters: new Map([['claude-code', cooldownAdapter]]),
      repoRoot: fixture.repoRoot,
      distEntryPath: fixture.distEntryPath,
      srcDirPath: fixture.srcDirPath,
      dataDir,
      runId: 'run-pause-resume',
      noAudit: true,
      clock: clock2,
      gitShaOverride: 'sha222',
      gitDirtyOverride: false,
    });
    expect(pausedRes.exitCode).toBe(2);
    expect(pausedRes.paused).toBe(true);
    expect(runCalls).toEqual(['C1_basic', 'C2_second']);

    // Resume picks up only C3_third and skips C1/C2
    const resumedRes = await runEvalMatrix({
      matrix: matrixSingle,
      cases: makeSampleCases(),
      adapters: new Map([['claude-code', cooldownAdapter]]),
      repoRoot: fixture.repoRoot,
      distEntryPath: fixture.distEntryPath,
      srcDirPath: fixture.srcDirPath,
      dataDir,
      resumeRunId: 'run-pause-resume',
      noAudit: true,
      clock: clock2,
      gitShaOverride: 'sha222',
      gitDirtyOverride: false,
    });
    expect(resumedRes.exitCode).toBe(0);
    expect(resumedRes.skippedKeys).toEqual(['slot-a::C1_basic', 'slot-a::C2_second']);
    expect(resumedRes.executedKeys).toEqual(['slot-a::C3_third']);
  });
});

describe('eval/adapters/claude-code helpers', () => {
  it('discovers newest semver binary in Claude-3p directory without hardcoding', () => {
    const fakeLocal = makeTempDir('eval-cc-3p-');
    const oldExe = path.join(fakeLocal, 'Claude-3p', 'claude-code', '2.1.354', 'aaa111', 'claude.exe');
    const newExe = path.join(fakeLocal, 'Claude-3p', 'claude-code', '2.1.358', 'bbb222', 'claude.exe');
    fs.mkdirSync(path.dirname(oldExe), { recursive: true });
    fs.mkdirSync(path.dirname(newExe), { recursive: true });
    fs.writeFileSync(oldExe, 'old', 'utf8');
    fs.writeFileSync(newExe, 'new', 'utf8');

    const discovered = discoverClaudeBinary(undefined, {
      LOCALAPPDATA: fakeLocal,
      PATH: '',
    });
    expect(discovered).toBe(newExe);
  });

  it('parses stream-json events, ignores imaginary-codex MCP tools, and extracts Skill(lore-research) evidence', () => {
    const stream = [
      JSON.stringify({ type: 'system', session_id: 'sess-abc-123' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              name: 'Skill',
              input: { skill: 'lore-research', args: 'genshin' },
            },
            {
              type: 'tool_use',
              name: 'mcp__imaginary-codex__search_lore',
              input: { query: 'Sal Vindagnyr' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'result',
        session_id: 'sess-abc-123',
        is_error: false,
        result: 'Final grounded answer with citations.',
        usage: {
          input_tokens: 1200,
          output_tokens: 300,
          cache_read_input_tokens: 500,
        },
      }),
    ].join('\n');

    const parsed = parseClaudeStreamJson(stream);
    expect(parsed.sessionId).toBe('sess-abc-123');
    expect(parsed.assistantAnswer).toBe('Final grounded answer with citations.');
    expect(parsed.skillLoaded).toBe(true);
    expect(parsed.skillLoadEvidence).toEqual(['Skill(lore-research)']);
    expect(parsed.nonMcpToolCalls).toHaveLength(1);
    expect(parsed.nonMcpToolCalls[0]?.tool_name).toBe('Skill');
    expect(parsed.tokenUsage).toEqual({
      input: 1200,
      output: 300,
      cache_read: 500,
    });
  });

  it('redacts secrets split across pipe stdout chunks and ignores path traversal in Read evidence', async () => {
    const tmpDir = makeTempDir('eval-chunk-redact-');
    const logPath = path.join(tmpDir, 'raw.log');
    const rawLogStream = fs.createWriteStream(logPath, { flags: 'w' });
    const splitSecret = 'super-secret-chunk-token-998877';

    await spawnWithTimeout({
      command: process.execPath,
      args: [
        '-e',
        `process.stdout.write("prefix=${splitSecret.slice(0, 12)}"); setTimeout(() => { process.stdout.write("${splitSecret.slice(12)}\\n"); }, 30);`,
      ],
      timeoutMs: 5_000,
      rawLogStream,
      secrets: [splitSecret],
    });
    await new Promise<void>((resolve) => rawLogStream.end(() => resolve()));

    const logText = fs.readFileSync(logPath, 'utf8');
    expect(logText).not.toContain(splitSecret);
    expect(logText).toContain('prefix=[REDACTED_SECRET]');

    // Traversal Read must not mark skillLoaded
    const badStream = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'Read',
            input: { file_path: '../.claude/skills/lore-research/SKILL.md' },
          },
        ],
      },
    });
    expect(parseClaudeStreamJson(badStream).skillLoaded).toBe(false);
  });

  it('normalizes multi-turn seq numbers and rejects missing per-case seed in warm_cache_seed directory', async () => {
    const fixture = makeFakeRepoFixture({ staleDist: false });
    const dataDir = makeTempDir('eval-seq-norm-');
    writeEnvLocal(dataDir, {
      TEST_SLOT_KEY: 'fake-slot-key-123456',
      TEST_L3_PRIMARY_KEY: 'fake-l3-primary-key-123456',
    });

    // Per-case seed dir has C1_basic only, NOT C2_second
    const seedRoot = makeTempDir('eval-per-case-seed-');
    const c1Pages = path.join(seedRoot, 'C1_basic', 'pages');
    fs.mkdirSync(c1Pages, { recursive: true });
    fs.writeFileSync(
      path.join(c1Pages, 'item.json'),
      JSON.stringify({
        version: 2,
        schemaVersion: 'v2',
        namespace: 'pages',
        key: 'bwiki:c1',
        createdAt: Date.now() - 5000,
        lastAccessedAt: Date.now() - 5000,
        expiresAt: Date.now() + 3600_000,
        ttlSeconds: 3600,
        value: { ok: true },
      }),
      'utf8',
    );

    const slot: EvalSlotConfig = {
      slot_id: 'slot-warm',
      harness_adapter: 'claude-code',
      model_id: 'deepseek-v4.1-flash',
      api_key_env: 'TEST_SLOT_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'pure_mcp',
      cache_mode: 'warm-live',
      warm_from_slot: 'unrun-prev-slot',
    };

    const twoTurnCase: BenchmarkCase = {
      ...makeSampleCases()[0]!,
      turns: [
        makeSampleCases()[0]!.turns[0]!,
        {
          turn_id: 't2',
          prompt: 'Followup',
          expected_sources: [],
          key_points: ['Followup point'],
          redlines: ['No fabrication'],
        },
      ],
    };

    const adapter = makeMockAdapter({
      onRunTurn: async ({ ctx, turnIndex, turn }) => {
        // Simulate proxy resetting seq=1 on every turn
        fs.appendFileSync(
          ctx.traceOutPath,
          `${JSON.stringify(makeTraceEntry({ seq: 1, turn_index: turnIndex }))}\n`,
          'utf8',
        );
        return {
          turn_index: turnIndex,
          turn_id: turn.turn_id,
          session_id: 's1',
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          duration_ms: 10,
          prompt: turn.prompt,
          assistant_answer: 'ok',
          non_mcp_tool_calls: [],
          skill_loaded: false,
          skill_load_evidence: [],
          exit_code: 0,
          timed_out: false,
        };
      },
    });

    const res = await runEvalMatrix({
      matrix: makeBaseMatrix([slot]),
      cases: [twoTurnCase, makeSampleCases()[1]!],
      adapters: new Map([['claude-code', adapter]]),
      repoRoot: fixture.repoRoot,
      distEntryPath: fixture.distEntryPath,
      srcDirPath: fixture.srcDirPath,
      dataDir,
      runId: 'run-seq-warm-override',
      warmFromPrevSlot: seedRoot,
      noAudit: true,
      clock: new FakeClock(Date.now()),
      gitShaOverride: 'sha333',
      gitDirtyOverride: false,
    });

    expect(res.exitCode).toBe(0);
    // C2_second missing from seedRoot -> MUST be flagged MISSING_WARM_SEED (not silently copy C1_basic)
    expect(res.missingWarmSeedKeys).toEqual(['slot-warm::C2_second']);

    const traceLines = fs
      .readFileSync(
        path.join(res.runDir, 'artifacts', 'slot-warm', 'C1_basic', 'mcp-trace.jsonl'),
        'utf8',
      )
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as NormalizedTraceEntry);
    expect(traceLines.map((e) => [e.turn_index, e.seq])).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it('enforces source-level offpeak_window, warm-live payg zero-wait, cold-live Math.max pacing, and cross-phase pacer handoff', async () => {
    const fixture = makeFakeRepoFixture({ staleDist: false });
    const dataDir = makeTempDir('eval-source-gov-');
    const subKey = ['sk-sp-', 'short'].join('');
    writeEnvLocal(dataDir, {
      TEST_SUB_KEY: subKey,
      TEST_PAYG_KEY: 'fake-payg-key-123456',
      TEST_GEMINI_KEY: 'fake-gemini-key-123456',
    });

    const seedDir = makeTempDir('eval-seed-payg-');
    const seedPages = path.join(seedDir, 'pages');
    fs.mkdirSync(seedPages, { recursive: true });
    fs.writeFileSync(
      path.join(seedPages, 'item.json'),
      JSON.stringify({
        version: 2,
        schemaVersion: 'v2',
        namespace: 'pages',
        key: 'bwiki:c1',
        createdAt: Date.now() - 5000,
        lastAccessedAt: Date.now() - 5000,
        expiresAt: Date.now() + 3600_000,
        ttlSeconds: 3600,
        value: { ok: true },
      }),
      'utf8',
    );

    const subHost = ['token-plan.', 'cn-beijing.maas.', 'aliyuncs.com'].join('');
    const matrix: EvalMatrixConfig = {
      schema_version: '1.0',
      providers: {
        'sub-src': {
          billing_mode: 'subscription',
          provider_trust: 'direct_official',
          api_key_env: 'TEST_SUB_KEY',
          endpoints: {
            openai: ['https://', subHost, '/compatible-mode/v1'].join(''),
            anthropic: ['https://', subHost, '/apps/anthropic'].join(''),
          },
          headless_judge_harness: 'dsh-cli',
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
        'payg-src': {
          billing_mode: 'pay_as_you_go',
          provider_trust: 'direct_official',
          api_key_env: 'TEST_PAYG_KEY',
          endpoints: {
            openai: 'https://api.deepseek.com/v1',
            anthropic: 'https://api.deepseek.com/anthropic',
          },
        },
      },
      schedule: {
        between_cases_delay_sec: 20,
        warm_between_cases_delay_sec: 0,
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
          provider: 'payg-src',
          model: 'deepseek-reasoner',
          secondary_provider: 'sub-src',
          secondary_model: 'qwen4-max',
        },
      },
      slots: [
        {
          slot_id: 'payg-warm-slot',
          provider: 'payg-src',
          harness_adapter: 'claude-code',
          model_id: 'qwen4-max',
          skill_mode: 'pure_mcp',
          cache_mode: 'warm-live',
          warm_cache_seed: seedDir,
        },
        {
          slot_id: 'sub-cold-slot',
          provider: 'sub-src',
          harness_adapter: 'claude-code',
          model_id: 'deepseek-v4.1-flash',
          skill_mode: 'pure_mcp',
          cache_mode: 'cold-live',
        },
      ],
    };

    const adapter = makeMockAdapter({
      onRunTurn: async ({ turnIndex, turn }) => ({
        turn_index: turnIndex,
        turn_id: turn.turn_id,
        session_id: 's1',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        duration_ms: 10,
        prompt: turn.prompt,
        assistant_answer: 'ok',
        non_mcp_tool_calls: [],
        skill_loaded: false,
        skill_load_evidence: [],
        exit_code: 0,
        timed_out: false,
      }),
    });

    // Daytime Monday 14:00 local:
    // 1) Running ONLY payg-warm-slot (no offpeak_window, noAudit -> L3 skipped) MUST succeed with zero sleep!
    const dayClock = new FakeClock(new Date(2026, 11, 28, 14, 0, 0).getTime());
    let auditedPacerWait = -1;
    const paygOnlyRes = await runEvalMatrix({
      matrix: {
        ...matrix,
        judge: {
          ...matrix.judge,
          l3_generative: {
            provider: 'payg-src',
            model: 'deepseek-reasoner',
          },
        },
      },
      cases: makeSampleCases().slice(0, 2),
      adapters: new Map([['claude-code', adapter]]),
      repoRoot: fixture.repoRoot,
      distEntryPath: fixture.distEntryPath,
      srcDirPath: fixture.srcDirPath,
      dataDir,
      runId: 'run-day-payg-only',
      slotIds: ['payg-warm-slot'],
      warmFromPrevSlot: seedDir,
      clock: dayClock,
      rng: () => 0.5,
      gitShaOverride: 'sha444',
      gitDirtyOverride: false,
      onAuditRun: async ({ pacer }) => {
        auditedPacerWait = pacer.computeRemainingWaitMs('payg-src', undefined);
      },
    });
    expect(paygOnlyRes.exitCode).toBe(0);
    expect(dayClock.sleeps).toEqual([]);
    expect(auditedPacerWait).toBe(0);

    // 2) Running sub-cold-slot during daytime MUST be blocked by sub-src offpeak_window
    await expect(
      runEvalMatrix({
        matrix,
        cases: makeSampleCases().slice(0, 1),
        adapters: new Map([['claude-code', adapter]]),
        repoRoot: fixture.repoRoot,
        distEntryPath: fixture.distEntryPath,
        srcDirPath: fixture.srcDirPath,
        dataDir,
        runId: 'run-day-sub-blocked',
        slotIds: ['sub-cold-slot'],
        clock: dayClock,
        gitShaOverride: 'sha444',
        gitDirtyOverride: false,
      }),
    ).rejects.toThrow(/Blocked by offpeak_window policy.*provider:sub-src/);

    // 3) Running sub-cold-slot at night: cold-live Wiki=20s vs sub-src pacing=15+0.5*20=25s -> Math.max=25s
    const nightClock = new FakeClock(new Date(2026, 11, 28, 23, 0, 0).getTime());
    const nightMatrix: EvalMatrixConfig = {
      ...matrix,
      providers: {
        ...matrix.providers!,
        'sub-src': {
          ...matrix.providers!['sub-src']!,
          pacing: { min_interval_sec: 15, jitter_sec: 20 },
        },
      },
    };
    let handoffWaitMs = 0;
    const nightRes = await runEvalMatrix({
      matrix: nightMatrix,
      cases: makeSampleCases().slice(0, 2),
      adapters: new Map([['claude-code', adapter]]),
      repoRoot: fixture.repoRoot,
      distEntryPath: fixture.distEntryPath,
      srcDirPath: fixture.srcDirPath,
      dataDir,
      runId: 'run-night-sub-max-wait',
      slotIds: ['sub-cold-slot'],
      skipContractSentinel: true,
      clock: nightClock,
      rng: () => 0.5,
      gitShaOverride: 'sha444',
      gitDirtyOverride: false,
      onAuditRun: async ({ pacer }) => {
        handoffWaitMs = pacer.computeRemainingWaitMs(
          'sub-src',
          nightMatrix.providers!['sub-src']!.pacing,
        );
      },
    });
    expect(nightRes.exitCode).toBe(0);
    // Case 1 -> Case 2 slept max(20s wiki, 25s provider) = 25s
    expect(nightClock.sleeps).toEqual([25_000]);
    // Immediately after Case 2 finishes, shared pacer still enforces 25s before next sub-src judge call
    expect(handoffWaitMs).toBe(25_000);
  });

  it('keeps ProviderPacer spacing across MISSING_WARM_SEED skip, prevents disjoint offpeak deadlock, and isolates DSH provider name', async () => {
    // 1. P0-2: DSH effective provider name guard
    expect(
      resolveEffectiveDshProviderName(
        { slot_id: 'dsh-x', provider: 'sub-src' },
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ),
    ).toBe('sub-src');
    expect(
      resolveEffectiveDshProviderName(
        { slot_id: 'dsh-ds' },
        'https://api.deepseek.com/v1',
      ),
    ).toBe('deepseek-official');
    expect(() =>
      resolveEffectiveDshProviderName(
        { slot_id: 'dsh-bad', provider_name: 'deepseek-official' },
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ),
    ).toThrow(/non-DeepSeek base_url/);

    // 2. P1-2: Disjoint windows with waitForWindow fail fast instead of looping forever
    const disjointClock = new FakeClock(new Date(2026, 11, 28, 10, 0, 0).getTime());
    await expect(
      waitForActiveOffpeakWindows({
        windows: [
          { source: 'a', window: { start: '01:00', end: '05:00' } },
          { source: 'b', window: { start: '13:00', end: '17:00' } },
        ],
        clock: disjointClock,
        waitForWindow: true,
        maxIterations: 4,
      }),
    ).rejects.toThrow(/Unable to find an overlapping offpeak_window/);

    // 3. P1-1: sub-1 -> payg-warm (MISSING_WARM_SEED) -> sub-2 STILL waits 20s before sub-2 turn 1
    const fixture = makeFakeRepoFixture({ staleDist: false });
    const dataDir = makeTempDir('eval-pacer-skip-');
    writeEnvLocal(dataDir, {
      TEST_SUB_KEY: ['sk-sp-', 'short'].join(''),
      TEST_PAYG_KEY: 'fake-payg-key-123456',
    });
    const emptySeed = makeTempDir('eval-empty-pacer-seed-');
    const clock = new FakeClock(new Date(2026, 11, 28, 23, 0, 0).getTime());
    const callTimes: Array<{ slot: string; ts: number }> = [];
    const adapter = makeMockAdapter({
      onRunTurn: async ({ ctx, turnIndex, turn }) => {
        callTimes.push({ slot: ctx.slot.slot_id, ts: clock.now() });
        return {
          turn_index: turnIndex,
          turn_id: turn.turn_id,
          session_id: 's1',
          started_at: new Date(clock.now()).toISOString(),
          ended_at: new Date(clock.now()).toISOString(),
          duration_ms: 10,
          prompt: turn.prompt,
          assistant_answer: 'ok',
          non_mcp_tool_calls: [],
          skill_loaded: false,
          skill_load_evidence: [],
          exit_code: 0,
          timed_out: false,
        };
      },
    });
    const matrix: EvalMatrixConfig = {
      schema_version: '1.0',
      providers: {
        'sub-src': {
          billing_mode: 'subscription',
          provider_trust: 'direct_official',
          api_key_env: 'TEST_SUB_KEY',
          endpoints: { anthropic: 'https://api.anthropic.com' },
          pacing: { min_interval_sec: 20, jitter_sec: 0 },
        },
        'payg-src': {
          billing_mode: 'pay_as_you_go',
          provider_trust: 'direct_official',
          api_key_env: 'TEST_PAYG_KEY',
          endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
        },
      },
      schedule: {
        between_cases_delay_sec: 0,
        warm_between_cases_delay_sec: 0,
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
          provider: 'payg-src',
          model: 'deepseek-reasoner',
        },
      },
      slots: [
        {
          slot_id: 'sub-1',
          provider: 'sub-src',
          harness_adapter: 'claude-code',
          model_id: 'qwen4-max',
          skill_mode: 'pure_mcp',
          cache_mode: 'cold-live',
          case_filter: { case_ids: ['C1_basic'] },
        },
        {
          slot_id: 'payg-missing',
          provider: 'payg-src',
          harness_adapter: 'claude-code',
          model_id: 'deepseek-flash',
          skill_mode: 'pure_mcp',
          cache_mode: 'warm-live',
          warm_cache_seed: emptySeed,
          case_filter: { case_ids: ['C1_basic'] },
        },
        {
          slot_id: 'sub-2',
          provider: 'sub-src',
          harness_adapter: 'claude-code',
          model_id: 'qwen4-max',
          skill_mode: 'pure_mcp',
          cache_mode: 'cold-live',
          case_filter: { case_ids: ['C2_second'] },
        },
      ],
    };
    const res = await runEvalMatrix({
      matrix,
      cases: makeSampleCases().slice(0, 2),
      adapters: new Map([['claude-code', adapter]]),
      repoRoot: fixture.repoRoot,
      distEntryPath: fixture.distEntryPath,
      srcDirPath: fixture.srcDirPath,
      dataDir,
      runId: 'run-pacer-skip',
      noAudit: true,
      clock,
      gitShaOverride: 'sha555',
      gitDirtyOverride: false,
    });
    expect(res.missingWarmSeedKeys).toEqual(['payg-missing::C1_basic']);
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1]!.ts - callTimes[0]!.ts).toBe(20_000);
  });
});
