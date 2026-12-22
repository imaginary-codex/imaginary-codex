import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AliasRegistry,
  BUILTIN_PROMPTS,
  createImaginaryCodexServer,
  HttpTimeoutError,
  loadRuntimeConfig,
  LoreService,
  renderBuiltinPrompt,
  runCli,
  SERVER_INSTRUCTIONS,
  TOOL_DESCRIPTIONS,
  VirtualClock,
  type GetEntryOutlineOutput,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
  type ReadEntrySectionsOutput,
  type SearchLoreOutput,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, './fixtures');
const SCHEMAS_V1_DIR = path.resolve(__dirname, '../schemas/v1');

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'imaginary-codex-tools-test-'),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }
});

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

function createOutputValidators() {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const load = (file: string) =>
    JSON.parse(
      fs.readFileSync(path.join(SCHEMAS_V1_DIR, file), 'utf8'),
    ) as Record<string, unknown>;
  ajv.addSchema(load('common.schema.json'));
  ajv.addSchema(load('envelope.schema.json'));
  return {
    search: ajv.compile(load('search-lore.output.schema.json')),
    outline: ajv.compile(load('get-entry-outline.output.schema.json')),
    read: ajv.compile(load('read-entry-sections.output.schema.json')),
  };
}

class RecordingMockTransport implements HttpTransport {
  public readonly requests: HttpRequest[] = [];
  private readonly handler: (req: HttpRequest) => HttpResponse | Promise<HttpResponse>;

  constructor(
    handler: (req: HttpRequest) => HttpResponse | Promise<HttpResponse>,
  ) {
    this.handler = handler;
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req);
    return this.handler(req);
  }
}

function buildLongSyntheticDialogueHtml(turnCount: number): string {
  const turns: string[] = [];
  for (let i = 1; i <= turnCount; i++) {
    const marker = i === 18 ? 'BRASS_KEY_SIGNAL' : `turn_${i}`;
    turns.push(
      `<p><b>Watchman (${marker}):</b> Synthetic dialogue line number ${i} describing the lantern oath across the mistbound corridor and the ancient watchtower bells.</p>`,
    );
  }
  return `<div class="mw-parser-output">
    <p>Synthetic long quest page for pagination and keyword windowing validation.</p>
    <h2><span class="mw-headline" id="Dialogue">Dialogue</span></h2>
    <div class="dialogue">${turns.join('\n')}</div>
  </div>`;
}

describe('Phase 2C: End-to-end tools contract, caching, cursor pagination, MCP server & CLI', () => {
  const validators = createOutputValidators();

  it('validates search_lore caching, get_entry_outline, and read_entry_sections with citations, change_history, and INVALID_INPUT guard', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);
    const fandomHtml = readFixture('fx-mix-02-fandom-editorial-blockquote.html');
    const bwikiHtml = readFixture('fx-mix-01-bwiki-mixed-pre.html');

    const transport = new RecordingMockTransport((req) => {
      if (req.url.includes('genshin-impact.fandom.com/api.php')) {
        const parsed = new URL(req.url);
        if (parsed.searchParams.get('list') === 'search') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  {
                    title: 'Silverpine Observer',
                    snippet: 'Synthetic archivist in Mistbell Corridor.',
                    timestamp: '2026-12-10T10:00:00Z',
                  },
                ],
              },
            }),
          };
        }
        if (parsed.searchParams.get('action') === 'parse') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              parse: {
                title: 'Silverpine Observer',
                revid: 441200,
                categories: [{ category: 'Historical_Characters' }],
                text: fandomHtml,
              },
            }),
          };
        }
      }

      if (
        req.url ===
        'https://wiki.biligame.com/ys/%E9%93%B6%E6%9D%BE%C2%B7%E8%A7%82%E5%AF%9F%E8%80%85'
      ) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: bwikiHtml,
        };
      }

      return { status: 404, headers: {}, body: 'Not found' };
    });

    const config = loadRuntimeConfig({
      IMAGINARY_CODEX_CACHE_DIR: cacheDir,
      IMAGINARY_CODEX_SOURCES: 'both',
    });

    const service = new LoreService({
      config,
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    // 1. First search_lore bridges EN -> ZH (0 BWIKI API calls) and caches both search & pages
    const search1 = await service.searchLore({
      query: 'Silverpine Observer',
      lang: 'both',
    });
    expect(validators.search(search1)).toBe(true);
    expect(search1.data?.cache_info.hit).toBe(false);
    const reqCountAfterFirstSearch = transport.requests.length;

    // 2. Second identical search_lore is 100% cache hit (0 extra HTTP calls!)
    const search2 = await service.searchLore({
      query: 'Silverpine Observer',
      lang: 'both',
    });
    expect(validators.search(search2)).toBe(true);
    expect(search2.data?.cache_info.hit).toBe(true);
    expect(transport.requests.length).toBe(reqCountAfterFirstSearch);

    // 3. get_entry_outline on Fandom entry hits page cache written during search (0 extra HTTP calls!)
    const outline = await service.getEntryOutline({
      title: 'Silverpine Observer',
      source: 'fandom',
    });
    expect(validators.outline(outline)).toBe(true);
    expect(outline.data?.cache_info.hit).toBe(true);
    expect(transport.requests.length).toBe(reqCountAfterFirstSearch);

    // 4. read_entry_sections with NO selector returns INVALID_INPUT (blocks blind full-page export)
    const invalidRead = await service.readEntrySections({
      title: 'Silverpine Observer',
      source: 'fandom',
    });
    expect(validators.read(invalidRead)).toBe(true);
    expect(invalidRead.error?.code).toBe('INVALID_INPUT');
    expect(invalidRead.data).toBeNull();

    // 5. read_entry_sections reads History section from cache with decoded citations & change_history
    const historySection = outline.data?.sections.find(
      (s) => s.heading === 'History',
    );
    expect(historySection).toBeDefined();

    const readRes = await service.readEntrySections({
      title: 'Silverpine Observer',
      source: 'fandom',
      section_ids: [historySection!.section_id],
      include_citations: true,
      include_change_history: true,
    });
    expect(validators.read(readRes)).toBe(true);
    expect(readRes.data?.cache_info.hit).toBe(true);
    expect(readRes.data?.sections[0]?.provenance).toBe('wiki_editorial');
    expect(readRes.data?.citations.map((c) => c.id)).toEqual(['cite_note-2']);
    expect(readRes.data?.change_history).toHaveLength(2);
    expect(transport.requests.length).toBe(reqCountAfterFirstSearch);
  });

  it('enforces max_tokens budget, cursor pagination (0 upstream calls on page 2), hard cap <= 6000, and keyword_window', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);
    const longDialogueHtml = buildLongSyntheticDialogueHtml(45);

    const transport = new RecordingMockTransport((req) => {
      if (req.url.includes('genshin-impact.fandom.com/api.php')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            parse: {
              title: 'Long Synthetic Quest',
              revid: 550001,
              categories: [{ category: 'Archon_Quests' }],
              text: longDialogueHtml,
            },
          }),
        };
      }
      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({ IMAGINARY_CODEX_CACHE_DIR: cacheDir }),
      transport,
      clock,
    });

    // Page 1 with tight 500-token budget triggers clean truncation + next_cursor
    const page1 = await service.readEntrySections({
      title: 'Long Synthetic Quest',
      source: 'fandom',
      section_ids: ['s1'],
      max_tokens: 500,
    });
    expect(validators.read(page1)).toBe(true);
    expect(page1.data?.token_budget.applied_cap).toBe(500);
    expect(page1.data?.token_budget.estimated_returned).toBeLessThanOrEqual(500);
    expect(page1.data?.token_budget.truncated).toBe(true);
    expect(page1.data?.pagination.has_more).toBe(true);
    expect(page1.data?.pagination.next_cursor).toBeTruthy();
    expect(
      page1.warnings.some((w) => w.code === 'CONTENT_TRUNCATED_BY_BUDGET'),
    ).toBe(true);
    expect(transport.requests).toHaveLength(1);

    // Page 2 via cursor hits 100% local cache (ZERO extra HTTP calls!)
    const page2 = await service.readEntrySections({
      title: 'Long Synthetic Quest',
      source: 'fandom',
      cursor: page1.data!.pagination.next_cursor!,
      max_tokens: 500,
    });
    expect(validators.read(page2)).toBe(true);
    expect(page2.data?.cache_info.hit).toBe(true);
    expect(page2.data?.sections[0]?.content).not.toBe(
      page1.data?.sections[0]?.content,
    );
    expect(transport.requests).toHaveLength(1);

    // Hard cap enforces applied_cap <= 6000 even if caller requests 99999
    const capped = await service.readEntrySections({
      title: 'Long Synthetic Quest',
      source: 'fandom',
      section_ids: ['s1'],
      max_tokens: 99_999,
    });
    expect(validators.read(capped)).toBe(true);
    expect(capped.data?.token_budget.applied_cap).toBe(6_000);

    // Keyword window mode jumps directly to turn 18 with surrounding context
    const kwRes = await service.readEntrySections({
      title: 'Long Synthetic Quest',
      source: 'fandom',
      keyword: 'BRASS_KEY_SIGNAL',
      max_tokens: 1_000,
    });
    expect(validators.read(kwRes)).toBe(true);
    expect(kwRes.data?.pagination.window_mode).toBe('keyword_window');
    expect(kwRes.data?.sections[0]?.content).toContain('BRASS_KEY_SIGNAL');
    expect(kwRes.data?.sections[0]?.content).toContain('turn_17');
    expect(kwRes.data?.sections[0]?.content).toContain('turn_19');
    expect(kwRes.data?.sections[0]?.content).not.toContain('turn_1 ');
    expect(transport.requests).toHaveLength(1);
  });

  it('exposes all 3 tools, 2 prompts, and product-pure instructions over MCP protocol', async () => {
    const cacheDir = await makeTempDir();
    const bookHtml = readFixture('fx-l1-03-bwiki-book-volumes.html');

    const transport = new RecordingMockTransport((req) => {
      if (
        req.url ===
        'https://wiki.biligame.com/ys/%E9%9D%92%E9%93%9C%E6%98%9F%E7%A9%B9%E9%A6%86%E8%97%8F'
      ) {
        return { status: 200, headers: {}, body: bookHtml };
      }
      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'zh',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
    });

    const { server } = createImaginaryCodexServer({ service });
    const client = new Client({ name: 'test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const listedTools = await client.listTools();
      expect(listedTools.tools.map((t) => t.name)).toEqual([
        'search_lore',
        'get_entry_outline',
        'read_entry_sections',
      ]);
      for (const tool of listedTools.tools) {
        expect(JSON.stringify(tool.inputSchema)).not.toContain('"$ref"');
      }

      const listedPrompts = await client.listPrompts();
      expect(listedPrompts.prompts.map((p) => p.name)).toEqual([
        'lore_deep_research',
        'lore_fact_check',
      ]);

      const promptRes = await client.getPrompt({
        name: 'lore_fact_check',
        arguments: { claim: 'Synthetic unverified claim' },
      });
      expect(promptRes.messages[0]?.content.type).toBe('text');

      // Invoke search_lore & read_entry_sections through real MCP protocol
      const callSearch = await client.callTool({
        name: 'search_lore',
        arguments: { query: '青铜星穹馆藏', lang: 'zh' },
      });
      const searchText = (callSearch.content as Array<{ type: string; text: string }>)[0]!.text;
      const searchEnvelope = JSON.parse(searchText) as SearchLoreOutput;
      expect(validators.search(searchEnvelope)).toBe(true);
      expect(searchEnvelope.data?.results[0]?.title).toBe('青铜星穹馆藏');

      const callOutline = await client.callTool({
        name: 'get_entry_outline',
        arguments: { title: '青铜星穹馆藏', source: 'bwiki' },
      });
      const outlineText = (callOutline.content as Array<{ type: string; text: string }>)[0]!.text;
      const outlineEnvelope = JSON.parse(outlineText) as GetEntryOutlineOutput;
      expect(validators.outline(outlineEnvelope)).toBe(true);

      const callRead = await client.callTool({
        name: 'read_entry_sections',
        arguments: {
          title: '青铜星穹馆藏',
          source: 'bwiki',
          section_ids: ['s2'],
        },
      });
      const readText = (callRead.content as Array<{ type: string; text: string }>)[0]!.text;
      const readEnvelope = JSON.parse(readText) as ReadEntrySectionsOutput;
      expect(validators.read(readEnvelope)).toBe(true);
      expect(readEnvelope.data?.sections[0]?.provenance).toBe(
        'ingame_text_transcribed',
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('CLI doctor recommends IMAGINARY_CODEX_SOURCES=zh when Fandom times out, and cache stats/clear work cleanly', async () => {
    const cacheDir = await makeTempDir();
    const transport = new RecordingMockTransport((req) => {
      if (req.url.includes('genshin-impact.fandom.com')) {
        throw new HttpTimeoutError(req.url, 5_000);
      }
      return { status: 200, headers: {}, body: '<html><body>BWIKI OK</body></html>' };
    });

    const serviceFactory = () =>
      new LoreService({
        config: loadRuntimeConfig({ IMAGINARY_CODEX_CACHE_DIR: cacheDir }),
        transport,
      });

    const doctorOut: string[] = [];
    const doctorErr: string[] = [];
    const code = await runCli(
      ['doctor'],
      {
        stdout: (l) => doctorOut.push(l),
        stderr: (l) => doctorErr.push(l),
      },
      serviceFactory,
    );
    expect(code).toBe(0);
    expect(doctorErr).toHaveLength(0);
    expect(doctorOut.join('\n')).toContain('Recommendation: IMAGINARY_CODEX_SOURCES=zh');
    expect(doctorOut.join('\n')).toContain('BWIKI (zh):         OK');
    expect(doctorOut.join('\n')).toContain('Fandom (en):        UNAVAILABLE');

    const statsOut: string[] = [];
    expect(
      await runCli(
        ['cache', 'stats'],
        { stdout: (l) => statsOut.push(l), stderr: () => undefined },
        serviceFactory,
      ),
    ).toBe(0);
    expect(statsOut.join('\n')).toContain('Entries:     0');

    const clearOut: string[] = [];
    expect(
      await runCli(
        ['cache', 'clear'],
        { stdout: (l) => clearOut.push(l), stderr: () => undefined },
        serviceFactory,
      ),
    ).toBe(0);
    expect(clearOut.join('\n')).toContain('Cleared 0 cached entries');
  });

  it('keeps user-facing MCP instructions, tool descriptions, and prompts strictly product-pure', () => {
    const forbiddenTokens = ['edgeone', '567', 'referer', 'bypass', '内鬼'];
    const userFacingCorpus = [
      SERVER_INSTRUCTIONS,
      ...Object.values(TOOL_DESCRIPTIONS),
      ...BUILTIN_PROMPTS.map((p) => JSON.stringify(p)),
      JSON.stringify(renderBuiltinPrompt('lore_deep_research', { topic: 'Test' })),
      JSON.stringify(renderBuiltinPrompt('lore_fact_check', { claim: 'Test' })),
    ]
      .join('\n')
      .toLowerCase();

    for (const token of forbiddenTokens) {
      expect(userFacingCorpus).not.toContain(token);
    }
  });

  it('Audit B3 & B5 regression: rejects malformed runtime inputs with INVALID_INPUT and strictly bounds oversized blocks under empty-H2 parents', async () => {
    const cacheDir = await makeTempDir();
    const denseBlock = '青铜星穹'.repeat(300); // ~840 tokens in a single CJK block
    const emptyH2Html = `<div class="mw-parser-output">
      <h2><span class="mw-headline" id="Chapter_1">Chapter 1</span></h2>
      <h3><span class="mw-headline" id="Part_1">Part 1</span></h3>
      <p>${denseBlock}</p>
    </div>`;

    const transport = new RecordingMockTransport(() => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        parse: {
          title: 'Dense Folio',
          revid: 7001,
          categories: [{ category: 'Books' }],
          text: emptyH2Html,
        },
      }),
    }));

    const service = new LoreService({
      config: loadRuntimeConfig({ IMAGINARY_CODEX_CACHE_DIR: cacheDir }),
      transport,
    });

    // B3: non-numeric max_tokens / limit / non-string section_ids return INVALID_INPUT (never NaN or TypeError)
    const badTokens = await service.readEntrySections({
      title: 'Dense Folio',
      source: 'fandom',
      section_ids: ['s1'],
      max_tokens: 'abc' as unknown as number,
    });
    expect(badTokens.error?.code).toBe('INVALID_INPUT');
    expect(validators.read(badTokens)).toBe(true);

    const badSectionItem = await service.readEntrySections({
      title: 'Dense Folio',
      source: 'fandom',
      section_ids: [123 as unknown as string],
    });
    expect(badSectionItem.error?.code).toBe('INVALID_INPUT');
    expect(validators.read(badSectionItem)).toBe(true);

    const badLimit = await service.searchLore({
      query: 'Dense Folio',
      limit: Number.NaN,
    });
    expect(badLimit.error?.code).toBe('INVALID_INPUT');
    expect(validators.search(badLimit)).toBe(true);

    // B5: empty H2 parent + oversized dense CJK H3 block stays strictly <= applied_cap (500) AND returns content on page 1
    const res = await service.readEntrySections({
      title: 'Dense Folio',
      source: 'fandom',
      section_ids: ['s1'],
      max_tokens: 500,
    });
    expect(validators.read(res)).toBe(true);
    expect(res.data?.token_budget.estimated_returned).toBeGreaterThan(0);
    expect(res.data?.token_budget.estimated_returned).toBeLessThanOrEqual(500);
    expect(res.data?.token_budget.truncated).toBe(true);
  });

  it('v0.2 Phase 1A: reports duration_ms, deduplicates concurrent page fetches, emits one-time memory fallback warning, and backfills BWIKI cross_lang_titles via AliasRegistry (U5-3A)', async () => {
    const parentDir = await makeTempDir();
    const blockingFilePath = path.join(parentDir, 'unwritable-cache-path');
    await fsp.writeFile(blockingFilePath, 'blocked', 'utf8');

    const clock = new VirtualClock(1_700_000_000_000);
    const bwikiHtml = readFixture('fx-mix-01-bwiki-mixed-pre.html');
    let bwikiFetchCount = 0;

    const transport = new RecordingMockTransport(async (req) => {
      if (req.url.includes('wiki.biligame.com/ys/')) {
        bwikiFetchCount += 1;
        clock.advance(120);
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: bwikiHtml,
        };
      }
      return { status: 404, headers: {}, body: 'not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: blockingFilePath,
        IMAGINARY_CODEX_SOURCES: 'zh',
      }),
      transport,
      clock,
      aliasRegistry: AliasRegistry.fromEntries([
        {
          canonical_zh: '银松观察者',
          canonical_en: 'Synthetic Archon of Wisdom',
        },
      ]),
    });

    // 1. Concurrent get_entry_outline + read_entry_sections on same uncached page -> strictly 1 upstream fetch
    const [outlineRes, readRes] = await Promise.all([
      service.getEntryOutline({ title: '银松观察者', source: 'bwiki' }),
      service.readEntrySections({
        title: '银松观察者',
        source: 'bwiki',
        section_ids: ['s1'],
      }),
    ]);

    expect(bwikiFetchCount).toBe(1);
    expect(outlineRes.error).toBeNull();
    expect(readRes.error).toBeNull();
    expect(validators.outline(outlineRes)).toBe(true);
    expect(validators.read(readRes)).toBe(true);

    // 2. duration_ms reported as non-negative integer
    expect(typeof outlineRes.duration_ms).toBe('number');
    expect(outlineRes.duration_ms).toBeGreaterThanOrEqual(0);
    expect(typeof readRes.duration_ms).toBe('number');

    // 3. U5-3 Option A: BWIKI single-page read backfills known cross_lang_titles at zero network cost
    expect(outlineRes.data?.cross_lang_titles?.en).toBe('Synthetic Archon of Wisdom');
    expect(readRes.data?.cross_lang_titles?.en).toBe('Synthetic Archon of Wisdom');

    // 4. One-time CACHE_MEMORY_FALLBACK_ACTIVE warning emitted across the two calls, then suppressed
    const fallbackWarningsFirstBatch = [
      ...outlineRes.warnings,
      ...readRes.warnings,
    ].filter((w) => w.code === 'CACHE_MEMORY_FALLBACK_ACTIVE');
    expect(fallbackWarningsFirstBatch).toHaveLength(1);

    const followUp = await service.getEntryOutline({
      title: '银松观察者',
      source: 'bwiki',
    });
    expect(followUp.data?.cache_info.hit).toBe(true);
    expect(
      followUp.warnings.some((w) => w.code === 'CACHE_MEMORY_FALLBACK_ACTIVE'),
    ).toBe(false);
    expect(validators.outline(followUp)).toBe(true);
  });
});
