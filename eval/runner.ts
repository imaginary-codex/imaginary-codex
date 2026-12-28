import fs from 'node:fs';
import path from 'node:path';
import type { AdapterPrepareContext, HarnessAdapter } from './adapters/types.js';
import { DshJudgeTransport } from './auditor/dsh-judge-transport.js';
import { resolveL3TargetForSlot } from './auditor/l2-types.js';
import {
  assertOutsideGitWorktree,
  assertSafePathSegment,
  loadEvalEnv,
  resolveEvalDataDir,
} from './config-loader.js';
import {
  acquireRunnerLock,
  execFileCapture,
  redactJsonObject,
  systemEvalClock,
  type EvalClock,
  type ProcessInspection,
} from './process-utils.js';
import {
  assertDirectHttpJudgeAllowed,
  assertSlotHarnessAllowed,
  evaluateOffpeakWindow,
  judgeMatrixUsesDshCli,
  parseHhMmToMinutes,
  ProviderPacer,
  resolveDecision2Policy,
  resolveJudgeTargetPolicy,
  resolveSlotProviderPolicy,
  waitForActiveOffpeakWindows,
  type OffpeakCheckResult,
  type ResolvedSlotProviderPolicy,
} from './provider-policy.js';
import {
  runContractSentinelForSlots,
  type SentinelAdapterReport,
} from './sentinel.js';
import type {
  BenchmarkCase,
  CacheMode,
  CaseArtifactMeta,
  EvalMatrixConfig,
  EvalOffpeakWindow,
  EvalSlotConfig,
  HarnessAdapterId,
  NormalizedTraceEntry,
  TurnRecord,
} from './types.js';

export { evaluateOffpeakWindow, parseHhMmToMinutes, type OffpeakCheckResult };

export interface BuildFingerprint {
  git_sha: string;
  git_dirty: boolean;
  dist_entry_path: string;
  dist_mtime_ms: number | null;
  latest_src_mtime_ms: number | null;
  dist_stale: boolean;
}

export interface RunManifest {
  schema_version: '1.0';
  run_id: string;
  created_at: string;
  fingerprint: BuildFingerprint;
  harness_versions: Record<string, string>;
  cli_options: Record<string, unknown>;
  matrix_snapshot: EvalMatrixConfig;
}

export interface RunCheckpoint {
  schema_version: '1.0';
  run_id: string;
  completed_keys: string[];
  paused_reason?: string;
  updated_at: string;
}

function getLatestMtimeRecursive(dir: string, ext: string): number | null {
  if (!fs.existsSync(dir)) return null;
  let latest: number | null = null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = getLatestMtimeRecursive(full, ext);
      if (sub !== null && (latest === null || sub > latest)) {
        latest = sub;
      }
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      const mtime = fs.statSync(full).mtimeMs;
      if (latest === null || mtime > latest) {
        latest = mtime;
      }
    }
  }
  return latest;
}

export async function collectBuildFingerprint(
  repoRoot: string,
  options?: {
    distEntryPath?: string;
    srcDirPath?: string;
    gitShaOverride?: string;
    gitDirtyOverride?: boolean;
  },
): Promise<BuildFingerprint> {
  const distEntryPath =
    options?.distEntryPath ?? path.join(repoRoot, 'dist', 'mcp', 'cli.js');
  const srcDirPath = options?.srcDirPath ?? path.join(repoRoot, 'src');

  let gitSha = options?.gitShaOverride ?? 'unknown';
  if (options?.gitShaOverride === undefined) {
    const shaRes = await execFileCapture(
      'git',
      ['rev-parse', '--short', 'HEAD'],
      { cwd: repoRoot },
    );
    if (shaRes.ok && shaRes.stdout.trim()) {
      gitSha = shaRes.stdout.trim();
    }
  }

  let gitDirty = options?.gitDirtyOverride ?? false;
  if (options?.gitDirtyOverride === undefined) {
    const dirtyRes = await execFileCapture(
      'git',
      ['status', '--porcelain', '--untracked-files=no'],
      { cwd: repoRoot },
    );
    gitDirty = dirtyRes.ok && dirtyRes.stdout.trim().length > 0;
  }

  const distMtimeMs = fs.existsSync(distEntryPath)
    ? fs.statSync(distEntryPath).mtimeMs
    : null;
  const latestSrcMtimeMs = getLatestMtimeRecursive(srcDirPath, '.ts');
  const distStale =
    distMtimeMs === null ||
    (latestSrcMtimeMs !== null && distMtimeMs < latestSrcMtimeMs);

  return {
    git_sha: gitSha,
    git_dirty: gitDirty,
    dist_entry_path: distEntryPath,
    dist_mtime_ms: distMtimeMs,
    latest_src_mtime_ms: latestSrcMtimeMs,
    dist_stale: distStale,
  };
}

export function filterCasesForSlot(
  allCases: BenchmarkCase[],
  slot: EvalSlotConfig,
  cliFilter?: { caseIds?: string[]; canaryOnly?: boolean },
): BenchmarkCase[] {
  return allCases.filter((c) => {
    if (cliFilter?.caseIds && cliFilter.caseIds.length > 0) {
      if (!cliFilter.caseIds.includes(c.case_id)) return false;
    }
    if (cliFilter?.canaryOnly && !c.canary) {
      return false;
    }
    const f = slot.case_filter;
    if (!f) return true;
    if (f.case_ids && f.case_ids.length > 0 && !f.case_ids.includes(c.case_id)) {
      return false;
    }
    if (f.langs && f.langs.length > 0 && !f.langs.includes(c.lang)) {
      return false;
    }
    if (
      f.categories &&
      f.categories.length > 0 &&
      !f.categories.includes(c.category)
    ) {
      return false;
    }
    if (f.canary_only && !c.canary) {
      return false;
    }
    if (f.multi_turn_only && c.turns.length < 2) {
      return false;
    }
    return true;
  });
}

function copyDirRecursive(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Copies warm cache seed into sandbox cache dir and refreshes `expiresAt` on
 * version === 2 cache envelopes (preserving `createdAt`) so FileJsonCache does
 * not unlink cross-day warm seeds on first read. Returns count of valid v2 entries.
 */
export function prepareWarmCacheSandbox(params: {
  sourceDir: string;
  targetCacheDir: string;
  nowMs: number;
}): { ok: boolean; validEntryCount: number; reason?: string } {
  const { sourceDir, targetCacheDir, nowMs } = params;
  fs.mkdirSync(targetCacheDir, { recursive: true });

  if (!fs.existsSync(sourceDir)) {
    return {
      ok: false,
      validEntryCount: 0,
      reason: `Warm cache seed directory does not exist: ${sourceDir}`,
    };
  }

  copyDirRecursive(sourceDir, targetCacheDir);

  let validEntryCount = 0;
  const validNamespaces = new Set(['pages', 'search', 'relations']);
  const renewInDir = (dir: string, depth: number): void => {
    if (depth > 1) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth === 0 && validNamespaces.has(entry.name)) {
          renewInDir(fullPath, depth + 1);
        }
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        try {
          const parsed = JSON.parse(
            fs.readFileSync(fullPath, 'utf8'),
          ) as Record<string, unknown>;
          if (
            parsed.version === 2 &&
            typeof parsed.ttlSeconds === 'number' &&
            parsed.ttlSeconds > 0 &&
            typeof parsed.createdAt === 'number'
          ) {
            parsed.expiresAt = nowMs + parsed.ttlSeconds * 1000;
            fs.writeFileSync(fullPath, JSON.stringify(parsed), 'utf8');
            validEntryCount += 1;
          }
        } catch {
          // skip corrupted JSON
        }
      }
    }
  };

  renewInDir(targetCacheDir, 0);

  if (validEntryCount === 0) {
    return {
      ok: false,
      validEntryCount: 0,
      reason: `Warm cache seed directory contains 0 valid v2 cache entries: ${sourceDir}`,
    };
  }

  return { ok: true, validEntryCount };
}

function readTraceEntries(tracePath: string): NormalizedTraceEntry[] {
  if (!fs.existsSync(tracePath)) return [];
  const raw = fs.readFileSync(tracePath, 'utf8').trim();
  if (!raw) return [];
  const entries: NormalizedTraceEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed) as NormalizedTraceEntry);
    } catch {
      // skip partial trailing line
    }
  }
  return entries;
}

function looksLikeFlatCacheRoot(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.isDirectory() &&
      (entry.name === 'pages' ||
        entry.name === 'search' ||
        entry.name === 'relations')
    ) {
      return true;
    }
    if (entry.isFile() && entry.name.endsWith('.json')) {
      return true;
    }
  }
  return false;
}

function resolveWarmSeedSourceDir(params: {
  slot: EvalSlotConfig;
  caseId: string;
  runDir: string;
  dataDir: string;
  warmFromPrevSlot?: string;
}): string | null {
  const { slot, caseId, runDir, dataDir, warmFromPrevSlot } = params;

  // CLI --warm-from-prev-slot takes highest precedence over matrix warm_from_slot
  if (warmFromPrevSlot) {
    const colonIdx = warmFromPrevSlot.indexOf(':');
    const looksLikeWindowsDrive = /^[A-Za-z]:[\\/]/.test(warmFromPrevSlot);
    if (colonIdx > 0 && !looksLikeWindowsDrive) {
      const prevRunId = warmFromPrevSlot.slice(0, colonIdx);
      const prevSlotId = warmFromPrevSlot.slice(colonIdx + 1);
      assertSafePathSegment(prevRunId, 'prev_run_id');
      assertSafePathSegment(prevSlotId, 'prev_slot_id');
      return path.join(
        dataDir,
        'runs',
        prevRunId,
        'warm-seeds',
        prevSlotId,
        caseId,
      );
    }
    const base = path.resolve(warmFromPrevSlot);
    const perCaseDir = path.join(base, caseId);
    if (fs.existsSync(perCaseDir)) return perCaseDir;
    return looksLikeFlatCacheRoot(base) ? base : perCaseDir;
  }

  if (slot.warm_from_slot) {
    assertSafePathSegment(slot.warm_from_slot, 'warm_from_slot');
    return path.join(runDir, 'warm-seeds', slot.warm_from_slot, caseId);
  }

  if (slot.warm_cache_seed) {
    const base = path.resolve(slot.warm_cache_seed);
    const perCaseDir = path.join(base, caseId);
    if (fs.existsSync(perCaseDir)) return perCaseDir;
    return looksLikeFlatCacheRoot(base) ? base : perCaseDir;
  }

  return null;
}

function normalizeTraceSequenceNumbers(tracePath: string): void {
  const entries = readTraceEntries(tracePath);
  if (entries.length === 0) return;
  let needsRewrite = false;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.seq !== i + 1) {
      needsRewrite = true;
      break;
    }
  }
  if (!needsRewrite) return;
  const renumbered = entries.map((entry, idx) => ({
    ...entry,
    seq: idx + 1,
  }));
  fs.writeFileSync(
    tracePath,
    `${renumbered.map((e) => JSON.stringify(e)).join('\n')}\n`,
    'utf8',
  );
}

export interface EvalRunnerOptions {
  matrix: EvalMatrixConfig;
  cases: BenchmarkCase[];
  adapters: Map<HarnessAdapterId, HarnessAdapter>;
  repoRoot: string;
  dataDir?: string;
  outDir?: string;
  runId?: string;
  resumeRunId?: string;
  allowFingerprintMismatch?: boolean;
  allowStaleDist?: boolean;
  allowGitWorkdir?: boolean;
  slotIds?: string[];
  caseIds?: string[];
  canaryOnly?: boolean;
  warmFromPrevSlot?: string;
  waitForWindow?: boolean;
  ignoreOffpeak?: boolean;
  noAudit?: boolean;
  allowL2Fallback?: boolean;
  keepSandbox?: boolean;
  forceUnlock?: boolean;
  skipContractSentinel?: boolean;
  dryRun?: boolean;
  clock?: EvalClock;
  rng?: () => number;
  inspectProcessFn?: (pid: number) => Promise<ProcessInspection>;
  distEntryPath?: string;
  srcDirPath?: string;
  gitShaOverride?: string;
  gitDirtyOverride?: boolean;
  onAuditRun?: (params: {
    runDir: string;
    matrix: EvalMatrixConfig;
    cases: BenchmarkCase[];
    pacer: ProviderPacer;
  }) => Promise<void>;
  onLog?: (msg: string) => void;
}

export interface EvalRunnerResult {
  exitCode: number;
  runId: string;
  runDir: string;
  paused: boolean;
  pausedReason?: string;
  executedKeys: string[];
  skippedKeys: string[];
  missingWarmSeedKeys: string[];
  blockedSlots: Array<{ slot_id: string; reason: string }>;
  sentinelReports: SentinelAdapterReport[];
}

function makeDefaultRunId(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    d.getFullYear(),
    pad(d.getMonth() + 1),
    pad(d.getDate()),
    '-',
    pad(d.getHours()),
    pad(d.getMinutes()),
    pad(d.getSeconds()),
  ].join('');
}

function loadCheckpoint(checkpointPath: string, runId: string): RunCheckpoint {
  if (!fs.existsSync(checkpointPath)) {
    return {
      schema_version: '1.0',
      run_id: runId,
      completed_keys: [],
      updated_at: new Date().toISOString(),
    };
  }
  return JSON.parse(fs.readFileSync(checkpointPath, 'utf8')) as RunCheckpoint;
}

function saveCheckpoint(checkpointPath: string, cp: RunCheckpoint): void {
  fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
  fs.writeFileSync(checkpointPath, JSON.stringify(cp, null, 2), 'utf8');
}

export async function runEvalMatrix(
  options: EvalRunnerOptions,
): Promise<EvalRunnerResult> {
  const clock = options.clock ?? systemEvalClock;
  const rng = options.rng ?? Math.random;
  const pacer = new ProviderPacer({ clock, rng });
  const log = options.onLog ?? ((msg: string) => console.log(msg));
  const dataDir = resolveEvalDataDir(options.dataDir);
  const runId =
    options.resumeRunId ?? options.runId ?? makeDefaultRunId(clock.now());
  assertSafePathSegment(runId, 'run_id');

  const runDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(dataDir, 'runs', runId);
  const sandboxesRoot = path.join(dataDir, 'sandboxes', runId);

  // === Pre-flight 2: Git worktree boundary guard ===
  assertOutsideGitWorktree(dataDir, {
    allowGitWorkdir: options.allowGitWorkdir,
  });
  assertOutsideGitWorktree(runDir, {
    allowGitWorkdir: options.allowGitWorkdir,
  });
  assertOutsideGitWorktree(sandboxesRoot, {
    allowGitWorkdir: options.allowGitWorkdir,
  });

  // === Pre-flight 1: Build & version fingerprint (+ --resume-run check) ===
  const fingerprint = await collectBuildFingerprint(options.repoRoot, {
    distEntryPath: options.distEntryPath,
    srcDirPath: options.srcDirPath,
    gitShaOverride: options.gitShaOverride,
    gitDirtyOverride: options.gitDirtyOverride,
  });

  if (fingerprint.dist_stale && !options.allowStaleDist) {
    throw new Error(
      `Build artifact ${fingerprint.dist_entry_path} is missing or older than src/. Run "npm run build" first (or pass --allow-stale-dist).`,
    );
  }

  const manifestPath = path.join(runDir, 'manifest.json');
  if (options.resumeRunId) {
    if (!fs.existsSync(manifestPath)) {
      throw new Error(
        `Cannot resume run "${options.resumeRunId}": manifest not found at ${manifestPath}.`,
      );
    }
    const prevManifest = JSON.parse(
      fs.readFileSync(manifestPath, 'utf8'),
    ) as RunManifest;
    const shaMismatch =
      prevManifest.fingerprint.git_sha !== fingerprint.git_sha;
    const distMismatch =
      prevManifest.fingerprint.dist_mtime_ms !== fingerprint.dist_mtime_ms;
    const dirtyMismatch =
      prevManifest.fingerprint.git_dirty !== fingerprint.git_dirty;
    if (
      (shaMismatch || distMismatch || dirtyMismatch) &&
      !options.allowFingerprintMismatch
    ) {
      throw new Error(
        `Resume fingerprint mismatch for run "${options.resumeRunId}": previous(sha=${prevManifest.fingerprint.git_sha}, dirty=${prevManifest.fingerprint.git_dirty}, dist_mtime=${prevManifest.fingerprint.dist_mtime_ms}) vs current(sha=${fingerprint.git_sha}, dirty=${fingerprint.git_dirty}, dist_mtime=${fingerprint.dist_mtime_ms}). Pass --allow-fingerprint-mismatch to override.`,
      );
    }
  }

  // Select slots
  const selectedSlots = options.matrix.slots.filter((s) => {
    if (s.harness_adapter === 'manual-import') return false;
    if (options.slotIds && options.slotIds.length > 0) {
      return options.slotIds.includes(s.slot_id);
    }
    return true;
  });

  if (selectedSlots.length === 0) {
    throw new Error('No executable slots matched the matrix / --slots filter.');
  }

  // === Pre-flight 5 (static validation): warm-live seed / warm_from_slot ordering ===
  const warmConsumersBySourceSlot = new Set<string>();
  const seenPriorSlots = new Set<string>();
  for (const slot of selectedSlots) {
    const slotCases = filterCasesForSlot(options.cases, slot, {
      caseIds: options.caseIds,
      canaryOnly: options.canaryOnly,
    });
    const needsWarm =
      slot.cache_mode === 'warm-live' ||
      slotCases.some((c) => c.cache_mode_override === 'warm-live');

    if (needsWarm) {
      const hasWarmSource =
        Boolean(slot.warm_cache_seed) ||
        Boolean(slot.warm_from_slot) ||
        Boolean(options.warmFromPrevSlot);
      if (!hasWarmSource) {
        throw new Error(
          `Slot "${slot.slot_id}" requires warm-live cache but specifies neither warm_cache_seed, warm_from_slot, nor --warm-from-prev-slot.`,
        );
      }
      if (slot.warm_from_slot && !options.warmFromPrevSlot) {
        if (!seenPriorSlots.has(slot.warm_from_slot)) {
          const existingWarmDir = path.join(
            runDir,
            'warm-seeds',
            slot.warm_from_slot,
          );
          if (!options.resumeRunId || !fs.existsSync(existingWarmDir)) {
            throw new Error(
              `Slot "${slot.slot_id}" references warm_from_slot="${slot.warm_from_slot}", which has not run earlier in this batch.`,
            );
          }
        }
        warmConsumersBySourceSlot.add(slot.warm_from_slot);
      }
    }
    seenPriorSlots.add(slot.slot_id);
  }

  // === Pre-flight 3: Credentials, source governance guards, reachable judge keys & decoupled env ===
  const { env: evalEnv, secrets } = loadEvalEnv(dataDir);
  const missingEnvVars = new Set<string>();
  const slotPolicies = new Map<string, ResolvedSlotProviderPolicy>();
  const activeOffpeakWindows: Array<{
    source: string;
    window: EvalOffpeakWindow;
  }> = [];
  const seenWindowKeys = new Set<string>();
  const addOffpeakWindow = (
    source: string,
    win: EvalOffpeakWindow | undefined,
  ): void => {
    if (!win) return;
    const key = `${win.start}|${win.end}|${Boolean(win.weekend_all_day)}`;
    if (seenWindowKeys.has(key)) return;
    seenWindowKeys.add(key);
    activeOffpeakWindows.push({ source, window: win });
  };

  const slotsWithCases = selectedSlots.filter(
    (s) =>
      filterCasesForSlot(options.cases, s, {
        caseIds: options.caseIds,
        canaryOnly: options.canaryOnly,
      }).length > 0,
  );

  for (const slot of slotsWithCases) {
    const slotPolicy = resolveSlotProviderPolicy(slot, options.matrix, evalEnv);
    assertSlotHarnessAllowed(slot, slotPolicy);
    slotPolicies.set(slot.slot_id, slotPolicy);
    addOffpeakWindow(`provider:${slotPolicy.providerId}`, slotPolicy.offpeakWindow);

    if (!evalEnv[slotPolicy.apiKeyEnv]) {
      missingEnvVars.add(slotPolicy.apiKeyEnv);
    }
    if (slot.base_url_env && !slot.base_url && !evalEnv[slot.base_url_env]) {
      missingEnvVars.add(slot.base_url_env);
    } else if (
      slotPolicy.baseUrlEnv &&
      !slotPolicy.baseUrl &&
      !evalEnv[slotPolicy.baseUrlEnv]
    ) {
      missingEnvVars.add(slotPolicy.baseUrlEnv);
    }

    if (!options.noAudit) {
      const l3Target = resolveL3TargetForSlot(
        slot,
        options.matrix.judge,
        options.matrix.providers,
        evalEnv,
      );
      const l3Role = l3Target.isSecondary ? 'l3_secondary' : 'l3_primary';
      const l3ApiKey = evalEnv[l3Target.apiKeyEnv];
      assertDirectHttpJudgeAllowed({
        role: l3Role,
        protocol: l3Target.protocol,
        billingMode: l3Target.billingMode,
        providerId: l3Target.providerId,
        baseUrl: l3Target.baseUrl,
        apiKey: l3ApiKey,
      });
      if (!l3ApiKey) {
        missingEnvVars.add(l3Target.apiKeyEnv);
      }
      const l3ProviderRef = l3Target.isSecondary
        ? options.matrix.judge.l3_generative.secondary_provider
        : options.matrix.judge.l3_generative.provider;
      if (l3ProviderRef && options.matrix.providers?.[l3ProviderRef]?.offpeak_window) {
        addOffpeakWindow(
          `judge:${l3Role}:${l3ProviderRef}`,
          options.matrix.providers[l3ProviderRef]!.offpeak_window,
        );
      }
    }
  }

  if (!options.noAudit) {
    const d2Policy = resolveDecision2Policy({
      judgeConfig: options.matrix.judge,
      providers: options.matrix.providers,
      evalEnv,
    });
    addOffpeakWindow(`judge:l2_decision2:${d2Policy.providerId}`, d2Policy.offpeakWindow);
  }

  if (!options.noAudit && options.allowL2Fallback && options.matrix.judge.l2_fallback) {
    const fb = options.matrix.judge.l2_fallback;
    const fbPolicy = resolveJudgeTargetPolicy({
      role: 'l2_fallback',
      providerRef: fb.provider,
      protocol: fb.protocol,
      baseUrl: fb.base_url,
      apiKeyEnv: fb.api_key_env,
      useProxy: fb.use_proxy,
      judgeConfig: options.matrix.judge,
      providers: options.matrix.providers,
      evalEnv,
    });
    assertDirectHttpJudgeAllowed({
      role: 'l2_fallback',
      protocol: fbPolicy.protocol,
      billingMode: fbPolicy.billingMode,
      providerId: fbPolicy.providerId,
      baseUrl: fbPolicy.baseUrl,
      apiKey: fbPolicy.apiKey,
    });
    addOffpeakWindow(`judge:l2_fallback:${fbPolicy.providerId}`, fbPolicy.offpeakWindow);
  }

  if (missingEnvVars.size > 0) {
    throw new Error(
      `Missing required environment variable(s) in OS env or ${path.join(dataDir, '.env.local')}: ${Array.from(missingEnvVars).join(', ')}`,
    );
  }

  // === Pre-flight 4: Source-level off-peak window gate (keep schedule.offpeak_window for legacy/inline slots) ===
  const hasProvidersRegistry = Boolean(
    options.matrix.providers &&
      Object.keys(options.matrix.providers).length > 0,
  );
  const hasInlineSlot = slotsWithCases.some((s) => !s.provider);
  if ((!hasProvidersRegistry || hasInlineSlot) && options.matrix.schedule.offpeak_window) {
    addOffpeakWindow('schedule', options.matrix.schedule.offpeak_window);
  }

  const ensureOffpeakWindow = async (): Promise<void> => {
    await waitForActiveOffpeakWindows({
      windows: activeOffpeakWindows,
      clock,
      waitForWindow: options.waitForWindow,
      ignoreOffpeak: options.ignoreOffpeak,
      log,
    });
  };
  await ensureOffpeakWindow();

  // === Pre-flight 6: Atomic runner lock (no wmic) ===
  const lockHandle = await acquireRunnerLock({
    dataDir,
    forceUnlock: options.forceUnlock,
    clock,
    inspectProcessFn: options.inspectProcessFn,
  });

  try {
    // === Pre-flight 7: Version drift & zero-LLM contract sentinel ===
    let activeSlots = selectedSlots;
    let sentinelReports: SentinelAdapterReport[] = [];
    const blockedSlots: Array<{ slot_id: string; reason: string }> = [];
    const harnessVersions: Record<string, string> = {};

    if (!options.skipContractSentinel) {
      const sentinel = await runContractSentinelForSlots({
        slots: slotsWithCases.length > 0 ? slotsWithCases : selectedSlots,
        adapters: options.adapters,
        dataDir,
        providers: options.matrix.providers,
        evalEnv,
      });
      sentinelReports = sentinel.reports;
      for (const [id, info] of sentinel.versionByAdapter.entries()) {
        harnessVersions[id] = info.version_fingerprint;
      }
      for (const b of sentinel.blockedSlots) {
        log(b.reason);
        blockedSlots.push({ slot_id: b.slot.slot_id, reason: b.reason });
      }
      activeSlots = sentinel.passedSlots;
      if (activeSlots.length === 0) {
        throw new Error(
          `All selected slots were blocked by contract sentinel:\n${blockedSlots.map((b) => `- ${b.slot_id}: ${b.reason}`).join('\n')}`,
        );
      }

      if (
        !options.noAudit &&
        judgeMatrixUsesDshCli({
          judgeConfig: options.matrix.judge,
          providers: options.matrix.providers,
          evalEnv,
        })
      ) {
        const judgeTransport = new DshJudgeTransport({
          clock,
          baseEnv: { ...process.env, ...evalEnv },
        });
        try {
          const judgeContract = await judgeTransport.verifyContract();
          if (!judgeContract.ok) {
            throw new Error(
              `[CONTRACT DRIFT] dsh-cli judge transport failed zero-tool contract check: ${judgeContract.checks
                .filter((c) => !c.ok)
                .map((c) => `${c.name}: ${c.detail}`)
                .join('; ')}`,
            );
          }
        } finally {
          await judgeTransport.close();
        }
      }
    }

    if (options.dryRun) {
      log(
        `[dry-run] Pre-flight passed for ${activeSlots.length} slot(s); no harness turns executed.`,
      );
      return {
        exitCode: 0,
        runId,
        runDir,
        paused: false,
        executedKeys: [],
        skippedKeys: [],
        missingWarmSeedKeys: [],
        blockedSlots,
        sentinelReports,
      };
    }

    // Write manifest (redacted) if starting a fresh run
    fs.mkdirSync(runDir, { recursive: true });
    if (!fs.existsSync(manifestPath)) {
      const manifest: RunManifest = {
        schema_version: '1.0',
        run_id: runId,
        created_at: new Date(clock.now()).toISOString(),
        fingerprint,
        harness_versions: harnessVersions,
        cli_options: {
          slots: options.slotIds ?? null,
          case_ids: options.caseIds ?? null,
          canary_only: Boolean(options.canaryOnly),
          ignore_offpeak: Boolean(options.ignoreOffpeak),
          wait_for_window: Boolean(options.waitForWindow),
        },
        matrix_snapshot: redactJsonObject(options.matrix, secrets),
      };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    }

    const checkpointPath = path.join(runDir, 'checkpoint.json');
    const checkpoint = loadCheckpoint(checkpointPath, runId);
    const completedSet = new Set(checkpoint.completed_keys);

    // Build flat serial work queue
    const queue: Array<{ slot: EvalSlotConfig; benchmarkCase: BenchmarkCase }> =
      [];
    for (const slot of activeSlots) {
      const matched = filterCasesForSlot(options.cases, slot, {
        caseIds: options.caseIds,
        canaryOnly: options.canaryOnly,
      });
      for (const benchmarkCase of matched) {
        queue.push({ slot, benchmarkCase });
      }
    }

    const executedKeys: string[] = [];
    const skippedKeys: string[] = [];
    const missingWarmSeedKeys: string[] = [];
    let consecutiveCooldownCases = 0;

    const proxyScriptPath = path.join(
      options.repoRoot,
      'eval',
      'mcp-trace-proxy.mjs',
    );
    const mcpServerEntryPath = fingerprint.dist_entry_path;

    for (let itemIdx = 0; itemIdx < queue.length; itemIdx++) {
      const { slot, benchmarkCase } = queue[itemIdx]!;
      const taskKey = `${slot.slot_id}::${benchmarkCase.case_id}`;

      if (completedSet.has(taskKey)) {
        skippedKeys.push(taskKey);
        continue;
      }

      await ensureOffpeakWindow();

      const adapter = options.adapters.get(slot.harness_adapter);
      if (!adapter) {
        throw new Error(`Adapter "${slot.harness_adapter}" not registered.`);
      }

      const slotPolicy =
        slotPolicies.get(slot.slot_id) ??
        resolveSlotProviderPolicy(slot, options.matrix, evalEnv);
      const effectiveCacheMode: CacheMode =
        benchmarkCase.cache_mode_override ?? slot.cache_mode;
      const artifactDir = path.join(
        runDir,
        'artifacts',
        slot.slot_id,
        benchmarkCase.case_id,
      );
      fs.mkdirSync(artifactDir, { recursive: true });

      const traceOutPath = path.join(artifactDir, 'mcp-trace.jsonl');
      const rawLogPath = path.join(artifactDir, 'raw-harness.log');
      const sandboxDir = path.join(
        sandboxesRoot,
        `${slot.slot_id}__${benchmarkCase.case_id}`,
      );
      const cacheDir = path.join(sandboxDir, 'cache');
      const cwd = path.join(sandboxDir, 'cwd');

      fs.rmSync(sandboxDir, { recursive: true, force: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      // Prepare cold or warm cache sandbox
      if (effectiveCacheMode === 'cold-live') {
        const entries = fs.readdirSync(cacheDir);
        if (entries.length !== 0) {
          throw new Error(
            `cold-live cache directory is not empty: ${cacheDir}`,
          );
        }
      } else {
        const seedSource = resolveWarmSeedSourceDir({
          slot,
          caseId: benchmarkCase.case_id,
          runDir,
          dataDir,
          warmFromPrevSlot: options.warmFromPrevSlot,
        });
        const prep = seedSource
          ? prepareWarmCacheSandbox({
              sourceDir: seedSource,
              targetCacheDir: cacheDir,
              nowMs: clock.now(),
            })
          : {
              ok: false,
              validEntryCount: 0,
              reason: 'No warm seed source resolved.',
            };

        if (!prep.ok) {
          log(
            `[runner] Skipping ${taskKey}: MISSING_WARM_SEED (${prep.reason})`,
          );
          const nowIso = new Date(clock.now()).toISOString();
          const meta: CaseArtifactMeta = {
            slot_id: slot.slot_id,
            case_id: benchmarkCase.case_id,
            harness_adapter: slot.harness_adapter,
            model_id: slot.model_id,
            skill_mode: slot.skill_mode,
            cache_mode: effectiveCacheMode,
            provider_trust: slotPolicy.providerTrust,
            harness_version: harnessVersions[slot.harness_adapter],
            started_at: nowIso,
            ended_at: nowIso,
            session_start_ts: clock.now(),
            sandbox_dir: sandboxDir,
            infra_error: 'MISSING_WARM_SEED',
          };
          fs.writeFileSync(
            path.join(artifactDir, 'meta.json'),
            JSON.stringify(meta, null, 2),
            'utf8',
          );
          fs.writeFileSync(
            path.join(artifactDir, 'turns.json'),
            JSON.stringify([], null, 2),
            'utf8',
          );
          fs.writeFileSync(traceOutPath, '', 'utf8');
          missingWarmSeedKeys.push(taskKey);
          completedSet.add(taskKey);
          checkpoint.completed_keys = Array.from(completedSet);
          checkpoint.updated_at = nowIso;
          saveCheckpoint(checkpointPath, checkpoint);
          if (!options.keepSandbox) {
            fs.rmSync(sandboxDir, { recursive: true, force: true });
          }
          continue;
        }
      }

      // Build MCP server env and unset env keys
      const mcpServerEnv: Record<string, string> = {};
      const unsetEnvKeys: string[] = [];
      for (const [k, v] of Object.entries(slot.mcp_server_env ?? {})) {
        if (v === null) {
          unsetEnvKeys.push(k);
        } else {
          mcpServerEnv[k] = v;
        }
      }

      const resolvedApiKey = evalEnv[slotPolicy.apiKeyEnv] ?? '';
      const resolvedBaseUrl = slotPolicy.baseUrl;

      const prepareCtx: AdapterPrepareContext = {
        runId,
        slot,
        benchmarkCase,
        sandboxDir,
        cacheDir,
        cwd,
        traceOutPath,
        repoRoot: options.repoRoot,
        proxyScriptPath,
        mcpServerEntryPath,
        mcpServerEnv,
        unsetEnvKeys,
        resolvedApiKey,
        resolvedApiKeyEnv: slotPolicy.apiKeyEnv,
        resolvedBaseUrl,
        endpointProtocol: slotPolicy.endpointProtocol,
        useProxy: slotPolicy.useProxy,
        resolvedProxyUrl: slotPolicy.proxyUrl,
        secrets,
        evalEnv,
      };

      // Reset trace file for fresh case execution
      fs.writeFileSync(traceOutPath, '', 'utf8');

      const sessionStartTs = clock.now();
      const startedAtIso = new Date(sessionStartTs).toISOString();
      const turns: TurnRecord[] = [];
      let caseTriggeredCooldown = false;
      let caseInfraError: string | null = null;
      let caseRealMcpCalls = 0;

      const session = await adapter.prepare(prepareCtx);
      const rawLogStream = fs.createWriteStream(rawLogPath, { flags: 'w' });
      try {
        let previousSessionId: string | null = null;
        for (let t = 0; t < benchmarkCase.turns.length; t++) {
          const turnIndex = t + 1;
          const turn = benchmarkCase.turns[t]!;
          const priorTracesCount = readTraceEntries(traceOutPath).length;

          log(
            `[runner] ${slot.slot_id} × ${benchmarkCase.case_id} (turn ${turnIndex}/${benchmarkCase.turns.length})`,
          );

          await pacer.waitBeforeCall(
            slotPolicy.providerId,
            slotPolicy.pacing,
          );

          const turnRecord = await adapter.runTurn({
            ctx: prepareCtx,
            session,
            turnIndex,
            turn,
            previousSessionId,
            timeoutSec:
              slot.harness_options?.run_budget_sec ??
              options.matrix.schedule.turn_timeout_sec,
            rawLogStream,
          });
          pacer.markCallFinished(slotPolicy.providerId);
          turns.push(turnRecord);
          if (turnRecord.session_id) {
            previousSessionId = turnRecord.session_id;
          }

          // Windows TerminateProcess fallback: record timeout metadata if turn timed out
          if (turnRecord.timed_out) {
            caseInfraError = 'TURN_TIMEOUT';
            const postTraces = readTraceEntries(traceOutPath);
            const turnNewTraces = postTraces.slice(priorTracesCount);
            const hasInterruptMarker = turnNewTraces.some(
              (tr) =>
                tr.parse_warning === 'INTERRUPTED_IN_FLIGHT' ||
                tr.parse_warning === 'TURN_TIMED_OUT',
            );
            if (!hasInterruptMarker) {
              const timeoutEntry: NormalizedTraceEntry = {
                seq: postTraces.length + 1,
                turn_index: turnIndex,
                rpc_id: `timeout-turn-${turnIndex}`,
                tool_name: '__turn_timeout__',
                arguments: {},
                start_ts: Date.parse(turnRecord.started_at) || clock.now(),
                end_ts: clock.now(),
                duration_ms: turnRecord.duration_ms,
                concurrent_in_flight: 0,
                response_bytes: 0,
                protocol_is_error: false,
                is_error: true,
                degraded: true,
                error_code: null,
                retry_after_seconds: null,
                warnings: [],
                sources_queried: [],
                cache_hit: null,
                fetched_at: null,
                game_versions_seen: [],
                sections_read: [],
                metadata_titles: [],
                urls_seen: [],
                parse_warning: 'TURN_TIMED_OUT',
              };
              fs.appendFileSync(
                traceOutPath,
                `${JSON.stringify(timeoutEntry)}\n`,
                'utf8',
              );
            }
          }

          // Per-turn protocol cooldown inspection
          const currentTraces = readTraceEntries(traceOutPath);
          const newTraces = currentTraces
            .slice(priorTracesCount)
            .filter((tr) => tr.tool_name !== '__turn_timeout__');
          caseRealMcpCalls += newTraces.length;

          const cooldownFrames = newTraces.filter(
            (tr) =>
              tr.error_code === 'RATE_LIMITED_COOLDOWN' ||
              tr.warnings.includes('BWIKI_API_COOLDOWN_ACTIVE') ||
              tr.warnings.includes('CIRCUIT_BREAKER_OPEN'),
          );

          const hasRateOrBwikiCooldown = cooldownFrames.some(
            (tr) =>
              tr.error_code === 'RATE_LIMITED_COOLDOWN' ||
              tr.warnings.includes('BWIKI_API_COOLDOWN_ACTIVE'),
          );
          if (hasRateOrBwikiCooldown) {
            caseTriggeredCooldown = true;
            const retryValues = cooldownFrames
              .map((tr) => tr.retry_after_seconds)
              .filter((v): v is number => typeof v === 'number' && v > 0);
            const maxRetryAfter =
              retryValues.length > 0 ? Math.max(...retryValues) : 180;
            const sleepSec =
              Math.max(
                maxRetryAfter,
                options.matrix.schedule.between_cases_delay_sec,
              ) + options.matrix.schedule.cooldown_buffer_sec;
            log(
              `[cooldown] Detected upstream cooldown in ${taskKey} turn ${turnIndex}; sleeping ${sleepSec}s before next turn/case.`,
            );
            await clock.sleep(sleepSec * 1000);
          } else if (
            caseTriggeredCooldown &&
            newTraces.length > 0 &&
            !turnRecord.timed_out &&
            turnRecord.exit_code === 0
          ) {
            // Self-healed on a subsequent healthy turn within the same case
            caseTriggeredCooldown = false;
          }

          if (
            turnRecord.timed_out ||
            turnRecord.exit_code !== 0 ||
            Boolean(turnRecord.infra_error)
          ) {
            if (!caseInfraError) {
              caseInfraError =
                turnRecord.infra_error ??
                `TURN_EXIT_${turnRecord.exit_code}`;
            }
            break;
          }
        }
      } finally {
        await adapter.cleanup(prepareCtx, session).catch(() => undefined);
        await new Promise<void>((resolve) => {
          rawLogStream.end(() => resolve());
        });
      }

      // Ensure monotonically increasing global seq across multi-turn trace entries
      normalizeTraceSequenceNumbers(traceOutPath);

      const endedAtIso = new Date(clock.now()).toISOString();
      const caseSecrets = Array.from(
        new Set([...secrets, ...(resolvedApiKey ? [resolvedApiKey] : [])]),
      );
      const meta: CaseArtifactMeta = {
        slot_id: slot.slot_id,
        case_id: benchmarkCase.case_id,
        harness_adapter: slot.harness_adapter,
        model_id: slot.model_id,
        skill_mode: slot.skill_mode,
        cache_mode: effectiveCacheMode,
        provider_trust: slotPolicy.providerTrust,
        harness_version: harnessVersions[slot.harness_adapter],
        ...(slot.harness_options ? { harness_options: slot.harness_options } : {}),
        started_at: startedAtIso,
        ended_at: endedAtIso,
        session_start_ts: sessionStartTs,
        sandbox_dir: sandboxDir,
        infra_error: caseInfraError,
      };
      fs.writeFileSync(
        path.join(artifactDir, 'meta.json'),
        JSON.stringify(redactJsonObject(meta, caseSecrets), null, 2),
        'utf8',
      );
      fs.writeFileSync(
        path.join(artifactDir, 'turns.json'),
        JSON.stringify(redactJsonObject(turns, caseSecrets), null, 2),
        'utf8',
      );

      // Archive cache for downstream warm_from_slot only when case completed without infra crash
      if (warmConsumersBySourceSlot.has(slot.slot_id) && caseInfraError === null) {
        const warmDest = path.join(
          runDir,
          'warm-seeds',
          slot.slot_id,
          benchmarkCase.case_id,
        );
        fs.rmSync(warmDest, { recursive: true, force: true });
        copyDirRecursive(cacheDir, warmDest);
      }

      if (!options.keepSandbox) {
        fs.rmSync(sandboxDir, { recursive: true, force: true });
      }

      executedKeys.push(taskKey);
      completedSet.add(taskKey);
      checkpoint.completed_keys = Array.from(completedSet);
      checkpoint.updated_at = endedAtIso;

      // Update consecutive cooldown counter with self-healing reset (ignore pure infra crash with 0 MCP calls)
      if (caseTriggeredCooldown) {
        consecutiveCooldownCases += 1;
      } else if (caseInfraError === null || caseRealMcpCalls > 0) {
        consecutiveCooldownCases = 0;
      }

      if (
        consecutiveCooldownCases >=
        options.matrix.schedule.max_consecutive_cooldown_cases
      ) {
        const reason = `Paused after ${consecutiveCooldownCases} consecutive cooldown case(s) (threshold=${options.matrix.schedule.max_consecutive_cooldown_cases}). Resume later with --resume-run ${runId}.`;
        checkpoint.paused_reason = reason;
        saveCheckpoint(checkpointPath, checkpoint);
        log(`[cooldown] ${reason}`);
        return {
          exitCode: 2,
          runId,
          runDir,
          paused: true,
          pausedReason: reason,
          executedKeys,
          skippedKeys,
          missingWarmSeedKeys,
          blockedSlots,
          sentinelReports,
        };
      }

      delete checkpoint.paused_reason;
      saveCheckpoint(checkpointPath, checkpoint);

      // Normal inter-case spacing decoupled across Layer A (Wiki cold-live) and Layer B (ProviderPacer)
      const nextPending = queue
        .slice(itemIdx + 1)
        .find(
          (q) => !completedSet.has(`${q.slot.slot_id}::${q.benchmarkCase.case_id}`),
        );
      if (nextPending) {
        const nextCacheMode: CacheMode =
          nextPending.benchmarkCase.cache_mode_override ??
          nextPending.slot.cache_mode;
        const baseWikiSec =
          nextCacheMode === 'cold-live'
            ? options.matrix.schedule.between_cases_delay_sec
            : (options.matrix.schedule.warm_between_cases_delay_sec ??
              (hasProvidersRegistry
                ? 0
                : options.matrix.schedule.between_cases_delay_sec));
        let wikiWaitMs = 0;
        if (!caseTriggeredCooldown && baseWikiSec > 0) {
          const legacyJitterSec =
            !hasProvidersRegistry &&
            options.matrix.schedule.between_cases_jitter_sec
              ? options.matrix.schedule.between_cases_jitter_sec
              : 0;
          const jitterMs =
            legacyJitterSec > 0 ? rng() * legacyJitterSec * 1000 : 0;
          wikiWaitMs = Math.ceil(baseWikiSec * 1000 + jitterMs);
        }
        const nextSlotPolicy =
          slotPolicies.get(nextPending.slot.slot_id) ??
          resolveSlotProviderPolicy(nextPending.slot, options.matrix, evalEnv);
        const providerWaitMs = pacer.computeRemainingWaitMs(
          nextSlotPolicy.providerId,
          nextSlotPolicy.pacing,
        );
        const totalWaitMs = Math.max(wikiWaitMs, providerWaitMs);
        if (totalWaitMs > 0) {
          await clock.sleep(totalWaitMs);
        }
      }
    }

    if (!options.noAudit && options.onAuditRun) {
      await ensureOffpeakWindow();
      await options.onAuditRun({
        runDir,
        matrix: options.matrix,
        cases: options.cases,
        pacer,
      });
    }

    return {
      exitCode: 0,
      runId,
      runDir,
      paused: false,
      executedKeys,
      skippedKeys,
      missingWarmSeedKeys,
      blockedSlots,
      sentinelReports,
    };
  } finally {
    lockHandle.release();
  }
}
