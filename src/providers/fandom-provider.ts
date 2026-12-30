import {
  type Clock,
  systemClock,
} from '../core/http/clock.js';
import {
  parseRetryAfterFromHeaders,
  SessionCircuitBreaker,
} from '../core/http/circuit-breaker.js';
import {
  CompliantHttpClient,
  HttpTimeoutError,
} from '../core/http/http-client.js';
import {
  createFandomRateLimiter,
  type TokenBucketRateLimiter,
} from '../core/http/token-bucket.js';
import {
  normalizeInlineText,
  normalizeWikiTitle,
  truncateSummary,
} from '../core/parser/text-utils.js';
import {
  ProviderError,
  type LoreProvider,
  type ProviderBacklinkCandidate,
  type ProviderBacklinksResult,
  type ProviderHealthProbe,
  type ProviderRawPage,
  type ProviderSearchCandidate,
} from './types.js';

export const FANDOM_ORIGIN = 'https://genshin-impact.fandom.com';
export const FANDOM_API_ENDPOINT = `${FANDOM_ORIGIN}/api.php`;
export const DEFAULT_FANDOM_TIMEOUT_MS = 6_500;

const FANDOM_NOISE_SUBPAGE_PATTERNS: Array<{
  pattern: RegExp;
  allowIfQueryMatches: RegExp;
}> = [
  {
    pattern: /\/Voice-Overs(?:\/|$)/i,
    allowIfQueryMatches: /voice[\s-]*over/i,
  },
  {
    pattern: /\/Gallery(?:\/|$)/i,
    allowIfQueryMatches: /gallery/i,
  },
  {
    pattern: /\/Media(?:\/|$)/i,
    allowIfQueryMatches: /media/i,
  },
  {
    pattern: /\/Outfits?(?:\/|$)/i,
    allowIfQueryMatches: /outfit/i,
  },
  {
    pattern: /\/Companion(?:\/|$)/i,
    allowIfQueryMatches: /companion/i,
  },
  {
    pattern: /\/TCG(?:\/|$)/i,
    allowIfQueryMatches: /tcg|genius invokation/i,
  },
  {
    pattern: /\/Change History(?:\/|$)/i,
    allowIfQueryMatches: /change history/i,
  },
  {
    pattern: /\/Storyline(?:\/|$)/i,
    allowIfQueryMatches: /storyline/i,
  },
  {
    pattern:
      /\((?:Avatar|Meal|Dish|Card|Character Card|Equipment Card|Event Card|Support Card|Action Card|Monster Card|Namecard|Furnishing|Dynamic Skin|Shirt|Merchandise|Soundtrack|Achievement)\)$/i,
    allowIfQueryMatches:
      /avatar|meal|dish|card|namecard|furnishing|skin|shirt|merch|soundtrack|achievement/i,
  },
  {
    pattern: /(?:^|\/)(?:Avatar|Meal|Shirt)(?:\/|$)/i,
    allowIfQueryMatches: /avatar|meal|shirt/i,
  },
  {
    pattern: /^Taking Pictures and Recounting Good Times\//i,
    allowIfQueryMatches: /taking pictures|recounting good times|birthday/i,
  },
];

interface MediaWikiSearchItem {
  title?: string;
  snippet?: string;
  sectionsnippet?: string;
  titlesnippet?: string;
  redirectsnippet?: string;
  timestamp?: string;
}

interface MediaWikiApiError {
  code?: string;
  info?: string;
}

interface FandomSearchResponse {
  error?: MediaWikiApiError;
  query?: {
    search?: MediaWikiSearchItem[];
  };
}

interface MediaWikiBacklinkItem {
  pageid?: number;
  ns?: number;
  title?: string;
}

interface FandomBacklinksResponse {
  error?: MediaWikiApiError;
  continue?: {
    blcontinue?: string;
  };
  query?: {
    backlinks?: MediaWikiBacklinkItem[];
  };
}

interface FandomBatchCategoriesResponse {
  error?: MediaWikiApiError;
  continue?: {
    clcontinue?: string;
  };
  query?: {
    normalized?: Array<{ from?: string; to?: string }>;
    redirects?: Array<{ from?: string; to?: string }>;
    pages?: Array<{
      title?: string;
      missing?: boolean;
      categories?: Array<{ title?: string }>;
    }>;
  };
}

interface FandomParseCategory {
  category?: string;
  '*'?: string;
  hidden?: boolean;
}

interface FandomParseResponse {
  error?: MediaWikiApiError;
  parse?: {
    title?: string;
    pageid?: number;
    revid?: number;
    text?: string | { '*'?: string };
    wikitext?: string | { '*'?: string };
    categories?: FandomParseCategory[];
  };
}

interface FandomSiteInfoResponse {
  error?: MediaWikiApiError;
  query?: {
    general?: {
      sitename?: string;
    };
  };
}

export interface FandomProviderOptions {
  httpClient: CompliantHttpClient;
  circuitBreaker: SessionCircuitBreaker;
  rateLimiter?: TokenBucketRateLimiter;
  timeoutMs?: number;
  clock?: Clock;
}

export function buildFandomPageUrl(title: string): string {
  const normalized = normalizeWikiTitle(title).replace(/ /g, '_');
  const encoded = normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${FANDOM_ORIGIN}/wiki/${encoded}`;
}

export function isFandomNoiseTitle(title: string, query: string): boolean {
  for (const rule of FANDOM_NOISE_SUBPAGE_PATTERNS) {
    if (rule.pattern.test(title) && !rule.allowIfQueryMatches.test(query)) {
      return true;
    }
  }
  return false;
}

function stripSnippetHtml(raw: string): string {
  const plain = raw
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
  return truncateSummary(normalizeInlineText(plain), 480);
}

/**
 * Fandom Genshin Impact Wiki adapter (`/api.php`).
 * Enforces fast-fail timeout (default 6.5s), polite single-concurrency rate limiting,
 * honest custom User-Agent, and session-level circuit breaker cooldown.
 */
export class FandomProvider implements LoreProvider {
  public readonly sourceSite = 'fandom' as const;
  public readonly language = 'en' as const;

  private readonly httpClient: CompliantHttpClient;
  private readonly circuitBreaker: SessionCircuitBreaker;
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly timeoutMs: number;
  private readonly clock: Clock;
  private readonly inFlightSearches = new Map<
    string,
    Promise<ProviderSearchCandidate[]>
  >();
  private readonly inFlightPages = new Map<string, Promise<ProviderRawPage>>();
  private readonly inFlightBacklinks = new Map<
    string,
    Promise<ProviderBacklinksResult>
  >();

  constructor(options: FandomProviderOptions) {
    this.httpClient = options.httpClient;
    this.circuitBreaker = options.circuitBreaker;
    this.clock = options.clock ?? systemClock;
    this.rateLimiter =
      options.rateLimiter ?? createFandomRateLimiter({ clock: this.clock });
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FANDOM_TIMEOUT_MS;
  }

  private assertCircuitNotOpen(): void {
    const preCheck = this.circuitBreaker.getSnapshot('fandom');
    if (preCheck.state === 'OPEN') {
      throw new ProviderError({
        code: 'RATE_LIMITED_COOLDOWN',
        source: 'fandom',
        message:
          'Fandom is in session cooldown; do NOT retry source="fandom" or lang="en" in this turn—use BWIKI (zh) or already retrieved sources.',
        retryable: true,
        retryAfterSeconds: preCheck.retryAfterSeconds,
        circuitShortCircuit: true,
      });
    }
  }

  private async requestApiJson<T extends { error?: MediaWikiApiError }>(
    params: Record<string, string | number | boolean>,
  ): Promise<T> {
    // Fast-fail in 0ms when circuit is strictly OPEN (no artificial rate-limiter wait)
    this.assertCircuitNotOpen();

    return this.rateLimiter.schedule(
      async () => {
        const check = this.circuitBreaker.tryAcquire('fandom');
        if (!check.allowed) {
          throw new ProviderError({
            code: 'RATE_LIMITED_COOLDOWN',
            source: 'fandom',
            message:
              'Fandom is in session cooldown; do NOT retry source="fandom" or lang="en" in this turn—use BWIKI (zh) or already retrieved sources.',
            retryable: true,
            retryAfterSeconds: check.retryAfterSeconds,
            circuitShortCircuit: true,
          });
        }

        let settled = false;
        const markSuccess = () => {
          settled = true;
          this.circuitBreaker.recordSuccess('fandom');
        };
        const markFailure = (reason: string, minCooldownMs?: number) => {
          settled = true;
          this.circuitBreaker.recordFailure(
            'fandom',
            reason,
            minCooldownMs !== undefined ? { minCooldownMs } : undefined,
          );
        };

        try {
          let response;
          try {
            response = await this.httpClient.getMediaWikiApi(
              FANDOM_API_ENDPOINT,
              params,
              { timeoutMs: this.timeoutMs },
            );
          } catch (err) {
            if (err instanceof HttpTimeoutError) {
              markFailure('timeout');
              const snap = this.circuitBreaker.getSnapshot('fandom');
              throw new ProviderError({
                code: 'SOURCE_TIMEOUT',
                source: 'fandom',
                message: `Fandom request timed out after ${this.timeoutMs}ms.`,
                retryable: true,
                retryAfterSeconds: snap.retryAfterSeconds,
              });
            }
            markFailure('network_error');
            const snap = this.circuitBreaker.getSnapshot('fandom');
            throw new ProviderError({
              code: 'SOURCE_TIMEOUT',
              source: 'fandom',
              message: `Fandom network error: ${err instanceof Error ? err.message : String(err)}`,
              retryable: true,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          if (response.status === 403) {
            markFailure('http_403');
            const snap = this.circuitBreaker.getSnapshot('fandom');
            throw new ProviderError({
              code: 'WAF_BLOCKED',
              source: 'fandom',
              message:
                'Fandom entered session cooldown; do NOT retry source="fandom" or lang="en" in this turn—use BWIKI (zh) or already retrieved sources.',
              retryable: false,
              status: 403,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          if (response.status === 429) {
            const retryAfterMs = parseRetryAfterFromHeaders(
              response.headers,
              this.clock.now(),
            );
            markFailure('http_429', retryAfterMs);
            const snap = this.circuitBreaker.getSnapshot('fandom');
            throw new ProviderError({
              code: 'RATE_LIMITED_COOLDOWN',
              source: 'fandom',
              message:
                'Fandom entered session cooldown; do NOT retry source="fandom" or lang="en" in this turn—use BWIKI (zh) or already retrieved sources.',
              retryable: true,
              status: 429,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          if (response.status === 404) {
            markSuccess();
            throw new ProviderError({
              code: 'NOT_FOUND',
              source: 'fandom',
              message: 'Fandom entry not found (HTTP 404).',
              retryable: false,
              status: 404,
            });
          }

          if (response.status < 200 || response.status >= 300) {
            const retryAfterMs =
              response.status === 503
                ? parseRetryAfterFromHeaders(response.headers, this.clock.now())
                : undefined;
            markFailure(`http_${response.status}`, retryAfterMs);
            const snap = this.circuitBreaker.getSnapshot('fandom');
            throw new ProviderError({
              code: 'SOURCE_TIMEOUT',
              source: 'fandom',
              message: `Fandom returned unexpected HTTP ${response.status}.`,
              retryable: true,
              status: response.status,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          let parsed: T;
          try {
            parsed = JSON.parse(response.body) as T;
          } catch {
            markFailure('invalid_json');
            throw new ProviderError({
              code: 'PARSE_ERROR',
              source: 'fandom',
              message: 'Fandom API returned malformed JSON.',
              retryable: false,
            });
          }

          if (parsed.error) {
            const mwCode = parsed.error.code ?? '';
            if (mwCode === 'missingtitle' || mwCode === 'nosuchpageid') {
              markSuccess();
              throw new ProviderError({
                code: 'NOT_FOUND',
                source: 'fandom',
                message: parsed.error.info ?? 'Fandom page does not exist.',
                retryable: false,
              });
            }
            if (mwCode === 'maxlag' || mwCode === 'ratelimited') {
              const retryAfterMs = parseRetryAfterFromHeaders(
                response.headers,
                this.clock.now(),
              );
              markFailure(mwCode, retryAfterMs);
              const snap = this.circuitBreaker.getSnapshot('fandom');
              throw new ProviderError({
                code: 'RATE_LIMITED_COOLDOWN',
                source: 'fandom',
                message: parsed.error.info ?? `Fandom API reported ${mwCode}.`,
                retryable: true,
                retryAfterSeconds: snap.retryAfterSeconds,
              });
            }
            const mwCodeLower = mwCode.toLowerCase();
            if (
              mwCodeLower.startsWith('internal_api_error_') ||
              mwCodeLower === 'readonly' ||
              mwCodeLower.includes('timeout') ||
              mwCodeLower.includes('backend') ||
              mwCodeLower.includes('unavailable')
            ) {
              throw new ProviderError({
                code: 'SOURCE_TIMEOUT',
                source: 'fandom',
                message:
                  parsed.error.info ??
                  `Fandom API transient backend error: ${mwCode}`,
                retryable: true,
              });
            }
            markSuccess();
            throw new ProviderError({
              code: 'PARSE_ERROR',
              source: 'fandom',
              message: parsed.error.info ?? `Fandom API error: ${mwCode}`,
              retryable: false,
            });
          }

          markSuccess();
          return parsed;
        } finally {
          if (!settled) {
            this.circuitBreaker.releaseProbe('fandom');
          }
        }
      },
      { preFlightCheck: () => this.assertCircuitNotOpen() },
    );
  }

  public async search(
    query: string,
    limit: number,
  ): Promise<ProviderSearchCandidate[]> {
    const cleanQuery = normalizeInlineText(query);
    if (!cleanQuery) {
      return [];
    }

    const dedupeKey = `${cleanQuery.toLowerCase()}::${limit}`;
    const existing = this.inFlightSearches.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const promise = this.executeSearch(cleanQuery, limit).finally(() => {
      this.inFlightSearches.delete(dedupeKey);
    });
    this.inFlightSearches.set(dedupeKey, promise);
    return promise;
  }

  private async executeSearch(
    cleanQuery: string,
    limit: number,
  ): Promise<ProviderSearchCandidate[]> {
    const fetchLimit = Math.min(50, Math.max(15, limit * 3));
    const payload = await this.requestApiJson<FandomSearchResponse>({
      action: 'query',
      list: 'search',
      srnamespace: 0,
      srlimit: fetchLimit,
      srprop: 'snippet|timestamp|sectionsnippet|titlesnippet|redirectsnippet',
      srsearch: cleanQuery,
    });

    const rawItems = payload.query?.search ?? [];
    const results: ProviderSearchCandidate[] = [];

    for (const item of rawItems) {
      const title = item.title ? normalizeWikiTitle(item.title) : '';
      if (!title) {
        continue;
      }
      if (isFandomNoiseTitle(title, cleanQuery)) {
        continue;
      }
      const cleanSnippet =
        stripSnippetHtml(item.snippet ?? '') ||
        stripSnippetHtml(item.sectionsnippet ?? '') ||
        stripSnippetHtml(item.redirectsnippet ?? '') ||
        stripSnippetHtml(item.titlesnippet ?? '');
      results.push({
        title,
        url: buildFandomPageUrl(title),
        snippet: cleanSnippet,
        source_site: 'fandom',
        language: 'en',
        revision_id: null,
        revision_timestamp:
          item.timestamp && item.timestamp.trim().length > 0
            ? item.timestamp.trim()
            : null,
      });
      if (results.length >= limit) {
        break;
      }
    }

    return results;
  }

  public async fetchPage(title: string): Promise<ProviderRawPage> {
    const cleanTitle = normalizeWikiTitle(title);
    if (!cleanTitle) {
      throw new ProviderError({
        code: 'INVALID_INPUT',
        source: 'fandom',
        message: 'Fandom page title must not be empty.',
        retryable: false,
      });
    }

    const dedupeKey = cleanTitle.toLowerCase();
    const existing = this.inFlightPages.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const promise = this.executeFetchPage(cleanTitle).finally(() => {
      this.inFlightPages.delete(dedupeKey);
    });
    this.inFlightPages.set(dedupeKey, promise);
    return promise;
  }

  private async executeFetchPage(cleanTitle: string): Promise<ProviderRawPage> {

    const payload = await this.requestApiJson<FandomParseResponse>({
      action: 'parse',
      page: cleanTitle,
      prop: 'text|revid|categories',
      redirects: 1,
      disableeditsection: 1,
    });

    const parseObj = payload.parse;
    if (!parseObj) {
      throw new ProviderError({
        code: 'PARSE_ERROR',
        source: 'fandom',
        message: `Fandom parse payload missing for "${cleanTitle}".`,
        retryable: false,
      });
    }

    const html =
      typeof parseObj.text === 'string'
        ? parseObj.text
        : (parseObj.text?.['*'] ?? '');

    const wikitext =
      typeof parseObj.wikitext === 'string'
        ? parseObj.wikitext
        : (parseObj.wikitext?.['*'] ?? null);

    const canonicalTitle = normalizeWikiTitle(parseObj.title ?? cleanTitle);
    const categories = (parseObj.categories ?? [])
      .filter((c) => !c.hidden)
      .map((c) => normalizeWikiTitle(c.category ?? c['*'] ?? ''))
      .filter(Boolean);

    return {
      title: cleanTitle,
      canonical_title: canonicalTitle,
      url: buildFandomPageUrl(canonicalTitle),
      source_site: 'fandom',
      language: 'en',
      html,
      wikitext,
      revision_id:
        typeof parseObj.revid === 'number' && Number.isInteger(parseObj.revid)
          ? parseObj.revid
          : null,
      revision_timestamp: null,
      categories,
      fetched_at: new Date(this.clock.now()).toISOString(),
    };
  }

  public async getBacklinks(
    title: string,
    limit: number,
  ): Promise<ProviderBacklinksResult> {
    const cleanTitle = normalizeWikiTitle(title);
    if (!cleanTitle) {
      return { items: [], has_more: false };
    }

    const effectiveLimit = Math.min(500, Math.max(1, Math.floor(limit)));
    const dedupeKey = `${cleanTitle.toLowerCase()}::${effectiveLimit}`;
    const existing = this.inFlightBacklinks.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const promise = this.executeGetBacklinks(cleanTitle, effectiveLimit).finally(
      () => {
        this.inFlightBacklinks.delete(dedupeKey);
      },
    );
    this.inFlightBacklinks.set(dedupeKey, promise);
    return promise;
  }

  private async executeGetBacklinks(
    cleanTitle: string,
    effectiveLimit: number,
  ): Promise<ProviderBacklinksResult> {
    const payload = await this.requestApiJson<FandomBacklinksResponse>({
      action: 'query',
      list: 'backlinks',
      bltitle: cleanTitle,
      blnamespace: 0,
      blfilterredir: 'nonredirects',
      bllimit: effectiveLimit,
    });

    const rawItems = payload.query?.backlinks ?? [];
    const items: ProviderBacklinkCandidate[] = [];
    const seen = new Set<string>();

    for (const item of rawItems) {
      const candidateTitle = item.title ? normalizeWikiTitle(item.title) : '';
      if (!candidateTitle) {
        continue;
      }
      const key = candidateTitle.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      items.push({
        title: candidateTitle,
        url: buildFandomPageUrl(candidateTitle),
        source_site: 'fandom',
        language: 'en',
      });
    }

    return {
      items,
      has_more: Boolean(payload.continue?.blcontinue),
    };
  }

  /**
   * Batch-fetches non-hidden MediaWiki categories for up to 20 titles per request
   * (staying comfortably below MediaWiki's 500-row `cllimit=max` cap so alphabetically
   * late categories like `Quests` / `Readables` / `Weapons` are not truncated).
   */
  public async getPageCategories(
    titles: string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    const uniqueTitles: string[] = [];
    const seen = new Set<string>();
    for (const raw of titles) {
      const clean = normalizeWikiTitle(raw);
      if (!clean) {
        continue;
      }
      const key = clean.toLowerCase();
      if (!seen.has(key) && uniqueTitles.length < 20) {
        seen.add(key);
        uniqueTitles.push(clean);
      }
    }
    if (uniqueTitles.length === 0) {
      return result;
    }

    try {
      const payload = await this.requestApiJson<FandomBatchCategoriesResponse>({
        action: 'query',
        prop: 'categories',
        clshow: '!hidden',
        cllimit: 'max',
        redirects: 1,
        titles: uniqueTitles.join('|'),
      });

      // If MediaWiki still truncated category rows (`clcontinue`), avoid returning
      // partial category sets that could falsely downgrade pages to `'other'`.
      if (payload.continue?.clcontinue) {
        return result;
      }

      const pages = payload.query?.pages ?? [];
      const catsByCanonicalLower = new Map<string, string[]>();
      for (const page of pages) {
        if (!page.title || page.missing) {
          continue;
        }
        const canonical = normalizeWikiTitle(page.title);
        const cats = (page.categories ?? [])
          .map((c) => normalizeWikiTitle((c.title ?? '').replace(/^Category:/i, '')))
          .filter(Boolean);
        catsByCanonicalLower.set(canonical.toLowerCase(), cats);
        result.set(canonical.toLowerCase(), cats);
      }

      // Map normalized / redirected requested titles back to their resolved categories
      for (const redir of payload.query?.redirects ?? []) {
        if (redir.from && redir.to) {
          const toCats = catsByCanonicalLower.get(
            normalizeWikiTitle(redir.to).toLowerCase(),
          );
          if (toCats) {
            result.set(normalizeWikiTitle(redir.from).toLowerCase(), toCats);
          }
        }
      }
      for (const norm of payload.query?.normalized ?? []) {
        if (norm.from && norm.to) {
          const toCats = result.get(normalizeWikiTitle(norm.to).toLowerCase());
          if (toCats) {
            result.set(normalizeWikiTitle(norm.from).toLowerCase(), toCats);
          }
        }
      }
    } catch (err) {
      // Non-fatal: if upstream/mock lacks prop=categories or returns NOT_FOUND/PARSE_ERROR,
      // gracefully return empty map so callers fall back to heuristic classification.
      if (
        err instanceof ProviderError &&
        (err.code === 'SOURCE_TIMEOUT' ||
          err.code === 'RATE_LIMITED_COOLDOWN' ||
          err.code === 'WAF_BLOCKED')
      ) {
        return result;
      }
    }

    return result;
  }

  public async probeHealth(): Promise<ProviderHealthProbe> {
    const started = this.clock.now();
    try {
      const response = await this.httpClient.getMediaWikiApi(
        FANDOM_API_ENDPOINT,
        {
          action: 'query',
          meta: 'siteinfo',
          siprop: 'general',
        },
        { timeoutMs: this.timeoutMs },
      );
      const latencyMs = Math.max(0, this.clock.now() - started);

      if (response.status >= 200 && response.status < 300) {
        let sitename = 'Fandom';
        try {
          const json = JSON.parse(response.body) as FandomSiteInfoResponse;
          if (json.query?.general?.sitename) {
            sitename = json.query.general.sitename;
          }
        } catch {
          // Ignore optional sitename parsing
        }
        return {
          source: 'fandom',
          ok: true,
          status: response.status,
          latencyMs,
          message: `Reachable (${sitename}, HTTP ${response.status})`,
        };
      }

      return {
        source: 'fandom',
        ok: false,
        status: response.status,
        latencyMs,
        errorCode:
          response.status === 403
            ? 'WAF_BLOCKED'
            : response.status === 429
              ? 'RATE_LIMITED_COOLDOWN'
              : 'SOURCE_TIMEOUT',
        message: `HTTP ${response.status} from Fandom API`,
      };
    } catch (err) {
      const latencyMs = Math.max(0, this.clock.now() - started);
      const isTimeout = err instanceof HttpTimeoutError;
      return {
        source: 'fandom',
        ok: false,
        latencyMs,
        errorCode: 'SOURCE_TIMEOUT',
        message: isTimeout
          ? `Timed out after ${this.timeoutMs}ms`
          : `Network error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
