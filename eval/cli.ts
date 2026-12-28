import fs from 'node:fs';
import path from 'node:path';
import {
  importManualCase,
  markManualCursor,
} from './adapters/manual-import.js';
import { runL1Audit, synthesizeOverallStatus } from './auditor/l1-rules.js';
import {
  buildRunSummary,
  renderDesensitizedMilestoneSummary,
  writeRunReports,
} from './auditor/report.js';
import {
  assertOutsideGitWorktree,
  loadBenchmarkCases,
  loadMatrixConfig,
} from './config-loader.js';
import type {
  BenchmarkCase,
  CaseArtifactMeta,
  CaseAuditVerdict,
  EvalSlotConfig,
  NormalizedTraceEntry,
  TurnRecord,
} from './types.js';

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

function readJsonLines<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as T);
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
  if (rawSkillMode && rawSkillMode !== 'pure_mcp' && rawSkillMode !== 'mcp_skill') {
    throw new Error(`Invalid --skill-mode "${rawSkillMode}". Expected "pure_mcp" or "mcp_skill".`);
  }
  const rawCacheMode = getFlag(parsed, 'cache-mode');
  if (rawCacheMode && rawCacheMode !== 'cold-live' && rawCacheMode !== 'warm-live') {
    throw new Error(`Invalid --cache-mode "${rawCacheMode}". Expected "cold-live" or "warm-live".`);
  }

  const res = importManualCase({
    benchmarkCase,
    turnFiles,
    outRunDir,
    slotId: getFlag(parsed, 'slot-id'),
    modelId: getFlag(parsed, 'model'),
    skillMode: (rawSkillMode as 'pure_mcp' | 'mcp_skill' | undefined) ?? 'pure_mcp',
    cacheMode: (rawCacheMode as 'cold-live' | 'warm-live' | undefined) ?? 'cold-live',
    traceFile,
    dataDir,
    allowGitWorkdir,
  });

  console.log(
    `Imported manual case "${caseId}" (${res.turnCount} turns, ${res.traceCount} trace frames) -> ${res.artifactDir}`,
  );
}

function handleAudit(parsed: ParsedCliArgs): void {
  const runDir = getFlag(parsed, 'run-dir');
  const casesPath = getFlag(parsed, 'cases');
  if (!runDir || !casesPath) {
    throw new Error('audit requires --run-dir <dir> and --cases <cases.json>');
  }

  const allowGitWorkdir = parsed.booleans.has('allow-git-workdir');
  assertOutsideGitWorktree(runDir, { allowGitWorkdir });

  const cases: BenchmarkCase[] = [...loadBenchmarkCases(casesPath)];
  const privateCasesPath = getFlag(parsed, 'private-cases');
  if (privateCasesPath) {
    cases.push(...loadBenchmarkCases(privateCasesPath, { markPrivate: true }));
  }
  const caseById = new Map(cases.map((c) => [c.case_id, c]));

  const configPath = getFlag(parsed, 'config');
  const matrix = configPath ? loadMatrixConfig(configPath) : null;
  const slotById = new Map<string, EvalSlotConfig>(
    (matrix?.slots ?? []).map((s) => [s.slot_id, s]),
  );

  const artifactsRoot = path.join(path.resolve(runDir), 'artifacts');
  if (!fs.existsSync(artifactsRoot)) {
    throw new Error(`No artifacts directory found under ${runDir}`);
  }

  const verdicts: CaseAuditVerdict[] = [];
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
      };

      const l1 = runL1Audit({
        benchmarkCase,
        slot,
        meta,
        traces,
        turns,
      });

      const overallStatus = synthesizeOverallStatus({
        turns,
        meta,
        l1,
      });

      const verdict: CaseAuditVerdict = {
        slot_id: slotId,
        case_id: caseId,
        provider_trust: meta.provider_trust,
        cache_mode: meta.cache_mode,
        overall_status: overallStatus,
        l1,
      };

      fs.writeFileSync(
        path.join(caseDir, 'verdict.json'),
        JSON.stringify(verdict, null, 2),
        'utf8',
      );
      verdicts.push(verdict);
    }
  }

  const runId = path.basename(path.resolve(runDir));
  const summary = writeRunReports(path.resolve(runDir), runId, verdicts);
  console.log(
    `Audited ${summary.total_cases} case(s) in ${runDir} (PASS=${summary.counts.PASS}, PASS_RECOVERY=${summary.counts.PASS_RECOVERY}, WARN=${summary.counts.WARN}, FAIL=${summary.counts.FAIL}, INFRA=${summary.counts.INFRA_ERROR}, UNVERIFIED_L1_ONLY=${summary.counts.UNVERIFIED_L1_ONLY})`,
  );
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
  console.log(`Exported desensitized summary (${verdicts.length} cases) -> ${outPath}`);
}

function printUsage(): void {
  console.log(
    [
      'Usage: npm run eval -- <command> [options]',
      '',
      'Available commands:',
      '  audit           Run offline L1 (and L2/L3 in S1-2+) audit over a run directory',
      '  import-manual   Mark trace cursor or import manual Cherry Studio transcripts',
      '  export-summary  Export desensitized milestone summary markdown',
      '  run             (Scheduled in S1-2) Execute serial benchmark matrix',
      '  doctor          (Scheduled in S1-2) Probe harness versions and contracts',
    ].join('\n'),
  );
}

function main(): void {
  const parsed = parseCliArgs(process.argv.slice(2));
  switch (parsed.command) {
    case 'import-manual':
      handleImportManual(parsed);
      break;
    case 'audit':
      handleAudit(parsed);
      break;
    case 'export-summary':
      handleExportSummary(parsed);
      break;
    case 'run':
    case 'doctor':
      throw new Error(
        `Command "${parsed.command}" is scheduled for S1-2 (runner + sentinel).`,
      );
    case 'help':
    case '--help':
    case '-h':
      printUsage();
      break;
    default:
      throw new Error(`Unknown eval command: "${parsed.command}"`);
  }
}

main();
