#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  let traceOutArg = null;
  let turnIndexArg = null;
  let sepIdx = argv.indexOf('--');
  if (sepIdx === -1) {
    throw new Error(
      'Usage: node eval/mcp-trace-proxy.mjs [--trace-out <path>] [--turn-index <n>] -- <cmd> [args...]',
    );
  }
  const ownArgs = argv.slice(0, sepIdx);
  const childCmd = argv.slice(sepIdx + 1);
  if (childCmd.length === 0) {
    throw new Error('Missing target MCP server command after "--".');
  }
  for (let i = 0; i < ownArgs.length; i++) {
    const arg = ownArgs[i];
    if (arg === '--trace-out' && i + 1 < ownArgs.length) {
      traceOutArg = ownArgs[++i];
    } else if (arg === '--turn-index' && i + 1 < ownArgs.length) {
      turnIndexArg = ownArgs[++i];
    }
  }
  return { traceOutArg, turnIndexArg, childCmd };
}

function addNonEmptyString(set, value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      set.add(trimmed);
    }
  }
}

function collectCrossLang(titlesSet, urlsSet, cross) {
  if (!cross || typeof cross !== 'object') return;
  addNonEmptyString(titlesSet, cross.zh);
  addNonEmptyString(titlesSet, cross.en);
  addNonEmptyString(urlsSet, cross.bwiki_url);
  addNonEmptyString(urlsSet, cross.fandom_url);
}

function collectWikiTargets(titlesSet, urlsSet, targets) {
  if (!Array.isArray(targets)) return;
  for (const t of targets) {
    if (!t || typeof t !== 'object') continue;
    addNonEmptyString(titlesSet, t.label);
    addNonEmptyString(titlesSet, t.target_title);
    addNonEmptyString(urlsSet, t.url);
  }
}

function extractEnvelopeFields(toolName, envelope) {
  const metadataTitles = new Set();
  const urlsSeen = new Set();
  const gameVersionsSeen = new Set();
  const changeHistoryVersions = new Set();
  const sectionsRead = [];

  if (!envelope || typeof envelope !== 'object') {
    return {
      degraded: false,
      error_code: null,
      retry_after_seconds: null,
      warnings: [],
      sources_queried: [],
      blocked_sources: [],
      cache_hit: null,
      fetched_at: null,
      game_versions_seen: [],
      change_history_versions: [],
      sections_read: [],
      metadata_titles: [],
      urls_seen: [],
    };
  }

  const warnings = [];
  const blockedSources = new Set();
  let maxRetryAfter = null;
  const considerRetry = (val) => {
    if (typeof val === 'number' && Number.isFinite(val)) {
      maxRetryAfter = maxRetryAfter === null ? val : Math.max(maxRetryAfter, val);
    }
  };
  const addBlockedSource = (src) => {
    if (src === 'bwiki' || src === 'fandom') {
      blockedSources.add(src);
    }
  };

  if (envelope.error && typeof envelope.error === 'object') {
    considerRetry(envelope.error.retry_after_seconds);
    if (envelope.error.code === 'RATE_LIMITED_COOLDOWN') {
      addBlockedSource(envelope.error.source);
    }
  }

  if (Array.isArray(envelope.sources_skipped)) {
    for (const skipped of envelope.sources_skipped) {
      if (!skipped || typeof skipped !== 'object') continue;
      considerRetry(skipped.retry_after_seconds);
      if (skipped.reason === 'circuit_open') {
        addBlockedSource(skipped.source);
      }
    }
  }

  if (Array.isArray(envelope.warnings)) {
    for (const w of envelope.warnings) {
      if (!w || typeof w !== 'object') continue;
      if (typeof w.code === 'string' && w.code.length > 0) {
        warnings.push(w.code);
        if (w.code === 'CIRCUIT_BREAKER_OPEN') {
          addBlockedSource(w.source);
        }
      }
      addNonEmptyString(metadataTitles, w.message);
      considerRetry(w.retry_after_seconds);
    }
  }

  const sourcesQueried = Array.isArray(envelope.sources_queried)
    ? envelope.sources_queried.filter((s) => typeof s === 'string')
    : [];

  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : null;

  let cacheHit = null;
  let fetchedAt = null;

  if (data) {
    if (data.cache_info && typeof data.cache_info === 'object') {
      if (typeof data.cache_info.hit === 'boolean') {
        cacheHit = data.cache_info.hit;
      }
      if (typeof data.cache_info.fetched_at === 'string') {
        fetchedAt = data.cache_info.fetched_at;
      }
    }

    addNonEmptyString(metadataTitles, data.title);
    addNonEmptyString(metadataTitles, data.canonical_title);
    addNonEmptyString(metadataTitles, data.lead_summary);
    addNonEmptyString(metadataTitles, data.short_entry_hint);
    addNonEmptyString(urlsSeen, data.url);
    addNonEmptyString(gameVersionsSeen, data.game_version);

    if (Array.isArray(data.categories)) {
      for (const c of data.categories) addNonEmptyString(metadataTitles, c);
    }

    collectCrossLang(metadataTitles, urlsSeen, data.cross_lang_titles);

    if (data.alias_matched && typeof data.alias_matched === 'object') {
      addNonEmptyString(metadataTitles, data.alias_matched.canonical_zh);
      addNonEmptyString(metadataTitles, data.alias_matched.canonical_en);
    }

    if (data.bilingual_anchor && typeof data.bilingual_anchor === 'object') {
      addNonEmptyString(metadataTitles, data.bilingual_anchor.zh);
      addNonEmptyString(metadataTitles, data.bilingual_anchor.en);
      addNonEmptyString(urlsSeen, data.bilingual_anchor.bwiki_url);
      addNonEmptyString(urlsSeen, data.bilingual_anchor.fandom_url);
    }

    if (data.top_entry_preview && typeof data.top_entry_preview === 'object') {
      const top = data.top_entry_preview;
      addNonEmptyString(metadataTitles, top.title);
      addNonEmptyString(metadataTitles, top.summary);
      addNonEmptyString(urlsSeen, top.url);
      addNonEmptyString(gameVersionsSeen, top.game_version);
      collectCrossLang(metadataTitles, urlsSeen, top.cross_lang_titles);
      collectWikiTargets(metadataTitles, urlsSeen, top.disambiguation_targets);
      if (Array.isArray(top.sections)) {
        for (const sec of top.sections) {
          if (sec && typeof sec === 'object') {
            addNonEmptyString(metadataTitles, sec.heading);
          }
        }
      }
    }

    if (Array.isArray(data.results)) {
      for (const item of data.results) {
        if (!item || typeof item !== 'object') continue;
        addNonEmptyString(metadataTitles, item.title);
        addNonEmptyString(metadataTitles, item.snippet);
        addNonEmptyString(urlsSeen, item.url);
        addNonEmptyString(gameVersionsSeen, item.game_version);
        collectCrossLang(metadataTitles, urlsSeen, item.cross_lang_titles);
        collectWikiTargets(metadataTitles, urlsSeen, item.disambiguation_targets);
      }
    }

    if (Array.isArray(data.relations)) {
      for (const rel of data.relations) {
        if (!rel || typeof rel !== 'object') continue;
        addNonEmptyString(metadataTitles, rel.title);
        addNonEmptyString(metadataTitles, rel.snippet);
        addNonEmptyString(urlsSeen, rel.url);
        collectCrossLang(metadataTitles, urlsSeen, rel.cross_lang_titles);
      }
    }

    if (
      data.co_occurrence_summary &&
      Array.isArray(data.co_occurrence_summary.high_confidence_titles)
    ) {
      for (const t of data.co_occurrence_summary.high_confidence_titles) {
        addNonEmptyString(metadataTitles, t);
      }
    }

    collectWikiTargets(metadataTitles, urlsSeen, data.disambiguation_targets);

    if (Array.isArray(data.citations)) {
      for (const cit of data.citations) {
        if (!cit || typeof cit !== 'object') continue;
        addNonEmptyString(metadataTitles, cit.text);
        collectWikiTargets(metadataTitles, urlsSeen, cit.targets);
      }
    }

    if (Array.isArray(data.change_history)) {
      for (const ch of data.change_history) {
        if (!ch || typeof ch !== 'object') continue;
        addNonEmptyString(metadataTitles, ch.summary);
        addNonEmptyString(changeHistoryVersions, ch.version);
      }
    }

    if (
      data.zero_match_diagnostics &&
      Array.isArray(data.zero_match_diagnostics.suggestions)
    ) {
      for (const s of data.zero_match_diagnostics.suggestions) {
        addNonEmptyString(metadataTitles, s);
      }
    }

    if (Array.isArray(data.sections)) {
      const parentSource = data.source_site ?? 'bwiki';
      const parentTitle = typeof data.title === 'string' ? data.title : '';
      const parentCanonical =
        typeof data.canonical_title === 'string' && data.canonical_title.length > 0
          ? data.canonical_title
          : parentTitle;
      const parentVersion =
        typeof data.game_version === 'string' ? data.game_version : null;
      const windowMode =
        data.pagination?.window_mode === 'keyword_window' ||
        data.pagination?.window_mode === 'subsection_window'
          ? data.pagination.window_mode
          : 'sections';

      for (const sec of data.sections) {
        if (!sec || typeof sec !== 'object') continue;
        addNonEmptyString(metadataTitles, sec.heading);
        addNonEmptyString(urlsSeen, sec.url);
        collectWikiTargets(metadataTitles, urlsSeen, sec.internal_links);

        if (toolName === 'read_entry_sections' && typeof sec.content === 'string') {
          sectionsRead.push({
            source: parentSource,
            title: parentTitle,
            canonical_title: parentCanonical,
            game_version: parentVersion,
            section_id: typeof sec.section_id === 'string' ? sec.section_id : '',
            heading: typeof sec.heading === 'string' ? sec.heading : '',
            provenance: sec.provenance ?? 'unclassified',
            truncated: Boolean(sec.truncated),
            window_mode: windowMode,
            content: sec.content,
          });
        }
      }
    }
  }

  return {
    degraded: Boolean(envelope.degraded),
    error_code:
      envelope.error && typeof envelope.error.code === 'string'
        ? envelope.error.code
        : null,
    retry_after_seconds: maxRetryAfter,
    warnings,
    sources_queried: sourcesQueried,
    blocked_sources: Array.from(blockedSources),
    cache_hit: cacheHit,
    fetched_at: fetchedAt,
    game_versions_seen: Array.from(gameVersionsSeen),
    change_history_versions: Array.from(changeHistoryVersions),
    sections_read: sectionsRead,
    metadata_titles: Array.from(metadataTitles),
    urls_seen: Array.from(urlsSeen),
  };
}

function makeRpcKey(id) {
  return `${typeof id}:${String(id)}`;
}

function tryParseEnvelope(result) {
  if (!result || typeof result !== 'object') return null;
  if (!Array.isArray(result.content)) return null;
  for (const item of result.content) {
    if (item && item.type === 'text' && typeof item.text === 'string') {
      try {
        const parsed = JSON.parse(item.text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

function buildChildEnv(baseEnv) {
  const childEnv = { ...baseEnv };
  const unsetRaw = baseEnv.IMAGINARY_CODEX_UNSET_ENV ?? '';
  const unsetNames = unsetRaw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unsetSet = new Set([...unsetNames, 'imaginary_codex_unset_env']);

  for (const key of Object.keys(childEnv)) {
    if (unsetSet.has(key.toLowerCase())) {
      delete childEnv[key];
    }
  }
  return childEnv;
}

function main() {
  const { traceOutArg, turnIndexArg, childCmd } = parseArgs(process.argv.slice(2));
  const traceOut = process.env.IMAGINARY_CODEX_TRACE_OUT || traceOutArg;
  const rawTurn = process.env.EVAL_TURN_INDEX || turnIndexArg || '1';
  const turnIndex = Number.isInteger(Number(rawTurn)) && Number(rawTurn) > 0
    ? Number(rawTurn)
    : 1;

  let traceFd = null;
  if (traceOut) {
    fs.mkdirSync(path.dirname(path.resolve(traceOut)), { recursive: true });
    traceFd = fs.openSync(traceOut, 'a');
  }

  const rawSeqOffset = Number.parseInt(process.env.EVAL_SEQ_OFFSET ?? '0', 10);
  let seqCounter = Number.isInteger(rawSeqOffset) && rawSeqOffset > 0 ? rawSeqOffset : 0;
  /** @type {Map<string, { rpcId: string|number, toolName: string, args: Record<string, unknown>, startTs: number, concurrentInFlight: number, cancelled: boolean }>} */
  const pending = new Map();
  let flushedOnExit = false;

  const writeTraceEntry = (entry) => {
    if (traceFd === null) return;
    try {
      fs.writeSync(traceFd, JSON.stringify(entry) + '\n', undefined, 'utf8');
    } catch {
      // Never pollute stdout or crash proxy data plane on trace I/O error
    }
  };

  const countActiveInFlight = () => {
    let count = 0;
    for (const item of pending.values()) {
      if (!item.cancelled) count++;
    }
    return count;
  };

  const handleClientItem = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.method === 'notifications/cancelled') {
      const reqId = msg.params?.requestId;
      if (typeof reqId === 'string' || typeof reqId === 'number') {
        const directKey = makeRpcKey(reqId);
        const found =
          pending.get(directKey) ??
          pending.get(`number:${String(reqId)}`) ??
          pending.get(`string:${String(reqId)}`);
        if (found) {
          found.cancelled = true;
        }
      }
      return;
    }

    if (
      msg.method === 'tools/call' &&
      (typeof msg.id === 'string' || typeof msg.id === 'number')
    ) {
      const key = makeRpcKey(msg.id);
      const toolName =
        typeof msg.params?.name === 'string' ? msg.params.name : 'unknown';
      const args =
        msg.params?.arguments && typeof msg.params.arguments === 'object'
          ? msg.params.arguments
          : {};
      const entry = {
        rpcId: msg.id,
        toolName,
        args,
        startTs: Date.now(),
        concurrentInFlight: 0,
        cancelled: false,
      };
      pending.set(key, entry);
      const activeNow = countActiveInFlight();
      for (const activeItem of pending.values()) {
        if (!activeItem.cancelled) {
          activeItem.concurrentInFlight = Math.max(
            activeItem.concurrentInFlight,
            activeNow,
          );
        }
      }
    }
  };

  const handleServerItem = (msg, rawItemBytes) => {
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return;

    const key = makeRpcKey(msg.id);
    const req = pending.get(key);
    if (!req) return;
    pending.delete(key);

    const endTs = Date.now();
    const protocolIsError = Boolean(msg.error || msg.result?.isError);
    const envelope = msg.error ? null : tryParseEnvelope(msg.result);
    const extracted = extractEnvelopeFields(req.toolName, envelope);
    const isError = Boolean(
      protocolIsError ||
        (envelope && envelope.error !== null && envelope.error !== undefined),
    );

    let parseWarning;
    if (req.cancelled) {
      parseWarning = 'CANCELLED_COMPLETED';
    } else if (msg.error) {
      parseWarning = 'JSONRPC_ERROR';
    }

    seqCounter += 1;
    const record = {
      seq: seqCounter,
      turn_index: turnIndex,
      rpc_id: req.rpcId,
      tool_name: req.toolName,
      arguments: req.args,
      start_ts: req.startTs,
      end_ts: endTs,
      duration_ms: Math.max(0, endTs - req.startTs),
      concurrent_in_flight: req.concurrentInFlight,
      response_bytes: rawItemBytes,
      protocol_is_error: protocolIsError,
      is_error: isError,
      ...extracted,
      ...(parseWarning ? { parse_warning: parseWarning } : {}),
    };
    writeTraceEntry(record);
  };

  const flushPendingOnExit = () => {
    if (flushedOnExit) return;
    flushedOnExit = true;
    const endTs = Date.now();
    for (const req of pending.values()) {
      seqCounter += 1;
      writeTraceEntry({
        seq: seqCounter,
        turn_index: turnIndex,
        rpc_id: req.rpcId,
        tool_name: req.toolName,
        arguments: req.args,
        start_ts: req.startTs,
        end_ts: endTs,
        duration_ms: Math.max(0, endTs - req.startTs),
        concurrent_in_flight: req.concurrentInFlight,
        response_bytes: 0,
        protocol_is_error: false,
        is_error: true,
        degraded: false,
        error_code: null,
        retry_after_seconds: null,
        warnings: [],
        sources_queried: [],
        blocked_sources: [],
        cache_hit: null,
        fetched_at: null,
        game_versions_seen: [],
        change_history_versions: [],
        sections_read: [],
        metadata_titles: [],
        urls_seen: [],
        parse_warning: req.cancelled ? 'CANCELLED' : 'INTERRUPTED_IN_FLIGHT',
      });
    }
    pending.clear();
    if (traceFd !== null) {
      try {
        fs.closeSync(traceFd);
      } catch {
        // ignore close error
      }
      traceFd = null;
    }
  };

  const createLineScanner = (onLine) => {
    let buffer = Buffer.alloc(0);
    return {
      push(chunk) {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        let newlineIdx = buffer.indexOf(0x0a);
        while (newlineIdx !== -1) {
          let lineEnd = newlineIdx;
          if (lineEnd > 0 && buffer[lineEnd - 1] === 0x0d) {
            lineEnd -= 1;
          }
          const lineBuf = buffer.subarray(0, lineEnd);
          buffer = buffer.subarray(newlineIdx + 1);
          if (lineBuf.length > 0) {
            onLine(lineBuf);
          }
          newlineIdx = buffer.indexOf(0x0a);
        }
      },
      flush() {
        if (buffer.length === 0) return;
        let lineEnd = buffer.length;
        if (lineEnd > 0 && buffer[lineEnd - 1] === 0x0d) {
          lineEnd -= 1;
        }
        const lineBuf = buffer.subarray(0, lineEnd);
        buffer = Buffer.alloc(0);
        if (lineBuf.length > 0) {
          onLine(lineBuf);
        }
      },
    };
  };

  const scanClientChunk = createLineScanner((lineBuf) => {
    try {
      const parsed = JSON.parse(lineBuf.toString('utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) handleClientItem(item);
      } else {
        handleClientItem(parsed);
      }
    } catch {
      // Ignore malformed lines; data plane still forwarded verbatim
    }
  });

  const scanServerChunk = createLineScanner((lineBuf) => {
    try {
      const parsed = JSON.parse(lineBuf.toString('utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          handleServerItem(item, Buffer.byteLength(JSON.stringify(item), 'utf8'));
        }
      } else {
        handleServerItem(parsed, lineBuf.length);
      }
    } catch {
      // Ignore malformed lines
    }
  });

  const childEnv = buildChildEnv(process.env);
  const child = spawn(childCmd[0], childCmd.slice(1), {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });

  const swallowPipeError = () => {
    // Gracefully ignore EPIPE/EOF when peer closes
  };
  process.stdin.on('error', swallowPipeError);
  process.stdout.on('error', swallowPipeError);
  child.stdin.on('error', swallowPipeError);
  child.stdout.on('error', swallowPipeError);

  process.stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    scanClientChunk.push(buf);
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      const ok = child.stdin.write(buf);
      if (!ok) {
        process.stdin.pause();
        child.stdin.once('drain', () => process.stdin.resume());
      }
    }
  });

  process.stdin.on('end', () => {
    scanClientChunk.flush();
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }
  });

  child.stdout.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    scanServerChunk.push(buf);
    const ok = process.stdout.write(buf);
    if (!ok) {
      child.stdout.pause();
      process.stdout.once('drain', () => child.stdout.resume());
    }
  });

  child.stdout.on('end', () => {
    scanServerChunk.flush();
  });

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      flushPendingOnExit();
      if (!child.killed) {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    });
  }

  child.on('error', () => {
    flushPendingOnExit();
    process.exit(1);
  });

  child.on('close', (code, signal) => {
    scanServerChunk.flush();
    flushPendingOnExit();
    const exitCode = code ?? (signal ? 1 : 0);
    process.exitCode = exitCode;
    process.stdin.pause();
    if (typeof process.stdin.unref === 'function') {
      process.stdin.unref();
    }
    if (process.stdout.writableNeedDrain) {
      process.stdout.once('drain', () => process.exit(exitCode));
    } else {
      process.exit(exitCode);
    }
  });
}

main();
