import {
  BwikiPathWhitelistError,
  validateBwikiPageUrl,
} from '../core/http/bwiki-whitelist.js';
import {
  type Clock,
  systemClock,
} from '../core/http/clock.js';
import {
  DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS,
  parseRetryAfterFromHeaders,
  SessionCircuitBreaker,
} from '../core/http/circuit-breaker.js';
import {
  CompliantHttpClient,
  HttpTimeoutError,
} from '../core/http/http-client.js';
import {
  createBwikiApiRateLimiter,
  createBwikiHostRateLimiter,
  createBwikiPageRateLimiter,
  RateLimitQueueOverflowError,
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

export const BWIKI_ORIGIN = 'https://wiki.biligame.com';
export const BWIKI_API_ENDPOINT = `${BWIKI_ORIGIN}/ys/api.php`;
export const DEFAULT_BWIKI_PAGE_TIMEOUT_MS = 8_000;
export const DEFAULT_BWIKI_API_TIMEOUT_MS = 8_000;
const MAX_VALIDATED_REDIRECTS = 2;

const BWIKI_SNIPPET_NOISE_PATTERNS: RegExp[] = [
  /严禁[^。！\n]*内鬼[^。！\n]*[。！]?/g,
  /禁止[^。！\n]*测试服[^。！\n]*[。！]?/g,
  /北陆图书馆\s*[>»|]\s*[^\n。]{0,60}/g,
];

const BWIKI_EMPTY_PAGE_MARKERS: RegExp[] = [
  /本页面目前没有内容/,
  /class=["'][^"']*noarticletext[^"']*["']/i,
];

interface BwikiSearchItem {
  title?: string;
  snippet?: string;
  timestamp?: string;
}

interface MediaWikiApiError {
  code?: string;
  info?: string;
}

interface BwikiSearchResponse {
  error?: MediaWikiApiError;
  query?: {
    search?: BwikiSearchItem[];
  };
}

interface BwikiBacklinkItem {
  pageid?: number;
  ns?: number;
  title?: string;
}

interface BwikiBacklinksResponse {
  error?: MediaWikiApiError;
  continue?: {
    blcontinue?: string;
  };
  query?: {
    backlinks?: BwikiBacklinkItem[];
  };
}

export interface BwikiProviderOptions {
  httpClient: CompliantHttpClient;
  circuitBreaker: SessionCircuitBreaker;
  apiRateLimiter?: TokenBucketRateLimiter;
  pageRateLimiter?: TokenBucketRateLimiter;
  hostRateLimiter?: TokenBucketRateLimiter;
  apiRefillIntervalMs?: number;
  pageTimeoutMs?: number;
  apiTimeoutMs?: number;
  clock?: Clock;
}

function cleanBwikiSearchSnippet(raw: string): string {
  let plain = raw
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

  for (const noise of BWIKI_SNIPPET_NOISE_PATTERNS) {
    plain = plain.replace(noise, ' ');
  }

  return truncateSummary(normalizeInlineText(plain), 480);
}

/**
 * Dual-track BWIKI Genshin Impact Wiki adapter (`wiki.biligame.com/ys`):
 * - Page reads: `GET /ys/<Title>` cached HTML strictly gated by the main-namespace
 *   path whitelist (`validateBwikiPageUrl`) and polite request headers.
 * - API search: `/ys/api.php` gated by the token bucket (`burst=2`, `1 token/6s`,
 *   hard floor `>= 5s`, `minSpacing=1s`, `maxConcurrency=1`), entering a 180s
 *   session cooldown without retries on rate-limit or access-denied responses
 *   (`bwiki_api` isolated from `bwiki_page`).
 */
export class BwikiProvider implements LoreProvider {
  public readonly sourceSite = 'bwiki' as const;
  public readonly language = 'zh' as const;

  private readonly httpClient: CompliantHttpClient;
  private readonly circuitBreaker: SessionCircuitBreaker;
  private readonly apiRateLimiter: TokenBucketRateLimiter;
  private readonly pageRateLimiter: TokenBucketRateLimiter;
  private readonly hostRateLimiter: TokenBucketRateLimiter;
  private readonly pageTimeoutMs: number;
  private readonly apiTimeoutMs: number;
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

  constructor(options: BwikiProviderOptions) {
    this.httpClient = options.httpClient;
    this.circuitBreaker = options.circuitBreaker;
    this.clock = options.clock ?? systemClock;
    this.apiRateLimiter =
      options.apiRateLimiter ??
      createBwikiApiRateLimiter({
        refillIntervalMs: options.apiRefillIntervalMs,
        clock: this.clock,
      });
    this.pageRateLimiter =
      options.pageRateLimiter ??
      createBwikiPageRateLimiter({ clock: this.clock });
    this.hostRateLimiter =
      options.hostRateLimiter ??
      createBwikiHostRateLimiter({ clock: this.clock });
    this.pageTimeoutMs = options.pageTimeoutMs ?? DEFAULT_BWIKI_PAGE_TIMEOUT_MS;
    this.apiTimeoutMs = options.apiTimeoutMs ?? DEFAULT_BWIKI_API_TIMEOUT_MS;
  }

  private static readonly NO_BACK_TRANSLATE_REMINDER =
    'If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.';

  private buildApiCooldownMessage(_retryAfterSeconds?: number): string {
    const pageOpen = this.circuitBreaker.getSnapshot('bwiki_page').state === 'OPEN';
    if (pageOpen) {
      return `BWIKI API search and page reads are temporarily in cooldown. Do NOT retry source="bwiki" or lang="zh" in this turn—switch immediately to Fandom (source="fandom" / lang="en") or synthesize from already retrieved sources. ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`;
    }
    return `BWIKI API search is temporarily in cooldown. Do NOT repeat this search or call lang="zh" in this turn—switch to Fandom (lang="en" / source="fandom") or read a known exact title directly. ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`;
  }

  private assertPageCircuitNotOpen(): void {
    const preCheck = this.circuitBreaker.getSnapshot('bwiki_page');
    if (preCheck.state === 'OPEN') {
      throw new ProviderError({
        code: 'RATE_LIMITED_COOLDOWN',
        source: 'bwiki',
        message: `BWIKI page reads are temporarily in cooldown. Do NOT retry source="bwiki" in this turn—switch immediately to Fandom (source="fandom") or synthesize from already retrieved sources. ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`,
        retryable: true,
        retryAfterSeconds: preCheck.retryAfterSeconds,
        circuitShortCircuit: true,
      });
    }
  }

  private assertApiCircuitNotOpen(): void {
    const preCheck = this.circuitBreaker.getSnapshot('bwiki_api');
    if (preCheck.state === 'OPEN') {
      throw new ProviderError({
        code: 'RATE_LIMITED_COOLDOWN',
        source: 'bwiki',
        message: this.buildApiCooldownMessage(preCheck.retryAfterSeconds),
        retryable: true,
        retryAfterSeconds: preCheck.retryAfterSeconds,
        circuitShortCircuit: true,
      });
    }
  }

  private scheduleWithHostGate<T>(
    channelLimiter: TokenBucketRateLimiter,
    preFlightCheck: () => void,
    fn: () => Promise<T>,
  ): Promise<T> {
    // Reject runaway concurrent bursts BEFORE queueing into either channel
    if (
      this.hostRateLimiter.maxQueueDepth !== null &&
      this.hostRateLimiter.getPendingCount() >= this.hostRateLimiter.maxQueueDepth
    ) {
      preFlightCheck();
      return Promise.reject(
        new ProviderError({
          code: 'RATE_LIMITED_COOLDOWN',
          source: 'bwiki',
          message: `Too many concurrent BWIKI requests queued (${this.hostRateLimiter.getPendingCount()}/${this.hostRateLimiter.maxQueueDepth}). Keep parallel batch size <=2 or switch to Fandom. ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`,
          retryable: true,
          retryAfterSeconds: 3,
          circuitShortCircuit: true,
        }),
      );
    }

    return this.hostRateLimiter
      .schedule(
        () => channelLimiter.schedule(fn, { preFlightCheck }),
        { preFlightCheck },
      )
      .catch((err) => {
        if (err instanceof RateLimitQueueOverflowError) {
          throw new ProviderError({
            code: 'RATE_LIMITED_COOLDOWN',
            source: 'bwiki',
            message: `${err.message} Switch to Fandom or wait briefly before retrying BWIKI. ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`,
            retryable: true,
            retryAfterSeconds: 3,
            circuitShortCircuit: true,
          });
        }
        throw err;
      });
  }

  /**
   * Reads a BWIKI main-namespace page via Varnish CDN HTML (`/ys/<Title>`).
   * Enforces path whitelist on both initial title and any 3xx redirect target.
   */
  public async fetchPage(titleOrUrl: string): Promise<ProviderRawPage> {
    let validated;
    try {
      validated = validateBwikiPageUrl(titleOrUrl);
    } catch (err) {
      throw new ProviderError({
        code: 'PATH_BLOCKED_BY_WHITELIST',
        source: 'bwiki',
        message:
          err instanceof BwikiPathWhitelistError
            ? err.message
            : `Blocked BWIKI page path: ${titleOrUrl}`,
        retryable: false,
      });
    }

    const dedupeKey = validated.canonicalUrl;
    const existing = this.inFlightPages.get(dedupeKey);
    if (existing) {
      return existing;
    }

    // Fast-fail in 0ms when circuit is strictly OPEN (no artificial rate-limiter wait)
    this.assertPageCircuitNotOpen();

    const promise = this.scheduleWithHostGate<ProviderRawPage>(
      this.pageRateLimiter,
      () => this.assertPageCircuitNotOpen(),
      async () => {
      const check = this.circuitBreaker.tryAcquire('bwiki_page');
      if (!check.allowed) {
        throw new ProviderError({
          code: 'RATE_LIMITED_COOLDOWN',
          source: 'bwiki',
          message: `BWIKI page reads are temporarily in cooldown. Do NOT retry source="bwiki" in this turn—switch immediately to Fandom (source="fandom") or synthesize from already retrieved sources. ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`,
          retryable: true,
          retryAfterSeconds: check.retryAfterSeconds,
          circuitShortCircuit: true,
        });
      }

      let settled = false;
      const markSuccess = () => {
        settled = true;
        this.circuitBreaker.recordSuccess('bwiki_page');
      };
      const markFailure = (reason: string, minCooldownMs?: number) => {
        settled = true;
        this.circuitBreaker.recordFailure(
          'bwiki_page',
          reason,
          minCooldownMs !== undefined ? { minCooldownMs } : undefined,
        );
      };

      try {
        let currentTarget = validated;
        let redirectsFollowed = 0;

        while (true) {
          let response;
          try {
            response = await this.httpClient.get(currentTarget.canonicalUrl, {
              accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
              timeoutMs: this.pageTimeoutMs,
            });
          } catch (err) {
            if (err instanceof HttpTimeoutError) {
              markFailure('timeout');
              const snap = this.circuitBreaker.getSnapshot('bwiki_page');
              throw new ProviderError({
                code: 'SOURCE_TIMEOUT',
                source: 'bwiki',
                message: `BWIKI page request timed out after ${this.pageTimeoutMs}ms.`,
                retryable: true,
                retryAfterSeconds: snap.retryAfterSeconds,
              });
            }
            markFailure('network_error');
            const snap = this.circuitBreaker.getSnapshot('bwiki_page');
            throw new ProviderError({
              code: 'SOURCE_TIMEOUT',
              source: 'bwiki',
              message: `BWIKI page network error: ${err instanceof Error ? err.message : String(err)}`,
              retryable: true,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          // Strict whitelist verification before following any 3xx redirect
          if (
            response.status >= 300 &&
            response.status < 400 &&
            response.headers.location
          ) {
            if (redirectsFollowed >= MAX_VALIDATED_REDIRECTS) {
              throw new ProviderError({
                code: 'PARSE_ERROR',
                source: 'bwiki',
                message: `Exceeded maximum validated redirects for "${currentTarget.title}".`,
                retryable: false,
              });
            }

            let resolvedLocation: string;
            try {
              resolvedLocation = new URL(
                response.headers.location,
                BWIKI_ORIGIN,
              ).toString();
            } catch {
              throw new ProviderError({
                code: 'PATH_BLOCKED_BY_WHITELIST',
                source: 'bwiki',
                message: `Invalid redirect location from BWIKI: ${response.headers.location}`,
                retryable: false,
              });
            }

            try {
              currentTarget = validateBwikiPageUrl(resolvedLocation);
            } catch (err) {
              throw new ProviderError({
                code: 'PATH_BLOCKED_BY_WHITELIST',
                source: 'bwiki',
                message:
                  err instanceof BwikiPathWhitelistError
                    ? err.message
                    : `Blocked BWIKI redirect target: ${resolvedLocation}`,
                retryable: false,
              });
            }

            redirectsFollowed += 1;
            continue;
          }

          if (response.status === 567 || response.status === 403) {
            const retryAfterMs =
              response.status === 567
                ? parseRetryAfterFromHeaders(response.headers, this.clock.now())
                : undefined;
            markFailure(`http_${response.status}`, retryAfterMs);
            // Short protective linkage (15s): stops immediate follow-up bursts from
            // double-hitting `/ys/api.php` without locking a healthy API channel for 180s.
            this.circuitBreaker.recordLinkedCooldown(
              'bwiki_api',
              `linked_page_http_${response.status}`,
              DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS,
            );
            const snap = this.circuitBreaker.getSnapshot('bwiki_page');
            throw new ProviderError({
              code: 'WAF_BLOCKED',
              source: 'bwiki',
              message: `BWIKI page channel is temporarily rate-limited. Do NOT retry source="bwiki" in this turn—switch immediately to Fandom or synthesize from retrieved sources. ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`,
              retryable: true,
              status: response.status,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          if (response.status === 429) {
            const retryAfterMs = parseRetryAfterFromHeaders(
              response.headers,
              this.clock.now(),
            );
            markFailure('http_429', retryAfterMs);
            this.circuitBreaker.recordLinkedCooldown(
              'bwiki_api',
              'linked_page_http_429',
              DEFAULT_BWIKI_LINKED_API_COOLDOWN_MS,
            );
            const snap = this.circuitBreaker.getSnapshot('bwiki_page');
            throw new ProviderError({
              code: 'RATE_LIMITED_COOLDOWN',
              source: 'bwiki',
              message: `BWIKI page channel is temporarily rate-limited. Do NOT retry source="bwiki" in this turn—switch immediately to Fandom or synthesize from retrieved sources. ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`,
              retryable: true,
              status: 429,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          if (response.status === 404) {
            markSuccess();
            throw new ProviderError({
              code: 'NOT_FOUND',
              source: 'bwiki',
              message: `BWIKI entry not found: "${currentTarget.title}".`,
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
            const snap = this.circuitBreaker.getSnapshot('bwiki_page');
            throw new ProviderError({
              code: 'SOURCE_TIMEOUT',
              source: 'bwiki',
              message: `BWIKI page returned HTTP ${response.status}.`,
              retryable: true,
              status: response.status,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          markSuccess();

          // Detect MediaWiki empty/non-existent article shell returned with HTTP 200
          if (
            BWIKI_EMPTY_PAGE_MARKERS.some((pattern) =>
              pattern.test(response.body),
            )
          ) {
            throw new ProviderError({
              code: 'NOT_FOUND',
              source: 'bwiki',
              message: `BWIKI page "${currentTarget.title}" has no article content.`,
              retryable: false,
            });
          }

          return {
            title: normalizeWikiTitle(validated.title),
            canonical_title: normalizeWikiTitle(currentTarget.title),
            url: currentTarget.canonicalUrl,
            source_site: 'bwiki',
            language: 'zh',
            html: response.body,
            wikitext: null,
            revision_id: null,
            revision_timestamp: null,
            categories: [],
            fetched_at: new Date(this.clock.now()).toISOString(),
          };
        }
      } finally {
        if (!settled) {
          this.circuitBreaker.releaseProbe('bwiki_page');
        }
      }
      },
    ).finally(() => {
      this.inFlightPages.delete(dedupeKey);
    });

    this.inFlightPages.set(dedupeKey, promise);
    return promise;
  }

  private async requestApiJson<T extends { error?: MediaWikiApiError }>(
    params: Record<string, string | number | boolean>,
  ): Promise<T> {
    // Fast-fail in 0ms when API circuit is strictly OPEN (no artificial token-bucket wait)
    this.assertApiCircuitNotOpen();

    return this.scheduleWithHostGate<T>(
      this.apiRateLimiter,
      () => this.assertApiCircuitNotOpen(),
      async () => {
        const check = this.circuitBreaker.tryAcquire('bwiki_api');
        if (!check.allowed) {
          throw new ProviderError({
            code: 'RATE_LIMITED_COOLDOWN',
            source: 'bwiki',
            message: this.buildApiCooldownMessage(check.retryAfterSeconds),
            retryable: true,
            retryAfterSeconds: check.retryAfterSeconds,
            circuitShortCircuit: true,
          });
        }

        let settled = false;
        const markSuccess = () => {
          settled = true;
          this.circuitBreaker.recordSuccess('bwiki_api');
        };
        const markFailure = (reason: string, minCooldownMs?: number) => {
          settled = true;
          this.circuitBreaker.recordFailure(
            'bwiki_api',
            reason,
            minCooldownMs !== undefined ? { minCooldownMs } : undefined,
          );
        };

        try {
          let response;
          try {
            response = await this.httpClient.getMediaWikiApi(
              BWIKI_API_ENDPOINT,
              params,
              { timeoutMs: this.apiTimeoutMs },
            );
          } catch (err) {
            if (err instanceof HttpTimeoutError) {
              markFailure('timeout');
              const snap = this.circuitBreaker.getSnapshot('bwiki_api');
              throw new ProviderError({
                code: 'SOURCE_TIMEOUT',
                source: 'bwiki',
                message: `BWIKI API timed out after ${this.apiTimeoutMs}ms.`,
                retryable: true,
                retryAfterSeconds: snap.retryAfterSeconds,
              });
            }
            markFailure('network_error');
            const snap = this.circuitBreaker.getSnapshot('bwiki_api');
            throw new ProviderError({
              code: 'SOURCE_TIMEOUT',
              source: 'bwiki',
              message: `BWIKI API network error: ${err instanceof Error ? err.message : String(err)}`,
              retryable: true,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          if (response.status === 567 || response.status === 403) {
            const retryAfterMs =
              response.status === 567
                ? parseRetryAfterFromHeaders(response.headers, this.clock.now())
                : undefined;
            markFailure(`http_${response.status}`, retryAfterMs);
            const snap = this.circuitBreaker.getSnapshot('bwiki_api');
            throw new ProviderError({
              code: 'WAF_BLOCKED',
              source: 'bwiki',
              message: this.buildApiCooldownMessage(snap.retryAfterSeconds),
              retryable: true,
              status: response.status,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          if (response.status === 429) {
            const retryAfterMs = parseRetryAfterFromHeaders(
              response.headers,
              this.clock.now(),
            );
            markFailure('http_429', retryAfterMs);
            const snap = this.circuitBreaker.getSnapshot('bwiki_api');
            throw new ProviderError({
              code: 'RATE_LIMITED_COOLDOWN',
              source: 'bwiki',
              message: this.buildApiCooldownMessage(snap.retryAfterSeconds),
              retryable: true,
              status: 429,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          if (response.status < 200 || response.status >= 300) {
            const retryAfterMs =
              response.status === 503
                ? parseRetryAfterFromHeaders(response.headers, this.clock.now())
                : undefined;
            markFailure(`http_${response.status}`, retryAfterMs);
            const snap = this.circuitBreaker.getSnapshot('bwiki_api');
            throw new ProviderError({
              code: 'SOURCE_TIMEOUT',
              source: 'bwiki',
              message: `BWIKI API returned HTTP ${response.status}.`,
              retryable: true,
              status: response.status,
              retryAfterSeconds: snap.retryAfterSeconds,
            });
          }

          let payload: T;
          try {
            payload = JSON.parse(response.body) as T;
          } catch {
            markFailure('invalid_json');
            throw new ProviderError({
              code: 'PARSE_ERROR',
              source: 'bwiki',
              message: 'BWIKI API returned malformed JSON.',
              retryable: false,
            });
          }

          if (payload.error) {
            const mwCode = payload.error.code ?? '';
            if (mwCode === 'maxlag' || mwCode === 'ratelimited') {
              const retryAfterMs = parseRetryAfterFromHeaders(
                response.headers,
                this.clock.now(),
              );
              markFailure(mwCode, retryAfterMs);
              const snap = this.circuitBreaker.getSnapshot('bwiki_api');
              throw new ProviderError({
                code: 'RATE_LIMITED_COOLDOWN',
                source: 'bwiki',
                message: `${payload.error.info ?? `BWIKI API reported ${mwCode}.`} ${BwikiProvider.NO_BACK_TRANSLATE_REMINDER}`,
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
                source: 'bwiki',
                message:
                  payload.error.info ??
                  `BWIKI API transient backend error: ${mwCode}`,
                retryable: true,
              });
            }
            markSuccess();
            throw new ProviderError({
              code: 'PARSE_ERROR',
              source: 'bwiki',
              message: payload.error.info ?? `BWIKI API error: ${mwCode}`,
              retryable: false,
            });
          }

          markSuccess();
          return payload;
        } finally {
          if (!settled) {
            this.circuitBreaker.releaseProbe('bwiki_api');
          }
        }
      },
    );
  }

  /**
   * Searches BWIKI via `/ys/api.php` strictly gated by the G1 locked token bucket
   * (`burst=2`, `1 token/6s`, `minSpacing=1s`, `maxConcurrency=1`) and `bwiki_api` circuit domain.
   */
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
    const payload = await this.requestApiJson<BwikiSearchResponse>({
      action: 'query',
      list: 'search',
      srnamespace: 0,
      srlimit: Math.min(20, Math.max(10, limit * 2)),
      srsearch: cleanQuery,
    });

    const rawItems = payload.query?.search ?? [];
    const results: ProviderSearchCandidate[] = [];

    for (const item of rawItems) {
      if (!item.title) {
        continue;
      }
      let validatedItem;
      try {
        validatedItem = validateBwikiPageUrl(item.title);
      } catch {
        // Skip non-main-namespace or disallowed paths
        continue;
      }

      results.push({
        title: validatedItem.title,
        url: validatedItem.canonicalUrl,
        snippet: cleanBwikiSearchSnippet(item.snippet ?? ''),
        source_site: 'bwiki',
        language: 'zh',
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

  /**
   * Fetches main-namespace non-redirect backlinks via `/ys/api.php` strictly gated by
   * the G1 locked token bucket, `bwiki_api` circuit breaker, and main-namespace URL whitelist.
   */
  public async getBacklinks(
    title: string,
    limit: number,
  ): Promise<ProviderBacklinksResult> {
    const cleanTitle = normalizeWikiTitle(title);
    if (!cleanTitle) {
      return { items: [], has_more: false };
    }

    const effectiveLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    const dedupeKey = `${cleanTitle.toLowerCase()}::${effectiveLimit}`;
    const existing = this.inFlightBacklinks.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const promise = this.executeGetBacklinks(
      cleanTitle,
      effectiveLimit,
    ).finally(() => {
      this.inFlightBacklinks.delete(dedupeKey);
    });

    this.inFlightBacklinks.set(dedupeKey, promise);
    return promise;
  }

  private async executeGetBacklinks(
    cleanTitle: string,
    effectiveLimit: number,
  ): Promise<ProviderBacklinksResult> {
    const payload = await this.requestApiJson<BwikiBacklinksResponse>({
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
      if (!item.title) {
        continue;
      }
      let validatedItem;
      try {
        validatedItem = validateBwikiPageUrl(item.title);
      } catch {
        // Enforce main-namespace whitelist on every backlink result
        continue;
      }
      const key = validatedItem.title.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      items.push({
        title: validatedItem.title,
        url: validatedItem.canonicalUrl,
        source_site: 'bwiki',
        language: 'zh',
      });
    }

    return {
      items,
      has_more: Boolean(payload.continue?.blcontinue),
    };
  }

  /**
   * Lightweight CDN HTML probe (`/ys/原神`) — zero `/ys/api.php` quota consumed.
   */
  public async probeHealth(): Promise<ProviderHealthProbe> {
    const started = this.clock.now();
    const probeTarget = validateBwikiPageUrl('原神');
    try {
      const response = await this.httpClient.get(probeTarget.canonicalUrl, {
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        timeoutMs: this.pageTimeoutMs,
      });
      const latencyMs = Math.max(0, this.clock.now() - started);

      if (response.status >= 200 && response.status < 300) {
        return {
          source: 'bwiki',
          ok: true,
          status: response.status,
          latencyMs,
          message: `Reachable (BWIKI CDN HTML, HTTP ${response.status})`,
        };
      }

      return {
        source: 'bwiki',
        ok: false,
        status: response.status,
        latencyMs,
        errorCode:
          response.status === 567 || response.status === 403
            ? 'WAF_BLOCKED'
            : response.status === 429
              ? 'RATE_LIMITED_COOLDOWN'
              : 'SOURCE_TIMEOUT',
        message: `HTTP ${response.status} from BWIKI CDN`,
      };
    } catch (err) {
      const latencyMs = Math.max(0, this.clock.now() - started);
      const isTimeout = err instanceof HttpTimeoutError;
      return {
        source: 'bwiki',
        ok: false,
        latencyMs,
        errorCode: 'SOURCE_TIMEOUT',
        message: isTimeout
          ? `Timed out after ${this.pageTimeoutMs}ms`
          : `Network error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
