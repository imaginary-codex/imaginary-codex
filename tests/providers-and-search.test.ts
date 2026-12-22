import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  AliasRegistry,
  BwikiProvider,
  CompliantHttpClient,
  DEFAULT_FANDOM_TIMEOUT_MS,
  FandomProvider,
  HttpTimeoutError,
  isFandomNoiseTitle,
  loadRuntimeConfig,
  LoreSearchEngine,
  ProviderError,
  SessionCircuitBreaker,
  VirtualClock,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
  type SearchLoreOutput,
} from '../src/index.js';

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
});
