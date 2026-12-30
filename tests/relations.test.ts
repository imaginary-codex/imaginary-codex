import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  AliasRegistry,
  HttpTimeoutError,
  isBwikiRelationNoiseTitle,
  loadRuntimeConfig,
  LoreService,
  MAX_BWIKI_API_CALLS_PER_RELATION,
  VirtualClock,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_V1_DIR = path.resolve(__dirname, '../schemas/v1');

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'imaginary-codex-relations-test-'),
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

function createRelationsValidator() {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const load = (file: string) =>
    JSON.parse(
      fs.readFileSync(path.join(SCHEMAS_V1_DIR, file), 'utf8'),
    ) as Record<string, unknown>;
  ajv.addSchema(load('common.schema.json'));
  ajv.addSchema(load('envelope.schema.json'));
  return ajv.compile(load('find-lore-relations.output.schema.json'));
}

class RecordingMockTransport implements HttpTransport {
  public readonly requests: HttpRequest[] = [];
  private readonly handler: (
    req: HttpRequest,
  ) => HttpResponse | Promise<HttpResponse>;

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

function buildFandomPageWithOtherLanguages(
  enTitle: string,
  zhTitle: string,
  body = 'Synthetic lore entry body.',
): string {
  return `<div class="mw-parser-output">
    <p>${body}</p>
    <h2><span class="mw-headline" id="Other_Languages">Other Languages</span></h2>
    <table class="article-table">
      <tr><th>Language</th><th>Official Name</th></tr>
      <tr><td>English</td><td>${enTitle}</td></tr>
      <tr><td>Chinese (Simplified)</td><td>${zhTitle}</td></tr>
    </table>
  </div>`;
}

function buildBwikiPageHtml(title: string, body = '虚构正文内容。'): string {
  return `<script>RLCONF={"wgTitle":"${title}","wgCategories":["虚构分类"],"wgRevisionId":5001};</script>
    <div class="mw-parser-output"><p>${body}</p></div>`;
}

function countBwikiApiRequests(requests: HttpRequest[]): number {
  return requests.filter((r) =>
    r.url.startsWith('https://wiki.biligame.com/ys/api.php'),
  ).length;
}

describe('v0.2 Phase 3: find_lore_relations (IMP-04 + U6, zero aliases.yaml reliance)', () => {
  const validateRelations = createRelationsValidator();

  it('anchors via Fandom #Other_Languages, denoises Fandom backlinks ∩ search, and uses 1-token BWIKI low-degree backlinks', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        const list = parsed.searchParams.get('list');
        const action = parsed.searchParams.get('action');
        if (list === 'search') {
          const q = parsed.searchParams.get('srsearch') ?? '';
          if (q === '虚构密印') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    {
                      title: 'Synthetic Seal',
                      snippet: 'Other Languages: 虚构密印',
                    },
                  ],
                },
              }),
            };
          }
          if (q === 'Synthetic Seal') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    {
                      title: 'Synthetic Order',
                      snippet: 'World Quest involving the Synthetic Seal ritual.',
                    },
                    {
                      title: 'Chronicle of Glass',
                      snippet: 'A book recording the Synthetic Seal inscription.',
                    },
                    {
                      title: 'Synthetic Seal/Voice-Overs',
                      snippet: 'Voice-over noise subpage.',
                    },
                  ],
                },
              }),
            };
          }
        }
        if (action === 'parse' && parsed.searchParams.get('page') === 'Synthetic Seal') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              parse: {
                title: 'Synthetic Seal',
                revid: 9012,
                categories: [{ category: 'Lore' }],
                text: buildFandomPageWithOtherLanguages('Synthetic Seal', '虚构密印'),
              },
            }),
          };
        }
        if (list === 'backlinks') {
          expect(parsed.searchParams.get('blnamespace')).toBe('0');
          expect(parsed.searchParams.get('blfilterredir')).toBe('nonredirects');
          expect(parsed.searchParams.get('maxlag')).toBe('5');
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                backlinks: [
                  { pageid: 1, ns: 0, title: 'Synthetic Order' },
                  { pageid: 2, ns: 0, title: 'Chronicle of Glass' },
                  { pageid: 3, ns: 0, title: 'Synthetic Seal/Gallery' },
                  { pageid: 4, ns: 0, title: 'Navbox Noise Alpha' },
                  { pageid: 5, ns: 0, title: 'Navbox Noise Beta' },
                  { pageid: 6, ns: 0, title: 'Navbox Noise Gamma' },
                  { pageid: 7, ns: 0, title: 'Navbox Noise Delta' },
                  { pageid: 8, ns: 0, title: 'Navbox Noise Epsilon' },
                  { pageid: 9, ns: 0, title: 'Navbox Noise Zeta' },
                ],
              },
            }),
          };
        }
      }

      if (parsed.hostname === 'wiki.biligame.com') {
        if (parsed.pathname === '/ys/%E8%99%9A%E6%9E%84%E5%AF%86%E5%8D%B0') {
          return {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: buildBwikiPageHtml('虚构密印'),
          };
        }
        if (parsed.pathname === '/ys/api.php' && parsed.searchParams.get('list') === 'backlinks') {
          expect(parsed.searchParams.get('blnamespace')).toBe('0');
          expect(parsed.searchParams.get('blfilterredir')).toBe('nonredirects');
          expect(parsed.searchParams.get('maxlag')).toBe('5');
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                backlinks: [
                  { pageid: 11, ns: 0, title: '虚构结社' },
                  { pageid: 12, ns: 0, title: '玻璃纪事馆藏' },
                  { pageid: 13, ns: 0, title: '霜夜巡礼' },
                  { pageid: 14, ns: 0, title: '北陆图书馆' },
                  { pageid: 15, ns: 0, title: '武器图鉴' },
                  { pageid: 16, ns: 0, title: '神秘的虚构书页' },
                ],
              },
            }),
          };
        }
      }

      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'both',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    const res = await service.findLoreRelations({
      entity: '虚构密印',
      lang: 'both',
      limit: 10,
    });

    expect(validateRelations(res)).toBe(true);
    expect(res.error).toBeNull();
    expect(res.degraded).toBe(false);
    expect(res.data?.bilingual_anchor?.source).toBe('fandom_other_languages');
    expect(res.data?.bilingual_anchor?.zh).toBe('虚构密印');
    expect(res.data?.bilingual_anchor?.en).toBe('Synthetic Seal');
    expect(res.data?.strategy_used).toContain('fandom_other_languages_anchor');
    expect(res.data?.strategy_used).toContain('fandom_backlinks_intersection');
    expect(res.data?.strategy_used).toContain('bwiki_low_degree_backlinks');

    // BWIKI low-degree page consumed strictly 1 `/ys/api.php` call (U6 1-Token Victory)
    expect(countBwikiApiRequests(transport.requests)).toBe(1);

    // Fandom Navbox noise & subpages stripped; BWIKI 北陆图书馆 & 武器图鉴 stripped
    const titles = res.data?.relations.map((r) => r.title) ?? [];
    expect(titles).toContain('Synthetic Order');
    expect(titles).toContain('Chronicle of Glass');
    expect(titles).toContain('虚构结社');
    expect(titles).toContain('玻璃纪事馆藏');
    expect(titles).not.toContain('Navbox Noise Alpha');
    expect(titles).not.toContain('Synthetic Seal/Gallery');
    expect(titles).not.toContain('北陆图书馆');
    expect(titles).not.toContain('武器图鉴');
    expect(res.data?.noise_filtered_count).toBeGreaterThanOrEqual(9);

    // Verify Fandom intersected items are `backlink_and_mention` + `high`
    const fandomOrder = res.data?.relations.find((r) => r.title === 'Synthetic Order');
    expect(fandomOrder?.relation_signal).toBe('backlink_and_mention');
    expect(fandomOrder?.confidence).toBe('high');

    // Request-header compliance: honest UA, zero Referer
    for (const req of transport.requests) {
      expect(req.headers['user-agent']).toContain('imaginary-codex');
      expect(req.headers['referer']).toBeUndefined();
    }
  });

  it('switches BWIKI high-degree Navbox pages to list=search primary pool, preserves legal 未实装 page, and filters disallowed paths', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);

    expect(isBwikiRelationNoiseTitle('未实装', '戴因斯雷布')).toBe(false);
    expect(isBwikiRelationNoiseTitle('天地万象', '戴因斯雷布')).toBe(true);
    expect(isBwikiRelationNoiseTitle('北陆图书馆', '戴因斯雷布')).toBe(true);

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.pathname === '/ys/%E9%93%B6%E9%9C%9C%E5%A4%A7%E5%89%91') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: buildBwikiPageHtml('银霜大剑'),
        };
      }
      if (parsed.pathname === '/ys/api.php') {
        if (parsed.searchParams.get('list') === 'backlinks') {
          // Simulate 40 Navbox weapon backlinks + `has_more` + `未实装` + disallowed template path
          const navboxItems = Array.from({ length: 35 }, (_, idx) => ({
            pageid: 200 + idx,
            ns: 0,
            title: `无关武器${idx + 1}`,
          }));
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              continue: { blcontinue: '0|9999' },
              query: {
                backlinks: [
                  { pageid: 101, ns: 0, title: '霜钟古国残碑' },
                  { pageid: 102, ns: 0, title: '未实装' },
                  { pageid: 103, ns: 0, title: '天地万象' },
                  { pageid: 104, ns: 0, title: '模板:武器导航' },
                  ...navboxItems,
                ],
              },
            }),
          };
        }
        if (parsed.searchParams.get('list') === 'search') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  {
                    title: '霜钟古国残碑',
                    snippet: '刻有银霜大剑铭文的古代石碑任务道具。',
                  },
                  {
                    title: '未实装',
                    snippet: '官方剧情已公开但尚未实装自机的银霜大剑持有者汇总。',
                  },
                  {
                    title: '冰封密室纪事',
                    snippet: '新版本世界任务，提及银霜大剑的铸造背景。',
                  },
                ],
              },
            }),
          };
        }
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
      clock,
    });

    const res = await service.findLoreRelations({
      entity: '银霜大剑',
      lang: 'zh',
      limit: 10,
    });

    expect(validateRelations(res)).toBe(true);
    expect(res.data?.strategy_used).toContain('bwiki_search_primary_high_degree');
    expect(countBwikiApiRequests(transport.requests)).toBeLessThanOrEqual(
      MAX_BWIKI_API_CALLS_PER_RELATION,
    );

    const titles = res.data?.relations.map((r) => r.title) ?? [];
    expect(titles).toContain('霜钟古国残碑');
    expect(titles).toContain('未实装');
    expect(titles).toContain('冰封密室纪事');
    expect(titles).not.toContain('无关武器1');
    expect(titles).not.toContain('天地万象');
    expect(titles).not.toContain('模板:武器导航');
    expect(res.data?.noise_filtered_count).toBeGreaterThanOrEqual(36);

    // Intersected items boosted to `backlink_and_mention` + `high`
    const tablet = res.data?.relations.find((r) => r.title === '霜钟古国残碑');
    expect(tablet?.relation_signal).toBe('backlink_and_mention');
    expect(tablet?.confidence).toBe('high');
    // Newer quest page truncated beyond bllimit=100 is still preserved via search pool
    const quest = res.data?.relations.find((r) => r.title === '冰封密室纪事');
    expect(quest?.relation_signal).toBe('mention_only');
  });

  it('handles non-standalone Chinese typos via zero-API CDN skip + safe prefix_trim within <=2 BWIKI API calls (zero aliases)', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);

    const searchedTerms: string[] = [];
    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.pathname === '/ys/api.php' && parsed.searchParams.get('list') === 'search') {
        const q = parsed.searchParams.get('srsearch') ?? '';
        searchedTerms.push(q);
        if (q === '青铜星穹错') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { search: [] } }),
          };
        }
        if (q === '青铜星穹') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  {
                    title: '青铜星穹馆藏',
                    snippet: '收录青铜星穹术式记录的书籍合集。',
                  },
                  {
                    title: '星穹守灵任务',
                    snippet: '世界任务中揭露了青铜星穹印记的由来。',
                  },
                ],
              },
            }),
          };
        }
      }
      // CDN 404 confirms non-standalone page -> skips wasted `list=backlinks` token!
      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'zh',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    const res = await service.findLoreRelations({
      entity: '青铜星穹错',
      lang: 'zh',
    });

    expect(validateRelations(res)).toBe(true);
    expect(res.data?.strategy_used).toContain(
      'bwiki_search_fallback_no_exact_page',
    );
    expect(searchedTerms).toEqual(['青铜星穹错', '青铜星穹']);
    expect(countBwikiApiRequests(transport.requests)).toBe(2);
    expect(res.data?.relations.map((r) => r.title)).toEqual([
      '青铜星穹馆藏',
      '星穹守灵任务',
    ]);
  });

  it('supports co_entity cross-checking & entry_types filtering for corroboration and falsification while capping BWIKI API calls', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        const list = parsed.searchParams.get('list');
        const action = parsed.searchParams.get('action');
        if (list === 'search') {
          const q = parsed.searchParams.get('srsearch') ?? '';
          if (q === '虚构向导' || q === 'Synthetic Guide') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    {
                      title: 'Synthetic Guide',
                      snippet: 'A companion character.',
                    },
                  ],
                },
              }),
            };
          }
          if (q === '虚构时神') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    {
                      title: 'Chronos Shade',
                      snippet: 'Other Languages: 虚构时神',
                    },
                  ],
                },
              }),
            };
          }
          if (q.includes('Synthetic Guide') && q.includes('Chronos Shade')) {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    {
                      title: 'Synthetic Guide',
                      snippet: 'Character trivia notes speculation about Chronos Shade.',
                    },
                    {
                      title: 'Echoes of Dawn',
                      snippet: 'World Quest dialogue mentioning both Synthetic Guide and Chronos Shade.',
                    },
                  ],
                },
              }),
            };
          }
        }
        if (action === 'parse') {
          const page = parsed.searchParams.get('page');
          if (page === 'Synthetic Guide') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                parse: {
                  title: 'Synthetic Guide',
                  revid: 3001,
                  categories: [{ category: 'Characters' }],
                  text: buildFandomPageWithOtherLanguages('Synthetic Guide', '虚构向导'),
                },
              }),
            };
          }
          if (page === 'Chronos Shade') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                parse: {
                  title: 'Chronos Shade',
                  revid: 3002,
                  categories: [{ category: 'Lore' }],
                  text: buildFandomPageWithOtherLanguages('Chronos Shade', '虚构时神'),
                },
              }),
            };
          }
        }
        if (list === 'backlinks') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { backlinks: [] } }),
          };
        }
      }

      if (parsed.hostname === 'wiki.biligame.com' && parsed.pathname === '/ys/api.php') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: {
              search: [
                {
                  title: '晨曦回响',
                  snippet: '世界任务中同时提到虚构向导与虚构时神。',
                },
              ],
            },
          }),
        };
      }

      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'both',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    // 1. Falsification check (`entry_types: ['book']`): ZERO books link Synthetic Guide & Chronos Shade
    const bookCheck = await service.findLoreRelations({
      entity: '虚构向导',
      co_entity: '虚构时神',
      lang: 'both',
      entry_types: ['book'],
    });
    expect(validateRelations(bookCheck)).toBe(true);
    expect(bookCheck.data?.relations).toEqual([]);
    expect(bookCheck.data?.co_occurrence_summary?.matched_count).toBe(0);
    expect(bookCheck.data?.co_occurrence_summary?.checked_sources).toEqual([
      'fandom',
      'bwiki',
    ]);
    expect(bookCheck.warnings.some((w) => w.code === 'NO_SEARCH_MATCH')).toBe(
      true,
    );
    // When lang="both" and Fandom is healthy, BWIKI spends strictly <= 1 API call
    expect(countBwikiApiRequests(transport.requests)).toBe(1);

    // 2. Corroboration check (`entry_types: ['quest']`): finds both English and Chinese quests
    const questCheck = await service.findLoreRelations({
      entity: '虚构向导',
      co_entity: '虚构时神',
      lang: 'both',
      entry_types: ['quest'],
    });
    expect(validateRelations(questCheck)).toBe(true);
    expect(questCheck.data?.co_occurrence_summary?.matched_count).toBe(2);
    expect(questCheck.data?.relations.every((r) => r.entry_type === 'quest')).toBe(
      true,
    );
    expect(questCheck.data?.relations.every((r) => r.co_entity_matched)).toBe(
      true,
    );
    expect(questCheck.data?.relations.map((r) => r.title)).toContain('Echoes of Dawn');
    expect(questCheck.data?.relations.map((r) => r.title)).toContain('晨曦回响');
  });

  it('caches non-degraded relations for 8h, deduplicates in-flight calls, and degrades gracefully on BWIKI 567 or Fandom timeout', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);
    let bwikiMode: 'ok' | '567' = 'ok';
    let fandomMode: 'ok' | 'timeout' = 'ok';

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        if (fandomMode === 'timeout') {
          throw new HttpTimeoutError(req.url, 6_500);
        }
        if (parsed.searchParams.get('list') === 'search') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  {
                    title: 'Brass Observatory',
                    snippet: 'Other Languages: 黄铜观星台',
                  },
                  {
                    title: 'Brass Archive',
                    snippet: 'A book recording observations from Brass Observatory.',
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
                title: 'Brass Observatory',
                revid: 111,
                categories: [],
                text: buildFandomPageWithOtherLanguages('Brass Observatory', '黄铜观星台'),
              },
            }),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: { backlinks: [] } }),
        };
      }

      if (parsed.hostname === 'wiki.biligame.com') {
        if (parsed.pathname === '/ys/api.php') {
          if (bwikiMode === '567') {
            return { status: 567, headers: {}, body: 'Rate limited' };
          }
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  {
                    title: '黄铜观星笔记',
                    snippet: '记录黄铜观星台观测结果的书籍。',
                  },
                ],
              },
            }),
          };
        }
      }
      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'both',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    // 1. Concurrent identical calls deduplicate in-flight
    const [r1, r2, r3] = await Promise.all([
      service.findLoreRelations({ entity: 'Brass Observatory', lang: 'en' }),
      service.findLoreRelations({ entity: 'Brass Observatory', lang: 'en' }),
      service.findLoreRelations({ entity: 'Brass Observatory', lang: 'en' }),
    ]);
    expect(validateRelations(r1)).toBe(true);
    expect(r1.data?.cache_info.hit).toBe(false);
    expect(r2.data?.entity).toBe('Brass Observatory');
    expect(r3.data?.entity).toBe('Brass Observatory');
    const reqsAfterFirst = transport.requests.length;

    // 2. Subsequent identical call hits 8h `relations` disk cache (0 HTTP requests)
    const cached = await service.findLoreRelations({
      entity: 'Brass Observatory',
      lang: 'en',
    });
    expect(validateRelations(cached)).toBe(true);
    expect(cached.data?.cache_info.hit).toBe(true);
    expect(cached.data?.cache_info.ttl_seconds).toBe(28_800);
    expect(transport.requests.length).toBe(reqsAfterFirst);

    // 3. BWIKI 567 degrades gracefully without retrying while Fandom succeeds; degraded result NOT cached
    bwikiMode = '567';
    const bwikiDegraded = await service.findLoreRelations({
      entity: '黄铜观星台',
      lang: 'both',
    });
    expect(validateRelations(bwikiDegraded)).toBe(true);
    expect(bwikiDegraded.degraded).toBe(true);
    expect(bwikiDegraded.error).toBeNull();
    expect(
      bwikiDegraded.warnings.some((w) => w.code === 'BWIKI_API_COOLDOWN_ACTIVE'),
    ).toBe(true);
    expect(bwikiDegraded.data?.relations.length).toBeGreaterThan(0);

    // 4. Fandom timeout degrades gracefully to BWIKI-only when BWIKI recovers
    clock.advance(200_000); // expire BWIKI 180s cooldown
    bwikiMode = 'ok';
    fandomMode = 'timeout';
    const fandomDegraded = await service.findLoreRelations({
      entity: '黄铜观星台',
      lang: 'both',
    });
    expect(validateRelations(fandomDegraded)).toBe(true);
    expect(fandomDegraded.degraded).toBe(true);
    expect(fandomDegraded.error).toBeNull();
    expect(fandomDegraded.data?.relations[0]?.source_site).toBe('bwiki');
    expect(fandomDegraded.data?.relations[0]?.title).toBe('黄铜观星笔记');
  });

  it('runs combined BWIKI full-text co-occurrence search on lang="zh" in 1 API call', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.pathname === '/ys/api.php' && parsed.searchParams.get('list') === 'search') {
        const q = parsed.searchParams.get('srsearch') ?? '';
        if (q === '虚构古籍 虚构执政') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  { title: '虚构任务甲', snippet: '世界任务中同时提到虚构古籍与虚构执政。' },
                  { title: '虚构古籍', snippet: '自身条目应被排除。' },
                  { title: '虚构执政', snippet: '自身条目应被排除。' },
                ],
              },
            }),
          };
        }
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
      clock,
    });

    const res = await service.findLoreRelations({
      entity: '虚构古籍',
      co_entity: '虚构执政',
      lang: 'zh',
    });

    expect(validateRelations(res)).toBe(true);
    expect(countBwikiApiRequests(transport.requests)).toBe(1);
    expect(res.data?.co_occurrence_summary?.checked_sources).toEqual(['bwiki']);
    expect(res.data?.co_occurrence_summary?.matched_count).toBe(1);
    expect(res.data?.co_occurrence_summary?.high_confidence_titles).toEqual([
      '虚构任务甲',
    ]);
    expect(res.data?.relations[0]?.title).toBe('虚构任务甲');
    expect(res.data?.relations[0]?.co_entity_matched).toBe(true);
    expect(res.data?.relations[0]?.relation_signal).toBe('co_occurrence');
  });

  it('prefers root-level Fandom pages over subpages for #Other_Languages anchoring and omits rate-limited sources from checked_sources', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        const list = parsed.searchParams.get('list');
        const action = parsed.searchParams.get('action');
        if (list === 'search') {
          const q = parsed.searchParams.get('srsearch') ?? '';
          if (q === '虚构向导') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    { title: 'Festival Event/Synthetic Guide', snippet: 'Event subpage' },
                    { title: 'Synthetic Guide', snippet: 'Main character article' },
                  ],
                },
              }),
            };
          }
          if (q === '虚构时神') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [{ title: 'Chronos Shade', snippet: 'Other Languages: 虚构时神' }],
                },
              }),
            };
          }
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { search: [] } }),
          };
        }
        if (action === 'parse') {
          const page = parsed.searchParams.get('page');
          if (page === 'Synthetic Guide') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                parse: {
                  title: 'Synthetic Guide',
                  revid: 4001,
                  categories: [],
                  text: buildFandomPageWithOtherLanguages('Synthetic Guide', '虚构向导'),
                },
              }),
            };
          }
          if (page === 'Chronos Shade') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                parse: {
                  title: 'Chronos Shade',
                  revid: 4002,
                  categories: [],
                  text: buildFandomPageWithOtherLanguages('Chronos Shade', '虚构时神'),
                },
              }),
            };
          }
        }
        if (list === 'backlinks') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { backlinks: [] } }),
          };
        }
      }

      if (parsed.hostname === 'wiki.biligame.com' && parsed.pathname === '/ys/api.php') {
        return { status: 567, headers: {}, body: 'Rate limited' };
      }

      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'both',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    const res = await service.findLoreRelations({
      entity: '虚构向导',
      co_entity: '虚构时神',
      lang: 'both',
      entry_types: ['book'],
    });

    expect(validateRelations(res)).toBe(true);
    expect(res.degraded).toBe(true);
    // Root article `Synthetic Guide` chosen over `Festival Event/Synthetic Guide`!
    expect(res.data?.bilingual_anchor?.en).toBe('Synthetic Guide');
    expect(res.data?.bilingual_anchor?.zh).toBe('虚构向导');
    // BWIKI returned 567, so ONLY `fandom` is reported in `checked_sources`
    expect(res.data?.co_occurrence_summary?.checked_sources).toEqual(['fandom']);
  });

  it('Audit B-1/B-3/H-5 regression: excludes self-pages & /Storyline from coHits, classifies books via batch prop=categories, resolves English redirects, preserves search rank, and honors section_hint over parent container', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);
    const bwikiQueries: string[] = [];

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        const list = parsed.searchParams.get('list');
        const action = parsed.searchParams.get('action');
        const prop = parsed.searchParams.get('prop');

        if (list === 'search') {
          const q = parsed.searchParams.get('srsearch') ?? '';
          if (q === 'MoraxAlias') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    { title: 'GoldLord/Storyline', snippet: 'Storyline subpage' },
                    { title: 'GoldLord', snippet: 'Main character article' },
                    { title: 'Stone Contract', snippet: 'Mentions MoraxAlias.' },
                  ],
                },
              }),
            };
          }
          if (q === 'GoldLord') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    { title: 'Stone Contract', snippet: 'Signed by GoldLord.' },
                  ],
                },
              }),
            };
          }
          if (q === 'Chronos' || q === 'Primordial') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [{ title: q, snippet: `Article for ${q}` }],
                },
              }),
            };
          }
          if (q.includes('Chronos') && q.includes('Primordial')) {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    { title: 'Chronos', snippet: 'Self page mentioning Primordial.' },
                    { title: 'Primordial', snippet: 'Self page mentioning Chronos.' },
                    { title: 'Chronos/Storyline', snippet: 'Noise storyline subpage.' },
                    {
                      title: 'Before Sun and Dusk',
                      snippet: 'In-game excerpt mentioning Chronos and Primordial without any metadata word.',
                    },
                    {
                      title: 'Ancient Readable Shard',
                      snippet: 'Mentions Chronos and Primordial.',
                    },
                  ],
                },
              }),
            };
          }
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { search: [] } }),
          };
        }

        if (action === 'parse') {
          const page = parsed.searchParams.get('page');
          if (page === 'MoraxAlias' || page === 'GoldLord') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                parse: {
                  title: 'GoldLord',
                  revid: 5001,
                  categories: [{ category: 'Characters' }],
                  text: buildFandomPageWithOtherLanguages('GoldLord', '岩王帝君'),
                },
              }),
            };
          }
          if (page === 'Chronos' || page === 'Primordial') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                parse: {
                  title: page,
                  revid: 5002,
                  categories: [{ category: 'Lore' }],
                  text: buildFandomPageWithOtherLanguages(
                    page,
                    page === 'Chronos' ? '时神' : '原初',
                  ),
                },
              }),
            };
          }
        }

        if (list === 'backlinks') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                backlinks: [{ pageid: 1, ns: 0, title: 'Stone Contract' }],
              },
            }),
          };
        }

        if (prop === 'categories') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                pages: [
                  {
                    title: 'Before Sun and Dusk',
                    categories: [{ title: 'Category:Books' }],
                  },
                  {
                    title: 'Ancient Readable Shard',
                    categories: [{ title: 'Category:Quest Items' }],
                  },
                ],
              },
            }),
          };
        }
      }

      if (parsed.hostname === 'wiki.biligame.com' && parsed.pathname === '/ys/api.php') {
        const q =
          parsed.searchParams.get('srsearch') ??
          parsed.searchParams.get('bltitle') ??
          '';
        bwikiQueries.push(q);
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: {
              search: [{ title: '雪山石碑', snippet: '提及沙尔·北境钟塔。' }],
            },
          }),
        };
      }

      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'both',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([
        {
          canonical_zh: '北境·地理',
          canonical_en: 'Northspire',
          section_hint: '沙尔·北境钟塔',
          variants: ['沙尔·北境钟塔'],
        },
      ]),
      clock,
    });

    // 1. B-1 & B-3: Fandom co_entity excludes self pages & /Storyline and classifies `Before Sun and Dusk` as `book` via batch categories
    const bookCoRes = await service.findLoreRelations({
      entity: 'Chronos',
      co_entity: 'Primordial',
      lang: 'en',
      entry_types: ['book'],
    });
    expect(validateRelations(bookCoRes)).toBe(true);
    expect(bookCoRes.data?.co_occurrence_summary?.matched_count).toBe(1);
    expect(bookCoRes.data?.relations.map((r) => r.title)).toEqual([
      'Before Sun and Dusk',
    ]);
    expect(bookCoRes.data?.relations[0]?.entry_type).toBe('book');
    expect(bookCoRes.data?.relations.map((r) => r.title)).not.toContain('Chronos');
    expect(bookCoRes.data?.relations.map((r) => r.title)).not.toContain('Primordial');
    expect(bookCoRes.data?.relations.map((r) => r.title)).not.toContain(
      'Chronos/Storyline',
    );

    // 2. H-5: English redirect alias `MoraxAlias` -> `GoldLord` locks anchor & runs backlinks intersection
    const redirRes = await service.findLoreRelations({
      entity: 'MoraxAlias',
      lang: 'en',
    });
    expect(validateRelations(redirRes)).toBe(true);
    expect(redirRes.data?.bilingual_anchor?.en).toBe('GoldLord');
    expect(redirRes.data?.bilingual_anchor?.zh).toBe('岩王帝君');
    expect(redirRes.data?.strategy_used).toContain('fandom_other_languages_anchor');
    expect(redirRes.data?.strategy_used).toContain('fandom_backlinks_intersection');
    expect(redirRes.data?.relations.map((r) => r.title)).toEqual(['Stone Contract']);

    // 3. B-3: Alias with `section_hint` queries `沙尔·北境钟塔`, NOT generic parent container `北境·地理`
    const sectionHintRel = await service.findLoreRelations({
      entity: '沙尔·北境钟塔',
      lang: 'zh',
    });
    expect(validateRelations(sectionHintRel)).toBe(true);
    expect(bwikiQueries).toEqual(['沙尔·北境钟塔']);
  });

  it('v1.0 S2-1: calibrates encyclopedia overview entry_types via batch categories even without entry_types filter, and guides single-sided BWIKI cooldown CJK zero-hits', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);

    let bwiki567 = false;
    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        const list = parsed.searchParams.get('list');
        const action = parsed.searchParams.get('action');
        const prop = parsed.searchParams.get('prop');
        if (list === 'search') {
          const q = parsed.searchParams.get('srsearch') ?? '';
          if (q === 'Alchemical Seal') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    {
                      title: 'Alchemical Society',
                      snippet: 'An organization mentioned in the World Quest series and readable books.',
                    },
                    {
                      title: 'Alchemical Codex',
                      snippet: 'A collected text.',
                    },
                  ],
                },
              }),
            };
          }
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { search: [] } }),
          };
        }
        if (action === 'parse' && parsed.searchParams.get('page') === 'Alchemical Seal') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              parse: {
                title: 'Alchemical Seal',
                revid: 9601,
                categories: [{ category: 'Lore' }],
                text: buildFandomPageWithOtherLanguages('Alchemical Seal', '炼金密印'),
              },
            }),
          };
        }
        if (list === 'backlinks') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                backlinks: [
                  { pageid: 1, ns: 0, title: 'Alchemical Society' },
                  { pageid: 2, ns: 0, title: 'Alchemical Codex' },
                ],
              },
            }),
          };
        }
        if (prop === 'categories') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                pages: [
                  {
                    title: 'Alchemical Society',
                    categories: [
                      { title: 'Category:Organizations' },
                      { title: 'Category:Lore' },
                    ],
                  },
                  {
                    title: 'Alchemical Codex',
                    categories: [{ title: 'Category:Books' }],
                  },
                ],
              },
            }),
          };
        }
      }

      if (parsed.hostname === 'wiki.biligame.com') {
        if (bwiki567) {
          return { status: 567, headers: {}, body: 'Rate limited' };
        }
      }
      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'both',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    // 1. Even WITHOUT `entry_types` filter, batch categories calibrate `Alchemical Society` -> `other` & `Alchemical Codex` -> `book`
    const relRes = await service.findLoreRelations({
      entity: 'Alchemical Seal',
      lang: 'en',
    });
    expect(validateRelations(relRes)).toBe(true);
    const society = relRes.data?.relations.find((r) => r.title === 'Alchemical Society');
    const codex = relRes.data?.relations.find((r) => r.title === 'Alchemical Codex');
    expect(society?.entry_type).toBe('other');
    expect(codex?.entry_type).toBe('book');

    // 2. Single-sided BWIKI cooldown + pure Chinese query returning 0 hits on Fandom emits explicit guidance
    bwiki567 = true;
    const zhCooldownZero = await service.findLoreRelations({
      entity: '未收录中文组织',
      lang: 'both',
    });
    expect(validateRelations(zhCooldownZero)).toBe(true);
    expect(zhCooldownZero.degraded).toBe(true);
    expect(zhCooldownZero.data?.relations).toEqual([]);
    const noMatchWarn = zhCooldownZero.warnings.find((w) => w.code === 'NO_SEARCH_MATCH');
    expect(noMatchWarn?.message).toContain('Chinese source (BWIKI)');
    expect(noMatchWarn?.message).toContain('do NOT mean no related entries exist');
    expect(noMatchWarn?.message).toContain('Do NOT retry BWIKI/lang="zh"');

    // 3. R2 P0-1: real Fandom subcategories (Mentioned Characters, Fontaine Subareas, Artifact Pieces, World Quest Series)
    // are NOT clobbered to `other`, and a Step-4b `prop=categories` timeout propagates `degraded: true`
    const subcatCache = await makeTempDir();
    let timeoutCategories = false;
    const subcatTransport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        const list = parsed.searchParams.get('list');
        const action = parsed.searchParams.get('action');
        const prop = parsed.searchParams.get('prop');
        if (list === 'search') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  { title: 'Rene de Petrichor', snippet: 'Historical alchemist.' },
                  { title: 'Institute of Natural Philosophy', snippet: 'Submerged ruins.' },
                  { title: 'Nymphs Dream Cup', snippet: 'Goblet relic.' },
                  { title: 'Narzissenkreuz Adventure Series', snippet: 'Fontaine arc.' },
                ],
              },
            }),
          };
        }
        if (action === 'parse') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              parse: {
                title: 'Fontaine Research',
                revid: 9701,
                categories: [{ category: 'Lore' }],
                text: buildFandomPageWithOtherLanguages('Fontaine Research', '枫丹研究'),
              },
            }),
          };
        }
        if (list === 'backlinks') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { backlinks: [] } }),
          };
        }
        if (prop === 'categories') {
          if (timeoutCategories) {
            throw new HttpTimeoutError(req.url, 6_500);
          }
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                pages: [
                  { title: 'Rene de Petrichor', categories: [{ title: 'Category:Mentioned Characters' }] },
                  { title: 'Institute of Natural Philosophy', categories: [{ title: 'Category:Fontaine Subareas' }] },
                  { title: 'Nymphs Dream Cup', categories: [{ title: 'Category:Artifact Pieces' }] },
                  { title: 'Narzissenkreuz Adventure Series', categories: [{ title: 'Category:World Quest Series' }] },
                ],
              },
            }),
          };
        }
      }
      return { status: 404, headers: {}, body: 'Not found' };
    });

    const subcatService = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: subcatCache,
        IMAGINARY_CODEX_SOURCES: 'en',
      }),
      transport: subcatTransport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });
    const subcatRes = await subcatService.findLoreRelations({
      entity: 'Fontaine Research',
      lang: 'en',
    });
    expect(validateRelations(subcatRes)).toBe(true);
    expect(subcatRes.degraded).toBe(false);
    const byTitle = new Map(
      (subcatRes.data?.relations ?? []).map((r) => [r.title, r.entry_type]),
    );
    expect(byTitle.get('Rene de Petrichor')).toBe('character');
    expect(byTitle.get('Institute of Natural Philosophy')).toBe('location');
    expect(byTitle.get('Nymphs Dream Cup')).toBe('artifact');
    expect(byTitle.get('Narzissenkreuz Adventure Series')).toBe('quest');

    // Step-4b timeout propagates degraded=true & CIRCUIT_BREAKER_OPEN instead of caching silently
    timeoutCategories = true;
    const degradedCatRes = await subcatService.findLoreRelations({
      entity: 'Another Research Topic',
      lang: 'en',
    });
    expect(validateRelations(degradedCatRes)).toBe(true);
    expect(degradedCatRes.degraded).toBe(true);
    expect(
      degradedCatRes.warnings.some((w) => w.code === 'CIRCUIT_BREAKER_OPEN'),
    ).toBe(true);
  });

  it('S2-1b: suppresses false Chinese zero-hit cooldown note when alias/Fandom found filtered candidates, and surfaces excluded item candidates in single-entity book mode', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_050_000_000);

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'wiki.biligame.com') {
        return { status: 567, headers: {}, body: 'BWIKI cooldown 567' };
      }
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        const list = parsed.searchParams.get('list');
        const prop = parsed.searchParams.get('prop');
        const action = parsed.searchParams.get('action');

        if (list === 'search') {
          const q = parsed.searchParams.get('srsearch') ?? '';
          if (q.includes('Before Sun and Moon')) {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    { title: 'Enkanomiya', snippet: 'Mentions Before Sun and Moon.' },
                  ],
                },
              }),
            };
          }
          if (q.includes('Istaroth')) {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: {
                  search: [
                    { title: 'Before Sun and Moon', snippet: 'Mentions Istaroth, the Shade of Time.' },
                  ],
                },
              }),
            };
          }
        }
        if (list === 'backlinks') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { backlinks: [] } }),
          };
        }
        if (action === 'parse') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              error: { code: 'missingtitle', info: 'No page' },
            }),
          };
        }
        if (prop === 'categories') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                pages: [
                  { title: 'Enkanomiya', categories: [{ title: 'Category:Regions' }] },
                  { title: 'Before Sun and Moon', categories: [{ title: 'Category:Quest Items' }] },
                ],
              },
            }),
          };
        }
      }
      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'both',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([
        { canonical_zh: '日月前事', canonical_en: 'Before Sun and Moon' },
      ]),
      clock,
    });

    // 1. BWIKI fails (567), Fandom finds `Enkanomiya` [location] via alias, filtered out by `entry_types: ['weapon']`:
    //    must NOT falsely claim "only Fandom (English) was searched—zero hits for a Chinese entity"
    const aliasFilteredRes = await service.findLoreRelations({
      entity: '日月前事',
      lang: 'both',
      entry_types: ['weapon'],
    });
    expect(validateRelations(aliasFilteredRes)).toBe(true);
    expect(aliasFilteredRes.data?.relations).toEqual([]);
    const aliasNoMatchMsg =
      aliasFilteredRes.warnings.find((w) => w.code === 'NO_SEARCH_MATCH')
        ?.message ?? '';
    expect(aliasNoMatchMsg).not.toContain('only Fandom (English) was searched');
    expect(aliasNoMatchMsg).toContain('Enkanomiya');

    // 2. Single-entity mode (no `co_entity`): `entry_types: ['book']` excludes `Before Sun and Moon` [item]
    //    classified via Step 4b `prop=categories`; `NO_SEARCH_MATCH` must surface the excluded `item` sample
    const singleEntityRes = await service.findLoreRelations({
      entity: 'Istaroth',
      lang: 'en',
      entry_types: ['book'],
    });
    expect(validateRelations(singleEntityRes)).toBe(true);
    expect(singleEntityRes.data?.relations).toEqual([]);
    const singleNoMatchMsg =
      singleEntityRes.warnings.find((w) => w.code === 'NO_SEARCH_MATCH')
        ?.message ?? '';
    expect(singleNoMatchMsg).toContain('"Before Sun and Moon" [item]');
    expect(singleNoMatchMsg).toContain('include "item"');
  });

  it('v1.0 S3-1 WP-2: caches confirmed 404s in LoreService across concurrent search/relations/outline, clears dead bwiki_url, and never caches 567/timeout outages', async () => {
    const cacheDir = await makeTempDir();
    const clock = new VirtualClock(1_700_000_000_000);
    let bwikiDeadCdnRequests = 0;
    let bwikiTransientRequests = 0;
    let return567ForTransient = true;

    const xiuhcoatlHtml = buildFandomPageWithOtherLanguages('Xiuhcoatl', '修库特尔');

    const transport = new RecordingMockTransport((req) => {
      const parsed = new URL(req.url);
      if (parsed.hostname === 'genshin-impact.fandom.com') {
        const list = parsed.searchParams.get('list');
        const action = parsed.searchParams.get('action');
        if (list === 'search') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  { title: 'Xiuhcoatl', snippet: 'Pyro Sovereign of Natlan.' },
                ],
              },
            }),
          };
        }
        if (action === 'parse') {
          const pageParam = parsed.searchParams.get('page');
          if (pageParam === 'Before sun and moon') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                error: { code: 'missingtitle', info: 'Page not found.' },
              }),
            };
          }
          if (pageParam === 'Before Sun and Moon') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                parse: {
                  title: 'Before Sun and Moon',
                  revid: 9921,
                  categories: [{ category: 'Quest Items' }],
                  text: '<div class="mw-parser-output"><p>A readable chronicle of Enkanomiya.</p></div>',
                },
              }),
            };
          }
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              parse: {
                title: 'Xiuhcoatl',
                revid: 9920,
                categories: [{ category: 'Lore' }],
                text: xiuhcoatlHtml,
              },
            }),
          };
        }
        if (list === 'backlinks') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: { backlinks: [] } }),
          };
        }
      }

      if (parsed.hostname === 'wiki.biligame.com') {
        if (parsed.pathname === '/ys/api.php') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: {
                search: [
                  { title: '纳塔龙众', snippet: '提及火龙王修库特尔。' },
                ],
              },
            }),
          };
        }
        const decodedPath = decodeURIComponent(parsed.pathname);
        if (decodedPath === '/ys/修库特尔') {
          bwikiDeadCdnRequests += 1;
          return { status: 404, headers: {}, body: 'Not found' };
        }
        if (decodedPath === '/ys/瞬态故障页') {
          bwikiTransientRequests += 1;
          if (return567ForTransient) {
            return { status: 567, headers: {}, body: 'rate limited' };
          }
          return {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: `<script>RLCONF={"wgTitle":"瞬态故障页","wgCategories":["道具"],"wgRevisionId":10};</script><div class="mw-parser-output"><p>恢复后可正常读取。</p></div>`,
          };
        }
      }

      return { status: 404, headers: {}, body: 'Not found' };
    });

    const service = new LoreService({
      config: loadRuntimeConfig({
        IMAGINARY_CODEX_CACHE_DIR: cacheDir,
        IMAGINARY_CODEX_SOURCES: 'both',
      }),
      transport,
      aliasRegistry: AliasRegistry.fromEntries([]),
      clock,
    });

    // 1. Concurrent search_lore + find_lore_relations on non-standalone BWIKI title `修库特尔`
    const [searchRes, relRes] = await Promise.all([
      service.searchLore({ query: '修库特尔', lang: 'both', include_top_outline: false }),
      service.findLoreRelations({ entity: '修库特尔', lang: 'both' }),
    ]);
    expect(searchRes.data?.bilingual_anchor?.zh).toBe('修库特尔');
    expect(searchRes.data?.bilingual_anchor?.bwiki_url).toBeNull();
    expect(validateRelations(relRes)).toBe(true);
    expect(relRes.data?.bilingual_anchor?.zh).toBe('修库特尔');
    expect(relRes.data?.bilingual_anchor?.bwiki_url).toBeNull();
    expect(bwikiDeadCdnRequests).toBe(1);

    // 2. Subsequent get_entry_outline hits 0ms in-memory 404 negative cache (still 1 upstream request!)
    const outlineRes = await service.getEntryOutline({
      title: '  修库特尔  ',
      source: 'bwiki',
    });
    expect(outlineRes.error?.code).toBe('NOT_FOUND');
    expect(bwikiDeadCdnRequests).toBe(1);

    // 3. After 5-minute TTL expires, a fresh request probes upstream again
    clock.advance(5 * 60 * 1000 + 1);
    const expiredRes = await service.getEntryOutline({
      title: '修库特尔',
      source: 'bwiki',
    });
    expect(expiredRes.error?.code).toBe('NOT_FOUND');
    expect(bwikiDeadCdnRequests).toBe(2);

    // 4. WAF_BLOCKED (HTTP 567) MUST NOT be written into notFoundPageCache
    const failed567 = await service.getEntryOutline({
      title: '瞬态故障页',
      source: 'bwiki',
    });
    expect(failed567.error?.code).toBe('WAF_BLOCKED');
    expect(bwikiTransientRequests).toBe(1);

    // Advance past 30s CDN cooldown; page recovers cleanly without being poisoned as 404
    return567ForTransient = false;
    clock.advance(31_000);
    const recovered = await service.getEntryOutline({
      title: '瞬态故障页',
      source: 'bwiki',
    });
    expect(recovered.error).toBeNull();
    expect(recovered.data?.title).toBe('瞬态故障页');
    expect(bwikiTransientRequests).toBe(2);

    // 5. R2 P0 regression: case-sensitive Fandom 404 (`Before sun and moon`) MUST NOT poison valid `Before Sun and Moon`
    const wrongCase404 = await service.getEntryOutline({
      title: 'Before sun and moon',
      source: 'fandom',
    });
    expect(wrongCase404.error?.code).toBe('NOT_FOUND');

    const rightCaseOk = await service.getEntryOutline({
      title: 'Before Sun and Moon',
      source: 'fandom',
    });
    expect(rightCaseOk.error).toBeNull();
    expect(rightCaseOk.data?.title).toBe('Before Sun and Moon');
  });
});
