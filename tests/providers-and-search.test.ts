import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  AliasRegistry,
  analyzeQueryForCoreEntity,
  buildChinesePrefixTrim,
  BwikiProvider,
  CompliantHttpClient,
  DEFAULT_FANDOM_TIMEOUT_MS,
  FandomProvider,
  generateChineseMorphVariants,
  HttpTimeoutError,
  inferCandidateEntryType,
  isFandomNoiseTitle,
  loadRuntimeConfig,
  LoreSearchEngine,
  normalizeLookupKey,
  ProviderError,
  SessionCircuitBreaker,
  VirtualClock,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
  type SearchLoreOutput,
} from '../src/index.js';
import { isProtocolMcpError } from '../src/mcp/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, './fixtures');
const SCHEMAS_V1_DIR = path.resolve(__dirname, '../schemas/v1');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

function createSearchOutputValidator() {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const load = (file: string) =>
    JSON.parse(
      fs.readFileSync(path.join(SCHEMAS_V1_DIR, file), 'utf8'),
    ) as Record<string, unknown>;
  ajv.addSchema(load('common.schema.json'));
  ajv.addSchema(load('envelope.schema.json'));
  return ajv.compile(load('search-lore.output.schema.json'));
}

class MockTransport implements HttpTransport {
  public readonly requests: HttpRequest[] = [];
  private readonly handler: (req: HttpRequest) => Promise<HttpResponse> | HttpResponse;

  constructor(
    handler: (req: HttpRequest) => Promise<HttpResponse> | HttpResponse,
  ) {
    this.handler = handler;
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req);
    return this.handler(req);
  }
}

function assertAllRequestsCompliant(requests: HttpRequest[]): void {
  for (const req of requests) {
    const headerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
    expect(headerKeys).not.toContain('referer');
    expect(headerKeys).not.toContain('origin');
    expect(req.headers['user-agent']).toMatch(/^imaginary-codex\/\d+\.\d+\.\d+/);
    if (req.url.includes('/api.php')) {
      const parsed = new URL(req.url);
      expect(parsed.searchParams.get('maxlag')).toBe('5');
      expect(parsed.searchParams.get('format')).toBe('json');
      expect(parsed.searchParams.get('formatversion')).toBe('2');
    }
  }
}

function jsonResponse(body: unknown, status = 200): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function htmlResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    body,
  };
}

describe('Phase 2B: BwikiProvider & FandomProvider compliance, resilience, and filtering', () => {
  it('BwikiProvider enforces path whitelist before fetch and on 3xx redirects, while isolating bwiki_api 567 cooldown from bwiki_page', async () => {
    const clock = new VirtualClock(10_000);
    const circuit = new SessionCircuitBreaker({ clock });
    const bookHtml = readFixture('fx-l1-03-bwiki-book-volumes.html');

    const transport = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php')) {
        return htmlResponse('EdgeOne 567', 567);
      }
      if (req.url.endsWith('/ys/%E6%97%A7%E9%A6%86%E8%97%8F')) {
        return htmlResponse('', 302, {
          location: '/ys/%E9%9D%92%E9%93%9C%E6%98%9F%E7%A9%B9%E9%A6%86%E8%97%8F',
        });
      }
      if (req.url.endsWith('/ys/%E6%81%B6%E6%84%8F%E8%B7%B3%E8%BD%AC')) {
        return htmlResponse('', 302, {
          location: '/ys/index.php?biliLogin=1',
        });
      }
      if (
        req.url.endsWith(
          '/ys/%E9%9D%92%E9%93%9C%E6%98%9F%E7%A9%B9%E9%A6%86%E8%97%8F',
        )
      ) {
        return htmlResponse(bookHtml, 200);
      }
      return htmlResponse('Not found', 404);
    });

    const httpClient = new CompliantHttpClient({ transport });
    const bwiki = new BwikiProvider({
      httpClient,
      circuitBreaker: circuit,
      clock,
    });

    // 1. Blocked non-main-namespace path NEVER reaches HTTP transport
    await expect(bwiki.fetchPage('特殊:随机页面')).rejects.toMatchObject({
      code: 'PATH_BLOCKED_BY_WHITELIST',
      source: 'bwiki',
    });
    expect(transport.requests).toHaveLength(0);

    // 2. Validated 302 redirect to main-namespace page succeeds
    const redirected = await bwiki.fetchPage('旧馆藏');
    expect(redirected.canonical_title).toBe('青铜星穹馆藏');
    expect(redirected.html).toContain('卷一·霜夜记事');

    // 3. Disallowed 302 redirect to `index.php?biliLogin=1` is rejected
    await expect(bwiki.fetchPage('恶意跳转')).rejects.toMatchObject({
      code: 'PATH_BLOCKED_BY_WHITELIST',
      source: 'bwiki',
    });

    // 4. HTTP 567 on `/ys/api.php` triggers ZERO retry and opens `bwiki_api` for 180s
    const requestsBeforeApi = transport.requests.length;
    await expect(bwiki.search('青铜星穹', 5)).rejects.toMatchObject({
      code: 'WAF_BLOCKED',
      source: 'bwiki',
      status: 567,
      retryAfterSeconds: 180,
    });
    expect(transport.requests.length - requestsBeforeApi).toBe(1);
    expect(circuit.getSnapshot('bwiki_api').state).toBe('OPEN');

    // Second search call immediately rejected by cooldown (0 extra HTTP calls)
    await expect(bwiki.search('青铜星穹', 5)).rejects.toMatchObject({
      code: 'RATE_LIMITED_COOLDOWN',
    });
    expect(transport.requests.length - requestsBeforeApi).toBe(1);

    // 5. `bwiki_page` CDN reads remain completely unaffected by `bwiki_api` cooldown!
    expect(circuit.getSnapshot('bwiki_page').state).toBe('CLOSED');
    const directAfter567 = await bwiki.fetchPage('青铜星穹馆藏');
    expect(directAfter567.canonical_title).toBe('青铜星穹馆藏');

    assertAllRequestsCompliant(transport.requests);
  });

  it('FandomProvider filters noise subpages and opens 10-minute session circuit on 5s timeout', async () => {
    const clock = new VirtualClock(20_000);
    const circuit = new SessionCircuitBreaker({ clock });
    let shouldTimeout = false;

    const transport = new MockTransport((req) => {
      if (shouldTimeout) {
        throw new HttpTimeoutError(req.url, req.timeoutMs);
      }
      return jsonResponse({
        query: {
          search: [
            { title: 'Silverpine Observer/Voice-Overs', snippet: 'Voice lines' },
            { title: 'Silverpine Observer/Gallery', snippet: 'Images' },
            { title: 'Silverpine Observer (Avatar)', snippet: 'Avatar icon' },
            {
              title: 'Silverpine Observer',
              snippet: 'A <span class="searchmatch">synthetic</span> archivist.',
              timestamp: '2026-12-10T10:00:00Z',
            },
          ],
        },
      });
    });

    const httpClient = new CompliantHttpClient({ transport });
    const fandom = new FandomProvider({
      httpClient,
      circuitBreaker: circuit,
      clock,
      timeoutMs: 5_000,
    });

    const filtered = await fandom.search('Silverpine Observer', 5);
    expect(filtered.map((c) => c.title)).toEqual(['Silverpine Observer']);
    expect(filtered[0]?.snippet).toBe('A synthetic archivist.');

    // Explicit voice-over query retains Voice-Overs subpage
    const voiceExplicit = await fandom.search(
      'Silverpine Observer Voice-Overs',
      5,
    );
    expect(voiceExplicit.some((c) => c.title.includes('/Voice-Overs'))).toBe(
      true,
    );

    // Trigger 5s timeout -> opens circuit for 600s
    shouldTimeout = true;
    await expect(fandom.search('Timeout Query', 5)).rejects.toMatchObject({
      code: 'SOURCE_TIMEOUT',
      source: 'fandom',
      retryAfterSeconds: 600,
    });
    expect(circuit.getSnapshot('fandom').state).toBe('OPEN');

    const countAfterTimeout = transport.requests.length;
    await expect(fandom.search('Next Query', 5)).rejects.toBeInstanceOf(
      ProviderError,
    );
    expect(transport.requests.length).toBe(countAfterTimeout);

    assertAllRequestsCompliant(transport.requests);
  });
});

describe('Phase 2B: LoreSearchEngine 5-tier priority pipeline & cross-language alignment', () => {
  const validateSearchOutput = createSearchOutputValidator();

  it('Tier 3 Cross-Language Bridge: EN query resolves ZH via Fandom #Other_Languages and fetches BWIKI CDN HTML with ZERO BWIKI API calls', async () => {
    const clock = new VirtualClock(50_000);
    const circuit = new SessionCircuitBreaker({ clock });
    const fandomHtml = readFixture('fx-mix-02-fandom-editorial-blockquote.html');
    const bwikiHtml = readFixture('fx-mix-01-bwiki-mixed-pre.html');

    const transport = new MockTransport((req) => {
      if (req.url.includes('genshin-impact.fandom.com/api.php')) {
        const parsed = new URL(req.url);
        if (parsed.searchParams.get('list') === 'search') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Silverpine Observer',
                  snippet: 'Legendary archivist in Mistbell Corridor.',
                  timestamp: '2026-12-10T10:00:00Z',
                },
              ],
            },
          });
        }
        if (parsed.searchParams.get('action') === 'parse') {
          return jsonResponse({
            parse: {
              title: 'Silverpine Observer',
              revid: 441200,
              categories: [{ category: 'Historical_Characters' }],
              text: fandomHtml,
            },
          });
        }
      }

      // Bridged Simplified Chinese title (`银松·观察者` from Fandom `#Other_Languages`)
      if (
        req.url ===
        'https://wiki.biligame.com/ys/%E9%93%B6%E6%9D%BE%C2%B7%E8%A7%82%E5%AF%9F%E8%80%85'
      ) {
        return htmlResponse(bwikiHtml, 200);
      }

      return htmlResponse('Not found', 404);
    });

    const httpClient = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    const output: SearchLoreOutput = await engine.search({
      query: 'Silverpine Observer',
      lang: 'both',
      limit: 5,
      include_top_outline: true,
    });

    // ZERO calls to BWIKI `/ys/api.php`!
    const bwikiApiCalls = transport.requests.filter((r) =>
      r.url.includes('wiki.biligame.com/ys/api.php'),
    );
    expect(bwikiApiCalls).toHaveLength(0);

    expect(output.error).toBeNull();
    expect(output.degraded).toBe(false);
    expect(output.data?.fallback_applied).toEqual({
      type: 'cross_lang_bridge',
      effective_query: '银松·观察者',
    });
    expect(output.data?.results).toHaveLength(2);
    expect(output.data?.results[0]?.alignment_status).toBe('aligned');
    expect(output.data?.results[0]?.cross_lang_titles?.zh).toBe('银松观察者');
    expect(output.data?.results[0]?.cross_lang_titles?.en).toBe(
      'Silverpine Observer',
    );
    expect(output.data?.top_entry_preview).not.toBeNull();
    expect(output.data?.top_entry_preview?.sections.length).toBeGreaterThan(0);

    const valid = validateSearchOutput(output);
    expect(validateSearchOutput.errors).toBeNull();
    expect(valid).toBe(true);
    assertAllRequestsCompliant(transport.requests);
  });

  it('Tier 1 + Tier 2: alias resolution hits BWIKI direct CDN HTML with ZERO BWIKI API calls and attaches disambiguation preview', async () => {
    const clock = new VirtualClock(60_000);
    const circuit = new SessionCircuitBreaker({ clock });
    const disambigHtml = readFixture('fx-edge-06-bwiki-disambiguation.html');

    const transport = new MockTransport((req) => {
      if (
        req.url ===
        'https://wiki.biligame.com/ys/%E9%9C%9C%E5%A4%9C%E8%AE%B0%E4%BA%8B'
      ) {
        return htmlResponse(disambigHtml, 200);
      }
      if (req.url.includes('genshin-impact.fandom.com/api.php')) {
        return jsonResponse({
          query: {
            search: [
              {
                title: 'Frostnight Record',
                snippet: 'Synthetic chronicle entry.',
                timestamp: '2026-12-12T00:00:00Z',
              },
            ],
          },
        });
      }
      return htmlResponse('Not found', 404);
    });

    const aliases = AliasRegistry.fromEntries([
      {
        canonical_zh: '霜夜记事',
        canonical_en: 'Frostnight Record',
        variants: ['青铜馆藏·霜夜记事', 'Frostnight'],
      },
    ]);

    const httpClient = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: aliases,
      clock,
    });

    const output = await engine.search({
      query: '《青铜馆藏・霜夜记事》',
      lang: 'both',
      include_top_outline: true,
    });

    // Zero BWIKI API calls
    expect(
      transport.requests.filter((r) => r.url.includes('/ys/api.php')),
    ).toHaveLength(0);

    expect(output.data?.alias_matched?.canonical_zh).toBe('霜夜记事');
    expect(output.data?.alias_matched?.canonical_en).toBe('Frostnight Record');
    expect(output.data?.results[0]?.alignment_status).toBe('aligned');
    expect(output.data?.results[0]?.is_disambiguation).toBe(true);
    expect(output.data?.top_entry_preview?.disambiguation_targets).toHaveLength(2);
    expect(
      output.warnings.some((w) => w.code === 'DISAMBIGUATION_DETECTED'),
    ).toBe(true);

    expect(validateSearchOutput(output)).toBe(true);
    expect(validateSearchOutput.errors).toBeNull();
  });

  it('Tier 4 BWIKI API Fallbacks: supports multiword_split and Chinese prefix_trim within burst=2 token bucket', async () => {
    const clock = new VirtualClock(70_000);
    const circuit = new SessionCircuitBreaker({ clock });

    const transport = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php')) {
        const srsearch = new URL(req.url).searchParams.get('srsearch') ?? '';
        if (srsearch === '青铜星穹') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: '青铜星穹馆藏',
                  snippet: '严禁发布内鬼内容。虚构多卷藏书。',
                  timestamp: '2026-12-05T00:00:00Z',
                },
              ],
            },
          });
        }
        if (srsearch === '雾钟回廊') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: '雾钟回廊',
                  snippet: '古老的虚构回廊遗址。',
                  timestamp: '2026-12-06T00:00:00Z',
                },
              ],
            },
          });
        }
        return jsonResponse({ query: { search: [] } });
      }
      return htmlResponse('Not found', 404);
    });

    const httpClient = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'zh',
      clock,
    });

    // 1. Chinese trailing typo prefix trim (`青铜星穹错` -> `青铜星穹`)
    const typoRes = await engine.search({
      query: '青铜星穹错',
      lang: 'both',
      include_top_outline: false,
    });
    expect(typoRes.degraded).toBe(false); // IMAGINARY_CODEX_SOURCES=zh is user config, NOT degradation!
    expect(typoRes.sources_skipped).toEqual([
      { source: 'fandom', reason: 'configured_disabled' },
    ]);
    expect(typoRes.data?.fallback_applied).toEqual({
      type: 'prefix_trim',
      effective_query: '青铜星穹',
    });
    expect(typoRes.data?.results[0]?.title).toBe('青铜星穹馆藏');
    expect(typoRes.data?.results[0]?.snippet).not.toContain('内鬼');
    expect(validateSearchOutput(typoRes)).toBe(true);

    // 2. Multi-word split (`原神 雾钟回廊 剧情` -> `雾钟回廊`)
    const multiRes = await engine.search({
      query: '原神 雾钟回廊 剧情',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(multiRes.data?.fallback_applied).toEqual({
      type: 'multiword_split',
      effective_query: '雾钟回廊',
    });
    expect(multiRes.data?.results[0]?.title).toBe('雾钟回廊');
    expect(validateSearchOutput(multiRes)).toBe(true);
  });

  it('Degrades gracefully when Fandom times out, marks unaligned candidates when both return unrelated entries, and returns ALL_SOURCES_UNAVAILABLE when both fail', async () => {
    const clock = new VirtualClock(80_000);
    const circuit = new SessionCircuitBreaker({ clock });
    const unreleasedHtml = readFixture('fx-edge-04-bwiki-unreleased-list.html');

    let failBwiki = false;
    let failFandom = true;

    const transport = new MockTransport((req) => {
      if (req.url.includes('genshin-impact.fandom.com')) {
        if (failFandom) {
          throw new HttpTimeoutError(req.url, req.timeoutMs);
        }
        return jsonResponse({
          query: {
            search: [
              { title: 'Unrelated Synthetic Page', snippet: 'Different topic.' },
            ],
          },
        });
      }
      if (failBwiki) {
        return htmlResponse('EdgeOne 567', 567);
      }
      if (req.url.endsWith('/ys/%E6%9C%AA%E5%AE%9E%E8%A3%85')) {
        return htmlResponse(unreleasedHtml, 200);
      }
      if (req.url.includes('/ys/api.php')) {
        return jsonResponse({
          query: {
            search: [{ title: '未实装', snippet: '官方公开角色汇总。' }],
          },
        });
      }
      return htmlResponse('Not found', 404);
    });

    const httpClient = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    // 1. Fandom times out -> degrades cleanly to BWIKI `未实装`
    const degradedRes = await engine.search({
      query: '未实装',
      lang: 'both',
      include_top_outline: true,
    });
    expect(degradedRes.degraded).toBe(true);
    expect(degradedRes.error).toBeNull();
    expect(degradedRes.data?.results[0]?.title).toBe('未实装');
    expect(degradedRes.data?.results[0]?.alignment_status).toBe('single_source');
    expect(validateSearchOutput(degradedRes)).toBe(true);

    // 2. Both fail -> returns ALL_SOURCES_UNAVAILABLE
    failBwiki = true;
    const allDownRes = await engine.search({
      query: '双源故障测试词条',
      lang: 'both',
    });
    expect(allDownRes.degraded).toBe(true);
    expect(allDownRes.data).toBeNull();
    expect(allDownRes.error?.code).toBe('ALL_SOURCES_UNAVAILABLE');
    expect(validateSearchOutput(allDownRes)).toBe(true);

    // 3. After cooldown expires, both succeed with unrelated hits -> unaligned_candidate + warning
    clock.advance(601_000);
    failBwiki = false;
    failFandom = false;
    const unalignedRes = await engine.search({
      query: '未实装',
      lang: 'both',
      include_top_outline: false,
    });
    expect(unalignedRes.degraded).toBe(false);
    expect(unalignedRes.data?.results.every((r) => r.alignment_status === 'unaligned_candidate')).toBe(true);
    expect(
      unalignedRes.warnings.some((w) => w.code === 'LOW_CONFIDENCE_CROSS_LANG'),
    ).toBe(true);
    expect(validateSearchOutput(unalignedRes)).toBe(true);
  });

  it('Audit B4 & B6 regression: prevents HALF_OPEN lockup, stops queued concurrent calls after 567, and avoids false ALL_SOURCES_UNAVAILABLE when Tier 4 succeeds with 0 hits', async () => {
    const clock = new VirtualClock(90_000);
    const circuit = new SessionCircuitBreaker({ clock });
    let hitCount = 0;

    // 1. Concurrent queued calls: call #1 hits 567 -> opens circuit -> call #2 fails fast with 0 extra HTTP calls
    const transportRace = new MockTransport(async () => {
      hitCount += 1;
      return htmlResponse('EdgeOne 567', 567);
    });
    const bwikiRace = new BwikiProvider({
      httpClient: new CompliantHttpClient({ transport: transportRace }),
      circuitBreaker: circuit,
      clock,
    });

    const [r1, r2] = await Promise.allSettled([
      bwikiRace.search('并发测试一', 5),
      bwikiRace.search('并发测试二', 5),
    ]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect(hitCount).toBe(1);

    // 2. HALF_OPEN probe hitting a whitelist-blocked redirect releases probe instead of locking up forever
    const clockHalf = new VirtualClock(100_000);
    const circuitHalf = new SessionCircuitBreaker({ clock: clockHalf });
    circuitHalf.recordFailure('bwiki_page', 'http_567');
    clockHalf.advance(181_000); // now HALF_OPEN

    const bwikiHalf = new BwikiProvider({
      httpClient: new CompliantHttpClient({
        transport: new MockTransport((req) => {
          if (req.url.endsWith('/ys/%E6%81%B6%E6%84%8F%E8%B7%B3%E8%BD%AC')) {
            return htmlResponse('', 302, { location: '/ys/index.php?biliLogin=1' });
          }
          return htmlResponse('<html><body><div class="mw-parser-output"><p>OK</p></div></body></html>', 200);
        }),
      }),
      circuitBreaker: circuitHalf,
      clock: clockHalf,
    });

    await expect(bwikiHalf.fetchPage('恶意跳转')).rejects.toMatchObject({
      code: 'PATH_BLOCKED_BY_WHITELIST',
    });
    // Next probe MUST succeed (not permanently locked in HALF_OPEN)
    const recovered = await bwikiHalf.fetchPage('正常词条');
    expect(recovered.canonical_title).toBe('正常词条');
    expect(circuitHalf.getSnapshot('bwiki_page').state).toBe('CLOSED');

    // 3. B6: Tier 2 CDN timeout + Tier 4 API success with 0 hits -> returns empty results + degraded=true (NOT ALL_SOURCES_UNAVAILABLE)
    const clockB6 = new VirtualClock(110_000);
    const circuitB6 = new SessionCircuitBreaker({ clock: clockB6 });
    const transportB6 = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php')) {
        return jsonResponse({ query: { search: [] } });
      }
      throw new HttpTimeoutError(req.url, req.timeoutMs);
    });
    const httpClientB6 = new CompliantHttpClient({ transport: transportB6 });
    const engineB6 = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({
        httpClient: httpClientB6,
        circuitBreaker: circuitB6,
        clock: clockB6,
      }),
      fandomProvider: new FandomProvider({
        httpClient: httpClientB6,
        circuitBreaker: circuitB6,
        clock: clockB6,
      }),
      circuitBreaker: circuitB6,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'zh',
      clock: clockB6,
    });

    const b6Res = await engineB6.search({
      query: '不存在的虚构词条',
      lang: 'zh',
    });
    expect(b6Res.error).toBeNull();
    expect(b6Res.degraded).toBe(true);
    expect(b6Res.data?.results).toEqual([]);
    expect(validateSearchOutput(b6Res)).toBe(true);
  });

  it('Phase 3 regression: filters Fandom /Change History subpages, fast-fails OPEN circuit in 0ms, and skips wasted BWIKI probes on long fabricated questions', async () => {
    expect(
      isFandomNoiseTitle('Synthetic Order/Change History', 'Synthetic Order'),
    ).toBe(true);
    expect(
      isFandomNoiseTitle('Synthetic Order/Change History', 'Synthetic Order change history'),
    ).toBe(false);

    // OPEN circuit breaker must short-circuit in 0ms without sleeping in rate limiter
    const clock = new VirtualClock(200_000);
    const circuit = new SessionCircuitBreaker({ clock });
    circuit.recordFailure('fandom', 'timeout');
    const fandom = new FandomProvider({
      httpClient: new CompliantHttpClient({
        transport: new MockTransport(() => {
          throw new Error('Should not hit transport when OPEN');
        }),
      }),
      circuitBreaker: circuit,
      clock,
    });
    const before = clock.now();
    await expect(fandom.search('Synthetic', 5)).rejects.toMatchObject({
      code: 'RATE_LIMITED_COOLDOWN',
      circuitShortCircuit: true,
    });
    expect(clock.now() - before).toBe(0);

    // Long fabricated Chinese question should skip Tier-2 direct CDN 404 probe & Tier-4 prefix_trim
    const requestedUrls: string[] = [];
    const clock2 = new VirtualClock(300_000);
    const circuit2 = new SessionCircuitBreaker({ clock: clock2 });
    const http2 = new CompliantHttpClient({
      transport: new MockTransport((req) => {
        requestedUrls.push(req.url);
        if (req.url.includes('/ys/api.php')) {
          return jsonResponse({ query: { search: [] } });
        }
        return htmlResponse('Not found', 404);
      }),
    });
    const engine2 = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http2, circuitBreaker: circuit2, clock: clock2 }),
      fandomProvider: new FandomProvider({ httpClient: http2, circuitBreaker: circuit2, clock: clock2 }),
      circuitBreaker: circuit2,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'zh',
      clock: clock2,
    });

    const q5 = await engine2.search({
      query: '虚构神明真名阿斯塔罗特实装剧情',
      lang: 'zh',
    });
    expect(q5.error).toBeNull();
    expect(q5.data?.results).toEqual([]);
    // Only 1 BWIKI API call (no wasted direct CDN HTML 404 probe and no wasted prefix_trim call)
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('/ys/api.php');
  });

  it('v0.2 Phase 1A (IMP-05): deduplicates concurrent requests, isolates Fandom from BWIKI 567 with 0ms queued fail-fast, honors cooldown CDN fallback, and sets Fandom timeout to 6500ms', async () => {
    // 1. Default Fandom timeout relaxed to 6,500 ms
    expect(DEFAULT_FANDOM_TIMEOUT_MS).toBe(6_500);
    expect(loadRuntimeConfig({}).fandomTimeoutMs).toBe(6_500);

    // 2. Concurrent provider-level in-flight deduplication
    const clockDedup = new VirtualClock(400_000);
    const circuitDedup = new SessionCircuitBreaker({ clock: clockDedup });
    let fandomSearchHits = 0;
    let bwikiPageHits = 0;

    const dedupHttp = new CompliantHttpClient({
      transport: new MockTransport(async (req) => {
        if (req.url.includes('genshin-impact.fandom.com')) {
          fandomSearchHits += 1;
          return jsonResponse({
            query: { search: [{ title: 'Brass Chronicle', snippet: 'ok' }] },
          });
        }
        bwikiPageHits += 1;
        return htmlResponse(
          '<html><body><div class="mw-parser-output"><p>青铜典籍正文</p></div></body></html>',
        );
      }),
    });

    const fandomDedup = new FandomProvider({
      httpClient: dedupHttp,
      circuitBreaker: circuitDedup,
      clock: clockDedup,
    });
    const bwikiDedup = new BwikiProvider({
      httpClient: dedupHttp,
      circuitBreaker: circuitDedup,
      clock: clockDedup,
    });

    await Promise.all([
      fandomDedup.search('Brass Chronicle', 5),
      fandomDedup.search('Brass Chronicle', 5),
      fandomDedup.search('brass chronicle', 5),
      bwikiDedup.fetchPage('青铜典籍'),
      bwikiDedup.fetchPage('青铜典籍'),
    ]);
    expect(fandomSearchHits).toBe(1);
    expect(bwikiPageHits).toBe(1);

    // 3. BWIKI 567 under mixed concurrent load: queued BWIKI calls fail fast in 0ms (no 6s sleep),
    // while concurrent Fandom calls remain 100% isolated and succeed
    const clockIso = new VirtualClock(500_000);
    const circuitIso = new SessionCircuitBreaker({ clock: clockIso });
    let bwikiApiAttempts = 0;
    let fandomIsoHits = 0;

    const isoHttp = new CompliantHttpClient({
      transport: new MockTransport((req) => {
        if (req.url.includes('/ys/api.php')) {
          bwikiApiAttempts += 1;
          return htmlResponse('EdgeOne 567', 567);
        }
        fandomIsoHits += 1;
        return jsonResponse({
          query: { search: [{ title: 'Isolated Entry', snippet: 'healthy' }] },
        });
      }),
    });

    const bwikiIso = new BwikiProvider({
      httpClient: isoHttp,
      circuitBreaker: circuitIso,
      clock: clockIso,
    });
    const fandomIso = new FandomProvider({
      httpClient: isoHttp,
      circuitBreaker: circuitIso,
      clock: clockIso,
    });

    const beforeIso = clockIso.now();
    const [b1, b2, b3, f1, f2] = await Promise.allSettled([
      bwikiIso.search('并发一', 5),
      bwikiIso.search('并发二', 5),
      bwikiIso.search('并发三', 5),
      fandomIso.search('Isolated Alpha', 5),
      fandomIso.search('Isolated Beta', 5),
    ]);

    expect(bwikiApiAttempts).toBe(1);
    expect(b1.status).toBe('rejected');
    expect(b2.status).toBe('rejected');
    expect(b3.status).toBe('rejected');
    expect(f1.status).toBe('fulfilled');
    expect(f2.status).toBe('fulfilled');
    expect(fandomIsoHits).toBe(2);
    // Elapsed clock must reflect only Fandom's single 500ms spacing (NOT 6s/12s BWIKI token-bucket sleep!)
    expect(clockIso.now() - beforeIso).toBeLessThan(1_000);
    expect(circuitIso.getSnapshot('bwiki_api').state).toBe('OPEN');
    expect(circuitIso.getSnapshot('fandom').state).toBe('CLOSED');

    // 4. BWIKI API cooldown direct CDN fallback (R5): multi-word zh query recovers via CDN token probe,
    // and unmatched single-source zh query returns RATE_LIMITED_COOLDOWN (not ALL_SOURCES_UNAVAILABLE)
    const clockCd = new VirtualClock(600_000);
    const circuitCd = new SessionCircuitBreaker({ clock: clockCd });
    circuitCd.recordFailure('bwiki_api', 'http_567');

    const bwikiHtml = readFixture('fx-mix-01-bwiki-mixed-pre.html');
    const cdHttp = new CompliantHttpClient({
      transport: new MockTransport((req) => {
        if (req.url.includes('/ys/api.php')) {
          throw new Error('Should never hit /ys/api.php while bwiki_api is OPEN');
        }
        if (req.url.endsWith(`/ys/${encodeURIComponent('银松观察者')}`)) {
          return htmlResponse(bwikiHtml, 200);
        }
        return htmlResponse('Not found', 404);
      }),
    });

    const engineCd = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: cdHttp, circuitBreaker: circuitCd, clock: clockCd }),
      fandomProvider: new FandomProvider({ httpClient: cdHttp, circuitBreaker: circuitCd, clock: clockCd }),
      circuitBreaker: circuitCd,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'zh',
      clock: clockCd,
    });

    const recovered = await engineCd.search({
      query: '银松观察者 考据',
      lang: 'zh',
    });
    expect(recovered.error).toBeNull();
    expect(recovered.degraded).toBe(true);
    expect(recovered.data?.results.length).toBeGreaterThan(0);
    expect(recovered.data?.results[0]?.title).toBe('银松观察者');
    expect(
      recovered.warnings.some((w) => w.code === 'BWIKI_API_COOLDOWN_ACTIVE'),
    ).toBe(true);
    expect(validateSearchOutput(recovered)).toBe(true);

    const missed = await engineCd.search({
      query: '完全未知词条 检索测试',
      lang: 'zh',
    });
    expect(missed.error?.code).toBe('RATE_LIMITED_COOLDOWN');
    expect(missed.error?.source).toBe('bwiki');
    expect(missed.degraded).toBe(true);
    expect(validateSearchOutput(missed)).toBe(true);
  });

  it('v0.2 Phase 2B (zero-alias): locks Fandom #Other_Languages bilingual_anchor even after BWIKI Tier 2 hit, and uses anchored official ZH for Tier 4 when CDN 404s', async () => {
    const fandomHtml = readFixture('fx-mix-02-fandom-editorial-blockquote.html');
    const bwikiHtml = readFixture('fx-mix-01-bwiki-mixed-pre.html');

    // Case 1: BWIKI Tier 2 already hits `银松观察者`, yet Fandom #Other_Languages still locks
    // `bilingual_anchor` and aligns BOTH results with ZERO aliases.yaml entries!
    const clock1 = new VirtualClock(700_000);
    const circuit1 = new SessionCircuitBreaker({ clock: clock1 });
    const transport1 = new MockTransport((req) => {
      if (req.url.endsWith(`/ys/${encodeURIComponent('银松观察者')}`)) {
        return htmlResponse(bwikiHtml, 200);
      }
      if (req.url.includes('genshin-impact.fandom.com/api.php')) {
        const parsed = new URL(req.url);
        if (parsed.searchParams.get('list') === 'search') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Silverpine Observer',
                  snippet: 'Synthetic archivist.',
                  timestamp: '2026-12-10T10:00:00Z',
                },
              ],
            },
          });
        }
        if (parsed.searchParams.get('action') === 'parse') {
          return jsonResponse({
            parse: {
              title: 'Silverpine Observer',
              revid: 441200,
              categories: [{ category: 'Historical_Characters' }],
              text: fandomHtml,
            },
          });
        }
      }
      return htmlResponse('Not found', 404);
    });

    const http1 = new CompliantHttpClient({ transport: transport1 });
    const engine1 = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http1, circuitBreaker: circuit1, clock: clock1 }),
      fandomProvider: new FandomProvider({ httpClient: http1, circuitBreaker: circuit1, clock: clock1 }),
      circuitBreaker: circuit1,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock: clock1,
    });

    const alignedRes = await engine1.search({
      query: '银松观察者',
      lang: 'both',
    });
    expect(alignedRes.error).toBeNull();
    expect(alignedRes.data?.bilingual_anchor?.source).toBe('fandom_other_languages');
    expect(alignedRes.data?.bilingual_anchor?.zh).toBe('银松·观察者');
    expect(alignedRes.data?.bilingual_anchor?.en).toBe('Silverpine Observer');
    expect(alignedRes.data?.results[0]?.alignment_status).toBe('aligned');
    expect(alignedRes.data?.results[1]?.alignment_status).toBe('aligned');
    expect(
      alignedRes.warnings.some((w) => w.code === 'LOW_CONFIDENCE_CROSS_LANG'),
    ).toBe(false);
    expect(
      transport1.requests.filter((r) => r.url.includes('/ys/api.php')),
    ).toHaveLength(0);
    expect(validateSearchOutput(alignedRes)).toBe(true);

    // Case 2: Official ZH (`银松·观察者`) has no standalone BWIKI CDN page (404), so Tier 4
    // searches BWIKI API using the anchored official ZH name instead of raw English!
    const clock2 = new VirtualClock(710_000);
    const circuit2 = new SessionCircuitBreaker({ clock: clock2 });
    const bwikiApiQueries: string[] = [];
    const transport2 = new MockTransport((req) => {
      if (req.url.includes('genshin-impact.fandom.com/api.php')) {
        const parsed = new URL(req.url);
        if (parsed.searchParams.get('list') === 'search') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Silverpine Observer',
                  snippet: 'Synthetic archivist.',
                },
              ],
            },
          });
        }
        if (parsed.searchParams.get('action') === 'parse') {
          return jsonResponse({
            parse: {
              title: 'Silverpine Observer',
              revid: 441200,
              categories: [{ category: 'Historical_Characters' }],
              text: fandomHtml,
            },
          });
        }
      }
      if (req.url.includes('/ys/api.php')) {
        const q = new URL(req.url).searchParams.get('srsearch') ?? '';
        bwikiApiQueries.push(q);
        if (q === '银松·观察者') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: '雾钟回廊',
                  snippet: '记录了银松·观察者相关考据。',
                },
              ],
            },
          });
        }
        return jsonResponse({ query: { search: [] } });
      }
      return htmlResponse('Not found', 404);
    });

    const http2 = new CompliantHttpClient({ transport: transport2 });
    const engine2 = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http2, circuitBreaker: circuit2, clock: clock2 }),
      fandomProvider: new FandomProvider({ httpClient: http2, circuitBreaker: circuit2, clock: clock2 }),
      circuitBreaker: circuit2,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock: clock2,
    });

    const bridgedTier4 = await engine2.search({
      query: 'Silverpine Observer',
      lang: 'both',
      include_top_outline: false,
    });
    expect(bwikiApiQueries).toEqual(['银松·观察者']);
    expect(bridgedTier4.data?.bilingual_anchor?.zh).toBe('银松·观察者');
    expect(bridgedTier4.data?.fallback_applied).toEqual({
      type: 'cross_lang_bridge',
      effective_query: '银松·观察者',
    });
    expect(bridgedTier4.data?.results.some((r) => r.title === '雾钟回廊')).toBe(
      true,
    );
    expect(validateSearchOutput(bridgedTier4)).toBe(true);
  });

  it('v0.2 Phase 2B (zero-alias, IMP-02/06 + U4/U7): blocks concept-suffix prefix_trim, extracts core entity from compound/question queries, normalizes Chinese particle forms via CDN, and recovers unlisted typos', async () => {
    // Pure helper unit assertions (zero alias table)
    expect(buildChinesePrefixTrim('虚构旅伴身份')).toBeNull();
    expect(buildChinesePrefixTrim('星穹剧情')).toBeNull();
    expect(buildChinesePrefixTrim('星穹密约因')).toBe('星穹密约');
    expect(analyzeQueryForCoreEntity('虚构旅伴身份')).toEqual({
      coreEntity: '虚构旅伴',
      droppedTerms: ['身份'],
    });
    expect(analyzeQueryForCoreEntity('霜钟古国的历史是什么样的？')).toEqual({
      coreEntity: '霜钟古国',
      droppedTerms: ['的历史是什么样的'],
    });
    expect(generateChineseMorphVariants('旅伴的匣子')).toEqual(['旅伴之匣']);
    expect(generateChineseMorphVariants('旅伴的箱子')).toEqual([
      '旅伴之匣',
      '旅伴之箱',
    ]);

    // U4 anti-overfitting check: default aliases.yaml must NOT hardcode typo `密合之约因`
    const defaultAliases = AliasRegistry.loadDefault();
    expect(defaultAliases.lookup('密合之约因')).toBeNull();
    expect(defaultAliases.lookup('沙尔·芬德尼尔')?.section_hint).toBe(
      '沙尔·芬德尼尔',
    );

    const clock = new VirtualClock(750_000);
    const circuit = new SessionCircuitBreaker({ clock });
    const apiQueries: string[] = [];
    const transport = new MockTransport((req) => {
      if (req.url.endsWith(`/ys/${encodeURIComponent('旅伴之匣')}`)) {
        return htmlResponse(
          `<script>RLCONF={"wgTitle":"旅伴之匣","wgCategories":["任务道具"],"wgRevisionId":301};</script>` +
            `<div class="mw-parser-output"><p>旅伴之匣道具简介。</p><h2><span class="mw-headline" id="描述">描述</span></h2><p>虚构实装描述。</p></div>`,
          200,
        );
      }
      if (req.url.includes('/ys/api.php')) {
        const q = new URL(req.url).searchParams.get('srsearch') ?? '';
        apiQueries.push(q);
        if (q === '虚构旅伴') {
          return jsonResponse({
            query: {
              search: [{ title: '虚构旅伴', snippet: '虚构角色词条。' }],
            },
          });
        }
        if (q === '霜钟古国') {
          return jsonResponse({
            query: {
              search: [{ title: '霜钟古国', snippet: '虚构古国遗址记录。' }],
            },
          });
        }
        if (q === '星穹密约') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: '北境密卷',
                  snippet: '书中多次提及星穹密约仪式的来历。',
                },
              ],
            },
          });
        }
        if (q === '云塔古卷') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: '云塔古卷残编',
                  snippet: '收录云塔古卷相关抄本。',
                },
              ],
            },
          });
        }
        return jsonResponse({ query: { search: [] } });
      }
      return htmlResponse('Not found', 404);
    });

    const http = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'zh',
      clock,
    });

    // 1. Algorithmic Chinese particle normalization (`旅伴的匣子` -> `旅伴之匣`) hits CDN with 0 BWIKI API calls
    const morphRes = await engine.search({
      query: '旅伴的匣子',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(apiQueries).toHaveLength(0);
    expect(morphRes.data?.results[0]?.title).toBe('旅伴之匣');
    expect(morphRes.data?.original_query).toBe('旅伴的匣子');
    expect(morphRes.data?.effective_query).toBe('旅伴之匣');
    expect(morphRes.data?.search_scope).toBe('direct_title_only');
    expect(validateSearchOutput(morphRes)).toBe(true);

    // 2. Compound concept query (`虚构旅伴身份`): NEVER calls `虚构旅伴身`; cleanly splits to `虚构旅伴` + echoes dropped_terms
    const conceptRes = await engine.search({
      query: '虚构旅伴身份',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(apiQueries).not.toContain('虚构旅伴身');
    expect(conceptRes.data?.results[0]?.title).toBe('虚构旅伴');
    expect(conceptRes.data?.original_query).toBe('虚构旅伴身份');
    expect(conceptRes.data?.effective_query).toBe('虚构旅伴');
    expect(conceptRes.data?.dropped_terms).toEqual(['身份']);
    expect(conceptRes.data?.fallback_applied.type).toBe('multiword_split');
    expect(validateSearchOutput(conceptRes)).toBe(true);

    // 3. Long natural-language Chinese question (`U7`): extracts `霜钟古国` BEFORE hitting BWIKI API (1 API call!)
    const beforeQuestionCount = apiQueries.length;
    const questionRes = await engine.search({
      query: '霜钟古国的历史是什么样的？',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(apiQueries.length - beforeQuestionCount).toBe(1);
    expect(apiQueries[apiQueries.length - 1]).toBe('霜钟古国');
    expect(questionRes.data?.results[0]?.title).toBe('霜钟古国');
    expect(questionRes.data?.dropped_terms).toEqual(['的历史是什么样的']);
    expect(validateSearchOutput(questionRes)).toBe(true);

    // 4. Two independent unlisted Chinese typos (`U4`): both recover via safe prefix_trim
    const typo1 = await engine.search({
      query: '星穹密约因',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(typo1.data?.fallback_applied).toEqual({
      type: 'prefix_trim',
      effective_query: '星穹密约',
    });
    expect(typo1.data?.results[0]?.title).toBe('北境密卷');
    expect(validateSearchOutput(typo1)).toBe(true);

    const typo2 = await engine.search({
      query: '云塔古卷错',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(typo2.data?.fallback_applied).toEqual({
      type: 'prefix_trim',
      effective_query: '云塔古卷',
    });
    expect(typo2.data?.results[0]?.title).toBe('云塔古卷残编');
    expect(validateSearchOutput(typo2)).toBe(true);
  });

  it('v0.2 Phase 2B (zero-alias + isolated section_hint): boosts primary lore carriers over domains, supports entry_types filter, emits NO_SEARCH_MATCH diagnostics, and honors section_hint', async () => {
    const clock = new VirtualClock(800_000);
    const circuit = new SessionCircuitBreaker({ clock });

    const transport = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php')) {
        const q = new URL(req.url).searchParams.get('srsearch') ?? '';
        if (q === '霜钟') {
          return jsonResponse({
            query: {
              search: [
                { title: '霜钟之顶', snippet: '祝圣秘境，掉落圣遗物。' },
                { title: '霜钟馆藏', snippet: '收录三卷古书的书籍合集。' },
                { title: '霜钟之匣', snippet: '遗落的任务道具。' },
              ],
            },
          });
        }
        return jsonResponse({ query: { search: [] } });
      }
      return htmlResponse('Not found', 404);
    });

    const http = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'zh',
      clock,
    });

    // 1. Primary-source re-ranking demotes pure domain `霜钟之顶` below book & quest item
    const ranked = await engine.search({
      query: '霜钟',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(ranked.data?.results[0]?.title).toBe('霜钟馆藏');
    expect(ranked.data?.results[1]?.title).toBe('霜钟之匣');
    expect(ranked.data?.results[2]?.title).toBe('霜钟之顶');
    expect(validateSearchOutput(ranked)).toBe(true);

    // 2. `entry_types` filter narrows strictly to requested carrier type
    const booksOnly = await engine.search({
      query: '霜钟',
      lang: 'zh',
      entry_types: ['book'],
      include_top_outline: false,
    });
    expect(booksOnly.data?.results.map((r) => r.title)).toEqual(['霜钟馆藏']);
    expect(validateSearchOutput(booksOnly)).toBe(true);

    // 3. Zero-hit search emits NO_SEARCH_MATCH warning and actionable zero_match_diagnostics
    const zeroHit = await engine.search({
      query: '霜钟',
      lang: 'zh',
      entry_types: ['weapon'],
      include_top_outline: false,
    });
    expect(zeroHit.data?.results).toEqual([]);
    expect(zeroHit.warnings.some((w) => w.code === 'NO_SEARCH_MATCH')).toBe(true);
    expect(zeroHit.data?.zero_match_diagnostics?.checked_scope).toContain('entry_types=[weapon]');
    expect(zeroHit.data?.zero_match_diagnostics?.suggestions.length).toBeGreaterThan(0);
    expect(validateSearchOutput(zeroHit)).toBe(true);

    // 4. Isolated synthetic `section_hint` mechanism test (single synthetic alias entry)
    const sectionBlocks: string[] = [];
    for (let i = 1; i <= 14; i++) {
      const h3 = i === 12 ? '沙尔·北境钟塔' : `子地标${i}`;
      sectionBlocks.push(
        `<h2><span class="mw-headline" id="区_${i}">区 ${i}</span></h2><p>简述。</p>` +
          `<h3><span class="mw-headline" id="${h3}">${h3}</span></h3><p>${h3}记录。</p>`,
      );
    }
    const regionHtml = `<script>RLCONF={"wgTitle":"北境·地理","wgCategories":["地点"],"wgRevisionId":505};</script><div class="mw-parser-output"><p>总览。</p>${sectionBlocks.join('')}</div>`;
    const hintTransport = new MockTransport((req) => {
      if (req.url.endsWith(`/ys/${encodeURIComponent('北境·地理')}`)) {
        return htmlResponse(regionHtml, 200);
      }
      return htmlResponse('Not found', 404);
    });
    const hintHttp = new CompliantHttpClient({ transport: hintTransport });
    const hintEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: hintHttp, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: hintHttp, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([
        {
          canonical_zh: '北境·地理',
          canonical_en: 'Northspire Region',
          section_hint: '沙尔·北境钟塔',
          variants: ['北境钟塔古国'],
        },
      ]),
      configuredSources: 'zh',
      clock,
    });

    const hintRes = await hintEngine.search({
      query: '北境钟塔古国',
      lang: 'zh',
      include_top_outline: true,
    });
    expect(hintRes.data?.alias_matched?.section_hint).toBe('沙尔·北境钟塔');
    expect(hintRes.data?.bilingual_anchor?.section_hint).toBe('沙尔·北境钟塔');
    expect(hintRes.data?.search_scope).toBe('alias_redirect');
    expect(
      hintRes.data?.top_entry_preview?.sections.some(
        (s) => s.heading === '沙尔·北境钟塔',
      ),
    ).toBe(true);
    expect(hintRes.data?.top_entry_preview?.sections_truncated).toBe(true);
    expect(validateSearchOutput(hintRes)).toBe(true);
  });

  it('Audit B-1/B-2/H-6 regression: strips embedded Chinese quotes, avoids suffix mutilation, protects alias anchor from Tier 3 hijack, runs first-hit 567 CDN fallback, and uses Fandom batch categories for entry_types', async () => {
    // 1. H-6: Embedded paired Chinese book quotes leave zero dangling brackets
    expect(normalizeLookupKey('《日月前事》隐喻')).toBe('日月前事 隐喻');
    expect(analyzeQueryForCoreEntity('《日月前事》隐喻')).toEqual({
      coreEntity: '日月前事',
      droppedTerms: ['隐喻'],
    });
    expect(analyzeQueryForCoreEntity('《日月前事》 隐喻')).toEqual({
      coreEntity: '日月前事',
      droppedTerms: ['隐喻'],
    });

    // 2. H-6: Concept suffixes (`原文`, `词条`, `是谁`, `介绍`, `时间线`) are cleanly stripped and never prefix-trimmed
    expect(buildChinesePrefixTrim('日月前事原文')).toBeNull();
    expect(buildChinesePrefixTrim('温迪词条')).toBeNull();
    expect(analyzeQueryForCoreEntity('日月前事原文')).toEqual({
      coreEntity: '日月前事',
      droppedTerms: ['原文'],
    });
    expect(analyzeQueryForCoreEntity('派蒙是谁')).toEqual({
      coreEntity: '派蒙',
      droppedTerms: ['是谁'],
    });
    expect(analyzeQueryForCoreEntity('法涅斯介绍')).toEqual({
      coreEntity: '法涅斯',
      droppedTerms: ['介绍'],
    });
    expect(analyzeQueryForCoreEntity('坎瑞亚时间线')).toEqual({
      coreEntity: '坎瑞亚',
      droppedTerms: ['时间线'],
    });

    // 3. B-1: Playable character intros mentioning weapon classes are `character`, not `weapon`; bows are `weapon`
    expect(
      inferCandidateEntryType(
        '钟离',
        '钟离是《原神》中登场的一名岩元素长柄武器角色。',
      ),
    ).toBe('character');
    expect(
      inferCandidateEntryType(
        'Zhongli',
        'Zhongli is a playable Geo character who uses a polearm.',
      ),
    ).toBe('character');
    expect(inferCandidateEntryType('阿莫斯之弓', '')).toBe('weapon');
    expect(inferCandidateEntryType("Amos' Bow", '')).toBe('weapon');

    // 4. B-2: Confirmed alias_registry anchor for a non-standalone BWIKI concept is NOT clobbered by Tier 3 Fandom Top-1
    const clock = new VirtualClock(900_000);
    const circuit = new SessionCircuitBreaker({ clock });
    const bwikiApiQueries: string[] = [];

    const transport = new MockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        if (parsed.searchParams.get('list') === 'search') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Orthant of Persona',
                  snippet: 'Mentions the Seal of Chymical Marriage.',
                },
              ],
            },
          });
        }
        if (parsed.searchParams.get('action') === 'parse') {
          return jsonResponse({
            parse: {
              title: 'Orthant of Persona',
              revid: 777,
              categories: [{ category: 'Quests' }],
              text: '<div class="mw-parser-output"><h2><span id="Other_Languages">Other Languages</span></h2><table><tr><td>Chinese (Simplified)</td><td><span lang="zh-Hans">人格之象限</span></td></tr></table></div>',
            },
          });
        }
      }
      if (parsed.hostname === 'wiki.biligame.com' && parsed.pathname === '/ys/api.php') {
        const q = parsed.searchParams.get('srsearch') ?? '';
        bwikiApiQueries.push(q);
        if (q === '密合之约印') {
          return jsonResponse({
            query: {
              search: [
                { title: '藻海的寻踪', snippet: '提及密合之约印。' },
              ],
            },
          });
        }
        return jsonResponse({ query: { search: [] } });
      }
      return htmlResponse('Not found', 404);
    });

    const http = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([
        {
          canonical_zh: '密合之约印',
          canonical_en: 'Seal of Chymical Marriage',
        },
      ]),
      configuredSources: 'both',
      clock,
    });

    const aliasRes = await engine.search({
      query: '密合之约印',
      lang: 'both',
      include_top_outline: false,
    });
    expect(aliasRes.data?.bilingual_anchor?.zh).toBe('密合之约印');
    expect(aliasRes.data?.bilingual_anchor?.en).toBe('Seal of Chymical Marriage');
    expect(aliasRes.data?.bilingual_anchor?.source).toBe('alias_registry');
    expect(bwikiApiQueries).toEqual(['密合之约印']);
    expect(validateSearchOutput(aliasRes)).toBe(true);

    // 5. B-1: Fandom batch `prop=categories` classifies a real book without "book" keyword in title/snippet
    const catTransport = new MockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        if (parsed.searchParams.get('list') === 'search') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Dawn and Dusk',
                  snippet: 'In the beginning, the heavens and seas were parted.',
                },
                {
                  title: 'Broken Relic',
                  snippet: 'An ancient shard left in the ruins.',
                },
              ],
            },
          });
        }
        if (parsed.searchParams.get('prop') === 'categories') {
          return jsonResponse({
            query: {
              pages: [
                {
                  title: 'Dawn and Dusk',
                  categories: [{ title: 'Category:Enkanomiya Books' }],
                },
                {
                  title: 'Broken Relic',
                  categories: [{ title: 'Category:Quest Items' }],
                },
              ],
            },
          });
        }
      }
      return htmlResponse('Not found', 404);
    });
    const catHttp = new CompliantHttpClient({ transport: catTransport });
    const catCircuit = new SessionCircuitBreaker({ clock });
    const catEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: catHttp, circuitBreaker: catCircuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: catHttp, circuitBreaker: catCircuit, clock }),
      circuitBreaker: catCircuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'en',
      clock,
    });
    const bookSearchRes = await catEngine.search({
      query: 'Dawn and Dusk',
      lang: 'en',
      entry_types: ['book'],
      include_top_outline: false,
    });
    expect(bookSearchRes.data?.results.map((r) => r.title)).toEqual(['Dawn and Dusk']);
    expect(validateSearchOutput(bookSearchRes)).toBe(true);

    // 6. H-6: Triggering first-hit BWIKI 567 immediately runs CDN fallback instead of returning empty results
    const first567Circuit = new SessionCircuitBreaker({ clock });
    const cdnPageHtml =
      '<script>RLCONF={"wgTitle":"雾钟","wgCategories":["地点"],"wgRevisionId":601};</script><div class="mw-parser-output"><p>雾钟词条简介。</p></div>';
    const first567Transport = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php')) {
        return htmlResponse('Rate limited', 567);
      }
      if (req.url.endsWith(`/ys/${encodeURIComponent('雾钟')}`)) {
        return htmlResponse(cdnPageHtml, 200);
      }
      return htmlResponse('Not found', 404);
    });
    const first567Http = new CompliantHttpClient({ transport: first567Transport });
    const first567Engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: first567Http, circuitBreaker: first567Circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: first567Http, circuitBreaker: first567Circuit, clock }),
      circuitBreaker: first567Circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'zh',
      clock,
    });
    const first567Res = await first567Engine.search({
      query: '雾钟 银松',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(first567Res.error).toBeNull();
    expect(first567Res.degraded).toBe(true);
    expect(first567Res.warnings.some((w) => w.code === 'BWIKI_API_COOLDOWN_ACTIVE')).toBe(true);
    expect(first567Res.data?.results.map((r) => r.title)).toEqual(['雾钟']);
    expect(validateSearchOutput(first567Res)).toBe(true);
  });

  it('v0.2 Phase 5B: returns RATE_LIMITED_COOLDOWN (with switch hint) instead of ALL_SOURCES_UNAVAILABLE when alternate source is healthy, emits QUERY_TERMS_DROPPED on dropped entity terms, and falls back to Fandom sectionsnippet', async () => {
    const clock = new VirtualClock(900_000);
    const circuit = new SessionCircuitBreaker({ clock });
    // Both bwiki_api AND bwiki_page are in cooldown, while Fandom is completely healthy
    circuit.recordFailure('bwiki_api', 'http_567');
    circuit.recordFailure('bwiki_page', 'http_567');

    const transport = new MockTransport((req) => {
      if (req.url.includes('genshin-impact.fandom.com/api.php')) {
        const parsed = new URL(req.url);
        if (parsed.searchParams.get('list') === 'search') {
          expect(parsed.searchParams.get('srprop')).toContain('sectionsnippet');
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Lantern Watch',
                  snippet: '',
                  sectionsnippet: 'Recovered via sectionsnippet fallback.',
                  timestamp: '2026-12-20T00:00:00Z',
                },
              ],
            },
          });
        }
      }
      if (req.url.includes('/ys/api.php')) {
        const q = new URL(req.url).searchParams.get('srsearch') ?? '';
        if (q === '银松守望者' || q === '银松守望者古国') {
          return jsonResponse({
            query: {
              search: [{ title: q, snippet: '虚构角色词条。' }],
            },
          });
        }
        return jsonResponse({ query: { search: [] } });
      }
      return htmlResponse('Not found', 404);
    });

    const http = new CompliantHttpClient({ transport });
    const engineBoth = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'both',
      clock,
    });

    // 1. lang="zh" during full BWIKI cooldown with healthy Fandom -> RATE_LIMITED_COOLDOWN + switch hint (NOT ALL_SOURCES_UNAVAILABLE)
    const zhDuringCooldown = await engineBoth.search({
      query: '雾钟回廊',
      lang: 'zh',
    });
    expect(zhDuringCooldown.error?.code).toBe('RATE_LIMITED_COOLDOWN');
    expect(zhDuringCooldown.error?.source).toBe('bwiki');
    expect(zhDuringCooldown.error?.message).toContain('lang="both"');
    const apiCooldownWarn = zhDuringCooldown.warnings.find(
      (w) => w.code === 'BWIKI_API_COOLDOWN_ACTIVE',
    );
    expect(apiCooldownWarn?.message).toContain('CDN page reads are in cooldown');
    expect(apiCooldownWarn?.message).not.toContain(
      'Direct CDN page reads and local cache remain available',
    );
    expect(validateSearchOutput(zhDuringCooldown)).toBe(true);

    // 2. Fandom search uses sectionsnippet fallback when snippet is empty
    const fandomRes = await engineBoth.search({
      query: 'Lantern Watch',
      lang: 'en',
      include_top_outline: false,
    });
    expect(fandomRes.error).toBeNull();
    expect(fandomRes.data?.results[0]?.snippet).toContain(
      'Recovered via sectionsnippet fallback.',
    );
    expect(validateSearchOutput(fandomRes)).toBe(true);

    // 3. multiword_split dropping a substantive entity emits QUERY_TERMS_DROPPED warning
    const cleanCircuit = new SessionCircuitBreaker({ clock });
    const engineZh = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http, circuitBreaker: cleanCircuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: http, circuitBreaker: cleanCircuit, clock }),
      circuitBreaker: cleanCircuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'zh',
      clock,
    });
    const droppedEntityRes = await engineZh.search({
      query: '雾钟 银松守望者',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(droppedEntityRes.error).toBeNull();
    expect(droppedEntityRes.data?.dropped_terms).toContain('雾钟');
    const dropWarn = droppedEntityRes.warnings.find(
      (w) => w.code === 'QUERY_TERMS_DROPPED',
    );
    expect(dropWarn).toBeDefined();
    expect(dropWarn?.message).toContain('雾钟');
    expect(dropWarn?.message).toContain('find_lore_relations');
    expect(validateSearchOutput(droppedEntityRes)).toBe(true);

    // 4. Stripping a pure concept suffix (`银松守望者身份` or `银松守望者的身世`) does NOT spam QUERY_TERMS_DROPPED
    const conceptSuffixRes = await engineZh.search({
      query: '银松守望者身份',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(conceptSuffixRes.error).toBeNull();
    expect(conceptSuffixRes.data?.dropped_terms).toEqual(['身份']);
    expect(
      conceptSuffixRes.warnings.some((w) => w.code === 'QUERY_TERMS_DROPPED'),
    ).toBe(false);
    expect(validateSearchOutput(conceptSuffixRes)).toBe(true);

    const possessiveConceptRes = await engineZh.search({
      query: '银松守望者古国的历史',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(possessiveConceptRes.error).toBeNull();
    expect(possessiveConceptRes.data?.dropped_terms).toEqual(['的历史']);
    expect(
      possessiveConceptRes.warnings.some(
        (w) => w.code === 'QUERY_TERMS_DROPPED',
      ),
    ).toBe(false);
    expect(validateSearchOutput(possessiveConceptRes)).toBe(true);

    // 5. Non-cooldown BWIKI failure (circuit CLOSED) while Fandom healthy returns SOURCE_TIMEOUT (NOT RATE_LIMITED_COOLDOWN 0s)
    const nonCdCircuit = new SessionCircuitBreaker({ clock });
    const nonCdTransport = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php')) {
        return jsonResponse({ error: { code: 'internal_api_error', info: 'temporary error' } });
      }
      return htmlResponse('Not found', 404);
    });
    const nonCdHttp = new CompliantHttpClient({ transport: nonCdTransport });
    const nonCdEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: nonCdHttp, circuitBreaker: nonCdCircuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: nonCdHttp, circuitBreaker: nonCdCircuit, clock }),
      circuitBreaker: nonCdCircuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'both',
      clock,
    });
    const nonCdRes = await nonCdEngine.search({
      query: '雾钟回廊',
      lang: 'zh',
    });
    expect(nonCdRes.error?.code).toBe('SOURCE_TIMEOUT');
    expect(nonCdRes.error?.retry_after_seconds).toBeUndefined();
    expect(nonCdRes.error?.message).toContain('lang="both"');
    expect(validateSearchOutput(nonCdRes)).toBe(true);
  });

  it('v0.2 RC2: serializes BWIKI page+API via host gate, links bwiki_page 567 to bwiki_api (zero double-567 in one search), avoids false NO_SEARCH_MATCH on fallback 567, and builds Fandom top_entry_preview on lang="en"', async () => {
    // 1. Host-level serial gate prevents concurrent page + API hits and caps burst queue depth
    const gateClock = new VirtualClock(1_000_000);
    const gateCircuit = new SessionCircuitBreaker({ clock: gateClock });
    let activeBwiki = 0;
    let peakActiveBwiki = 0;
    const hitTimes: number[] = [];

    const gateTransport = new MockTransport(async (req) => {
      activeBwiki += 1;
      peakActiveBwiki = Math.max(peakActiveBwiki, activeBwiki);
      hitTimes.push(gateClock.now());
      await Promise.resolve();
      activeBwiki -= 1;
      if (req.url.includes('/ys/api.php')) {
        return jsonResponse({
          query: { search: [{ title: '虚构条目', snippet: '摘要' }] },
        });
      }
      return htmlResponse(
        '<div class="mw-parser-output"><p>虚构正文。</p></div>',
        200,
      );
    });

    const gateBwiki = new BwikiProvider({
      httpClient: new CompliantHttpClient({ transport: gateTransport }),
      circuitBreaker: gateCircuit,
      clock: gateClock,
    });

    const burstSettled = await Promise.allSettled([
      gateBwiki.fetchPage('虚构页面一'),
      gateBwiki.search('虚构查询一', 5),
      gateBwiki.fetchPage('虚构页面二'),
      gateBwiki.fetchPage('虚构页面三'),
      gateBwiki.fetchPage('虚构页面四'),
      gateBwiki.fetchPage('虚构页面五'),
    ]);

    expect(peakActiveBwiki).toBe(1);
    const fulfilled = burstSettled.filter((r) => r.status === 'fulfilled');
    const rejected = burstSettled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(4);
    expect(rejected).toHaveLength(2);
    for (let i = 1; i < hitTimes.length; i++) {
      expect(hitTimes[i]! - hitTimes[i - 1]!).toBeGreaterThanOrEqual(1_200);
    }
    // Queue overflow does NOT trip the 180s circuit breaker
    expect(gateCircuit.getSnapshot('bwiki_page').state).toBe('CLOSED');

    // 2. Asymmetric linkage: Tier 2 CDN HTTP 567 links to bwiki_api so single search_lore hits BWIKI once (zero double-567) and includes known English title hint
    const linkClock = new VirtualClock(2_000_000);
    const linkCircuit = new SessionCircuitBreaker({ clock: linkClock });
    const linkTransport = new MockTransport((req) => {
      if (req.url.includes('wiki.biligame.com')) {
        return htmlResponse('Blocked 567', 567);
      }
      return htmlResponse('Not found', 404);
    });
    const linkHttp = new CompliantHttpClient({ transport: linkTransport });
    const linkEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({
        httpClient: linkHttp,
        circuitBreaker: linkCircuit,
        clock: linkClock,
      }),
      fandomProvider: new FandomProvider({
        httpClient: linkHttp,
        circuitBreaker: linkCircuit,
        clock: linkClock,
      }),
      circuitBreaker: linkCircuit,
      aliasRegistry: AliasRegistry.fromEntries([
        {
          canonical_zh: '北境·地理',
          canonical_en: 'Northspire Region',
          section_hint: '沙尔·北境钟塔',
          variants: ['北境钟塔'],
        },
      ]),
      configuredSources: 'both',
      clock: linkClock,
    });

    const firstHop567 = await linkEngine.search({
      query: '北境钟塔',
      lang: 'zh',
    });
    // Strictly 1 BWIKI HTTP request (Tier 2 CDN only; Tier 4 API was skipped!)
    expect(linkTransport.requests).toHaveLength(1);
    expect(linkCircuit.getSnapshot('bwiki_page').state).toBe('OPEN');
    expect(linkCircuit.getSnapshot('bwiki_api').state).toBe('OPEN');
    expect(firstHop567.error?.code).toBe('RATE_LIMITED_COOLDOWN');
    expect(firstHop567.error?.message).toContain('Northspire Region');
    expect(validateSearchOutput(firstHop567)).toBe(true);

    // 3. id:12781 regression: initial empty search + fallback HTTP 567 returns RATE_LIMITED_COOLDOWN (NO false NO_SEARCH_MATCH) and skips narrative-clause CDN probes
    const clauseClock = new VirtualClock(3_000_000);
    const clauseCircuit = new SessionCircuitBreaker({ clock: clauseClock });
    let apiAttempt = 0;
    const clauseTransport = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php')) {
        apiAttempt += 1;
        if (apiAttempt === 1) {
          return jsonResponse({ query: { search: [] } });
        }
        return htmlResponse('Blocked 567', 567);
      }
      return htmlResponse('Unexpected CDN probe', 567);
    });
    const clauseHttp = new CompliantHttpClient({ transport: clauseTransport });
    const clauseEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({
        httpClient: clauseHttp,
        circuitBreaker: clauseCircuit,
        clock: clauseClock,
      }),
      fandomProvider: new FandomProvider({
        httpClient: clauseHttp,
        circuitBreaker: clauseCircuit,
        clock: clauseClock,
      }),
      circuitBreaker: clauseCircuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'both',
      clock: clauseClock,
    });

    const clauseRes = await clauseEngine.search({
      query: '作画的少女 留下了这样的话',
      lang: 'zh',
    });
    expect(clauseRes.error?.code).toBe('RATE_LIMITED_COOLDOWN');
    expect(
      clauseRes.warnings.some((w) => w.code === 'NO_SEARCH_MATCH'),
    ).toBe(false);
    // Narrative clause "留下了这样的话" was filtered out -> zero hopeless CDN probes
    const cdnProbes = clauseTransport.requests.filter(
      (r) =>
        r.url.includes('wiki.biligame.com/ys/') && !r.url.includes('/api.php'),
    );
    expect(cdnProbes.every((r) => !decodeURIComponent(r.url).includes('留下了这样的话'))).toBe(
      true,
    );
    expect(validateSearchOutput(clauseRes)).toBe(true);

    // 4. lang="en" high-confidence Fandom hit builds top_entry_preview and backfills empty snippet
    const enClock = new VirtualClock(4_000_000);
    const enCircuit = new SessionCircuitBreaker({ clock: enClock });
    const fandomHtml = readFixture('fx-mix-02-fandom-editorial-blockquote.html');
    const enTransport = new MockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.searchParams.get('list') === 'search') {
        return jsonResponse({
          query: {
            search: [
              {
                title: 'Silverpine Observer',
                snippet: '',
                timestamp: '2026-12-10T10:00:00Z',
              },
            ],
          },
        });
      }
      if (parsed.searchParams.get('action') === 'parse') {
        return jsonResponse({
          parse: {
            title: 'Silverpine Observer',
            revid: 441200,
            categories: [{ category: 'Historical_Characters' }],
            text: fandomHtml,
          },
        });
      }
      return htmlResponse('Not found', 404);
    });
    const enHttp = new CompliantHttpClient({ transport: enTransport });
    const enEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({
        httpClient: enHttp,
        circuitBreaker: enCircuit,
        clock: enClock,
      }),
      fandomProvider: new FandomProvider({
        httpClient: enHttp,
        circuitBreaker: enCircuit,
        clock: enClock,
      }),
      circuitBreaker: enCircuit,
      aliasRegistry: AliasRegistry.fromEntries([
        {
          canonical_zh: '银松观察者',
          canonical_en: 'Silverpine Observer',
        },
      ]),
      configuredSources: 'both',
      clock: enClock,
    });

    const enRes = await enEngine.search({
      query: 'Silverpine Observer',
      lang: 'en',
      include_top_outline: true,
    });
    expect(enRes.error).toBeNull();
    expect(enRes.data?.top_entry_preview).not.toBeNull();
    expect(enRes.data?.top_entry_preview?.sections.length).toBeGreaterThan(0);
    expect(enRes.data?.results[0]?.snippet.length).toBeGreaterThan(0);
    expect(validateSearchOutput(enRes)).toBe(true);
  });

  it('v1.0 S2-1: decouples BWIKI CDN 567 backoff (30s) from healthy API (15s short cooldown), guides single-sided cooldown zero-hits, backfills empty Fandom snippets, and refines encyclopedia entry_type', async () => {
    // 1. BWIKI CDN 567 triggers 30s page backoff + 15s linked API cooldown (API recovers after 15s, NOT locked 180s)
    const clock = new VirtualClock(5_000_000);
    const circuit = new SessionCircuitBreaker({ clock });
    const transport = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php')) {
        return jsonResponse({
          query: {
            search: [{ title: '霜钟古国', snippet: '虚构古国遗址词条。' }],
          },
        });
      }
      if (req.url.includes('wiki.biligame.com/ys/')) {
        return htmlResponse('Blocked 567', 567);
      }
      if (req.url.includes('genshin-impact.fandom.com/api.php')) {
        return jsonResponse({ query: { search: [] } });
      }
      return htmlResponse('Not found', 404);
    });
    const http = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'both',
      clock,
    });

    // Pure Chinese query while BWIKI CDN returns 567 and Fandom returns 0 hits:
    // - BWIKI CDN enters 30s backoff, API enters 15s short linked cooldown (not 180s!)
    // - Zero-match diagnostics explicitly warn that Chinese source is in cooldown & 0 hits != non-existent
    const zhZeroDuringBwikiCooldown = await engine.search({
      query: '未收录中文秘典',
      lang: 'both',
      include_top_outline: false,
    });
    expect(circuit.getSnapshot('bwiki_page').retryAfterSeconds).toBe(30);
    expect(circuit.getSnapshot('bwiki_api').retryAfterSeconds).toBe(15);
    expect(zhZeroDuringBwikiCooldown.error).toBeNull();
    expect(zhZeroDuringBwikiCooldown.degraded).toBe(true);
    expect(zhZeroDuringBwikiCooldown.data?.results).toEqual([]);
    expect(
      zhZeroDuringBwikiCooldown.data?.zero_match_diagnostics?.checked_scope,
    ).toContain('bwiki=cooldown');
    expect(
      zhZeroDuringBwikiCooldown.data?.zero_match_diagnostics?.suggestions[0],
    ).toContain('do NOT mean the entry does not exist');
    expect(
      zhZeroDuringBwikiCooldown.data?.zero_match_diagnostics?.suggestions[0],
    ).toContain('Do NOT retry lang="zh"');
    const noMatchWarn = zhZeroDuringBwikiCooldown.warnings.find(
      (w) => w.code === 'NO_SEARCH_MATCH',
    );
    expect(noMatchWarn?.message).toContain('Chinese source (BWIKI)');
    expect(noMatchWarn?.message).toContain('do NOT mean the entry does not exist');
    expect(validateSearchOutput(zhZeroDuringBwikiCooldown)).toBe(true);

    // After 16s (< 30s page backoff, << 180s old lock), BWIKI API recovers independently even for
    // single-word CJK queries (no space!), with zero false CIRCUIT_BREAKER_OPEN or false cooldown zero-match!
    clock.advance(16_000);
    expect(circuit.getSnapshot('bwiki_page').state).toBe('OPEN');
    expect(circuit.getSnapshot('bwiki_api').state).toBe('HALF_OPEN');

    const apiRecoveredSingleWord = await engine.search({
      query: '霜钟古国',
      lang: 'zh',
      include_top_outline: false,
    });
    expect(apiRecoveredSingleWord.error).toBeNull();
    expect(apiRecoveredSingleWord.degraded).toBe(false);
    expect(
      apiRecoveredSingleWord.warnings.some(
        (w) => w.code === 'CIRCUIT_BREAKER_OPEN',
      ),
    ).toBe(false);
    expect(apiRecoveredSingleWord.data?.results[0]?.title).toBe('霜钟古国');
    expect(circuit.getSnapshot('bwiki_api').state).toBe('CLOSED');
    expect(validateSearchOutput(apiRecoveredSingleWord)).toBe(true);

    // Single-word CJK zero-hit while API is healthy (CDN still OPEN) must NOT falsely claim "only Fandom was searched"
    const emptyApiTransport = new MockTransport((req) => {
      if (req.url.includes('/ys/api.php') || req.url.includes('genshin-impact.fandom.com')) {
        return jsonResponse({ query: { search: [] } });
      }
      return htmlResponse('Blocked 567', 567);
    });
    const recoveryClock = new VirtualClock(5_500_000);
    const recoveryCircuit = new SessionCircuitBreaker({ clock: recoveryClock });
    recoveryCircuit.recordFailure('bwiki_page', 'http_567'); // 30s OPEN
    recoveryCircuit.recordLinkedCooldown('bwiki_api', 'linked_page_http_567', 15_000); // 15s OPEN
    // While both are OPEN (t=0), bwiki_api error must NOT suggest reading exact BWIKI titles directly
    const recoveryBwiki = new BwikiProvider({
      httpClient: new CompliantHttpClient({ transport: emptyApiTransport }),
      circuitBreaker: recoveryCircuit,
      clock: recoveryClock,
    });
    await expect(recoveryBwiki.search('测试', 5)).rejects.toThrow(
      /Do NOT retry source="bwiki"/,
    );
    await expect(recoveryBwiki.search('测试', 5)).rejects.not.toThrow(
      /read a known exact title directly/,
    );
    // Advance to t=16s: API is HALF_OPEN while CDN is still OPEN
    recoveryClock.advance(16_000);
    const recoveryEngine = new LoreSearchEngine({
      bwikiProvider: recoveryBwiki,
      fandomProvider: new FandomProvider({
        httpClient: new CompliantHttpClient({ transport: emptyApiTransport }),
        circuitBreaker: recoveryCircuit,
        clock: recoveryClock,
      }),
      circuitBreaker: recoveryCircuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'both',
      clock: recoveryClock,
    });
    const cleanZeroAfterApiRecover = await recoveryEngine.search({
      query: '不存在的秘典',
      lang: 'both',
      include_top_outline: false,
    });
    expect(cleanZeroAfterApiRecover.degraded).toBe(false);
    expect(
      cleanZeroAfterApiRecover.data?.zero_match_diagnostics?.checked_scope,
    ).not.toContain('bwiki=cooldown');
    expect(
      cleanZeroAfterApiRecover.warnings.find((w) => w.code === 'NO_SEARCH_MATCH')
        ?.message,
    ).not.toContain('only Fandom (English) was searched');
    expect(validateSearchOutput(cleanZeroAfterApiRecover)).toBe(true);

    // 2. Fandom empty snippet backfill: redirectsnippet fallback AND rank-#1 high-confidence Fandom backfill (even when lead is empty)
    const snipClock = new VirtualClock(6_000_000);
    const snipCircuit = new SessionCircuitBreaker({ clock: snipClock });
    const bwikiHtml =
      '<script>RLCONF={"wgTitle":"星穹银匙","wgCategories":["任务道具"],"wgRevisionId":701};</script><div class="mw-parser-output"><p>星穹银匙中文简介。</p></div>';
    const fandomNoLeadHtml =
      '<div class="mw-parser-output"><h2><span class="mw-headline" id="Description">Description</span></h2><p>An ornate silver key recovered from the sunken observatory vault.</p></div>';
    const snipTransport = new MockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'wiki.biligame.com' && parsed.pathname === `/ys/${encodeURIComponent('星穹银匙')}`) {
        return htmlResponse(bwikiHtml, 200);
      }
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        if (parsed.searchParams.get('list') === 'search') {
          expect(parsed.searchParams.get('srprop')).toContain('redirectsnippet');
          const q = parsed.searchParams.get('srsearch') ?? '';
          if (q === 'Redirect Target') {
            return jsonResponse({
              query: {
                search: [
                  {
                    title: 'Canonical Vault',
                    snippet: '',
                    sectionsnippet: '',
                    redirectsnippet: 'Redirected from Redirect Target',
                  },
                ],
              },
            });
          }
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Starfall Silver Key',
                  snippet: '',
                  sectionsnippet: '',
                  titlesnippet: '',
                },
              ],
            },
          });
        }
        if (parsed.searchParams.get('action') === 'parse') {
          return jsonResponse({
            parse: {
              title: 'Starfall Silver Key',
              revid: 9201,
              categories: [{ category: 'Quest_Items' }],
              text: fandomNoLeadHtml,
            },
          });
        }
      }
      return htmlResponse('Not found', 404);
    });
    const snipHttp = new CompliantHttpClient({ transport: snipTransport });
    const snipFandom = new FandomProvider({
      httpClient: snipHttp,
      circuitBreaker: snipCircuit,
      clock: snipClock,
    });
    const redirHits = await snipFandom.search('Redirect Target', 5);
    expect(redirHits[0]?.snippet).toBe('Redirected from Redirect Target');

    const snipEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: snipHttp, circuitBreaker: snipCircuit, clock: snipClock }),
      fandomProvider: snipFandom,
      circuitBreaker: snipCircuit,
      aliasRegistry: AliasRegistry.fromEntries([
        { canonical_zh: '星穹银匙', canonical_en: 'Starfall Silver Key' },
      ]),
      configuredSources: 'both',
      clock: snipClock,
    });
    const bothSnipRes = await snipEngine.search({
      query: '星穹银匙',
      lang: 'both',
      include_top_outline: true,
    });
    expect(bothSnipRes.error).toBeNull();
    const fandomItem = bothSnipRes.data?.results.find(
      (r) => r.source_site === 'fandom',
    );
    expect(fandomItem?.title).toBe('Starfall Silver Key');
    expect(fandomItem?.snippet).toContain('ornate silver key recovered');
    expect(validateSearchOutput(bothSnipRes)).toBe(true);

    // 3. Encyclopedia overview entry_type refinement (no snippet-citation hijacking + R2 real-title regressions)
    expect(
      inferCandidateEntryType(
        'Narzissenkreuz Ordo',
        'A secret society mentioned in the World Quest series and various readable books.',
      ),
    ).toBe('other');
    expect(
      inferCandidateEntryType(
        '提瓦特时间线',
        '整理自多本游戏内书籍与魔神任务，见于《日月前事》与圣遗物描述。',
      ),
    ).toBe('other');
    expect(
      inferCandidateEntryType(
        "Khaenri'ah",
        'An ancient underground nation described in the artifact set and Archon Quests.',
      ),
    ).toBe('location');
    expect(
      inferCandidateEntryType('霜钟之顶', '祝圣秘境，掉落圣遗物。'),
    ).toBe('location');
    expect(
      inferCandidateEntryType(
        '提瓦特游览指南',
        '《提瓦特游览指南》是一本游戏内书籍，由艾莉丝撰写。',
      ),
    ).toBe('book');
    expect(
      inferCandidateEntryType(
        'Teyvat Travel Guide',
        'Written by Alice, detailing Mondstadt and Liyue.',
      ),
    ).toBe('book');
    expect(
      inferCandidateEntryType(
        'Hexenzirkel',
        'Hexenzirkel is an organization of mages. Mona is a playable Hydro character affiliated with it.',
      ),
    ).toBe('other');
    expect(
      inferCandidateEntryType(
        '日月前事',
        '收录于白夜国馆藏的书籍，记载了法涅斯与原初之人的故事。',
      ),
    ).toBe('book');
    expect(
      inferCandidateEntryType(
        '愚人众',
        '愚人众是至冬国组织，其执行官在多段魔神任务中活跃。',
      ),
    ).toBe('other');
    expect(
      inferCandidateEntryType(
        'Chronicles of the Sea of Bygone Eras',
        'An ancient historical volume.',
      ),
    ).toBe('book');

    // 4. R2 P1-3: Fandom NOT_FOUND during top_entry_preview does NOT double-fetch in empty-snippet backfill
    let missingParseCalls = 0;
    const noDupClock = new VirtualClock(7_000_000);
    const noDupCircuit = new SessionCircuitBreaker({ clock: noDupClock });
    const noDupTransport = new MockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.searchParams.get('list') === 'search') {
        return jsonResponse({
          query: {
            search: [{ title: 'Ghost Entry', snippet: '' }],
          },
        });
      }
      if (parsed.searchParams.get('action') === 'parse') {
        missingParseCalls += 1;
        return jsonResponse({
          error: { code: 'missingtitle', info: 'The page does not exist.' },
        });
      }
      return htmlResponse('Not found', 404);
    });
    const noDupHttp = new CompliantHttpClient({ transport: noDupTransport });
    const noDupEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: noDupHttp, circuitBreaker: noDupCircuit, clock: noDupClock }),
      fandomProvider: new FandomProvider({ httpClient: noDupHttp, circuitBreaker: noDupCircuit, clock: noDupClock }),
      circuitBreaker: noDupCircuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'en',
      clock: noDupClock,
    });
    const noDupRes = await noDupEngine.search({
      query: 'Ghost Entry',
      lang: 'en',
      include_top_outline: true,
    });
    expect(noDupRes.error).toBeNull();
    expect(missingParseCalls).toBe(1);
  });

  it('S2-1b: maps MediaWiki internal_api_error_* to retryable SOURCE_TIMEOUT without tripping circuit or protocol isError, and keeps t=16s Tier 3 bridge clean', async () => {
    // 1. Fandom & BWIKI internal_api_error_* -> SOURCE_TIMEOUT (non-protocol MCP error, circuit stays CLOSED)
    const errClock = new VirtualClock(8_000_000);
    const errCircuit = new SessionCircuitBreaker({ clock: errClock });
    const errTransport = new MockTransport((req) => {
      if (req.url.includes('genshin-impact.fandom.com')) {
        return jsonResponse({
          error: {
            code: 'internal_api_error_Fandom\\UnifiedSearch\\Gateway\\FailedToCallUnifiedSearch',
            info: '[abc123] Exception caught: Failed to call UnifiedSearch',
          },
        });
      }
      if (req.url.includes('/ys/api.php')) {
        return jsonResponse({
          error: {
            code: 'internal_api_error_MediaWiki\\TimeoutException',
            info: 'Upstream backend timed out',
          },
        });
      }
      return htmlResponse('Not found', 404);
    });
    const errHttp = new CompliantHttpClient({ transport: errTransport });
    const errFandom = new FandomProvider({
      httpClient: errHttp,
      circuitBreaker: errCircuit,
      clock: errClock,
    });
    const errBwiki = new BwikiProvider({
      httpClient: errHttp,
      circuitBreaker: errCircuit,
      clock: errClock,
    });

    await expect(errFandom.search('Archon', 5)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderError &&
        err.code === 'SOURCE_TIMEOUT' &&
        err.retryable === true &&
        isProtocolMcpError({ code: err.code }) === false,
    );
    expect(errCircuit.getSnapshot('fandom').state).toBe('CLOSED');

    await expect(errBwiki.search('魔神', 5)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderError &&
        err.code === 'SOURCE_TIMEOUT' &&
        err.retryable === true &&
        isProtocolMcpError({ code: err.code }) === false,
    );
    expect(errCircuit.getSnapshot('bwiki_api').state).toBe('CLOSED');

    // 2. t=16s recovery window (bwiki_page OPEN, bwiki_api HALF_OPEN) with Tier 3 #Other_Languages bridge + Tier 4 API success -> degraded=false & zero CIRCUIT_BREAKER_OPEN
    const bridgeClock = new VirtualClock(8_500_000);
    const bridgeCircuit = new SessionCircuitBreaker({ clock: bridgeClock });
    bridgeCircuit.recordFailure('bwiki_page', 'http_567'); // 30s OPEN
    bridgeCircuit.recordLinkedCooldown('bwiki_api', 'linked_page_http_567', 15_000); // 15s OPEN
    bridgeClock.advance(16_000);
    expect(bridgeCircuit.getSnapshot('bwiki_page').state).toBe('OPEN');
    expect(bridgeCircuit.getSnapshot('bwiki_api').state).toBe('HALF_OPEN');

    const fandomBridgeHtml =
      '<div class="mw-parser-output"><p>A secret society in Fontaine.</p>' +
      '<h2><span class="mw-headline" id="Other_Languages">Other Languages</span></h2>' +
      '<table><tr><th>Language</th><th>Official Name</th></tr>' +
      '<tr><td>Chinese (Simplified)</td><td>水仙十字结社</td></tr></table></div>';

    const bridgeTransport = new MockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        if (parsed.searchParams.get('list') === 'search') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Narzissenkreuz Ordo',
                  snippet: 'A secret society in Fontaine.',
                },
              ],
            },
          });
        }
        if (parsed.searchParams.get('action') === 'parse') {
          return jsonResponse({
            parse: {
              title: 'Narzissenkreuz Ordo',
              revid: 9901,
              categories: [{ category: 'Organizations' }],
              text: fandomBridgeHtml,
            },
          });
        }
      }
      if (
        parsed.hostname === 'wiki.biligame.com' &&
        parsed.pathname === '/ys/api.php'
      ) {
        return jsonResponse({
          query: {
            search: [
              {
                title: '水仙十字结社',
                snippet: '枫丹历史上的秘密结社。',
              },
            ],
          },
        });
      }
      return htmlResponse('Unexpected CDN hit during OPEN window', 567);
    });

    const bridgeHttp = new CompliantHttpClient({ transport: bridgeTransport });
    const bridgeEngine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({
        httpClient: bridgeHttp,
        circuitBreaker: bridgeCircuit,
        clock: bridgeClock,
      }),
      fandomProvider: new FandomProvider({
        httpClient: bridgeHttp,
        circuitBreaker: bridgeCircuit,
        clock: bridgeClock,
      }),
      circuitBreaker: bridgeCircuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'both',
      clock: bridgeClock,
    });

    const res = await bridgeEngine.search({
      query: 'Narzissenkreuz Ordo',
      lang: 'both',
      include_top_outline: false,
    });
    expect(res.error).toBeNull();
    expect(res.degraded).toBe(false);
    expect(
      res.warnings.some((w) => w.code === 'CIRCUIT_BREAKER_OPEN'),
    ).toBe(false);
    expect(res.data?.bilingual_anchor?.zh).toBe('水仙十字结社');
    expect(res.data?.results.some((r) => r.source_site === 'bwiki' && r.title === '水仙十字结社')).toBe(true);
    expect(validateSearchOutput(res)).toBe(true);
  });

  it('v1.0 S3-1 WP-2: deduplicates BWIKI 404 probes within search_lore and clears dead bilingual_anchor.bwiki_url', async () => {
    const clock = new VirtualClock(1_200_000);
    const circuit = new SessionCircuitBreaker({ clock });
    const bwikiCdnHits: string[] = [];

    const xiuhcoatlFandomHtml = `<div class="mw-parser-output">
      <p>Xiuhcoatl was the Pyro Sovereign of Natlan.</p>
      <h2><span class="mw-headline" id="Other_Languages">Other Languages</span></h2>
      <table class="wikitable"><tr><th>Language</th><th>Official Name</th></tr>
      <tr><td>Chinese (Simplified)</td><td>修库特尔</td></tr></table>
    </div>`;

    const transport = new MockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        if (parsed.searchParams.get('list') === 'search') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: 'Xiuhcoatl',
                  snippet: 'Xiuhcoatl was the Pyro Sovereign.',
                },
              ],
            },
          });
        }
        if (parsed.searchParams.get('action') === 'parse') {
          return jsonResponse({
            parse: {
              title: 'Xiuhcoatl',
              revid: 9910,
              categories: [{ category: 'Lore' }],
              text: xiuhcoatlFandomHtml,
            },
          });
        }
      }
      if (parsed.hostname === 'wiki.biligame.com') {
        if (parsed.pathname === '/ys/api.php') {
          return jsonResponse({
            query: {
              search: [
                {
                  title: '纳塔龙众',
                  snippet: '提及火龙王修库特尔的典籍记录。',
                },
              ],
            },
          });
        }
        bwikiCdnHits.push(decodeURIComponent(parsed.pathname));
        return htmlResponse('Not found', 404);
      }
      return htmlResponse('Not found', 404);
    });

    const http = new CompliantHttpClient({ transport });
    const engine = new LoreSearchEngine({
      bwikiProvider: new BwikiProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      fandomProvider: new FandomProvider({ httpClient: http, circuitBreaker: circuit, clock }),
      circuitBreaker: circuit,
      aliasRegistry: AliasRegistry.fromEntries([]),
      configuredSources: 'both',
      clock,
    });

    const res = await engine.search({
      query: '修库特尔',
      lang: 'both',
      include_top_outline: true,
    });
    expect(validateSearchOutput(res)).toBe(true);
    // Tier 2 probed `/ys/修库特尔` (404); Tier 3 MUST NOT probe it a second time
    expect(bwikiCdnHits).toEqual(['/ys/修库特尔']);
    // `zh` official name is preserved, while dead `bwiki_url` is cleared to null across anchor and Fandom results
    expect(res.data?.bilingual_anchor?.zh).toBe('修库特尔');
    expect(res.data?.bilingual_anchor?.en).toBe('Xiuhcoatl');
    expect(res.data?.bilingual_anchor?.bwiki_url).toBeNull();
    expect(res.data?.bilingual_anchor?.fandom_url).toContain('Xiuhcoatl');
    const fandomItem = res.data?.results.find((r) => r.source_site === 'fandom');
    expect(fandomItem?.cross_lang_titles?.zh).toBe('修库特尔');
    expect(fandomItem?.cross_lang_titles?.bwiki_url).toBeNull();

    // English query where Fandom is rank #1 (`top_entry_preview`): dead `bwiki_url` is also cleared on preview
    const enRes = await engine.search({
      query: 'Xiuhcoatl',
      lang: 'both',
      include_top_outline: true,
    });
    expect(validateSearchOutput(enRes)).toBe(true);
    expect(enRes.data?.bilingual_anchor?.bwiki_url).toBeNull();
    expect(enRes.data?.top_entry_preview?.cross_lang_titles?.bwiki_url).toBeNull();
  });
});
