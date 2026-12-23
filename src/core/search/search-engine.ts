import type { ConfiguredSources } from '../../config/runtime-config.js';
import {
  createEnvelope,
  SOURCE_METADATA,
  type AliasMatchInfo,
  type CrossLangTitles,
  type FallbackAppliedInfo,
  type Provenance,
  type SearchLoreData,
  type SearchLoreInput,
  type SearchLoreOutput,
  type SearchResultItem,
  type SectionOutlineItem,
  type SkippedSource,
  type SourceSite,
  type TopEntryPreview,
  type WarningItem,
} from '../contracts/v1.js';
import { isAllowedBwikiPageUrl } from '../http/bwiki-whitelist.js';
import type { SessionCircuitBreaker } from '../http/circuit-breaker.js';
import { type Clock, systemClock } from '../http/clock.js';
import { parseWikiPage } from '../parser/page-parser.js';
import {
  normalizeMiddleDot,
  truncateSummary,
} from '../parser/text-utils.js';
import type { ParsedPage } from '../parser/types.js';
import {
  ProviderError,
  type LoreProvider,
  type ProviderSearchCandidate,
} from '../../providers/types.js';
import {
  AliasRegistry,
  normalizeLookupKey,
  normalizeSearchQuery,
} from './aliases.js';

const CJK_CHAR_PATTERN = /[\u3400-\u9FFF]/;

const MULTIWORD_STOPWORDS = new Set<string>([
  '原神',
  '剧情',
  '故事',
  '背景',
  '考据',
  '历史',
  '任务',
  '书籍',
  '词条',
  '是什么',
  '有关',
  '关联',
  'genshin',
  'impact',
  'lore',
  'story',
  'quest',
  'book',
  'history',
]);

export interface LoreSearchEngineOptions {
  bwikiProvider: LoreProvider;
  fandomProvider: LoreProvider;
  circuitBreaker: SessionCircuitBreaker;
  aliasRegistry?: AliasRegistry;
  configuredSources?: ConfiguredSources;
  searchTtlSeconds?: number;
  clock?: Clock;
  /**
   * Optional hook for Phase 2C disk TTL cache integration.
   * When provided, parsed pages fetched during Tier 2/3/5 are served via or stored into cache.
   */
  resolveParsedPage?: (
    source: SourceSite,
    title: string,
  ) => Promise<ParsedPage | null>;
}

function hasCjk(text: string): boolean {
  return CJK_CHAR_PATTERN.test(text);
}

/**
 * Extracts the core entity token from a multi-word query (used for BWIKI multiword_split fallback).
 */
export function extractCoreEntityToken(query: string): string | null {
  const tokens = query
    .split(/[\s　,，、/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !MULTIWORD_STOPWORDS.has(t.toLowerCase()));

  if (tokens.length === 0) {
    return null;
  }

  // Prefer the longest CJK token, otherwise the longest non-stopword token
  const cjkTokens = tokens.filter((t) => hasCjk(t));
  const pool = cjkTokens.length > 0 ? cjkTokens : tokens;
  const sorted = [...pool].sort((a, b) => b.length - a.length);
  const best = sorted[0];
  if (!best || normalizeLookupKey(best) === normalizeLookupKey(query)) {
    return null;
  }
  return best;
}

/**
 * Extracts up to 2 plausible CJK page-title candidates from a multi-word query
 * for zero-API-quota CDN/cache probing when BWIKI `/ys/api.php` is in cooldown.
 */
function extractCooldownCdnCandidates(query: string): string[] {
  const tokens = query
    .split(/[\s　,，、/|]+/)
    .map((t) => t.trim())
    .filter(
      (t) =>
        t.length >= 2 &&
        t.length <= 18 &&
        hasCjk(t) &&
        !MULTIWORD_STOPWORDS.has(t.toLowerCase()) &&
        !NATURAL_LANGUAGE_QUESTION_PATTERN.test(t) &&
        isAllowedBwikiPageUrl(t),
    );

  if (tokens.length === 0) {
    return [];
  }

  const sorted = [...tokens].sort((a, b) => b.length - a.length);
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const token of sorted) {
    const key = normalizeLookupKey(token);
    if (key === normalizeLookupKey(query) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(token);
    if (deduped.length >= 2) {
      break;
    }
  }
  return deduped;
}

const NATURAL_LANGUAGE_QUESTION_PATTERN =
  /[？?]|(?:是什么|为什么|有没有|怎么|哪些|什么样|实装剧情|什么时候)/;

/**
 * Builds a single prefix-trimmed fallback query for Chinese typo tolerance (e.g. `密合之约因` -> `密合之约`).
 * Restricted to plausible entity-name lengths (4–10 chars) to avoid wasting BWIKI API tokens on long fabricated sentences.
 */
export function buildChinesePrefixTrim(query: string): string | null {
  const trimmed = query.trim();
  if (
    !hasCjk(trimmed) ||
    trimmed.includes(' ') ||
    trimmed.length < 4 ||
    trimmed.length > 10 ||
    NATURAL_LANGUAGE_QUESTION_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed.slice(0, trimmed.length - 1);
}

function computePrimaryProvenance(page: ParsedPage): Provenance {
  if (page.sections.some((s) => s.provenance === 'ingame_text_transcribed')) {
    return 'ingame_text_transcribed';
  }
  if (page.sections.some((s) => s.provenance === 'wiki_editorial')) {
    return 'wiki_editorial';
  }
  if (page.sections.some((s) => s.provenance === 'wiki_notes_trivia')) {
    return 'wiki_notes_trivia';
  }
  return 'unclassified';
}

function toOutlineSections(page: ParsedPage): SectionOutlineItem[] {
  return page.sections.map((s) => ({
    section_id: s.section_id,
    anchor: s.anchor,
    heading: s.heading,
    level: s.level,
    parent_section_id: s.parent_section_id,
    estimated_tokens: s.estimated_tokens,
    preliminary_provenance: s.provenance,
    has_citations: s.has_citations,
    citation_count: s.citation_count,
    has_dialogue_branches: s.has_dialogue_branches,
  }));
}

export const MAX_TOP_PREVIEW_SECTIONS = 8;

const PREVIEW_LOW_PRIORITY_HEADING_PATTERN =
  /^(?:gallery|other languages|references|navigation|external links?|video guides?|soundtracks?|change history|see also|画廊|图集|多语言|其他语言|参考资料|参考文献|参考|导航|实装记录|更新记录|版本记录|相关词条)$/i;

function selectTopPreviewSections(
  page: ParsedPage,
  query?: string,
): {
  sections: SectionOutlineItem[];
  totalSections: number;
  truncated: boolean;
} {
  const allOutline = toOutlineSections(page);
  const totalSections = allOutline.length;
  if (totalSections <= MAX_TOP_PREVIEW_SECTIONS) {
    return {
      sections: allOutline,
      totalSections,
      truncated: false,
    };
  }

  const queryTerms = (query ?? '')
    .split(/[\s　,，、/|]+/)
    .map((t) => normalizeMiddleDot(t).toLowerCase())
    .filter((t) => t.length >= 2 && !MULTIWORD_STOPWORDS.has(t));

  const scored = allOutline.map((sec, idx) => {
    let score = 0;
    const normHeading = normalizeMiddleDot(sec.heading).toLowerCase();
    const normAnchor = normalizeMiddleDot(sec.anchor.replace(/_/g, ' ')).toLowerCase();

    if (sec.section_id === '__lead__') {
      score += 1000;
    }
    if (queryTerms.length > 0) {
      for (const term of queryTerms) {
        if (normHeading.includes(term) || normAnchor.includes(term)) {
          score += 500;
        }
      }
    }
    if (sec.preliminary_provenance === 'ingame_text_transcribed') {
      score += 120;
    }
    if (sec.level === 2) {
      score += 60;
    }
    if (PREVIEW_LOW_PRIORITY_HEADING_PATTERN.test(sec.heading.trim())) {
      score -= 100;
    }
    // Mild early-section preference as tie-breaker
    score -= idx * 0.5;
    return { sec, idx, score };
  });

  const chosen = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_TOP_PREVIEW_SECTIONS)
    .sort((a, b) => a.idx - b.idx)
    .map((item) => item.sec);

  return {
    sections: chosen,
    totalSections,
    truncated: chosen.length < totalSections,
  };
}

function toTopEntryPreview(page: ParsedPage, query?: string): TopEntryPreview {
  const preview = selectTopPreviewSections(page, query);
  return {
    entry_id: page.entry_id,
    source_site: page.source_site,
    title: page.canonical_title,
    url: page.url,
    summary: truncateSummary(page.lead_summary, 1200),
    total_estimated_tokens: page.total_estimated_tokens,
    sections: preview.sections,
    cross_lang_titles: page.cross_lang_titles,
    disambiguation_targets: page.disambiguation_targets,
    game_version: page.game_version,
    revision_id: page.revision_id,
    revision_timestamp: page.revision_timestamp,
    total_sections: preview.totalSections,
    sections_truncated: preview.truncated,
  };
}

function pageToSearchResult(params: {
  page: ParsedPage;
  confidence: 'high' | 'medium' | 'low';
  alignmentStatus: 'aligned' | 'single_source' | 'unaligned_candidate';
  crossLangTitles: CrossLangTitles | null;
}): SearchResultItem {
  const { page, confidence, alignmentStatus, crossLangTitles } = params;
  return {
    entry_id: page.entry_id,
    title: page.canonical_title,
    source_site: page.source_site,
    language: page.language,
    url: page.url,
    license: page.license,
    attribution: page.attribution,
    snippet: truncateSummary(page.lead_summary, 500),
    confidence,
    alignment_status: alignmentStatus,
    cross_lang_titles: crossLangTitles,
    is_disambiguation: page.is_disambiguation,
    disambiguation_targets: page.disambiguation_targets,
    preliminary_provenance: computePrimaryProvenance(page),
    game_version: page.game_version,
    revision_id: page.revision_id,
    revision_timestamp: page.revision_timestamp,
  };
}

function candidateToSearchResult(params: {
  candidate: ProviderSearchCandidate;
  confidence: 'high' | 'medium' | 'low';
  alignmentStatus: 'aligned' | 'single_source' | 'unaligned_candidate';
  crossLangTitles: CrossLangTitles | null;
}): SearchResultItem {
  const { candidate, confidence, alignmentStatus, crossLangTitles } = params;
  const meta = SOURCE_METADATA[candidate.source_site];
  return {
    entry_id: `${candidate.source_site}:${candidate.title}`,
    title: candidate.title,
    source_site: candidate.source_site,
    language: candidate.language,
    url: candidate.url,
    license: meta.license,
    attribution: meta.attribution,
    snippet: truncateSummary(candidate.snippet, 500),
    confidence,
    alignment_status: alignmentStatus,
    cross_lang_titles: crossLangTitles,
    is_disambiguation: false,
    disambiguation_targets: [],
    preliminary_provenance: 'unclassified',
    game_version: null,
    revision_id: candidate.revision_id,
    revision_timestamp: candidate.revision_timestamp,
  };
}

function scoreCandidateConfidence(
  title: string,
  effectiveQueries: string[],
  rankIndex: number,
): 'high' | 'medium' | 'low' {
  const normTitle = normalizeLookupKey(title);
  for (const q of effectiveQueries) {
    const normQ = normalizeLookupKey(q);
    if (!normQ) {
      continue;
    }
    if (normTitle === normQ) {
      return 'high';
    }
  }
  if (rankIndex === 0) {
    for (const q of effectiveQueries) {
      const normQ = normalizeLookupKey(q);
      if (normQ && (normTitle.includes(normQ) || normQ.includes(normTitle))) {
        return 'high';
      }
    }
    return 'medium';
  }
  return rankIndex <= 2 ? 'medium' : 'low';
}

/**
 * Orchestrates the 5-tier priority search & cross-language entity alignment pipeline (Contract §3.1):
 * 1. Query normalization + `aliases.yaml` canonical lookup.
 * 2. BWIKI direct `/ys/<Title>` CDN HTML probe (zero `/ys/api.php` quota).
 * 3. Fandom search + `{{Other Languages}}` ZH bridge -> direct BWIKI CDN HTML fetch (zero `/ys/api.php` quota).
 * 4. BWIKI `/ys/api.php` token-bucket fallback with multiword split & Chinese prefix trim.
 * 5. Cross-language merging, snippet de-noising, ranking, and optional `top_entry_preview`.
 */
export class LoreSearchEngine {
  private readonly bwikiProvider: LoreProvider;
  private readonly fandomProvider: LoreProvider;
  private readonly circuitBreaker: SessionCircuitBreaker;
  private readonly aliasRegistry: AliasRegistry;
  private readonly configuredSources: ConfiguredSources;
  private readonly searchTtlSeconds: number;
  private readonly clock: Clock;
  private readonly resolveParsedPage?: (
    source: SourceSite,
    title: string,
  ) => Promise<ParsedPage | null>;

  constructor(options: LoreSearchEngineOptions) {
    this.bwikiProvider = options.bwikiProvider;
    this.fandomProvider = options.fandomProvider;
    this.circuitBreaker = options.circuitBreaker;
    this.aliasRegistry = options.aliasRegistry ?? AliasRegistry.loadDefault();
    this.configuredSources = options.configuredSources ?? 'both';
    this.searchTtlSeconds = options.searchTtlSeconds ?? 28_800;
    this.clock = options.clock ?? systemClock;
    this.resolveParsedPage = options.resolveParsedPage;
  }

  private async fetchAndParse(
    source: SourceSite,
    title: string,
  ): Promise<ParsedPage | null> {
    if (this.resolveParsedPage) {
      return this.resolveParsedPage(source, title);
    }
    const provider =
      source === 'bwiki' ? this.bwikiProvider : this.fandomProvider;
    const raw = await provider.fetchPage(title);
    return parseWikiPage(raw);
  }

  public async search(input: SearchLoreInput): Promise<SearchLoreOutput> {
    const rawQuery = input.query ?? '';
    const normalizedQuery = normalizeSearchQuery(rawQuery);
    const requestedLang = input.lang ?? 'both';
    const limit = Math.min(15, Math.max(1, Math.floor(input.limit ?? 5)));
    const includeTopOutline = input.include_top_outline ?? true;

    if (!normalizedQuery || normalizedQuery.length > 200) {
      return createEnvelope<SearchLoreData, 'search_lore'>({
        tool: 'search_lore',
        data: null,
        error: {
          code: 'INVALID_INPUT',
          source: null,
          message: 'Query must be a non-empty string of at most 200 characters.',
          retryable: false,
        },
      });
    }

    const sourcesQueried: SourceSite[] = [];
    const sourcesSkipped: SkippedSource[] = [];
    const warnings: WarningItem[] = [];
    let degraded = false;

    const addQueried = (source: SourceSite) => {
      if (!sourcesQueried.includes(source)) {
        sourcesQueried.push(source);
      }
    };

    const addSkipped = (skipped: SkippedSource) => {
      if (!sourcesSkipped.some((s) => s.source === skipped.source)) {
        sourcesSkipped.push(skipped);
      }
    };

    const addWarning = (warning: WarningItem) => {
      if (
        !warnings.some(
          (w) => w.code === warning.code && w.source === warning.source,
        )
      ) {
        warnings.push(warning);
      }
    };

    // Determine effective enabled sources (intersection of IMAGINARY_CODEX_SOURCES & input.lang)
    const configAllowsBwiki =
      this.configuredSources === 'both' || this.configuredSources === 'zh';
    const configAllowsFandom =
      this.configuredSources === 'both' || this.configuredSources === 'en';
    const langWantsBwiki = requestedLang === 'both' || requestedLang === 'zh';
    const langWantsFandom = requestedLang === 'both' || requestedLang === 'en';

    const bwikiEnabled = configAllowsBwiki && langWantsBwiki;
    const fandomEnabled = configAllowsFandom && langWantsFandom;

    if (!configAllowsBwiki) {
      addSkipped({ source: 'bwiki', reason: 'configured_disabled' });
    } else if (!langWantsBwiki) {
      addSkipped({ source: 'bwiki', reason: 'language_filter' });
    }

    if (!configAllowsFandom) {
      addSkipped({ source: 'fandom', reason: 'configured_disabled' });
    } else if (!langWantsFandom) {
      addSkipped({ source: 'fandom', reason: 'language_filter' });
    }

    if (!bwikiEnabled && !fandomEnabled) {
      return createEnvelope<SearchLoreData, 'search_lore'>({
        tool: 'search_lore',
        degraded: false,
        sources_queried: sourcesQueried,
        sources_skipped: sourcesSkipped,
        warnings,
        error: {
          code: 'INVALID_INPUT',
          source: null,
          message: `Requested lang="${requestedLang}" has no enabled source under IMAGINARY_CODEX_SOURCES="${this.configuredSources}".`,
          retryable: false,
        },
        data: null,
      });
    }

    // --- Tier 1: Query Normalization & aliases.yaml Lookup ---
    const aliasMatched: AliasMatchInfo | null =
      this.aliasRegistry.lookup(normalizedQuery);
    let fallbackApplied: FallbackAppliedInfo = {
      type: 'none',
      effective_query: null,
    };

    const parsedPagesByKey = new Map<string, ParsedPage>();
    let bwikiDirectPage: ParsedPage | null = null;
    let bwikiCandidates: ProviderSearchCandidate[] = [];
    let fandomCandidates: ProviderSearchCandidate[] = [];
    let fandomTopParsed: ParsedPage | null = null;

    let bwikiPageFailed = false;
    let bwikiApiFailed = false;
    let bwikiApiSucceeded = false;
    let fandomFailed = false;

    const handleBwikiPageError = (err: unknown): void => {
      if (err instanceof ProviderError) {
        if (err.code === 'NOT_FOUND' || err.code === 'PATH_BLOCKED_BY_WHITELIST') {
          return;
        }
        bwikiPageFailed = true;
        degraded = true;
        addWarning({
          code:
            err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED'
              ? 'CIRCUIT_BREAKER_OPEN'
              : 'SOURCE_DEGRADED',
          source: 'bwiki',
          message: err.message,
          ...(err.retryAfterSeconds !== undefined
            ? { retry_after_seconds: err.retryAfterSeconds }
            : {}),
        });
      }
    };

    // --- Tier 2: BWIKI Direct `/ys/<Title>` CDN HTML Probe (ZERO API quota) ---
    if (bwikiEnabled) {
      const directCandidateZh =
        aliasMatched?.canonical_zh ??
        (hasCjk(normalizedQuery) &&
        !normalizedQuery.includes(' ') &&
        normalizedQuery.length <= 18 &&
        !NATURAL_LANGUAGE_QUESTION_PATTERN.test(normalizedQuery)
          ? normalizedQuery
          : null);

      if (directCandidateZh && isAllowedBwikiPageUrl(directCandidateZh)) {
        const pageSnap = this.circuitBreaker.getSnapshot('bwiki_page');
        if (pageSnap.state === 'OPEN') {
          bwikiPageFailed = true;
          degraded = true;
          addWarning({
            code: 'CIRCUIT_BREAKER_OPEN',
            source: 'bwiki',
            message: `BWIKI CDN page reads are in cooldown; retry after ${pageSnap.retryAfterSeconds}s.`,
            retry_after_seconds: pageSnap.retryAfterSeconds,
          });
        } else {
          addQueried('bwiki');
          try {
            const parsed = await this.fetchAndParse('bwiki', directCandidateZh);
            if (parsed) {
              bwikiDirectPage = parsed;
              parsedPagesByKey.set(parsed.entry_id, parsed);
            }
          } catch (err) {
            handleBwikiPageError(err);
          }
        }
      }
    }

    // --- Tier 3: Fandom Search & Cross-Language Bridge (ZERO BWIKI API quota) ---
    if (fandomEnabled) {
      const fandomSnap = this.circuitBreaker.getSnapshot('fandom');
      if (fandomSnap.state === 'OPEN') {
        fandomFailed = true;
        degraded = true;
        addSkipped({
          source: 'fandom',
          reason: 'circuit_open',
          retry_after_seconds: fandomSnap.retryAfterSeconds,
        });
        addWarning({
          code: 'CIRCUIT_BREAKER_OPEN',
          source: 'fandom',
          message: `Fandom is in session cooldown (${fandomSnap.retryAfterSeconds}s remaining). Set IMAGINARY_CODEX_SOURCES=zh to use BWIKI only.`,
          retry_after_seconds: fandomSnap.retryAfterSeconds,
        });
      } else {
        const fandomQuery = aliasMatched?.canonical_en ?? normalizedQuery;
        addQueried('fandom');
        try {
          fandomCandidates = await this.fandomProvider.search(
            fandomQuery,
            Math.max(limit, 5),
          );
        } catch (err) {
          fandomFailed = true;
          degraded = true;
          const retryAfter =
            err instanceof ProviderError ? err.retryAfterSeconds : undefined;
          addWarning({
            code:
              err instanceof ProviderError &&
              (err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED')
                ? 'CIRCUIT_BREAKER_OPEN'
                : 'SOURCE_DEGRADED',
            source: 'fandom',
            message:
              err instanceof Error
                ? `${err.message} Falling back to available sources (set IMAGINARY_CODEX_SOURCES=zh to skip Fandom).`
                : 'Fandom search failed; falling back to available sources.',
            ...(retryAfter !== undefined
              ? { retry_after_seconds: retryAfter }
              : {}),
          });
        }

        // Cross-language bridge: extract official Simplified Chinese title from top Fandom page
        // and directly read BWIKI CDN HTML (zero BWIKI API quota!)
        if (
          !fandomFailed &&
          fandomCandidates.length > 0 &&
          bwikiEnabled &&
          !bwikiDirectPage &&
          !bwikiPageFailed
        ) {
          const topFandom = fandomCandidates[0];
          if (topFandom) {
            try {
              const parsedFandom = await this.fetchAndParse(
                'fandom',
                topFandom.title,
              );
              if (parsedFandom) {
                fandomTopParsed = parsedFandom;
                parsedPagesByKey.set(parsedFandom.entry_id, parsedFandom);
                parsedPagesByKey.set(`fandom:${topFandom.title}`, parsedFandom);

                const bridgedZh = parsedFandom.cross_lang_titles?.zh ?? null;
                if (bridgedZh && isAllowedBwikiPageUrl(bridgedZh)) {
                  const pageSnap = this.circuitBreaker.getSnapshot('bwiki_page');
                  if (pageSnap.state !== 'OPEN') {
                    addQueried('bwiki');
                    try {
                      const bridgedPage = await this.fetchAndParse(
                        'bwiki',
                        bridgedZh,
                      );
                      if (bridgedPage) {
                        bwikiDirectPage = bridgedPage;
                        parsedPagesByKey.set(bridgedPage.entry_id, bridgedPage);
                        fallbackApplied = {
                          type: 'cross_lang_bridge',
                          effective_query: bridgedZh,
                        };
                      }
                    } catch (err) {
                      handleBwikiPageError(err);
                    }
                  }
                }
              }
            } catch {
              // Non-fatal: bridge enrichment failed; continue with search candidates
            }
          }
        }
      }
    }

    // --- Tier 4: BWIKI `/ys/api.php` Token-Bucket Fallback (ONLY when Tiers 2-3 missed) ---
    if (bwikiEnabled && !bwikiDirectPage) {
      const apiSnap = this.circuitBreaker.getSnapshot('bwiki_api');
      if (apiSnap.state === 'OPEN') {
        bwikiApiFailed = true;
        degraded = true;
        addWarning({
          code: 'BWIKI_API_COOLDOWN_ACTIVE',
          source: 'bwiki',
          message: `BWIKI API search is in cooldown (${apiSnap.retryAfterSeconds}s remaining). Direct CDN page reads and local cache remain available.`,
          retry_after_seconds: apiSnap.retryAfterSeconds,
        });

        // Cooldown CDN/cache direct-read fallback: if query had multiple tokens, probe
        // up to 2 plausible CJK tokens directly via cache/CDN HTML (zero `/ys/api.php` calls)
        if (
          !bwikiPageFailed &&
          this.circuitBreaker.getSnapshot('bwiki_page').state !== 'OPEN'
        ) {
          const cooldownCandidates = extractCooldownCdnCandidates(
            aliasMatched?.canonical_zh ?? normalizedQuery,
          );
          for (const candidateTitle of cooldownCandidates) {
            addQueried('bwiki');
            try {
              const parsed = await this.fetchAndParse('bwiki', candidateTitle);
              if (parsed) {
                bwikiDirectPage = parsed;
                parsedPagesByKey.set(parsed.entry_id, parsed);
                fallbackApplied = {
                  type: 'multiword_split',
                  effective_query: candidateTitle,
                };
                break;
              }
            } catch (err) {
              handleBwikiPageError(err);
              if (bwikiPageFailed) {
                break;
              }
            }
          }
        }
      } else {
        const bwikiQuery = aliasMatched?.canonical_zh ?? normalizedQuery;
        addQueried('bwiki');
        try {
          bwikiCandidates = await this.bwikiProvider.search(bwikiQuery, limit);
          bwikiApiSucceeded = true;

          // Multi-word split fallback (e.g. `蒙德 芬德尼尔 古国` -> `芬德尼尔`)
          if (bwikiCandidates.length === 0 && /\s/.test(bwikiQuery)) {
            const coreToken = extractCoreEntityToken(bwikiQuery);
            if (coreToken) {
              const splitResults = await this.bwikiProvider.search(
                coreToken,
                limit,
              );
              if (splitResults.length > 0) {
                bwikiCandidates = splitResults;
                fallbackApplied = {
                  type: 'multiword_split',
                  effective_query: coreToken,
                };
              }
            }
          }

          // Chinese trailing typo prefix-trim fallback (e.g. `密合之约因` -> `密合之约`)
          if (bwikiCandidates.length === 0) {
            const prefixQuery = buildChinesePrefixTrim(bwikiQuery);
            if (prefixQuery) {
              const trimmedResults = await this.bwikiProvider.search(
                prefixQuery,
                limit,
              );
              if (trimmedResults.length > 0) {
                bwikiCandidates = trimmedResults;
                fallbackApplied = {
                  type: 'prefix_trim',
                  effective_query: prefixQuery,
                };
              }
            }
          }
        } catch (err) {
          bwikiApiFailed = true;
          degraded = true;
          const retryAfter =
            err instanceof ProviderError ? err.retryAfterSeconds : undefined;
          addWarning({
            code:
              err instanceof ProviderError &&
              (err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED')
                ? 'BWIKI_API_COOLDOWN_ACTIVE'
                : 'SOURCE_DEGRADED',
            source: 'bwiki',
            message:
              err instanceof Error
                ? err.message
                : 'BWIKI API search temporarily unavailable.',
            ...(retryAfter !== undefined
              ? { retry_after_seconds: retryAfter }
              : {}),
          });
        }
      }
    }

    // Check if ALL enabled sources failed with zero results
    const bwikiCompletelyFailed =
      bwikiEnabled &&
      !bwikiDirectPage &&
      !bwikiApiSucceeded &&
      bwikiCandidates.length === 0 &&
      (bwikiApiFailed || bwikiPageFailed);
    const fandomCompletelyFailed =
      fandomEnabled && fandomFailed && fandomCandidates.length === 0;

    if (
      (!bwikiEnabled || bwikiCompletelyFailed) &&
      (!fandomEnabled || fandomCompletelyFailed)
    ) {
      // If only BWIKI API search is cooling down while CDN page reads remain available
      // (single-source zh mode), return RATE_LIMITED_COOLDOWN with actionable CDN guidance
      // rather than misleading ALL_SOURCES_UNAVAILABLE.
      const bwikiApiSnap = this.circuitBreaker.getSnapshot('bwiki_api');
      const bwikiPageSnap = this.circuitBreaker.getSnapshot('bwiki_page');
      if (
        bwikiEnabled &&
        !fandomEnabled &&
        bwikiApiFailed &&
        !bwikiPageFailed &&
        bwikiApiSnap.state === 'OPEN' &&
        bwikiPageSnap.state !== 'OPEN'
      ) {
        return createEnvelope<SearchLoreData, 'search_lore'>({
          tool: 'search_lore',
          degraded: true,
          sources_queried: sourcesQueried,
          sources_skipped: sourcesSkipped,
          warnings,
          error: {
            code: 'RATE_LIMITED_COOLDOWN',
            source: 'bwiki',
            message: `BWIKI API search is in cooldown (${bwikiApiSnap.retryAfterSeconds}s remaining) and no exact CDN page matched "${normalizedQuery}". Direct CDN reads (get_entry_outline / read_entry_sections) and exact-title search_lore remain available; or switch to lang="both" if Fandom is reachable.`,
            retryable: true,
            retry_after_seconds: bwikiApiSnap.retryAfterSeconds,
          },
          data: null,
        });
      }

      return createEnvelope<SearchLoreData, 'search_lore'>({
        tool: 'search_lore',
        degraded: true,
        sources_queried: sourcesQueried,
        sources_skipped: sourcesSkipped,
        warnings,
        error: {
          code: 'ALL_SOURCES_UNAVAILABLE',
          source: null,
          message:
            'All enabled wiki sources are currently unavailable or in cooldown. Run `imaginary-codex doctor` to inspect connectivity.',
          retryable: true,
        },
        data: null,
      });
    }

    // --- Tier 5: Cross-Language Merging, Ranking & `top_entry_preview` ---
    const effectiveZhQueries = [
      normalizedQuery,
      aliasMatched?.canonical_zh ?? '',
      fallbackApplied.effective_query ?? '',
    ].filter(Boolean);
    const effectiveEnQueries = [
      normalizedQuery,
      aliasMatched?.canonical_en ?? '',
    ].filter(Boolean);

    const bwikiItems: SearchResultItem[] = [];
    if (bwikiDirectPage) {
      bwikiItems.push(
        pageToSearchResult({
          page: bwikiDirectPage,
          confidence: 'high',
          alignmentStatus: 'single_source',
          crossLangTitles: null,
        }),
      );
    } else {
      for (let i = 0; i < bwikiCandidates.length; i++) {
        const candidate = bwikiCandidates[i];
        if (!candidate) {
          continue;
        }
        bwikiItems.push(
          candidateToSearchResult({
            candidate,
            confidence: scoreCandidateConfidence(
              candidate.title,
              effectiveZhQueries,
              i,
            ),
            alignmentStatus: 'single_source',
            crossLangTitles: null,
          }),
        );
      }
    }

    const fandomItems: SearchResultItem[] = [];
    for (let i = 0; i < fandomCandidates.length; i++) {
      const candidate = fandomCandidates[i];
      if (!candidate) {
        continue;
      }
      const parsedMatch = parsedPagesByKey.get(`fandom:${candidate.title}`);
      if (parsedMatch) {
        fandomItems.push(
          pageToSearchResult({
            page: parsedMatch,
            confidence: scoreCandidateConfidence(
              parsedMatch.canonical_title,
              effectiveEnQueries,
              i,
            ),
            alignmentStatus: 'single_source',
            crossLangTitles: parsedMatch.cross_lang_titles,
          }),
        );
      } else {
        fandomItems.push(
          candidateToSearchResult({
            candidate,
            confidence: scoreCandidateConfidence(
              candidate.title,
              effectiveEnQueries,
              i,
            ),
            alignmentStatus: 'single_source',
            crossLangTitles: null,
          }),
        );
      }
    }

    // Align ZH <-> EN top pair when both sources yielded hits
    let hasAlignedPair = false;
    if (bwikiItems.length > 0 && fandomItems.length > 0) {
      const topZh = bwikiItems[0];
      const topEn = fandomItems[0];
      if (topZh && topEn) {
        const aliasAligned =
          aliasMatched?.canonical_zh &&
          aliasMatched?.canonical_en &&
          normalizeLookupKey(topZh.title) ===
            normalizeLookupKey(aliasMatched.canonical_zh) &&
          normalizeLookupKey(topEn.title) ===
            normalizeLookupKey(aliasMatched.canonical_en);

        const normalizeZhLoose = (value: string): string =>
          normalizeMiddleDot(value).replace(/[·\s]/g, '');

        const bridgeAligned =
          fallbackApplied.type === 'cross_lang_bridge' &&
          bwikiDirectPage !== null &&
          fandomTopParsed !== null;

        const parsedCrossAligned =
          topEn.cross_lang_titles?.zh !== undefined &&
          topEn.cross_lang_titles?.zh !== null &&
          normalizeZhLoose(topZh.title) ===
            normalizeZhLoose(topEn.cross_lang_titles.zh);

        if (aliasAligned || bridgeAligned || parsedCrossAligned) {
          hasAlignedPair = true;
          const cross: CrossLangTitles = {
            zh: topZh.title,
            en: topEn.title,
            bwiki_url: topZh.url,
            fandom_url: topEn.url,
            confidence: 'high',
          };
          topZh.alignment_status = 'aligned';
          topZh.cross_lang_titles = cross;
          topEn.alignment_status = 'aligned';
          topEn.cross_lang_titles = cross;
        } else {
          // Both sources returned results without confident alignment -> mark unaligned_candidate
          for (const item of bwikiItems) {
            item.alignment_status = 'unaligned_candidate';
          }
          for (const item of fandomItems) {
            item.alignment_status = 'unaligned_candidate';
          }
          addWarning({
            code: 'LOW_CONFIDENCE_CROSS_LANG',
            message:
              'Returned candidates from both BWIKI and Fandom without a confirmed cross-language title match; verify correspondence before merging facts.',
          });
        }
      }
    }

    // Interleave results prioritizing query language (Chinese primary for CJK/both, English for ASCII)
    const preferZhFirst =
      requestedLang === 'zh' || hasCjk(normalizedQuery) || !fandomEnabled;
    const mergedResults: SearchResultItem[] = [];
    const primaryList = preferZhFirst ? bwikiItems : fandomItems;
    const secondaryList = preferZhFirst ? fandomItems : bwikiItems;

    const maxLen = Math.max(primaryList.length, secondaryList.length);
    for (let i = 0; i < maxLen && mergedResults.length < limit; i++) {
      const pItem = primaryList[i];
      if (pItem && mergedResults.length < limit) {
        mergedResults.push(pItem);
      }
      const sItem = secondaryList[i];
      if (sItem && mergedResults.length < limit) {
        mergedResults.push(sItem);
      }
    }

    // Propagate parser warnings from direct parsed pages (e.g. disambiguation detected)
    if (bwikiDirectPage) {
      for (const w of bwikiDirectPage.warnings) {
        addWarning(w);
      }
    }

    // Build optional `top_entry_preview` for high-confidence top match (saves 1 outline hop)
    let topEntryPreview: TopEntryPreview | null = null;
    const topResult = mergedResults[0];
    if (includeTopOutline && topResult && topResult.confidence === 'high') {
      let topParsed = parsedPagesByKey.get(topResult.entry_id) ?? null;

      // If top hit is a high-confidence BWIKI API result not yet fetched via CDN,
      // fetch CDN HTML now (zero `/ys/api.php` quota!)
      if (
        !topParsed &&
        topResult.source_site === 'bwiki' &&
        !bwikiPageFailed &&
        this.circuitBreaker.getSnapshot('bwiki_page').state !== 'OPEN'
      ) {
        try {
          topParsed = await this.fetchAndParse('bwiki', topResult.title);
          if (topParsed) {
            parsedPagesByKey.set(topParsed.entry_id, topParsed);
            topResult.is_disambiguation = topParsed.is_disambiguation;
            topResult.disambiguation_targets = topParsed.disambiguation_targets;
            topResult.game_version = topParsed.game_version;
            topResult.revision_id = topParsed.revision_id;
            topResult.revision_timestamp = topParsed.revision_timestamp;
            topResult.preliminary_provenance = computePrimaryProvenance(topParsed);
            for (const w of topParsed.warnings) {
              addWarning(w);
            }
          }
        } catch (err) {
          handleBwikiPageError(err);
        }
      }

      if (topParsed) {
        topEntryPreview = toTopEntryPreview(topParsed, normalizedQuery);
        if (hasAlignedPair && topResult.cross_lang_titles) {
          topEntryPreview.cross_lang_titles = topResult.cross_lang_titles;
        }
      }
    }

    const hasBwikiHit = mergedResults.some((r) => r.source_site === 'bwiki');
    const data: SearchLoreData = {
      normalized_query: normalizedQuery,
      alias_matched: aliasMatched,
      fallback_applied: fallbackApplied,
      results: mergedResults,
      top_entry_preview: topEntryPreview,
      cache_info: {
        hit: false,
        fetched_at: new Date(this.clock.now()).toISOString(),
        ttl_seconds: this.searchTtlSeconds,
        staleness_note: hasBwikiHit
          ? 'BWIKI CDN and local cache may lag up to ~48h behind latest wiki edits.'
          : null,
      },
    };

    return createEnvelope({
      tool: 'search_lore',
      degraded,
      sources_queried: sourcesQueried,
      sources_skipped: sourcesSkipped,
      warnings,
      error: null,
      data,
    });
  }
}
