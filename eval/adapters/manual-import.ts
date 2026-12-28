import fs from 'node:fs';
import path from 'node:path';
import {
  assertOutsideGitWorktree,
  assertSafePathSegment,
  resolveEvalDataDir,
} from '../config-loader.js';
import type {
  BenchmarkCase,
  CaseArtifactMeta,
  NormalizedTraceEntry,
  TurnRecord,
} from '../types.js';

export interface ManualCursorState {
  schema_version: '1.0';
  trace_file: string;
  cursors: Array<{
    turn_index: number;
    offset_bytes: number;
    marked_at: string;
  }>;
}

const MAX_CURSOR_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours

export function getDefaultManualPaths(dataDir?: string): {
  manualDir: string;
  traceFile: string;
  cursorFile: string;
} {
  const root = resolveEvalDataDir(dataDir);
  const manualDir = path.join(root, 'manual-runs');
  return {
    manualDir,
    traceFile: path.join(manualDir, 'live-trace.jsonl'),
    cursorFile: path.join(manualDir, 'cursor.json'),
  };
}

export function markManualCursor(params: {
  turnIndex: number;
  traceFile?: string;
  dataDir?: string;
  nowMs?: number;
  allowGitWorkdir?: boolean;
}): { cursorFile: string; offsetBytes: number; markedAt: string } {
  if (!Number.isInteger(params.turnIndex) || params.turnIndex < 1) {
    throw new Error(`Invalid turn index: ${params.turnIndex}`);
  }
  const defaults = getDefaultManualPaths(params.dataDir);
  const traceFile = path.resolve(params.traceFile ?? defaults.traceFile);
  const cursorFile = path.join(path.dirname(traceFile), 'cursor.json');
  assertOutsideGitWorktree(path.dirname(traceFile), {
    allowGitWorkdir: params.allowGitWorkdir,
  });

  fs.mkdirSync(path.dirname(traceFile), { recursive: true });
  const offsetBytes = fs.existsSync(traceFile)
    ? fs.statSync(traceFile).size
    : 0;
  const markedAt = new Date(params.nowMs ?? Date.now()).toISOString();

  let state: ManualCursorState = {
    schema_version: '1.0',
    trace_file: traceFile,
    cursors: [],
  };

  if (params.turnIndex > 1 && fs.existsSync(cursorFile)) {
    const existing = JSON.parse(
      fs.readFileSync(cursorFile, 'utf8'),
    ) as ManualCursorState;
    if (path.resolve(existing.trace_file) === traceFile) {
      state = existing;
    }
  }

  state.cursors = state.cursors.filter(
    (c) => c.turn_index !== params.turnIndex,
  );
  state.cursors.push({
    turn_index: params.turnIndex,
    offset_bytes: offsetBytes,
    marked_at: markedAt,
  });
  state.cursors.sort((a, b) => a.turn_index - b.turn_index);

  fs.writeFileSync(cursorFile, JSON.stringify(state, null, 2), 'utf8');
  return { cursorFile, offsetBytes, markedAt };
}

export function importManualCase(params: {
  benchmarkCase: BenchmarkCase;
  turnFiles: Map<number, string>;
  outRunDir: string;
  slotId?: string;
  modelId?: string;
  skillMode?: 'pure_mcp' | 'mcp_skill';
  cacheMode?: 'cold-live' | 'warm-live';
  traceFile?: string;
  dataDir?: string;
  nowMs?: number;
  allowGitWorkdir?: boolean;
}): {
  artifactDir: string;
  traceCount: number;
  turnCount: number;
} {
  const { benchmarkCase, turnFiles, outRunDir } = params;
  assertOutsideGitWorktree(outRunDir, {
    allowGitWorkdir: params.allowGitWorkdir,
  });

  const defaults = getDefaultManualPaths(params.dataDir);
  const traceFile = path.resolve(params.traceFile ?? defaults.traceFile);
  const cursorFile = path.join(path.dirname(traceFile), 'cursor.json');

  if (!fs.existsSync(cursorFile)) {
    throw new Error(
      `Manual cursor file not found: ${cursorFile}. Run --mark-cursor before importing.`,
    );
  }
  if (!fs.existsSync(traceFile)) {
    throw new Error(`Manual trace file not found: ${traceFile}`);
  }

  const state = JSON.parse(
    fs.readFileSync(cursorFile, 'utf8'),
  ) as ManualCursorState;
  if (path.resolve(state.trace_file) !== traceFile) {
    throw new Error(
      `Manual cursor file belongs to trace "${state.trace_file}", not "${traceFile}". Re-run --mark-cursor for this trace file.`,
    );
  }
  const nowMs = params.nowMs ?? Date.now();
  const fileSize = fs.statSync(traceFile).size;

  const sortedCursors = [...state.cursors].sort(
    (a, b) => a.turn_index - b.turn_index,
  );
  if (sortedCursors.length === 0) {
    throw new Error('Manual cursor file contains no turn markers.');
  }

  for (let i = 1; i <= benchmarkCase.turns.length; i++) {
    if (!sortedCursors.some((c) => c.turn_index === i)) {
      throw new Error(
        `Manual cursor file is missing marker for turn ${i} of ${benchmarkCase.turns.length}.`,
      );
    }
  }

  for (const cursor of sortedCursors) {
    if (fileSize < cursor.offset_bytes) {
      throw new Error(
        `Manual trace file shrank/rolled over (size=${fileSize} < cursor offset=${cursor.offset_bytes} for turn ${cursor.turn_index}).`,
      );
    }
    const markedMs = Date.parse(cursor.marked_at);
    if (!Number.isFinite(markedMs) || nowMs - markedMs > MAX_CURSOR_AGE_MS) {
      throw new Error(
        `Manual cursor for turn ${cursor.turn_index} is stale (> 2h old, markedAt=${cursor.marked_at}).`,
      );
    }
  }

  const fullBuf = fs.readFileSync(traceFile);
  const normalizedTraces: NormalizedTraceEntry[] = [];
  let seq = 0;

  for (let i = 0; i < sortedCursors.length; i++) {
    const cur = sortedCursors[i]!;
    const next = sortedCursors[i + 1];
    const startOffset = cur.offset_bytes;
    const endOffset = next ? next.offset_bytes : fullBuf.length;
    if (endOffset < startOffset) {
      throw new Error(
        `Non-monotonic cursor offsets between turn ${cur.turn_index} (${startOffset}) and turn ${next?.turn_index} (${endOffset}).`,
      );
    }

    const sliceText = fullBuf
      .subarray(startOffset, endOffset)
      .toString('utf8')
      .trim();
    if (!sliceText) continue;

    for (const line of sliceText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const entry = JSON.parse(trimmed) as NormalizedTraceEntry;
      seq += 1;
      normalizedTraces.push({
        ...entry,
        seq,
        turn_index: cur.turn_index,
      });
    }
  }

  const slotId = params.slotId ?? 'g4-cherry-manual';
  assertSafePathSegment(slotId, 'slot_id');
  assertSafePathSegment(benchmarkCase.case_id, 'case_id');
  const modelId = params.modelId ?? 'manual-unknown';
  const turns: TurnRecord[] = [];
  const firstStartMs = Date.parse(sortedCursors[0]!.marked_at);

  for (let i = 0; i < benchmarkCase.turns.length; i++) {
    const turnDef = benchmarkCase.turns[i]!;
    const turnIndex = i + 1;
    const answerFile = turnFiles.get(turnIndex);
    if (!answerFile || !fs.existsSync(answerFile)) {
      throw new Error(
        `Missing --turn-file for turn ${turnIndex} (${turnDef.turn_id}).`,
      );
    }
    const answerText = fs.readFileSync(answerFile, 'utf8').trim();
    const cursorMeta = sortedCursors.find((c) => c.turn_index === turnIndex);
    const startedAt = cursorMeta?.marked_at ?? new Date(nowMs).toISOString();
    turns.push({
      turn_index: turnIndex,
      turn_id: turnDef.turn_id,
      session_id: null,
      started_at: startedAt,
      ended_at: new Date(nowMs).toISOString(),
      duration_ms: 0,
      prompt: turnDef.prompt,
      assistant_answer: answerText,
      non_mcp_tool_calls: [],
      skill_loaded: params.skillMode === 'mcp_skill',
      skill_load_evidence:
        params.skillMode === 'mcp_skill' ? ['manual-import-declared'] : [],
      exit_code: 0,
      timed_out: false,
      infra_error: null,
    });
  }

  const meta: CaseArtifactMeta = {
    slot_id: slotId,
    case_id: benchmarkCase.case_id,
    harness_adapter: 'manual-import',
    model_id: modelId,
    skill_mode: params.skillMode ?? 'pure_mcp',
    cache_mode: params.cacheMode ?? 'cold-live',
    provider_trust: 'direct_official',
    started_at: sortedCursors[0]!.marked_at,
    ended_at: new Date(nowMs).toISOString(),
    session_start_ts: Number.isFinite(firstStartMs) ? firstStartMs : nowMs,
  };

  const artifactsRoot = path.resolve(outRunDir, 'artifacts');
  const artifactDir = path.resolve(
    artifactsRoot,
    slotId,
    benchmarkCase.case_id,
  );
  const relArtifact = path.relative(artifactsRoot, artifactDir);
  if (
    relArtifact.startsWith('..') ||
    path.isAbsolute(relArtifact) ||
    relArtifact.length === 0
  ) {
    throw new Error(
      `Artifact path escaped artifacts root: ${artifactDir}`,
    );
  }
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(
    path.join(artifactDir, 'meta.json'),
    JSON.stringify(meta, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(artifactDir, 'turns.json'),
    JSON.stringify(turns, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(artifactDir, 'mcp-trace.jsonl'),
    normalizedTraces.map((e) => JSON.stringify(e)).join('\n') +
      (normalizedTraces.length > 0 ? '\n' : ''),
    'utf8',
  );

  return {
    artifactDir,
    traceCount: normalizedTraces.length,
    turnCount: turns.length,
  };
}
