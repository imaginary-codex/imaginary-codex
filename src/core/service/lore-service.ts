import {
  loadRuntimeConfig,
  type RuntimeConfig,
} from '../../config/runtime-config.js';
import {
  BwikiProvider,
} from '../../providers/bwiki-provider.js';
import {
  buildFandomPageUrl,
  FandomProvider,
} from '../../providers/fandom-provider.js';
import {
  ProviderError,
  type LoreProvider,
  type ProviderHealthProbe,
} from '../../providers/types.js';
import {
  FileJsonCache,
  type FileCacheClearResult,
  type FileCacheStats,
} from '../cache/file-cache.js';
import {
  createEnvelope,
  type CacheInfo,
  type CrossLangTitles,
  type ErrorObject,
  type FindLoreRelationsData,
  type FindLoreRelationsInput,
  type FindLoreRelationsOutput,
  type GetEntryOutlineData,
  type GetEntryOutlineInput,
  type GetEntryOutlineOutput,
  type ReadEntrySectionsData,
  type ReadEntrySectionsInput,
  type ReadEntrySectionsOutput,
  type ResponseEnvelope,
  type SearchLoreData,
  type SearchLoreInput,
  type SearchLoreOutput,
  type SkippedSource,
  type SourceSite,
  type ToolName,
  type WarningItem,
  type WikiLinkTarget,
} from '../contracts/v1.js';
import { SessionCircuitBreaker } from '../http/circuit-breaker.js';
import { type Clock, systemClock } from '../http/clock.js';
import {
  CompliantHttpClient,
  type HttpTransport,
} from '../http/http-client.js';
import { parseWikiPage, toOutlineData } from '../parser/page-parser.js';
import {
  DEFAULT_MAX_BYTES,
  HARD_MAX_BYTES_CAP,
  MIN_MAX_BYTES,
  readParsedEntrySections,
  resolveSectionIdByHeading,
  SectionReaderInputError,
  sliceTextToByteBudget,
} from '../parser/section-reader.js';
import { estimateTokens, normalizeWikiTitle } from '../parser/text-utils.js';
import type { ParsedPage } from '../parser/types.js';
import {
  validateFindLoreRelationsInput,
  validateGetEntryOutlineInput,
  validateReadEntrySectionsInput,
  validateSearchLoreInput,
} from '../contracts/validators.js';
import { AliasRegistry, normalizeLookupKey } from '../search/aliases.js';
import { LoreRelationEngine } from '../search/relation-engine.js';
import { LoreSearchEngine } from '../search/search-engine.js';

export interface DoctorReport {
  timestamp: string;
  nodeVersion: string;
  configuredSources: RuntimeConfig['sources'];
  fandomTimeoutMs: number;
  recommendedSources: 'both' | 'zh' | 'en';
  recommendationReason: string;
  proxyDetected: {
    httpProxy: boolean;
    httpsProxy: boolean;
    noProxy: boolean;
  };
  cache: {
    ok: boolean;
    dir: string;
    disabled: boolean;
    message: string;
  };
  probes: {
    bwiki: ProviderHealthProbe;
    fandom: ProviderHealthProbe;
  };
}

export interface LoreServiceOptions {
  config?: RuntimeConfig;
  transport?: HttpTransport;
  httpClient?: CompliantHttpClient;
  circuitBreaker?: SessionCircuitBreaker;
  bwikiProvider?: LoreProvider;
  fandomProvider?: LoreProvider;
  cache?: FileJsonCache;
  aliasRegistry?: AliasRegistry;
  clock?: Clock;
  env?: NodeJS.ProcessEnv;
}

const BWIKI_STALENESS_NOTE =
  'BWIKI CDN and local cache may lag up to ~48h behind the latest wiki edits.';

const NOT_FOUND_CACHE_TTL_MS = 5 * 60 * 1000;
const NOT_FOUND_CACHE_MAX_ENTRIES = 200;

/**
 * High-level orchestration service powering all v0.1 MCP tools and CLI subcommands.
 * Integrates dual-track providers, pure-file JSON TTL caching, conservative parsing,
 * 5-tier search, bounded section reading, and session-level circuit breakers.
 */
export class LoreService {
  public readonly config: RuntimeConfig;
  public readonly circuitBreaker: SessionCircuitBreaker;
  public readonly cache: FileJsonCache;
  public readonly bwikiProvider: LoreProvider;
  public readonly fandomProvider: LoreProvider;
  private readonly aliasRegistry: AliasRegistry;
  private readonly searchEngine: LoreSearchEngine;
  private readonly relationEngine: LoreRelationEngine;
  private readonly clock: Clock;
  private readonly env: NodeJS.ProcessEnv;
  private readonly inFlightPages = new Map<
    string,
    Promise<{ page: ParsedPage; cacheInfo: CacheInfo }>
  >();
  private readonly inFlightSearches = new Map<
    string,
    Promise<SearchLoreOutput>
  >();
  private readonly inFlightRelations = new Map<
    string,
    Promise<FindLoreRelationsOutput>
  >();
  private readonly notFoundPageCache = new Map<string, number>();
  private memoryFallbackWarned = false;

  constructor(options: LoreServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.config = options.config ?? loadRuntimeConfig(this.env);
    this.clock = options.clock ?? systemClock;

    const httpClient =
      options.httpClient ??
      new CompliantHttpClient({
        transport: options.transport,
      });

    this.circuitBreaker =
      options.circuitBreaker ??
      new SessionCircuitBreaker({
        clock: this.clock,
        cooldownsMs: {
          fandom: this.config.fandomCooldownMs,
        },
      });

    this.cache =
      options.cache ??
      new FileJsonCache({
        cacheDir: this.config.cacheDir,
        maxBytes: this.config.cacheMaxBytes,
        disabled: this.config.cacheDisabled,
        clock: this.clock,
      });

    this.bwikiProvider =
      options.bwikiProvider ??
      new BwikiProvider({
        httpClient,
        circuitBreaker: this.circuitBreaker,
        apiRefillIntervalMs: this.config.bwikiApiIntervalMs,
        clock: this.clock,
      });

    this.fandomProvider =
      options.fandomProvider ??
      new FandomProvider({
        httpClient,
        circuitBreaker: this.circuitBreaker,
        timeoutMs: this.config.fandomTimeoutMs,
        clock: this.clock,
      });

    this.aliasRegistry = options.aliasRegistry ?? AliasRegistry.loadDefault();

    this.searchEngine = new LoreSearchEngine({
      bwikiProvider: this.bwikiProvider,
      fandomProvider: this.fandomProvider,
      circuitBreaker: this.circuitBreaker,
      aliasRegistry: this.aliasRegistry,
      configuredSources: this.config.sources,
      searchTtlSeconds: this.config.searchTtlSeconds,
      clock: this.clock,
      resolveParsedPage: async (source, title) => {
        const res = await this.getOrFetchParsedPage(source, title);
        return res.page;
      },
    });

    this.relationEngine = new LoreRelationEngine({
      bwikiProvider: this.bwikiProvider,
      fandomProvider: this.fandomProvider,
      circuitBreaker: this.circuitBreaker,
      aliasRegistry: this.aliasRegistry,
      configuredSources: this.config.sources,
      relationsTtlSeconds: this.config.searchTtlSeconds,
      clock: this.clock,
      resolveParsedPage: async (source, title) => {
        const res = await this.getOrFetchParsedPage(source, title);
        return res.page;
      },
    });
  }

  private finalizeEnvelope<TData, TTool extends ToolName>(
    envelope: ResponseEnvelope<TData, TTool>,
    startedAt: number,
  ): ResponseEnvelope<TData, TTool> {
    const durationMs = Math.max(0, Math.round(this.clock.now() - startedAt));
    const warnings = [...envelope.warnings];

    if (
      this.cache.isMemoryFallbackActive() &&
      !this.memoryFallbackWarned &&
      !warnings.some((w) => w.code === 'CACHE_MEMORY_FALLBACK_ACTIVE')
    ) {
      this.memoryFallbackWarned = true;
      warnings.push({
        code: 'CACHE_MEMORY_FALLBACK_ACTIVE',
        message:
          this.cache.getFallbackReason() ??
          'Local disk cache is not writable; using in-memory session cache. Set IMAGINARY_CODEX_CACHE_DIR to enable persistent disk caching.',
      });
    }

    return {
      ...envelope,
      warnings,
      duration_ms: durationMs,
    };
  }

  /**
   * Zero-network-cost cross-language backfill for BWIKI single-page reads (U5-3 Option A):
   * fills `cross_lang_titles` from `AliasRegistry` when the canonical title matches a known mapping.
   */
  private enrichBwikiCrossLang(page: ParsedPage, requestedTitle: string): ParsedPage {
    if (page.source_site !== 'bwiki' || page.cross_lang_titles !== null) {
      return page;
    }
    const matched =
      this.aliasRegistry.lookup(page.canonical_title) ??
      this.aliasRegistry.lookup(requestedTitle);
    // Do not stamp a sub-topic alias (`section_hint`) as the page-level cross-lang title
    // of a broader parent container page (e.g. Mondstadt Geography != `Sal Vindagnyr`).
    if (!matched?.canonical_en || matched.section_hint) {
      return page;
    }
    const zhNorm = normalizeLookupKey(page.canonical_title);
    const aliasZhNorm = matched.canonical_zh
      ? normalizeLookupKey(matched.canonical_zh)
      : null;
    if (aliasZhNorm && aliasZhNorm !== zhNorm) {
      return page;
    }
    const crossLang: CrossLangTitles = {
      zh: page.canonical_title,
      en: matched.canonical_en,
      bwiki_url: page.url,
      fandom_url: buildFandomPageUrl(matched.canonical_en),
      confidence: 'high',
    };
    return {
      ...page,
      cross_lang_titles: crossLang,
    };
  }

  private isSourceConfigured(source: SourceSite): boolean {
    if (this.config.sources === 'both') {
      return true;
    }
    return this.config.sources === 'zh'
      ? source === 'bwiki'
      : source === 'fandom';
  }

  private buildPageCacheKey(source: SourceSite, title: string): string {
    return `${source}:${normalizeLookupKey(title)}`;
  }

  private recordNotFoundPage(key: string): void {
    const expiresAt = this.clock.now() + NOT_FOUND_CACHE_TTL_MS;
    if (this.notFoundPageCache.has(key)) {
      this.notFoundPageCache.delete(key);
    } else if (this.notFoundPageCache.size >= NOT_FOUND_CACHE_MAX_ENTRIES) {
      const oldestKey = this.notFoundPageCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.notFoundPageCache.delete(oldestKey);
      }
    }
    this.notFoundPageCache.set(key, expiresAt);
  }

  /**
   * Zero-network-cost enrichment (IMP-03): when a disambiguation or citation target
   * specifies `target_section` and its target page is already in local cache, attach
   * the exact `section_id` so the caller can read it in one hop.
   */
  private async enrichWikiLinkTargetsWithCachedSectionIds(
    targets: WikiLinkTarget[],
    cachedPagesMemo: Map<string, ParsedPage | null>,
  ): Promise<WikiLinkTarget[]> {
    if (targets.length === 0) {
      return targets;
    }

    const enriched: WikiLinkTarget[] = [];
    for (const target of targets) {
      if (!target.target_section || target.section_id) {
        enriched.push(target);
        continue;
      }

      const cacheKey = this.buildPageCacheKey(
        target.source_site,
        target.target_title,
      );
      let cachedPage: ParsedPage | null;
      if (cachedPagesMemo.has(cacheKey)) {
        cachedPage = cachedPagesMemo.get(cacheKey) ?? null;
      } else {
        const hit = await this.cache.get<ParsedPage>('pages', cacheKey);
        cachedPage = hit?.value ?? null;
        cachedPagesMemo.set(cacheKey, cachedPage);
      }

      if (cachedPage) {
        const resolvedId = resolveSectionIdByHeading(
          cachedPage,
          target.target_section,
        );
        if (resolvedId) {
          enriched.push({
            ...target,
            section_id: resolvedId,
          });
          continue;
        }
      }
      enriched.push(target);
    }
    return enriched;
  }

  /**
   * Finalizes exact `response_bytes` on a `read_entry_sections` envelope and ensures
   * the full serialized JSON (including envelope headers, warnings, and enriched targets)
   * stays strictly within `max_bytes`.
   */
  private enforceFinalReadResponseBytes(
    envelope: ReadEntrySectionsOutput,
    maxBytes: number,
  ): ReadEntrySectionsOutput {
    const data = envelope.data;
    if (!data) {
      return envelope;
    }

    const measure = () => Buffer.byteLength(JSON.stringify(envelope), 'utf8');

    // Reserve placeholder digits for `response_bytes` so measurement is accurate
    data.response_bytes = maxBytes;
    if (measure() > maxBytes) {
      data.token_budget.truncated = true;
      if (
        !envelope.warnings.some((w) => w.code === 'CONTENT_TRUNCATED_BY_BUDGET')
      ) {
        envelope.warnings.push({
          code: 'CONTENT_TRUNCATED_BY_BUDGET',
          source: data.source_site,
          message: `Returned payload reached the ${maxBytes}-byte budget and was trimmed.`,
        });
      }

      while (data.citations.length > 0 && measure() > maxBytes) {
        data.citations.pop();
      }
      while (data.change_history.length > 0 && measure() > maxBytes) {
        data.change_history.pop();
      }
      for (let i = data.sections.length - 1; i >= 0 && measure() > maxBytes; i--) {
        const sec = data.sections[i];
        if (sec && sec.internal_links.length > 0) {
          sec.internal_links = [];
        }
      }
      const droppedSectionIds: string[] = [];
      while (data.sections.length > 1 && measure() > maxBytes) {
        const popped = data.sections.pop();
        if (popped) {
          droppedSectionIds.push(popped.section_id);
        }
      }
      if (droppedSectionIds.length > 0) {
        droppedSectionIds.reverse();
        // Invalidate stale cursor if trailing sections ahead of it were popped,
        // and sync keyword_match_info counts so metadata stays internally consistent.
        data.pagination.has_more = false;
        data.pagination.next_cursor = null;
        if (data.keyword_match_info) {
          data.keyword_match_info.windows_returned = data.sections.length;
          data.keyword_match_info.truncated = true;
        }
        const dropNote = `Dropped trailing sections [${droppedSectionIds.join(', ')}] to stay within the ${maxBytes}-byte envelope budget; request them directly via section_ids if needed.`;
        const existingTruncWarning = envelope.warnings.find(
          (w) => w.code === 'CONTENT_TRUNCATED_BY_BUDGET',
        );
        if (existingTruncWarning) {
          existingTruncWarning.message = dropNote;
        }
        // Re-check byte budget in case replacing the warning message nudged total size above maxBytes
        while (data.sections.length > 1 && measure() > maxBytes) {
          data.sections.pop();
          if (data.keyword_match_info) {
            data.keyword_match_info.windows_returned = data.sections.length;
          }
        }
      }
      if (data.sections.length > 0 && measure() > maxBytes) {
        const last = data.sections[data.sections.length - 1]!;
        const excess = measure() - maxBytes;
        const currentContentBytes = Buffer.byteLength(
          JSON.stringify(last.content),
          'utf8',
        );
        const targetBytes = Math.max(0, currentContentBytes - excess - 32);
        last.content = sliceTextToByteBudget(last.content, targetBytes);
        last.estimated_tokens = estimateTokens(last.content);
        last.truncated = true;
      }
      data.token_budget.estimated_returned = data.sections.reduce(
        (sum, s) => sum + s.estimated_tokens,
        0,
      );
    }

    // Two-pass exact byte stamp (stabilizes integer digit length)
    data.response_bytes = measure();
    data.response_bytes = measure();
    return envelope;
  }

  private async getOrFetchParsedPage(
    source: SourceSite,
    title: string,
  ): Promise<{ page: ParsedPage; cacheInfo: CacheInfo }> {
    const cleanTitle = normalizeWikiTitle(title);
    const primaryKey = this.buildPageCacheKey(source, cleanTitle);

    const cached = await this.cache.get<ParsedPage>('pages', primaryKey);
    if (cached) {
      return {
        page: this.enrichBwikiCrossLang(cached.value, cleanTitle),
        cacheInfo: {
          hit: true,
          fetched_at: cached.fetchedAt,
          ttl_seconds: cached.ttlSeconds,
          staleness_note: source === 'bwiki' ? BWIKI_STALENESS_NOTE : null,
        },
      };
    }

    // Short-TTL in-memory negative cache for confirmed HTTP 404 pages
    // Keyed by exact normalized MediaWiki title (`cleanTitle`) rather than lossy `normalizeLookupKey`
    // so case/quote/middle-dot typos (e.g. `Before sun and moon`, `《白夜国馆藏》`) never poison valid pages.
    const notFoundKey = `${source}:${cleanTitle}`;
    const notFoundExpiresAt = this.notFoundPageCache.get(notFoundKey);
    if (notFoundExpiresAt !== undefined) {
      if (this.clock.now() < notFoundExpiresAt) {
        throw new ProviderError({
          code: 'NOT_FOUND',
          source,
          message: `${source === 'bwiki' ? 'BWIKI' : 'Fandom'} page "${cleanTitle}" not found.`,
          retryable: false,
          status: 404,
        });
      }
      this.notFoundPageCache.delete(notFoundKey);
    }

    // Deduplicate concurrent identical upstream page fetches (IMP-05)
    const inFlight = this.inFlightPages.get(primaryKey);
    if (inFlight) {
      return inFlight;
    }

    const fetchPromise = (async () => {
      const provider =
        source === 'bwiki' ? this.bwikiProvider : this.fandomProvider;
      let raw;
      try {
        raw = await provider.fetchPage(cleanTitle);
      } catch (err) {
        // Strictly cache confirmed NOT_FOUND only — never poison cache with rate-limit/timeout/parse outages
        if (err instanceof ProviderError && err.code === 'NOT_FOUND') {
          this.recordNotFoundPage(notFoundKey);
        }
        throw err;
      }
      const parsed = this.enrichBwikiCrossLang(parseWikiPage(raw), cleanTitle);

      await this.cache.set(
        'pages',
        primaryKey,
        parsed,
        this.config.pageTtlSeconds,
      );

      // Also cache under canonical title if redirected/normalized
      const canonicalKey = this.buildPageCacheKey(
        source,
        parsed.canonical_title,
      );
      if (canonicalKey !== primaryKey) {
        await this.cache.set(
          'pages',
          canonicalKey,
          parsed,
          this.config.pageTtlSeconds,
        );
      }

      return {
        page: parsed,
        cacheInfo: {
          hit: false,
          fetched_at: parsed.fetched_at,
          ttl_seconds: this.config.pageTtlSeconds,
          staleness_note: source === 'bwiki' ? BWIKI_STALENESS_NOTE : null,
        },
      };
    })().finally(() => {
      this.inFlightPages.delete(primaryKey);
    });

    this.inFlightPages.set(primaryKey, fetchPromise);
    return fetchPromise;
  }

  private mapProviderErrorToEnvelope<
    TData,
    TTool extends 'get_entry_outline' | 'read_entry_sections',
  >(
    tool: TTool,
    source: SourceSite,
    err: unknown,
  ): ReturnType<typeof createEnvelope<TData, TTool>> {
    if (err instanceof ProviderError) {
      const isDegraded =
        err.code === 'SOURCE_TIMEOUT' ||
        err.code === 'RATE_LIMITED_COOLDOWN' ||
        err.code === 'WAF_BLOCKED';

      const warnings: WarningItem[] = [];
      const skipped: SkippedSource[] = [];

      const altSource: SourceSite = source === 'bwiki' ? 'fandom' : 'bwiki';
      const altDomain = altSource === 'fandom' ? 'fandom' : 'bwiki_page';
      const altHealthy =
        this.isSourceConfigured(altSource) &&
        this.circuitBreaker.getSnapshot(altDomain).state !== 'OPEN';
      const altTitleHint =
        altSource === 'fandom'
          ? ' using the English title from bilingual_anchor/cross_lang_titles'
          : ' using the Chinese title from bilingual_anchor/cross_lang_titles';
      const switchHint =
        isDegraded && altHealthy
          ? ` Switch immediately to source="${altSource}"${altTitleHint} instead of retrying "${source}" during cooldown.`
          : '';
      const noBackTranslateHint =
        source === 'bwiki' &&
        isDegraded &&
        !err.message.toLowerCase().includes('do not back-translate')
          ? ' If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.'
          : '';
      const enrichedMessage = `${err.message}${switchHint}${noBackTranslateHint}`;

      if (err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED') {
        skipped.push({
          source,
          reason: 'circuit_open',
          ...(err.retryAfterSeconds !== undefined
            ? { retry_after_seconds: err.retryAfterSeconds }
            : {}),
        });
        warnings.push({
          code: 'CIRCUIT_BREAKER_OPEN',
          source,
          message: enrichedMessage,
          ...(err.retryAfterSeconds !== undefined
            ? { retry_after_seconds: err.retryAfterSeconds }
            : {}),
        });
      } else if (err.code === 'SOURCE_TIMEOUT') {
        warnings.push({
          code: 'SOURCE_DEGRADED',
          source,
          message: enrichedMessage,
          ...(err.retryAfterSeconds !== undefined
            ? { retry_after_seconds: err.retryAfterSeconds }
            : {}),
        });
      }

      const errorObj: ErrorObject = {
        code: err.code,
        source: err.source,
        message: enrichedMessage,
        retryable: err.retryable,
        ...(err.retryAfterSeconds !== undefined
          ? { retry_after_seconds: err.retryAfterSeconds }
          : {}),
      };

      const skippedNetworkCall =
        err.code === 'PATH_BLOCKED_BY_WHITELIST' ||
        err.circuitShortCircuit === true;

      return createEnvelope<TData, TTool>({
        tool,
        degraded: isDegraded,
        sources_queried: skippedNetworkCall ? [] : [source],
        sources_skipped: skipped,
        warnings,
        error: errorObj,
        data: null,
      });
    }

    return createEnvelope<TData, TTool>({
      tool,
      degraded: false,
      sources_queried: [source],
      error: {
        code: 'PARSE_ERROR',
        source,
        message: err instanceof Error ? err.message : String(err),
        retryable: false,
      },
      data: null,
    });
  }

  public async searchLore(input: SearchLoreInput): Promise<SearchLoreOutput> {
    const startedAt = this.clock.now();
    const validated = validateSearchLoreInput(input);
    if (!validated.ok) {
      return this.finalizeEnvelope(
        createEnvelope<SearchLoreData, 'search_lore'>({
          tool: 'search_lore',
          data: null,
          error: {
            code: 'INVALID_INPUT',
            source: null,
            message: validated.message,
            retryable: false,
          },
        }),
        startedAt,
      );
    }

    const rawQuery = validated.value.query;
    const lang = validated.value.lang ?? 'both';
    const limit = validated.value.limit ?? 5;
    const includeTopOutline = validated.value.include_top_outline ?? true;
    const entryTypes = validated.value.entry_types;

    const searchCacheKey = JSON.stringify({
      q: normalizeLookupKey(rawQuery),
      lang,
      limit,
      top: includeTopOutline,
      entryTypes: entryTypes ? Array.from(new Set(entryTypes)).sort() : null,
      sources: this.config.sources,
    });

    const cachedSearch = await this.cache.get<SearchLoreOutput>(
      'search',
      searchCacheKey,
    );
    if (cachedSearch && cachedSearch.value.data) {
      const cloned: SearchLoreOutput = {
        ...cachedSearch.value,
        data: {
          ...cachedSearch.value.data,
          cache_info: {
            ...cachedSearch.value.data.cache_info,
            hit: true,
            fetched_at: cachedSearch.fetchedAt,
            ttl_seconds: cachedSearch.ttlSeconds,
          },
        },
      };
      return this.finalizeEnvelope(cloned, startedAt);
    }

    // Deduplicate concurrent identical search_lore tool calls (IMP-05)
    let inFlight = this.inFlightSearches.get(searchCacheKey);
    if (!inFlight) {
      inFlight = (async () => {
        const result = await this.searchEngine.search({
          query: rawQuery,
          lang,
          limit,
          include_top_outline: includeTopOutline,
          ...(entryTypes ? { entry_types: entryTypes } : {}),
        });

        // Only cache non-degraded successful search responses so outages aren't pinned
        if (result.error === null && !result.degraded && result.data !== null) {
          await this.cache.set(
            'search',
            searchCacheKey,
            result,
            this.config.searchTtlSeconds,
          );
        }

        return result;
      })().finally(() => {
        this.inFlightSearches.delete(searchCacheKey);
      });
      this.inFlightSearches.set(searchCacheKey, inFlight);
    }

    const result = await inFlight;
    if (result.data) {
      const memo = new Map<string, ParsedPage | null>();
      for (const item of result.data.results) {
        if (item.disambiguation_targets.length > 0) {
          item.disambiguation_targets =
            await this.enrichWikiLinkTargetsWithCachedSectionIds(
              item.disambiguation_targets,
              memo,
            );
        }
      }
      if (
        result.data.top_entry_preview &&
        result.data.top_entry_preview.disambiguation_targets.length > 0
      ) {
        result.data.top_entry_preview.disambiguation_targets =
          await this.enrichWikiLinkTargetsWithCachedSectionIds(
            result.data.top_entry_preview.disambiguation_targets,
            memo,
          );
      }
    }
    return this.finalizeEnvelope(result, startedAt);
  }

  public async getEntryOutline(
    input: GetEntryOutlineInput,
  ): Promise<GetEntryOutlineOutput> {
    const startedAt = this.clock.now();
    const validated = validateGetEntryOutlineInput(input);
    if (!validated.ok) {
      return this.finalizeEnvelope(
        createEnvelope<GetEntryOutlineData, 'get_entry_outline'>({
          tool: 'get_entry_outline',
          data: null,
          error: {
            code: 'INVALID_INPUT',
            source: null,
            message: validated.message,
            retryable: false,
          },
        }),
        startedAt,
      );
    }

    const cleanInput = validated.value;
    const { title, source } = cleanInput;

    if (!this.isSourceConfigured(source)) {
      return this.finalizeEnvelope(
        createEnvelope<GetEntryOutlineData, 'get_entry_outline'>({
          tool: 'get_entry_outline',
          degraded: false,
          sources_skipped: [{ source, reason: 'configured_disabled' }],
          data: null,
          error: {
            code: 'INVALID_INPUT',
            source,
            message: `Source "${source}" is disabled by IMAGINARY_CODEX_SOURCES="${this.config.sources}".`,
            retryable: false,
          },
        }),
        startedAt,
      );
    }

    try {
      const { page, cacheInfo } = await this.getOrFetchParsedPage(source, title);
      const outline = toOutlineData(page, cacheInfo, {
        includeCrossLang: cleanInput.include_cross_lang ?? true,
        filterKeyword: cleanInput.filter_keyword,
        includeH3: cleanInput.include_h3,
      });

      if (outline.disambiguation_targets.length > 0) {
        outline.disambiguation_targets =
          await this.enrichWikiLinkTargetsWithCachedSectionIds(
            outline.disambiguation_targets,
            new Map<string, ParsedPage | null>(),
          );
      }

      const warnings: WarningItem[] = [...page.warnings];
      if (
        cleanInput.filter_keyword &&
        outline.sections.length === 0 &&
        (outline.total_sections ?? 0) > 0
      ) {
        const h2List = page.sections.filter((s) => s.level === 2);
        const headingSample = (h2List.length > 0 ? h2List : page.sections)
          .slice(0, 8)
          .map((s) => `${s.section_id}:${s.heading}`)
          .join(', ');
        warnings.push({
          code: 'NO_KEYWORD_MATCH',
          source,
          message: `filter_keyword "${cleanInput.filter_keyword}" matched 0 section headings on "${page.canonical_title}" (${outline.total_sections} total sections). Top headings: ${headingSample}. Note: filter_keyword only filters section headings—use read_entry_sections(keyword=...) to search body text, or omit filter_keyword to view the outline.`,
        });
      }
      const expectedSectionsBeforeByteGuard = cleanInput.filter_keyword
        ? outline.sections.length
        : outline.h3_collapsed
          ? page.sections.filter((s) => s.level !== 3).length
          : page.sections.length;
      if (outline.sections.length < expectedSectionsBeforeByteGuard) {
        warnings.push({
          code: 'CONTENT_TRUNCATED_BY_BUDGET',
          source,
          message: `Large outline (${outline.total_sections} total sections) was capped to ${outline.sections.length} sections to stay within the response byte budget. Pass filter_keyword to locate specific sections.`,
        });
      }
      if (source === 'bwiki') {
        warnings.push({
          code: 'CACHE_STALENESS_NOTICE',
          source: 'bwiki',
          message: BWIKI_STALENESS_NOTE,
        });
      }

      return this.finalizeEnvelope(
        createEnvelope<GetEntryOutlineData, 'get_entry_outline'>({
          tool: 'get_entry_outline',
          degraded: false,
          sources_queried: [source],
          warnings,
          error: null,
          data: outline,
        }),
        startedAt,
      );
    } catch (err) {
      return this.finalizeEnvelope(
        this.mapProviderErrorToEnvelope<
          GetEntryOutlineData,
          'get_entry_outline'
        >('get_entry_outline', source, err),
        startedAt,
      );
    }
  }

  public async readEntrySections(
    input: ReadEntrySectionsInput,
  ): Promise<ReadEntrySectionsOutput> {
    const startedAt = this.clock.now();
    const validated = validateReadEntrySectionsInput(input);
    if (!validated.ok) {
      return this.finalizeEnvelope(
        createEnvelope<ReadEntrySectionsData, 'read_entry_sections'>({
          tool: 'read_entry_sections',
          data: null,
          error: {
            code: 'INVALID_INPUT',
            source: null,
            message: validated.message,
            retryable: false,
          },
        }),
        startedAt,
      );
    }

    const cleanInput = validated.value;
    const { title, source } = cleanInput;

    if (!this.isSourceConfigured(source)) {
      return this.finalizeEnvelope(
        createEnvelope<ReadEntrySectionsData, 'read_entry_sections'>({
          tool: 'read_entry_sections',
          degraded: false,
          sources_skipped: [{ source, reason: 'configured_disabled' }],
          data: null,
          error: {
            code: 'INVALID_INPUT',
            source,
            message: `Source "${source}" is disabled by IMAGINARY_CODEX_SOURCES="${this.config.sources}".`,
            retryable: false,
          },
        }),
        startedAt,
      );
    }

    try {
      const { page, cacheInfo } = await this.getOrFetchParsedPage(source, title);
      const { data, warnings } = readParsedEntrySections(
        page,
        cleanInput,
        cacheInfo,
      );

      // Enrich citation and internal-link targets with cached section_id at zero network cost
      const memo = new Map<string, ParsedPage | null>();
      for (const cit of data.citations) {
        if (cit.targets.length > 0) {
          cit.targets = await this.enrichWikiLinkTargetsWithCachedSectionIds(
            cit.targets,
            memo,
          );
        }
      }
      for (const sec of data.sections) {
        if (sec.internal_links.length > 0) {
          sec.internal_links =
            await this.enrichWikiLinkTargetsWithCachedSectionIds(
              sec.internal_links,
              memo,
            );
        }
      }

      const mergedWarnings: WarningItem[] = [...warnings];
      if (source === 'bwiki') {
        mergedWarnings.push({
          code: 'CACHE_STALENESS_NOTICE',
          source: 'bwiki',
          message: BWIKI_STALENESS_NOTE,
        });
      }

      const finalized = this.finalizeEnvelope(
        createEnvelope<ReadEntrySectionsData, 'read_entry_sections'>({
          tool: 'read_entry_sections',
          degraded: false,
          sources_queried: [source],
          warnings: mergedWarnings,
          error: null,
          data,
        }),
        startedAt,
      );

      const maxBytes = Math.min(
        HARD_MAX_BYTES_CAP,
        Math.max(
          MIN_MAX_BYTES,
          Math.floor(cleanInput.max_bytes ?? DEFAULT_MAX_BYTES),
        ),
      );
      return this.enforceFinalReadResponseBytes(finalized, maxBytes);
    } catch (err) {
      if (err instanceof SectionReaderInputError) {
        return this.finalizeEnvelope(
          createEnvelope<ReadEntrySectionsData, 'read_entry_sections'>({
            tool: 'read_entry_sections',
            degraded: false,
            sources_queried: [source],
            data: null,
            error: {
              code: 'INVALID_INPUT',
              source,
              message: err.message,
              retryable: false,
            },
          }),
          startedAt,
        );
      }
      return this.finalizeEnvelope(
        this.mapProviderErrorToEnvelope<
          ReadEntrySectionsData,
          'read_entry_sections'
        >('read_entry_sections', source, err),
        startedAt,
      );
    }
  }

  public async findLoreRelations(
    input: FindLoreRelationsInput,
  ): Promise<FindLoreRelationsOutput> {
    const startedAt = this.clock.now();
    const validated = validateFindLoreRelationsInput(input);
    if (!validated.ok) {
      return this.finalizeEnvelope(
        createEnvelope<FindLoreRelationsData, 'find_lore_relations'>({
          tool: 'find_lore_relations',
          data: null,
          error: {
            code: 'INVALID_INPUT',
            source: null,
            message: validated.message,
            retryable: false,
          },
        }),
        startedAt,
      );
    }

    const cleanInput = validated.value;
    const lang = cleanInput.lang ?? 'both';
    const limit = cleanInput.limit ?? 10;
    const entryTypes = cleanInput.entry_types;

    const relationCacheKey = JSON.stringify({
      entity: normalizeLookupKey(cleanInput.entity),
      co_entity: cleanInput.co_entity
        ? normalizeLookupKey(cleanInput.co_entity)
        : null,
      lang,
      limit,
      entryTypes: entryTypes ? Array.from(new Set(entryTypes)).sort() : null,
      sources: this.config.sources,
    });

    const cachedRelation = await this.cache.get<FindLoreRelationsOutput>(
      'relations',
      relationCacheKey,
    );
    if (cachedRelation && cachedRelation.value.data) {
      const cloned: FindLoreRelationsOutput = {
        ...cachedRelation.value,
        data: {
          ...cachedRelation.value.data,
          cache_info: {
            ...cachedRelation.value.data.cache_info,
            hit: true,
            fetched_at: cachedRelation.fetchedAt,
            ttl_seconds: cachedRelation.ttlSeconds,
          },
        },
      };
      return this.finalizeEnvelope(cloned, startedAt);
    }

    // Deduplicate concurrent identical find_lore_relations calls
    let inFlight = this.inFlightRelations.get(relationCacheKey);
    if (!inFlight) {
      inFlight = (async () => {
        const result = await this.relationEngine.findRelations({
          entity: cleanInput.entity,
          ...(cleanInput.co_entity ? { co_entity: cleanInput.co_entity } : {}),
          lang,
          limit,
          ...(entryTypes ? { entry_types: entryTypes } : {}),
        });

        // Only cache non-degraded successful responses (8h TTL)
        if (result.error === null && !result.degraded && result.data !== null) {
          await this.cache.set(
            'relations',
            relationCacheKey,
            result,
            this.config.searchTtlSeconds,
          );
        }

        return result;
      })().finally(() => {
        this.inFlightRelations.delete(relationCacheKey);
      });
      this.inFlightRelations.set(relationCacheKey, inFlight);
    }

    const result = await inFlight;
    return this.finalizeEnvelope(result, startedAt);
  }

  public async runDoctor(): Promise<DoctorReport> {
    const [bwikiProbe, fandomProbe, cacheProbe] = await Promise.all([
      this.bwikiProvider.probeHealth(),
      this.fandomProvider.probeHealth(),
      this.cache.probeWritable(),
    ]);

    const recommendedSources: 'both' | 'zh' | 'en' = 'both';
    let recommendationReason =
      'Keep default IMAGINARY_CODEX_SOURCES=both for full bilingual lore research; temporary outages are automatically skipped and re-probed at runtime.';

    if (bwikiProbe.ok && !fandomProbe.ok) {
      recommendationReason =
        'BWIKI is reachable while Fandom is currently unreachable. Keep default IMAGINARY_CODEX_SOURCES=both so Fandom recovers automatically when network conditions change; only set IMAGINARY_CODEX_SOURCES=zh if you permanently lack Fandom access and want to skip the initial timeout check.';
    } else if (!bwikiProbe.ok && fandomProbe.ok) {
      recommendationReason =
        'Fandom is reachable while BWIKI is currently unreachable. Keep default IMAGINARY_CODEX_SOURCES=both so BWIKI resumes automatically once accessible; avoid permanently locking IMAGINARY_CODEX_SOURCES=en.';
    } else if (!bwikiProbe.ok && !fandomProbe.ok) {
      recommendationReason =
        'Neither source responded during this check; keep IMAGINARY_CODEX_SOURCES=both and verify internet access or HTTPS_PROXY / HTTP_PROXY settings.';
    }

    return {
      timestamp: new Date(this.clock.now()).toISOString(),
      nodeVersion: process.version,
      configuredSources: this.config.sources,
      fandomTimeoutMs: this.config.fandomTimeoutMs,
      recommendedSources,
      recommendationReason,
      proxyDetected: {
        httpProxy: Boolean(this.env.HTTP_PROXY ?? this.env.http_proxy),
        httpsProxy: Boolean(this.env.HTTPS_PROXY ?? this.env.https_proxy),
        noProxy: Boolean(this.env.NO_PROXY ?? this.env.no_proxy),
      },
      cache: {
        ok: cacheProbe.ok,
        dir: this.config.cacheDir,
        disabled: this.config.cacheDisabled,
        message: cacheProbe.message,
      },
      probes: {
        bwiki: bwikiProbe,
        fandom: fandomProbe,
      },
    };
  }

  public getCacheStats(): Promise<FileCacheStats> {
    return this.cache.stats();
  }

  public clearCache(): Promise<FileCacheClearResult> {
    this.notFoundPageCache.clear();
    return this.cache.clear();
  }
}
