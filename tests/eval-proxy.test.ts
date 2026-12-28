import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedTraceEntry } from '../eval/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PROXY_SCRIPT = path.resolve(REPO_ROOT, 'eval/mcp-trace-proxy.mjs');

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-proxy-test-'));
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

function writeMockServer(dir: string, code: string): string {
  const filePath = path.join(dir, 'mock-mcp-server.mjs');
  fs.writeFileSync(filePath, code, 'utf8');
  return filePath;
}

function readTraceLines(tracePath: string): NormalizedTraceEntry[] {
  if (!fs.existsSync(tracePath)) return [];
  const raw = fs.readFileSync(tracePath, 'utf8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).map((l) => JSON.parse(l) as NormalizedTraceEntry);
}

describe('eval/mcp-trace-proxy.mjs (synthetic mock MCP server, zero dist/ dependency)', () => {
  it('reconstructs 24KB chunked frames with CRLF, ignores non-tools/call RPCs, extracts full v1.ts fields, and keeps stdout strictly clean', async () => {
    const dir = createTempDir();
    const tracePath = path.join(dir, 'trace.jsonl');
    const largeContent = '甲'.repeat(8500); // > 24KB in UTF-8

    const serverScript = writeMockServer(
      dir,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\r\\n');
    return;
  }
  if (msg.method === 'ping') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\r\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params.name;
    let envelope;
    if (name === 'get_entry_outline') {
      envelope = {
        schema_version: '1.0',
        tool: 'get_entry_outline',
        degraded: false,
        sources_queried: ['bwiki'],
        sources_skipped: [],
        warnings: [{ code: 'CACHE_STALENESS_NOTICE', message: 'Outline cached notice' }],
        error: null,
        data: {
          title: '虚构古籍',
          canonical_title: '虚构古籍',
          source_site: 'bwiki',
          url: 'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%8F%A4%E7%B1%8D',
          game_version: '2.4',
          lead_summary: '这是一段导语概述内容',
          categories: ['书籍'],
          cross_lang_titles: {
            zh: '虚构古籍',
            en: 'Synthetic Chronicle',
            bwiki_url: 'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%8F%A4%E7%B1%8D',
            fandom_url: 'https://genshin-impact.fandom.com/wiki/Synthetic_Chronicle',
          },
          disambiguation_targets: [
            { label: '卷一别名', target_title: '虚构古籍·卷一', source_site: 'bwiki', url: 'https://wiki.biligame.com/ys/Vol1' }
          ],
          sections: [{ section_id: 's1', heading: '第一章' }],
          cache_info: { hit: false, fetched_at: '2026-12-28T06:00:00Z', ttl_seconds: 86400 }
        }
      };
    } else {
      envelope = {
        schema_version: '1.0',
        tool: 'read_entry_sections',
        degraded: false,
        sources_queried: ['bwiki'],
        sources_skipped: [],
        warnings: [],
        error: null,
        data: {
          title: '虚构古籍',
          canonical_title: '虚构古籍',
          source_site: 'bwiki',
          url: 'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%8F%A4%E7%B1%8D',
          game_version: '3.1',
          short_entry_hint: '已自动展开短词条',
          pagination: { has_more: false, next_cursor: null, window_mode: 'sections' },
          sections: [{
            section_id: 's1',
            heading: '第一章',
            url: 'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%8F%A4%E7%B1%8D#s1',
            provenance: 'ingame_text_transcribed',
            truncated: false,
            content: ${JSON.stringify(largeContent)},
            internal_links: [{ label: '内链标签', target_title: '关联词条', source_site: 'bwiki', url: 'https://wiki.biligame.com/ys/Linked' }]
          }],
          citations: [{
            id: 'c1',
            label: '[1]',
            text: '脚注说明文本',
            targets: [{ label: '注脚目标', target_title: '注脚条目', source_site: 'bwiki', url: 'https://wiki.biligame.com/ys/Cite' }]
          }],
          change_history: [{ version: '3.2', summary: '文本修订' }],
          cache_info: { hit: true, fetched_at: '2026-12-28T06:00:01Z', ttl_seconds: 86400 }
        }
      };
    }
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(envelope) }] }
    }) + '\\r\\n';
    // Deliberately slice into small chunks to test reassembly across 24KB+
    const buf = Buffer.from(payload, 'utf8');
    for (let i = 0; i < buf.length; i += 1024) {
      process.stdout.write(buf.subarray(i, i + 1024));
    }
  }
});
`,
    );

    const stdoutChunks: Buffer[] = [];
    const child = spawn(
      process.execPath,
      [PROXY_SCRIPT, '--', process.execPath, serverScript],
      {
        env: {
          ...process.env,
          IMAGINARY_CODEX_TRACE_OUT: tracePath,
          EVAL_TURN_INDEX: '2',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    child.stdout.on('data', (c: Buffer) => stdoutChunks.push(c));

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'ping', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_entry_outline', arguments: { title: '虚构古籍', source: 'bwiki' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'read_entry_sections', arguments: { title: '虚构古籍', source: 'bwiki', section_ids: ['s1'] } },
      },
    ];
    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\r\n');
    }
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve) =>
      child.on('exit', resolve),
    );
    expect(exitCode).toBe(0);

    // Every stdout line must be valid JSON-RPC (zero proxy log pollution)
    const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
    const stdoutLines = stdoutText.trim().split(/\r?\n/);
    expect(stdoutLines).toHaveLength(4);
    for (const line of stdoutLines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }

    // Only tools/call entries recorded (initialize & ping ignored)
    const entries = readTraceLines(tracePath);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.turn_index).toBe(2);
    expect(entries[0]?.tool_name).toBe('get_entry_outline');
    expect(entries[0]?.metadata_titles).toContain('这是一段导语概述内容');
    expect(entries[0]?.metadata_titles).toContain('Synthetic Chronicle');
    expect(entries[0]?.urls_seen).toContain(
      'https://genshin-impact.fandom.com/wiki/Synthetic_Chronicle',
    );
    expect(entries[0]?.urls_seen).toContain('https://wiki.biligame.com/ys/Vol1');

    const readEntry = entries[1]!;
    expect(readEntry.tool_name).toBe('read_entry_sections');
    expect(readEntry.response_bytes).toBeGreaterThan(24000);
    expect(readEntry.sections_read).toHaveLength(1);
    expect(readEntry.sections_read[0]?.source).toBe('bwiki');
    expect(readEntry.sections_read[0]?.canonical_title).toBe('虚构古籍');
    expect(readEntry.sections_read[0]?.game_version).toBe('3.1');
    expect(readEntry.sections_read[0]?.window_mode).toBe('sections');
    expect(readEntry.sections_read[0]?.content.length).toBe(8500);
    expect(readEntry.change_history_versions).toEqual(['3.2']);
    expect(readEntry.metadata_titles).toContain('已自动展开短词条');
    expect(readEntry.metadata_titles).toContain('脚注说明文本');
    expect(readEntry.urls_seen).toContain('https://wiki.biligame.com/ys/Linked');
    expect(readEntry.urls_seen).toContain('https://wiki.biligame.com/ys/Cite');
  });

  it('handles JSON-RPC Batch arrays, distinguishes protocol_is_error vs envelope is_error, and delays notifications/cancelled to preserve retry_after_seconds', async () => {
    const dir = createTempDir();
    const tracePath = path.join(dir, 'batch-cancel.jsonl');

    const serverScript = writeMockServer(
      dir,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const parsed = JSON.parse(line);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const msg of items) {
    if (msg.method !== 'tools/call') continue;
    if (msg.id === 'b1') {
      // Business error inside envelope (isError: false -> protocol_is_error: false, is_error: true)
      const env = {
        schema_version: '1.0',
        tool: 'search_lore',
        degraded: true,
        sources_queried: ['bwiki'],
        sources_skipped: [],
        warnings: [],
        error: { code: 'NOT_FOUND', message: 'Not found', retryable: false },
        data: null
      };
      process.stdout.write(JSON.stringify([{
        jsonrpc: '2.0',
        id: 'b1',
        result: { isError: false, content: [{ type: 'text', text: JSON.stringify(env) }] }
      }]) + '\\n');
    } else if (msg.id === 'b2') {
      // Protocol error (isError: true -> protocol_is_error: true, is_error: true)
      const env = {
        schema_version: '1.0',
        tool: 'search_lore',
        degraded: false,
        sources_queried: [],
        sources_skipped: [],
        warnings: [],
        error: { code: 'INVALID_INPUT', message: 'Bad input', retryable: false },
        data: null
      };
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 'b2',
        result: { isError: true, content: [{ type: 'text', text: JSON.stringify(env) }] }
      }) + '\\n');
    } else if (msg.id === 10) {
      // Slow call that gets cancelled by client but still finishes with cooldown warning
      setTimeout(() => {
        const env = {
          schema_version: '1.0',
          tool: 'search_lore',
          degraded: true,
          sources_queried: ['bwiki'],
          sources_skipped: [],
          warnings: [{ code: 'BWIKI_API_COOLDOWN_ACTIVE', message: 'cooldown', retry_after_seconds: 120 }],
          error: null,
          data: null
        };
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          result: { isError: false, content: [{ type: 'text', text: JSON.stringify(env) }] }
        }) + '\\n');
      }, 120);
    } else if (msg.id === 11) {
      // Follow-up call arriving after id=10 was cancelled: must see concurrent_in_flight === 1
      const env = {
        schema_version: '1.0',
        tool: 'search_lore',
        degraded: false,
        sources_queried: ['fandom'],
        sources_skipped: [],
        warnings: [],
        error: null,
        data: null
      };
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        result: { isError: false, content: [{ type: 'text', text: JSON.stringify(env) }] }
      }) + '\\n');
    }
  }
});
`,
    );

    const child = spawn(
      process.execPath,
      [PROXY_SCRIPT, '--trace-out', tracePath, '--', process.execPath, serverScript],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const seenIds = new Set<string | number>();
    let stdoutBuf = '';
    const waiters: Array<() => void> = [];
    const waitForIds = (ids: Array<string | number>) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (ids.every((id) => seenIds.has(id))) {
            resolve();
            return true;
          }
          return false;
        };
        if (!check()) {
          waiters.push(() => {
            check();
          });
        }
      });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      let nl = stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) {
          const parsed = JSON.parse(line) as unknown;
          const items = Array.isArray(parsed) ? parsed : [parsed];
          for (const it of items) {
            if (it && typeof it === 'object' && 'id' in it) {
              seenIds.add((it as { id: string | number }).id);
            }
          }
          for (const fn of [...waiters]) fn();
        }
        nl = stdoutBuf.indexOf('\n');
      }
    });

    // Send Batch with b1 and b2, deterministically wait for both responses before testing id=10/11 cancellation concurrency
    child.stdin.write(
      JSON.stringify([
        { jsonrpc: '2.0', id: 'b1', method: 'tools/call', params: { name: 'search_lore', arguments: { query: 'x' } } },
        { jsonrpc: '2.0', id: 'b2', method: 'tools/call', params: { name: 'search_lore', arguments: { query: '' } } },
      ]) + '\n',
    );
    await waitForIds(['b1', 'b2']);

    // Send id=10, then immediately cancel it, then send id=11
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'search_lore', arguments: { query: 'slow' } } }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 10 } }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'search_lore', arguments: { query: 'fast' } } }) + '\n',
    );

    await waitForIds([10, 11]);
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve) =>
      child.on('exit', resolve),
    );
    expect(exitCode).toBe(0);

    const entries = readTraceLines(tracePath);
    const byId = new Map(entries.map((e) => [e.rpc_id, e]));

    expect(byId.get('b1')?.protocol_is_error).toBe(false);
    expect(byId.get('b1')?.is_error).toBe(true);
    expect(byId.get('b1')?.error_code).toBe('NOT_FOUND');

    expect(byId.get('b2')?.protocol_is_error).toBe(true);
    expect(byId.get('b2')?.is_error).toBe(true);
    expect(byId.get('b2')?.error_code).toBe('INVALID_INPUT');

    // id=11 arrived after id=10 was cancelled -> active concurrency must NOT be inflated by id=10
    expect(byId.get(11)?.concurrent_in_flight).toBe(1);

    // id=10 completed after cancellation -> retry_after_seconds preserved + CANCELLED_COMPLETED marker
    expect(byId.get(10)?.parse_warning).toBe('CANCELLED_COMPLETED');
    expect(byId.get(10)?.retry_after_seconds).toBe(120);
    expect(byId.get(10)?.warnings).toContain('BWIKI_API_COOLDOWN_ACTIVE');
  });

  it('case-insensitively strips env vars listed in IMAGINARY_CODEX_UNSET_ENV before spawning target server', async () => {
    const dir = createTempDir();
    const tracePath = path.join(dir, 'unset-env.jsonl');
    const envReportPath = path.join(dir, 'child-env.json');

    const serverScript = writeMockServer(
      dir,
      `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(envReportPath)}, JSON.stringify(process.env), 'utf8');
process.exit(0);
`,
    );

    const child = spawn(
      process.execPath,
      [PROXY_SCRIPT, '--trace-out', tracePath, '--', process.execPath, serverScript],
      {
        env: {
          ...process.env,
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          https_proxy: 'http://127.0.0.1:7890',
          HTTP_PROXY: 'http://127.0.0.1:7890',
          KEEP_ME_TEST_VAR: 'preserved',
          IMAGINARY_CODEX_UNSET_ENV: 'HTTPS_PROXY, http_proxy',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const exitCode = await new Promise<number | null>((resolve) =>
      child.on('exit', resolve),
    );
    expect(exitCode).toBe(0);

    const childEnv = JSON.parse(
      fs.readFileSync(envReportPath, 'utf8'),
    ) as Record<string, string>;
    const lowerKeys = new Set(Object.keys(childEnv).map((k) => k.toLowerCase()));
    expect(lowerKeys.has('https_proxy')).toBe(false);
    expect(lowerKeys.has('http_proxy')).toBe(false);
    expect(lowerKeys.has('imaginary_codex_unset_env')).toBe(false);
    expect(childEnv.KEEP_ME_TEST_VAR).toBe('preserved');
  });

  it('flushes INTERRUPTED_IN_FLIGHT and CANCELLED stub entries when child exits before replying', async () => {
    const dir = createTempDir();
    const tracePath = path.join(dir, 'interrupted.jsonl');

    const serverScript = writeMockServer(
      dir,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let count = 0;
rl.on('line', () => {
  count++;
  if (count >= 3) {
    setTimeout(() => process.exit(0), 40);
  }
});
`,
    );

    const child = spawn(
      process.execPath,
      [PROXY_SCRIPT, '--trace-out', tracePath, '--', process.execPath, serverScript],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_lore', arguments: { query: 'a' } } }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_lore', arguments: { query: 'b' } } }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }) + '\n',
    );
    child.stdin.end();

    await new Promise<number | null>((resolve) => child.on('exit', resolve));

    const entries = readTraceLines(tracePath);
    expect(entries).toHaveLength(2);
    const byId = new Map(entries.map((e) => [e.rpc_id, e]));
    expect(byId.get(1)?.parse_warning).toBe('INTERRUPTED_IN_FLIGHT');
    expect(byId.get(1)?.is_error).toBe(true);
    expect(byId.get(2)?.parse_warning).toBe('CANCELLED');
    expect(byId.get(2)?.is_error).toBe(true);
  });

  it('extracts blocked_sources from warnings/sources_skipped, propagates max concurrency to both parallel calls, records JSONRPC_ERROR, and drains fast-exit final frame without trailing newline', async () => {
    const dir = createTempDir();
    const tracePath = path.join(dir, 'redteam-regressions.jsonl');

    const serverScript = writeMockServer(
      dir,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    setTimeout(() => {
      const env = {
        schema_version: '1.0',
        tool: 'search_lore',
        degraded: true,
        sources_queried: ['bwiki'],
        sources_skipped: [{ source: 'fandom', reason: 'circuit_open', retry_after_seconds: 240 }],
        warnings: [{ code: 'CIRCUIT_BREAKER_OPEN', source: 'fandom', message: 'fandom open' }],
        error: null,
        data: null
      };
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { isError: false, content: [{ type: 'text', text: JSON.stringify(env) }] }
      }) + '\\n');
    }, 60);
  } else if (msg.id === 2) {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32603, message: 'Internal error' }
      }) + '\\n');
    }, 90);
  } else if (msg.id === 3) {
    // Write final frame WITHOUT trailing newline and exit immediately
    const env = {
      schema_version: '1.0',
      tool: 'search_lore',
      degraded: false,
      sources_queried: ['bwiki'],
      sources_skipped: [],
      warnings: [],
      error: null,
      data: null
    };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      result: { isError: false, content: [{ type: 'text', text: JSON.stringify(env) }] }
    }));
    process.exit(0);
  }
});
`,
    );

    const child = spawn(
      process.execPath,
      [PROXY_SCRIPT, '--trace-out', tracePath, '--', process.execPath, serverScript],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    // Send 1 and 2 concurrently -> BOTH must record concurrent_in_flight === 2
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_lore', arguments: { query: 'a' } } }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_lore', arguments: { query: 'b' } } }) + '\n',
    );

    let receivedLines = 0;
    await new Promise<void>((resolve) => {
      child.stdout.on('data', (chunk: Buffer) => {
        receivedLines += (chunk.toString('utf8').match(/\n/g) ?? []).length;
        if (receivedLines >= 2) resolve();
      });
    });

    // Send 3 which writes without trailing newline and exits immediately
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_lore', arguments: { query: 'final' } } }) + '\n',
    );
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve) =>
      child.on('close', resolve),
    );
    expect(exitCode).toBe(0);

    const entries = readTraceLines(tracePath);
    const byId = new Map(entries.map((e) => [e.rpc_id, e]));

    expect(byId.get(1)?.concurrent_in_flight).toBe(2);
    expect(byId.get(2)?.concurrent_in_flight).toBe(2);
    expect(byId.get(1)?.blocked_sources).toEqual(['fandom']);
    expect(byId.get(1)?.retry_after_seconds).toBe(240);

    expect(byId.get(2)?.protocol_is_error).toBe(true);
    expect(byId.get(2)?.parse_warning).toBe('JSONRPC_ERROR');

    // Final frame without trailing newline must be flushed cleanly, NOT INTERRUPTED_IN_FLIGHT
    expect(byId.get(3)?.parse_warning).toBeUndefined();
    expect(byId.get(3)?.is_error).toBe(false);
  });
});
