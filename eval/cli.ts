import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeAdapter } from './adapters/claude-code.js';
import { DshAdapter } from './adapters/dsh.js';
import { HermesAdapter } from './adapters/hermes.js';
import {
  importManualCase,
  markManualCursor,
} from './adapters/manual-import.js';
import type { HarnessAdapter } from './adapters/types.js';
import { DshJudgeTransport } from './auditor/dsh-judge-transport.js';
import { auditRunDirectory } from './auditor/pipeline.js';
import {
  buildRunSummary,
  renderDesensitizedMilestoneSummary,
} from './auditor/report.js';
import {
  assertOutsideGitWorktree,
  loadBenchmarkCases,
  loadEvalEnv,
  loadMatrixConfig,
  resolveEvalDataDir,
} from './config-loader.js';
import { judgeMatrixUsesDshCli } from './provider-policy.js';
import { runEvalMatrix } from './runner.js';
import { runContractSentinelForSlots } from './sentinel.js';
import type {
  BenchmarkCase,
  CaseAuditVerdict,
  HarnessAdapterId,
} from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

interface ParsedCliArgs {
  command: string;
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const command = argv[0] ?? 'help';
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const name = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      const arr = flags.get(name) ?? [];
      arr.push(val);
      flags.set(name, arr);
      continue;
    }
    const name = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      const arr = flags.get(name) ?? [];
      arr.push(next);
      flags.set(name, arr);
      i += 1;
    } else {
      booleans.add(name);
    }
  }
  return { command, flags, booleans };
}

function getFlag(parsed: ParsedCliArgs, name: string): string | undefined {
  return parsed.flags.get(name)?.[0];
}

function getCsvFlag(parsed: ParsedCliArgs, name: string): string[] | undefined {
  const vals = parsed.flags.get(name);
  if (!vals || vals.length === 0) return undefined;
  return vals
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

function createDefaultAdapters(): Map<HarnessAdapterId, HarnessAdapter> {
  const map = new Map<HarnessAdapterId, HarnessAdapter>();
  const cc = new ClaudeCodeAdapter();
  const dsh = new DshAdapter();
  const hermes = new HermesAdapter();
  map.set(cc.id, cc);
  map.set(dsh.id, dsh);
  map.set(hermes.id, hermes);
  return map;
}

function loadCombinedCases(parsed: ParsedCliArgs): BenchmarkCase[] {
  const casesPath = getFlag(parsed, 'cases');
  if (!casesPath) {
    throw new Error('Missing required --cases <cases.json> option.');
  }
  const cases: BenchmarkCase[] = [...loadBenchmarkCases(casesPath)];
  const privateCasesPath = getFlag(parsed, 'private-cases');
  if (privateCasesPath) {
    cases.push(...loadBenchmarkCases(privateCasesPath, { markPrivate: true }));
  }
  return cases;
}

function handleImportManual(parsed: ParsedCliArgs): void {
  const allowGitWorkdir = parsed.booleans.has('allow-git-workdir');
  const traceFile = getFlag(parsed, 'trace-file');
  const dataDir = getFlag(parsed, 'data-dir');

  if (parsed.booleans.has('mark-cursor')) {
    const turnStr = getFlag(parsed, 'turn') ?? '1';
    const turnIndex = Number.parseInt(turnStr, 10);
    const res = markManualCursor({
      turnIndex,
      traceFile,
      dataDir,
      allowGitWorkdir,
    });
    console.log(
      `Marked manual cursor for turn ${turnIndex} at offset=${res.offsetBytes} (${res.cursorFile})`,
    );
    return;
  }

  const caseId = getFlag(parsed, 'case');
  const casesPath = getFlag(parsed, 'cases');
  const outRunDir = getFlag(parsed, 'out-run-dir');
  if (!caseId || !casesPath || !outRunDir) {
    throw new Error(
      'import-manual requires --case <id> --cases <cases.json> --out-run-dir <dir> --turn-file <1:path.md>',
    );
  }

  const allCases = loadBenchmarkCases(casesPath);
  const benchmarkCase = allCases.find((c) => c.case_id === caseId);
  if (!benchmarkCase) {
    throw new Error(`Case "${caseId}" not found in ${casesPath}`);
  }

  const turnFiles = new Map<number, string>();
  for (const rawSpec of parsed.flags.get('turn-file') ?? []) {
    const match = rawSpec.match(/^([1-9]\d*):(.+)$/);
    if (!match) {
      throw new Error(
        `Invalid --turn-file format "${rawSpec}". Expected "<turnIndex>:<filePath>" (e.g. "1:turn-01.md").`,
      );
    }
    const turnIdx = Number.parseInt(match[1]!, 10);
    const filePath = match[2]!;
    if (turnFiles.has(turnIdx)) {
      throw new Error(`Duplicate --turn-file for turn ${turnIdx}.`);
    }
    turnFiles.set(turnIdx, filePath);
  }

  const rawSkillMode = getFlag(parsed, 'skill-mode');
  if (
    rawSkillMode &&
    rawSkillMode !== 'pure_mcp' &&
    rawSkillMode !== 'mcp_skill'
  ) {
    throw new Error(
      `Invalid --skill-mode "${rawSkillMode}". Expected "pure_mcp" or "mcp_skill".`,
    );
  }
  const rawCacheMode = getFlag(parsed, 'cache-mode');
  if (
    rawCacheMode &&
    rawCacheMode !== 'cold-live' &&
    rawCacheMode !== 'warm-live'
  ) {
    throw new Error(
      `Invalid --cache-mode "${rawCacheMode}". Expected "cold-live" or "warm-live".`,
    );
  }

  const res = importManualCase({
    benchmarkCase,
    turnFiles,
    outRunDir,
    slotId: getFlag(parsed, 'slot-id'),
    modelId: getFlag(parsed, 'model'),
    skillMode:
      (rawSkillMode as 'pure_mcp' | 'mcp_skill' | undefined) ?? 'pure_mcp',
    cacheMode:
      (rawCacheMode as 'cold-live' | 'warm-live' | undefined) ?? 'cold-live',
    traceFile,
    dataDir,
    allowGitWorkdir,
  });

  console.log(
    `Imported manual case "${caseId}" (${res.turnCount} turns, ${res.traceCount} trace frames) -> ${res.artifactDir}`,
  );
}

async function handleAudit(parsed: ParsedCliArgs): Promise<void> {
  const runDir = getFlag(parsed, 'run-dir');
  if (!runDir) {
    throw new Error('audit requires --run-dir <dir> and --cases <cases.json>');
  }

  const allowGitWorkdir = parsed.booleans.has('allow-git-workdir');
  assertOutsideGitWorktree(runDir, { allowGitWorkdir });

  const cases = loadCombinedCases(parsed);
  const configPath = getFlag(parsed, 'config');
  const matrix = configPath ? loadMatrixConfig(configPath) : null;
  const sampleRateStr = getFlag(parsed, 'l3-sample-rate');
  const l3SampleRate = sampleRateStr ? Number.parseFloat(sampleRateStr) : 0;

  const { summary } = await auditRunDirectory({
    runDir,
    cases,
    matrix,
    dataDir: getFlag(parsed, 'data-dir'),
    allowL2Fallback: parsed.booleans.has('allow-l2-fallback'),
    allowFreeTierPrivateL2: parsed.booleans.has('allow-free-tier-private-l2'),
    l3SampleRate: Number.isFinite(l3SampleRate) ? l3SampleRate : 0,
    reAudit: parsed.booleans.has('re-audit'),
    ignoreOffpeak: parsed.booleans.has('ignore-offpeak'),
    waitForWindow: parsed.booleans.has('wait-for-window'),
  });

  console.log(
    `Audited ${summary.total_cases} case(s) in ${runDir} (PASS=${summary.counts.PASS}, PASS_RECOVERY=${summary.counts.PASS_RECOVERY}, WARN=${summary.counts.WARN}, FAIL=${summary.counts.FAIL}, INFRA=${summary.counts.INFRA_ERROR}, UNVERIFIED_L1_ONLY=${summary.counts.UNVERIFIED_L1_ONLY})`,
  );
}

async function handleRun(parsed: ParsedCliArgs): Promise<void> {
  const configPath = getFlag(parsed, 'config');
  if (!configPath) {
    throw new Error('run requires --config <matrix.yaml> and --cases <cases.json>');
  }
  const matrix = loadMatrixConfig(configPath);
  const cases = loadCombinedCases(parsed);
  const adapters = createDefaultAdapters();

  const sampleRateStr = getFlag(parsed, 'l3-sample-rate');
  const l3SampleRate = sampleRateStr ? Number.parseFloat(sampleRateStr) : 0;
  const dataDir = getFlag(parsed, 'data-dir');

  const result = await runEvalMatrix({
    matrix,
    cases,
    adapters,
    repoRoot: REPO_ROOT,
    dataDir,
    outDir: getFlag(parsed, 'out-dir'),
    runId: getFlag(parsed, 'run-id'),
    resumeRunId: getFlag(parsed, 'resume-run'),
    allowFingerprintMismatch: parsed.booleans.has('allow-fingerprint-mismatch'),
    allowStaleDist: parsed.booleans.has('allow-stale-dist'),
    allowGitWorkdir: parsed.booleans.has('allow-git-workdir'),
    slotIds: getCsvFlag(parsed, 'slots'),
    caseIds: getCsvFlag(parsed, 'case-ids'),
    canaryOnly: parsed.booleans.has('canary-only'),
    warmFromPrevSlot: getFlag(parsed, 'warm-from-prev-slot'),
    waitForWindow: parsed.booleans.has('wait-for-window'),
    ignoreOffpeak: parsed.booleans.has('ignore-offpeak'),
    noAudit: parsed.booleans.has('no-audit'),
    allowL2Fallback: parsed.booleans.has('allow-l2-fallback'),
    keepSandbox: parsed.booleans.has('keep-sandbox'),
    forceUnlock: parsed.booleans.has('force-unlock'),
    skipContractSentinel: parsed.booleans.has('skip-contract-sentinel'),
    dryRun: parsed.booleans.has('dry-run'),
    onAuditRun: async ({ runDir, pacer }) => {
      const { summary } = await auditRunDirectory({
        runDir,
        cases,
        matrix,
        dataDir,
        allowL2Fallback: parsed.booleans.has('allow-l2-fallback'),
        allowFreeTierPrivateL2: parsed.booleans.has('allow-free-tier-private-l2'),
        l3SampleRate: Number.isFinite(l3SampleRate) ? l3SampleRate : 0,
        reAudit: true,
        ignoreOffpeak: parsed.booleans.has('ignore-offpeak'),
        waitForWindow: parsed.booleans.has('wait-for-window'),
        pacer,
      });
      console.log(
        `[audit] Completed ${summary.total_cases} case(s): PASS=${summary.counts.PASS}, PASS_RECOVERY=${summary.counts.PASS_RECOVERY}, WARN=${summary.counts.WARN}, FAIL=${summary.counts.FAIL}, INFRA=${summary.counts.INFRA_ERROR}, UNVERIFIED_L1_ONLY=${summary.counts.UNVERIFIED_L1_ONLY}`,
      );
    },
  });

  console.log(
    `[run] Finished run_id=${result.runId} (executed=${result.executedKeys.length}, skipped=${result.skippedKeys.length}, missing_warm_seed=${result.missingWarmSeedKeys.length}, paused=${result.paused}) -> ${result.runDir}`,
  );
  if (result.exitCode !== 0) {
    process.exitCode = result.exitCode;
  }
}

async function handleDoctor(parsed: ParsedCliArgs): Promise<void> {
  const configPath = getFlag(parsed, 'config');
  const dataDir = resolveEvalDataDir(getFlag(parsed, 'data-dir'));
  const adapters = createDefaultAdapters();
  const forceVerify = parsed.booleans.has('verify-contracts');

  const { env: evalEnv } = loadEvalEnv(dataDir);
  const loadedMatrix = configPath ? loadMatrixConfig(configPath) : null;
  const slots = loadedMatrix
    ? loadedMatrix.slots.filter((s) => s.harness_adapter !== 'manual-import')
    : [
        {
          slot_id: 'doctor-claude-code',
          harness_adapter: 'claude-code' as const,
          model_id: 'default',
          api_key_env: 'DOCTOR',
          provider_trust: 'direct_official' as const,
          skill_mode: 'pure_mcp' as const,
          cache_mode: 'cold-live' as const,
        },
        {
          slot_id: 'doctor-hermes',
          harness_adapter: 'hermes' as const,
          model_id: 'default',
          provider_name: 'custom',
          api_key_env: 'DOCTOR',
          provider_trust: 'direct_official' as const,
          skill_mode: 'pure_mcp' as const,
          cache_mode: 'cold-live' as const,
        },
        {
          slot_id: 'doctor-dsh-a',
          harness_adapter: 'dsh' as const,
          provider_name: 'deepseek-official',
          model_id: 'deepseek-flash',
          api_key_env: 'DOCTOR',
          provider_trust: 'direct_official' as const,
          skill_mode: 'pure_mcp' as const,
          cache_mode: 'cold-live' as const,
        },
        {
          slot_id: 'doctor-dsh-b',
          harness_adapter: 'dsh' as const,
          provider_name: 'deepseek-official',
          model_id: 'deepseek-flash',
          api_key_env: 'DOCTOR',
          provider_trust: 'direct_official' as const,
          skill_mode: 'mcp_skill' as const,
          cache_mode: 'warm-live' as const,
        },
      ];

  if (
    loadedMatrix &&
    !slots.some((s) => s.harness_adapter === 'dsh') &&
    judgeMatrixUsesDshCli({
      judgeConfig: loadedMatrix.judge,
      providers: loadedMatrix.providers,
      evalEnv,
    })
  ) {
    slots.push({
      slot_id: 'doctor-dsh-judge-transport',
      harness_adapter: 'dsh',
      provider_name: 'deepseek-official',
      model_id: 'deepseek-flash',
      api_key_env: 'DOCTOR',
      provider_trust: 'direct_official',
      skill_mode: 'pure_mcp',
      cache_mode: 'warm-live',
    });
  }

  const needsDshJudgeCheck =
    Boolean(loadedMatrix) &&
    judgeMatrixUsesDshCli({
      judgeConfig: loadedMatrix!.judge,
      providers: loadedMatrix!.providers,
      evalEnv,
    });

  const { reports, blockedSlots } = await runContractSentinelForSlots({
    slots,
    adapters,
    dataDir,
    providers: loadedMatrix?.providers,
    evalEnv,
    forceVerify,
  });

  for (const rep of reports) {
    console.log(
      `[doctor] ${rep.adapter_id}: status=${rep.status}, version=${rep.version_info.version_fingerprint}, binary=${rep.version_info.binary_path}`,
    );
    if (rep.drift_message) {
      console.error(rep.drift_message);
    }
  }
  for (const b of blockedSlots) {
    console.warn(`[doctor] blocked slot ${b.slot.slot_id}: ${b.reason}`);
  }
  let judgeTransportFailed = false;
  if (needsDshJudgeCheck) {
    const judgeTransport = new DshJudgeTransport({
      baseEnv: { ...process.env, ...evalEnv },
    });
    try {
      const check = await judgeTransport.verifyContract();
      console.log(
        `[doctor] dsh-cli judge transport: ok=${check.ok} (${check.checks.map((c) => `${c.name}=${c.ok}`).join(', ')})`,
      );
      if (!check.ok) {
        judgeTransportFailed = true;
        for (const c of check.checks.filter((item) => !item.ok)) {
          console.error(`  - ${c.name}: ${c.detail}`);
        }
      }
    } finally {
      await judgeTransport.close();
    }
  }
  if (judgeTransportFailed || reports.some((r) => r.status === 'drift_failed')) {
    process.exitCode = 1;
  }
}

function handleExportSummary(parsed: ParsedCliArgs): void {
  const runDir = getFlag(parsed, 'run-dir');
  const outPath = getFlag(parsed, 'out');
  if (!runDir || !outPath) {
    throw new Error(
      'export-summary requires --run-dir <dir> and --out <summary.md>',
    );
  }

  const artifactsRoot = path.join(path.resolve(runDir), 'artifacts');
  if (!fs.existsSync(artifactsRoot)) {
    throw new Error(`No artifacts directory found under ${runDir}`);
  }

  const verdicts: CaseAuditVerdict[] = [];
  for (const slotEntry of fs.readdirSync(artifactsRoot, {
    withFileTypes: true,
  })) {
    if (!slotEntry.isDirectory()) continue;
    const slotDir = path.join(artifactsRoot, slotEntry.name);
    for (const caseEntry of fs.readdirSync(slotDir, {
      withFileTypes: true,
    })) {
      if (!caseEntry.isDirectory()) continue;
      const verdictPath = path.join(slotDir, caseEntry.name, 'verdict.json');
      if (fs.existsSync(verdictPath)) {
        verdicts.push(
          JSON.parse(fs.readFileSync(verdictPath, 'utf8')) as CaseAuditVerdict,
        );
      }
    }
  }

  if (verdicts.length === 0) {
    throw new Error(
      `No verdict.json files found under ${artifactsRoot}. Run "eval audit" before exporting summary.`,
    );
  }

  const runId = path.basename(path.resolve(runDir));
  const summary = buildRunSummary(runId, verdicts);
  const md = renderDesensitizedMilestoneSummary({
    summary,
    verdicts,
    allowUnverified: parsed.booleans.has('allow-unverified'),
  });

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(outPath), md, 'utf8');
  console.log(
    `Exported desensitized summary (${verdicts.length} cases) -> ${outPath}`,
  );
}

function printUsage(): void {
  console.log(
    [
      'Usage: npm run eval -- <command> [options]',
      '',
      'Available commands:',
      '  run             Execute serial benchmark matrix with sentinel, cooldown & audit',
      '  audit           Run L1 -> L2 -> L3 audit pipeline over a run directory',
      '  doctor          Probe harness versions and run zero-LLM contract checks',
      '  import-manual   Mark trace cursor or import manual Cherry Studio transcripts',
      '  export-summary  Export desensitized milestone summary markdown',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  switch (parsed.command) {
    case 'run':
      await handleRun(parsed);
      break;
    case 'audit':
      await handleAudit(parsed);
      break;
    case 'doctor':
      await handleDoctor(parsed);
      break;
    case 'import-manual':
      handleImportManual(parsed);
      break;
    case 'export-summary':
      handleExportSummary(parsed);
      break;
    case 'help':
    case '--help':
    case '-h':
      printUsage();
      break;
    default:
      throw new Error(`Unknown eval command: "${parsed.command}"`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
