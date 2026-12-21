import {
  loadRuntimeConfig,
  type RuntimeConfig,
} from '../../config/runtime-config.js';
import {
  BwikiProvider,
} from '../../providers/bwiki-provider.js';
import {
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
  type ErrorObject,
  type GetEntryOutlineData,
  type GetEntryOutlineInput,
  type GetEntryOutlineOutput,
  type ReadEntrySectionsData,
  type ReadEntrySectionsInput,
  type ReadEntrySectionsOutput,
  type SearchLoreData,
  type SearchLoreInput,
  type SearchLoreOutput,
  type SkippedSource,
  type SourceSite,
  type WarningItem,
} from '../contracts/v1.js';
import { SessionCircuitBreaker } from '../http/circuit-breaker.js';
import { type Clock, systemClock } from '../http/clock.js';
import {
  CompliantHttpClient,
  type HttpTransport,
} from '../http/http-client.js';
import { parseWikiPage, toOutlineData } from '../parser/page-parser.js';
import {
  readParsedEntrySections,
  SectionReaderInputError,
} from '../parser/section-reader.js';
import { normalizeWikiTitle } from '../parser/text-utils.js';
import type { ParsedPage } from '../parser/types.js';
import {
  validateGetEntryOutlineInput,
  validateReadEntrySectionsInput,
  validateSearchLoreInput,
} from '../contracts/validators.js';
import { AliasRegistry, normalizeLookupKey } from '../search/aliases.js';
import { LoreSearchEngine } from '../search/search-engine.js';

export interface DoctorReport {
  timestamp: string;
  nodeVersion: string;
  configuredSources: RuntimeConfig['sources'];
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
  private readonly searchEngine: LoreSearchEngine;
  private readonly clock: Clock;
  private readonly env: NodeJS.ProcessEnv;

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

    this.searchEngine = new LoreSearchEngine({
      bwikiProvider: this.bwikiProvider,
      fandomProvider: this.fandomProvider,
      circuitBreaker: this.circuitBreaker,
      aliasRegistry: options.aliasRegistry ?? AliasRegistry.loadDefault(),
      configuredSources: this.config.sources,
      searchTtlSeconds: this.config.searchTtlSeconds,
      clock: this.clock,
      resolveParsedPage: async (source, title) => {
        const res = await this.getOrFetchParsedPage(source, title);
        return res.page;
      },
    });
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

  private async getOrFetchParsedPage(
    source: SourceSite,
    title: string,
  ): Promise<{ page: ParsedPage; cacheInfo: CacheInfo }> {
    const cleanTitle = normalizeWikiTitle(title);
    const primaryKey = this.buildPageCacheKey(source, cleanTitle);

    const cached = await this.cache.get<ParsedPage>('pages', primaryKey);
    if (cached) {
      return {
        page: cached.value,
        cacheInfo: {
          hit: true,
          fetched_at: cached.fetchedAt,
          ttl_seconds: cached.ttlSeconds,
          staleness_note: source === 'bwiki' ? BWIKI_STALENESS_NOTE : null,
        },
      };
    }

    const provider =
      source === 'bwiki' ? this.bwikiProvider : this.fandomProvider;
    const raw = await provider.fetchPage(cleanTitle);
    const parsed = parseWikiPage(raw);

    await this.cache.set(
      'pages',
      primaryKey,
      parsed,
      this.config.pageTtlSeconds,
    );

    // Also cache under canonical title if redirected/normalized
    const canonicalKey = this.buildPageCacheKey(source, parsed.canonical_title);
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
          message: err.message,
          ...(err.retryAfterSeconds !== undefined
            ? { retry_after_seconds: err.retryAfterSeconds }
            : {}),
        });
      } else if (err.code === 'SOURCE_TIMEOUT') {
        warnings.push({
          code: 'SOURCE_DEGRADED',
          source,
          message: err.message,
          ...(err.retryAfterSeconds !== undefined
            ? { retry_after_seconds: err.retryAfterSeconds }
            : {}),
        });
      }

      const errorObj: ErrorObject = {
        code: err.code,
        source: err.source,
        message: err.message,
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
    const validated = validateSearchLoreInput(input);
    if (!validated.ok) {
      return createEnvelope<SearchLoreData, 'search_lore'>({
        tool: 'search_lore',
        data: null,
        error: {
          code: 'INVALID_INPUT',
          source: null,
          message: validated.message,
          retryable: false,
        },
      });
    }

    const rawQuery = validated.value.query;
    const lang = validated.value.lang ?? 'both';
    const limit = validated.value.limit ?? 5;
    const includeTopOutline = validated.value.include_top_outline ?? true;

    const searchCacheKey = JSON.stringify({
      q: normalizeLookupKey(rawQuery),
      lang,
      limit,
      top: includeTopOutline,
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
      return cloned;
    }

    const result = await this.searchEngine.search({
      query: rawQuery,
      lang,
      limit,
      include_top_outline: includeTopOutline,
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
  }

  public async getEntryOutline(
    input: GetEntryOutlineInput,
  ): Promise<GetEntryOutlineOutput> {
    const validated = validateGetEntryOutlineInput(input);
    if (!validated.ok) {
      return createEnvelope<GetEntryOutlineData, 'get_entry_outline'>({
        tool: 'get_entry_outline',
        data: null,
        error: {
          code: 'INVALID_INPUT',
          source: null,
          message: validated.message,
          retryable: false,
        },
      });
    }

    const { title, source } = validated.value;

    if (!this.isSourceConfigured(source)) {
      return createEnvelope<GetEntryOutlineData, 'get_entry_outline'>({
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
      });
    }

    try {
      const { page, cacheInfo } = await this.getOrFetchParsedPage(source, title);
      const outline = toOutlineData(
        page,
        cacheInfo,
        input.include_cross_lang ?? true,
      );

      const warnings: WarningItem[] = [...page.warnings];
      if (source === 'bwiki') {
        warnings.push({
          code: 'CACHE_STALENESS_NOTICE',
          source: 'bwiki',
          message: BWIKI_STALENESS_NOTE,
        });
      }

      return createEnvelope<GetEntryOutlineData, 'get_entry_outline'>({
        tool: 'get_entry_outline',
        degraded: false,
        sources_queried: [source],
        warnings,
        error: null,
        data: outline,
      });
    } catch (err) {
      return this.mapProviderErrorToEnvelope<
        GetEntryOutlineData,
        'get_entry_outline'
      >('get_entry_outline', source, err);
    }
  }

  public async readEntrySections(
    input: ReadEntrySectionsInput,
  ): Promise<ReadEntrySectionsOutput> {
    const validated = validateReadEntrySectionsInput(input);
    if (!validated.ok) {
      return createEnvelope<ReadEntrySectionsData, 'read_entry_sections'>({
        tool: 'read_entry_sections',
        data: null,
        error: {
          code: 'INVALID_INPUT',
          source: null,
          message: validated.message,
          retryable: false,
        },
      });
    }

    const cleanInput = validated.value;
    const { title, source } = cleanInput;

    if (!this.isSourceConfigured(source)) {
      return createEnvelope<ReadEntrySectionsData, 'read_entry_sections'>({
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
      });
    }

    try {
      const { page, cacheInfo } = await this.getOrFetchParsedPage(source, title);
      const { data, warnings } = readParsedEntrySections(
        page,
        cleanInput,
        cacheInfo,
      );

      const mergedWarnings: WarningItem[] = [...warnings];
      if (source === 'bwiki') {
        mergedWarnings.push({
          code: 'CACHE_STALENESS_NOTICE',
          source: 'bwiki',
          message: BWIKI_STALENESS_NOTE,
        });
      }

      return createEnvelope<ReadEntrySectionsData, 'read_entry_sections'>({
        tool: 'read_entry_sections',
        degraded: false,
        sources_queried: [source],
        warnings: mergedWarnings,
        error: null,
        data,
      });
    } catch (err) {
      if (err instanceof SectionReaderInputError) {
        return createEnvelope<ReadEntrySectionsData, 'read_entry_sections'>({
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
        });
      }
      return this.mapProviderErrorToEnvelope<
        ReadEntrySectionsData,
        'read_entry_sections'
      >('read_entry_sections', source, err);
    }
  }

  public async runDoctor(): Promise<DoctorReport> {
    const [bwikiProbe, fandomProbe, cacheProbe] = await Promise.all([
      this.bwikiProvider.probeHealth(),
      this.fandomProvider.probeHealth(),
      this.cache.probeWritable(),
    ]);

    let recommendedSources: 'both' | 'zh' | 'en' = 'both';
    let recommendationReason =
      'Both BWIKI and Fandom are reachable; use IMAGINARY_CODEX_SOURCES=both for full bilingual lore research.';

    if (bwikiProbe.ok && !fandomProbe.ok) {
      recommendedSources = 'zh';
      recommendationReason =
        'BWIKI is reachable while Fandom timed out or was unreachable; set IMAGINARY_CODEX_SOURCES=zh to skip Fandom timeouts.';
    } else if (!bwikiProbe.ok && fandomProbe.ok) {
      recommendedSources = 'en';
      recommendationReason =
        'Fandom is reachable while BWIKI was unreachable; set IMAGINARY_CODEX_SOURCES=en until BWIKI connectivity recovers.';
    } else if (!bwikiProbe.ok && !fandomProbe.ok) {
      recommendedSources = 'both';
      recommendationReason =
        'Neither source responded; verify internet access or HTTPS_PROXY / HTTP_PROXY settings.';
    }

    return {
      timestamp: new Date(this.clock.now()).toISOString(),
      nodeVersion: process.version,
      configuredSources: this.config.sources,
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
    return this.cache.clear();
  }
}
