import type { ConfiguredSources } from '../../config/runtime-config.js';
import {
  createEnvelope,
  SOURCE_METADATA,
  type BilingualAnchor,
  type CoOccurrenceSummary,
  type CrossLangTitles,
  type EntryType,
  type FindLoreRelationsData,
  type FindLoreRelationsInput,
  type FindLoreRelationsOutput,
  type RelationItem,
  type RelationSignal,
  type RelationStrategy,
  type SkippedSource,
  type SourceSite,
  type WarningItem,
} from '../contracts/v1.js';
import {
  isAllowedBwikiPageUrl,
  validateBwikiPageUrl,
} from '../http/bwiki-whitelist.js';
import type { SessionCircuitBreaker } from '../http/circuit-breaker.js';
import { type Clock, systemClock } from '../http/clock.js';
import {
  inferEntryTypeFromCategories,
  parseWikiPage,
} from '../parser/page-parser.js';
import {
  normalizeMiddleDot,
  normalizeWikiTitle,
} from '../parser/text-utils.js';
import type { ParsedPage } from '../parser/types.js';
import {
  buildFandomPageUrl,
  isFandomNoiseTitle,
} from '../../providers/fandom-provider.js';
import {
  ProviderError,
  type LoreProvider,
  type ProviderBacklinkCandidate,
  type ProviderSearchCandidate,
} from '../../providers/types.js';
import {
  AliasRegistry,
  normalizeLookupKey,
  normalizeSearchQuery,
} from './aliases.js';
import {
  analyzeQueryForCoreEntity,
  buildChinesePrefixTrim,
  filterRelevantPrefixTrimCandidates,
  inferCandidateEntryType,
} from './search-engine.js';

const CJK_CHAR_PATTERN = /[\u3400-\u9FFF]/;

const BWIKI_STALENESS_NOTE =
  'BWIKI CDN and local cache may lag up to ~48h behind the latest wiki edits.';

/**
 * U6 empirical thresholds:
 * - Low-degree BWIKI lore/book/overview pages (`3..30` backlinks, `!has_more`) show 94%-100% SNR
 *   and need only 1 `/ys/api.php` token.
 * - High-degree Navbox pages (`has_more` or `>30` backlinks) switch to `list=search` primary pool.
 */
export const BWIKI_LOW_DEGREE_MAX_BACKLINKS = 30;
export const BWIKI_LOW_DEGREE_MIN_BACKLINKS = 3;
export const MAX_BWIKI_API_CALLS_PER_RELATION = 2;

const BWIKI_BACKLINKS_FETCH_LIMIT = 100;
const FANDOM_BACKLINKS_FETCH_LIMIT = 100;

const PRIMARY_CARRIER_TYPES = new Set<EntryType>([
  'book',
  'weapon',
  'artifact',
  'item',
  'quest',
]);

/**
 * BWIKI index / navigation / gameplay directory pages that inflate relation noise.
 * IMPORTANT REDLINE: Legitimate officially-revealed unreleased-character summary pages MUST NEVER be filtered.
 */
const BWIKI_INDEX_NOISE_PATTERNS: Array<{
  pattern: RegExp;
  allowIfQueryMatches: RegExp;
}> = [
  {
    pattern: /^北陆图书馆$/,
    allowIfQueryMatches: /北陆图书馆/,
  },
  {
    pattern: /(?:一览|图鉴|目录|列表|索引|总览|汇总表)$/,
    allowIfQueryMatches: /一览|图鉴|目录|列表|索引|总览/,
  },
  {
    pattern: /^(?:天地万象|尘世巡游|成就|七圣召唤|尘歌壶|深境螺旋|幻想真境剧诗|祈愿|商城|活动|版本更新|角色图鉴|武器图鉴|圣遗物图鉴|书籍图鉴|道具图鉴)(?:\/|$)/,
    allowIfQueryMatches:
      /天地万象|成就|七圣召唤|尘歌壶|深境螺旋|幻想真境剧诗|祈愿|活动|版本更新/,
  },
  {
    pattern: /(?:攻略组|攻略|配队|培养材料|突破材料|天赋材料|语音汇总|表情包|壁纸)/,
    allowIfQueryMatches: /攻略|配队|培养|突破|天赋|语音|壁纸/,
  },
];

const FANDOM_INDEX_NOISE_PATTERNS: Array<{
  pattern: RegExp;
  allowIfQueryMatches: RegExp;
}> = [
  {
    pattern:
      /^(?:List of |Genius Invokation TCG|Serenitea Pot|Spiral Abyss|Imaginarium Theater|Achievements?|Wishes?|Character Archive|Weapon Archive|Books|Weapons|Artifacts|Quests|Characters|Items|Locations)$/i,
    allowIfQueryMatches:
      /list of|tcg|genius invokation|serenitea|spiral abyss|imaginarium|achievement|wish|archive/i,
  },
];

function hasCjk(text: string): boolean {
  return CJK_CHAR_PATTERN.test(text);
}

function normalizeLoose(text: string): string {
  return normalizeMiddleDot(text).replace(/[·\s'"’`_-]/g, '').toLowerCase();
}

function safeBuildBwikiUrl(title: string | null | undefined): string | null {
  if (!title) {
    return null;
  }
  try {
    return validateBwikiPageUrl(title).canonicalUrl;
  } catch {
    return null;
  }
}

/**
 * Checks whether a BWIKI backlink/search title is pure directory/navigation noise.
 * Enforces hard preservation of legal `未实装` public compilation pages.
 */
export function isBwikiRelationNoiseTitle(
  title: string,
  queryContext: string,
): boolean {
  const clean = normalizeWikiTitle(title);
  if (!clean) {
    return true;
  }
  // Hard redline preservation: never filter legal `未实装` compilation page
  if (clean === '未实装' || clean.startsWith('未实装/')) {
    return false;
  }
  for (const rule of BWIKI_INDEX_NOISE_PATTERNS) {
    if (rule.pattern.test(clean) && !rule.allowIfQueryMatches.test(queryContext)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a Fandom backlink/search title is subpage or directory/index noise.
 */
export function isFandomRelationNoiseTitle(
  title: string,
  queryContext: string,
): boolean {
  const clean = normalizeWikiTitle(title);
  if (!clean) {
    return true;
  }
  if (isFandomNoiseTitle(clean, queryContext)) {
    return true;
  }
  for (const rule of FANDOM_INDEX_NOISE_PATTERNS) {
    if (rule.pattern.test(clean) && !rule.allowIfQueryMatches.test(queryContext)) {
      return true;
    }
  }
  return false;
}

function formatFandomSearchTerm(term: string): string {
  const clean = normalizeSearchQuery(term).replace(/"/g, '');
  return /\s/.test(clean) ? `"${clean}"` : clean;
}

function textMentionsTerm(
  title: string,
  snippet: string,
  terms: string[],
): boolean {
  const haystack = normalizeLoose(`${title} ${snippet}`);
  if (!haystack) {
    return false;
  }
  for (const rawTerm of terms) {
    const normTerm = normalizeLoose(rawTerm);
    if (normTerm.length >= 2 && haystack.includes(normTerm)) {
      return true;
    }
  }
  return false;
}

function isSameTitle(a: string, b: string | null | undefined): boolean {
  if (!b) {
    return false;
  }
  return normalizeLookupKey(a) === normalizeLookupKey(b);
}

export interface LoreRelationEngineOptions {
  bwikiProvider: LoreProvider;
  fandomProvider: LoreProvider;
  circuitBreaker: SessionCircuitBreaker;
  aliasRegistry?: AliasRegistry;
  configuredSources?: ConfiguredSources;
  relationsTtlSeconds?: number;
  clock?: Clock;
  resolveParsedPage?: (
    source: SourceSite,
    title: string,
  ) => Promise<ParsedPage | null>;
}

interface InternalRelationCandidate {
  title: string;
  url: string;
  source_site: SourceSite;
  language: 'zh' | 'en';
  entry_type: EntryType;
  relation_signal: RelationSignal;
  confidence: 'high' | 'medium' | 'low';
  snippet: string;
  cross_lang_titles: CrossLangTitles | null;
  co_entity_matched: boolean;
  orderIndex: number;
}

const SIGNAL_RANK: Record<RelationSignal, number> = {
  backlink_and_mention: 4,
  co_occurrence: 3,
  backlink_only: 2,
  mention_only: 1,
};

const CONFIDENCE_RANK: Record<'high' | 'medium' | 'low', number> = {
  high: 3,
  medium: 2,
  low: 1,
};

/**
 * Dual-source lore relation & cross-entry co-occurrence engine (`IMP-04` + `U6`):
 * - Priority Fandom `#Other_Languages` bilingual anchoring when `lang="both"` & Fandom healthy;
 * - Fandom `backlinks ∩ search` intersection denoising (strips 80%+ Navbox noise);
 * - BWIKI adaptive 1-to-2 token quota strategy grounded in Phase 1B `U6` probes:
 *   * Zero-API CDN existence/redirect check before spending a `backlinks` token;
 *   * `3..30` backlinks (`!has_more`) -> 1-token `bwiki_low_degree_backlinks`;
 *   * `has_more` or `>30` -> `list=search` primary pool boosted by `backlinks`;
 *   * `<3` or non-existent page -> `list=search` fallback + safe `prefix_trim` typo tolerance;
 *   * Strictly capped at `<= 2` `/ys/api.php` calls per invocation (never bursts past G1 `burst=2`);
 *   * Hard-preserves legal `未实装` compilation page;
 * - Supports `entry_types` carrier filtering and `co_entity` cross-entry co-occurrence verification.
 */
export class LoreRelationEngine {
  private readonly bwikiProvider: LoreProvider;
  private readonly fandomProvider: LoreProvider;
  private readonly circuitBreaker: SessionCircuitBreaker;
  private readonly aliasRegistry: AliasRegistry;
  private readonly configuredSources: ConfiguredSources;
  private readonly relationsTtlSeconds: number;
  private readonly clock: Clock;
  private readonly resolveParsedPage?: (
    source: SourceSite,
    title: string,
  ) => Promise<ParsedPage | null>;

  constructor(options: LoreRelationEngineOptions) {
    this.bwikiProvider = options.bwikiProvider;
    this.fandomProvider = options.fandomProvider;
    this.circuitBreaker = options.circuitBreaker;
    this.aliasRegistry = options.aliasRegistry ?? AliasRegistry.loadDefault();
    this.configuredSources = options.configuredSources ?? 'both';
    this.relationsTtlSeconds = options.relationsTtlSeconds ?? 28_800; // 8h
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

  public async findRelations(
    input: FindLoreRelationsInput,
  ): Promise<FindLoreRelationsOutput> {
    const rawEntity = (input.entity ?? '').trim();
    const normalizedEntity = normalizeSearchQuery(rawEntity);
    const rawCoEntity = input.co_entity ? input.co_entity.trim() : '';
    const normalizedCoEntity = rawCoEntity
      ? normalizeSearchQuery(rawCoEntity)
      : null;
    const requestedLang = input.lang ?? 'both';
    const limit = Math.min(20, Math.max(1, Math.floor(input.limit ?? 10)));
    const requestedEntryTypes =
      Array.isArray(input.entry_types) && input.entry_types.length > 0
        ? new Set<EntryType>(input.entry_types)
        : null;

    if (!normalizedEntity || normalizedEntity.length > 200) {
      return createEnvelope<FindLoreRelationsData, 'find_lore_relations'>({
        tool: 'find_lore_relations',
        data: null,
        error: {
          code: 'INVALID_INPUT',
          source: null,
          message: 'entity must be a non-empty string of at most 200 characters.',
          retryable: false,
        },
      });
    }

    const sourcesQueried: SourceSite[] = [];
    const sourcesSkipped: SkippedSource[] = [];
    const warnings: WarningItem[] = [];
    const strategyUsed: RelationStrategy[] = [];
    let degraded = false;
    let noiseFilteredCount = 0;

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
    const addStrategy = (s: RelationStrategy) => {
      if (!strategyUsed.includes(s)) {
        strategyUsed.push(s);
      }
    };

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
      return createEnvelope<FindLoreRelationsData, 'find_lore_relations'>({
        tool: 'find_lore_relations',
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

    const queryContext = normalizedCoEntity
      ? `${normalizedEntity} ${normalizedCoEntity}`
      : normalizedEntity;

    // --- Step 1: Lightweight Alias Lookup & Bilingual Anchor Init ---
    const entityAlias = this.aliasRegistry.lookup(normalizedEntity);
    const coEntityAlias = normalizedCoEntity
      ? this.aliasRegistry.lookup(normalizedCoEntity)
      : null;

    let bilingualAnchor: BilingualAnchor | null = entityAlias
      ? {
          zh: entityAlias.canonical_zh ?? null,
          en: entityAlias.canonical_en ?? null,
          source: 'alias_registry',
          bwiki_url: safeBuildBwikiUrl(entityAlias.canonical_zh),
          fandom_url: entityAlias.canonical_en
            ? buildFandomPageUrl(entityAlias.canonical_en)
            : null,
          section_hint: entityAlias.section_hint ?? null,
        }
      : null;

    if (entityAlias) {
      addStrategy('alias_registry_anchor');
    }

    let fandomFailed = false;
    let fandomSucceeded = false;
    let fandomLastError: ProviderError | null = null;
    let bwikiFailed = false;
    let bwikiSucceeded = false;
    let bwikiLastError: ProviderError | null = null;

    const handleFandomError = (err: unknown): void => {
      if (err instanceof ProviderError) {
        if (err.code === 'NOT_FOUND') {
          return;
        }
        fandomFailed = true;
        fandomLastError = err;
        degraded = true;
        if (err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED') {
          addSkipped({
            source: 'fandom',
            reason: 'circuit_open',
            ...(err.retryAfterSeconds !== undefined
              ? { retry_after_seconds: err.retryAfterSeconds }
              : {}),
          });
          addWarning({
            code: 'CIRCUIT_BREAKER_OPEN',
            source: 'fandom',
            message: err.message,
            ...(err.retryAfterSeconds !== undefined
              ? { retry_after_seconds: err.retryAfterSeconds }
              : {}),
          });
        } else {
          addWarning({
            code: 'SOURCE_DEGRADED',
            source: 'fandom',
            message: err.message,
            ...(err.retryAfterSeconds !== undefined
              ? { retry_after_seconds: err.retryAfterSeconds }
              : {}),
          });
        }
      }
    };

    const handleBwikiApiError = (err: unknown): void => {
      if (err instanceof ProviderError) {
        if (err.code === 'NOT_FOUND' || err.code === 'PATH_BLOCKED_BY_WHITELIST') {
          return;
        }
        bwikiFailed = true;
        bwikiLastError = err;
        degraded = true;
        const bwikiMsg = err.message.toLowerCase().includes('do not back-translate')
          ? err.message
          : `${err.message} If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.`;
        if (err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED') {
          addSkipped({
            source: 'bwiki',
            reason: 'circuit_open',
            ...(err.retryAfterSeconds !== undefined
              ? { retry_after_seconds: err.retryAfterSeconds }
              : {}),
          });
          addWarning({
            code: 'BWIKI_API_COOLDOWN_ACTIVE',
            source: 'bwiki',
            message: bwikiMsg,
            ...(err.retryAfterSeconds !== undefined
              ? { retry_after_seconds: err.retryAfterSeconds }
              : {}),
          });
        } else {
          addWarning({
            code: 'SOURCE_DEGRADED',
            source: 'bwiki',
            message: bwikiMsg,
            ...(err.retryAfterSeconds !== undefined
              ? { retry_after_seconds: err.retryAfterSeconds }
              : {}),
          });
        }
      }
    };

    const fandomCandidatesMap = new Map<string, InternalRelationCandidate>();
    const bwikiCandidatesMap = new Map<string, InternalRelationCandidate>();
    const coOccurrenceCheckedSources: SourceSite[] = [];
    let orderCounter = 0;

    let coEntityEn: string | null =
      coEntityAlias?.canonical_en ??
      (normalizedCoEntity && !hasCjk(normalizedCoEntity)
        ? normalizedCoEntity
        : null);
    let coEntityZh: string | null =
      coEntityAlias?.canonical_zh ??
      (normalizedCoEntity && hasCjk(normalizedCoEntity)
        ? normalizedCoEntity
        : null);

    // --- Step 2: Fandom Bilingual Anchor, Backlinks ∩ Search Denoising & Co-Occurrence ---
    if (fandomEnabled) {
      const fandomSnap = this.circuitBreaker.getSnapshot('fandom');
      if (fandomSnap.state === 'OPEN') {
        fandomFailed = true;
        degraded = true;
        fandomLastError = new ProviderError({
          code: 'RATE_LIMITED_COOLDOWN',
          source: 'fandom',
          message:
            'Fandom is in session cooldown; do NOT retry source="fandom" or lang="en" in this turn—use BWIKI (zh) or already retrieved sources.',
          retryable: true,
          retryAfterSeconds: fandomSnap.retryAfterSeconds,
          circuitShortCircuit: true,
        });
        addSkipped({
          source: 'fandom',
          reason: 'circuit_open',
          retry_after_seconds: fandomSnap.retryAfterSeconds,
        });
        addWarning({
          code: 'CIRCUIT_BREAKER_OPEN',
          source: 'fandom',
          message:
            'Fandom is in session cooldown; do NOT retry source="fandom" or lang="en" in this turn—use BWIKI (zh) or already retrieved sources.',
          retry_after_seconds: fandomSnap.retryAfterSeconds,
        });
      } else {
        addQueried('fandom');
        const initialFandomQuery = entityAlias?.canonical_en ?? normalizedEntity;
        let initialFandomSearch: ProviderSearchCandidate[] = [];
        try {
          initialFandomSearch = await this.fandomProvider.search(
            initialFandomQuery,
            20,
          );
          fandomSucceeded = true;
        } catch (err) {
          handleFandomError(err);
        }

        // Priority Fandom `#Other_Languages` bilingual anchor resolution:
        // Prefer canonical root-level pages (no `/`) over subpages so web-event/subpage hits
        // never shadow the main entity article (e.g. `Event/Paimon` vs `Paimon`).
        let fandomCanonicalTitle: string | null =
          entityAlias?.canonical_en ?? null;

        if (!fandomFailed && initialFandomSearch.length > 0) {
          const cleanCandidates = initialFandomSearch.filter(
            (c) => !isFandomRelationNoiseTitle(c.title, queryContext),
          );
          const anchorCandidates: ProviderSearchCandidate[] = [];
          const pushAnchorCand = (c: ProviderSearchCandidate | undefined) => {
            if (
              c &&
              !anchorCandidates.some((x) => isSameTitle(x.title, c.title))
            ) {
              anchorCandidates.push(c);
            }
          };

          // 1. Exact title match first
          pushAnchorCand(
            cleanCandidates.find((c) => isSameTitle(c.title, initialFandomQuery)),
          );
          // 2. Root-level pages (no `/`), strictly preserving native Fandom search relevance order
          const rootCandidates = cleanCandidates.filter(
            (c) => !c.title.includes('/'),
          );
          for (const rc of rootCandidates.slice(0, 2)) {
            pushAnchorCand(rc);
          }
          // 3. Fallback to top clean candidate if all candidates were subpages
          pushAnchorCand(cleanCandidates[0]);

          const entityIsCjk = hasCjk(normalizedEntity);
          const entityHasSpaces = /\s/.test(normalizedEntity);

          const tryLockFandomAnchor = async (
            candidateTitle: string,
            isDirectRedirectLookup = false,
          ): Promise<boolean> => {
            try {
              const parsed = await this.fetchAndParse('fandom', candidateTitle);
              if (!parsed) {
                return false;
              }
              const zhs = parsed.cross_lang_titles?.zh ?? null;
              const enTitle = parsed.canonical_title;

              const zhsMatchesQuery =
                Boolean(zhs) &&
                (normalizeLoose(zhs!) === normalizeLoose(normalizedEntity) ||
                  normalizeLoose(zhs!).includes(
                    normalizeLoose(normalizedEntity),
                  ) ||
                  (!entityHasSpaces &&
                    normalizeLoose(normalizedEntity).includes(
                      normalizeLoose(zhs!),
                    )));

              const enMatchesQuery =
                !entityIsCjk &&
                (isDirectRedirectLookup ||
                  isSameTitle(enTitle, initialFandomQuery) ||
                  isSameTitle(candidateTitle, initialFandomQuery) ||
                  normalizeLoose(enTitle).includes(
                    normalizeLoose(initialFandomQuery),
                  ));

              if (zhs && (zhsMatchesQuery || enMatchesQuery)) {
                fandomCanonicalTitle = enTitle;
                const zhsAlias = this.aliasRegistry.lookup(zhs);
                bilingualAnchor = {
                  zh: zhs,
                  en: enTitle,
                  source: 'fandom_other_languages',
                  bwiki_url:
                    safeBuildBwikiUrl(zhsAlias?.canonical_zh ?? zhs) ??
                    safeBuildBwikiUrl(zhs),
                  fandom_url: parsed.url,
                  section_hint:
                    zhsAlias?.section_hint ??
                    entityAlias?.section_hint ??
                    null,
                };
                addStrategy('fandom_other_languages_anchor');
                return true;
              }
              if (!entityIsCjk && enMatchesQuery) {
                fandomCanonicalTitle = enTitle;
                return true;
              }
              return false;
            } catch (err) {
              // Anchor fetch failure should not abort if it's only a 404
              if (err instanceof ProviderError && err.code !== 'NOT_FOUND') {
                handleFandomError(err);
              }
              return false;
            }
          };

          let anchorLocked = false;
          for (const anchorCandidate of anchorCandidates.slice(0, 2)) {
            if (fandomFailed) {
              break;
            }
            if (await tryLockFandomAnchor(anchorCandidate.title, false)) {
              anchorLocked = true;
              break;
            }
          }

          // Redirect-safe fallback for English aliases not in `aliases.yaml` (e.g. `Morax` -> `Zhongli`,
          // `Barbatos` -> `Venti`): MediaWiki `action=parse&redirects=1` resolves the canonical target directly.
          if (
            !anchorLocked &&
            !fandomFailed &&
            !entityIsCjk &&
            !fandomCanonicalTitle
          ) {
            await tryLockFandomAnchor(initialFandomQuery, true);
          }
        }

        // If `fandomCanonicalTitle` is resolved and differs from initial query, fetch clean body search for canonical English title
        let fandomSearchPool = initialFandomSearch;
        if (
          !fandomFailed &&
          fandomCanonicalTitle &&
          !isSameTitle(fandomCanonicalTitle, initialFandomQuery)
        ) {
          try {
            const canonicalSearch = await this.fandomProvider.search(
              fandomCanonicalTitle,
              20,
            );
            if (canonicalSearch.length > 0) {
              fandomSearchPool = canonicalSearch;
            }
          } catch (err) {
            handleFandomError(err);
          }
        }

        // Fetch Fandom backlinks and perform `backlinks ∩ search` intersection denoising
        let fandomBacklinks: ProviderBacklinkCandidate[] = [];
        if (
          !fandomFailed &&
          fandomCanonicalTitle &&
          this.fandomProvider.getBacklinks
        ) {
          try {
            const blRes = await this.fandomProvider.getBacklinks(
              fandomCanonicalTitle,
              FANDOM_BACKLINKS_FETCH_LIMIT,
            );
            fandomBacklinks = blRes.items;
            fandomSucceeded = true;
          } catch (err) {
            handleFandomError(err);
          }
        }

        // Index clean Fandom search hits
        const cleanFandomSearchMap = new Map<string, ProviderSearchCandidate>();
        for (const cand of fandomSearchPool) {
          if (isFandomRelationNoiseTitle(cand.title, queryContext)) {
            noiseFilteredCount += 1;
            continue;
          }
          const key = normalizeLookupKey(cand.title);
          if (!cleanFandomSearchMap.has(key)) {
            cleanFandomSearchMap.set(key, cand);
          }
        }

        // Process Fandom backlinks intersection
        const cleanFandomBacklinks: ProviderBacklinkCandidate[] = [];
        for (const bl of fandomBacklinks) {
          if (
            isSameTitle(bl.title, fandomCanonicalTitle) ||
            isSameTitle(bl.title, normalizedEntity)
          ) {
            continue;
          }
          if (isFandomRelationNoiseTitle(bl.title, queryContext)) {
            noiseFilteredCount += 1;
            continue;
          }
          cleanFandomBacklinks.push(bl);
        }

        if (cleanFandomBacklinks.length > 0) {
          addStrategy('fandom_backlinks_intersection');

          const intersectedKeys = new Set<string>();
          for (const bl of cleanFandomBacklinks) {
            const key = normalizeLookupKey(bl.title);
            const searchHit = cleanFandomSearchMap.get(key);
            if (searchHit) {
              intersectedKeys.add(key);
              fandomCandidatesMap.set(key, {
                title: bl.title,
                url: bl.url,
                source_site: 'fandom',
                language: 'en',
                entry_type: inferCandidateEntryType(bl.title, searchHit.snippet),
                relation_signal: 'backlink_and_mention',
                confidence: 'high',
                snippet: searchHit.snippet,
                cross_lang_titles: null,
                co_entity_matched: false,
                orderIndex: orderCounter++,
              });
            }
          }

          // Strip non-intersecting Navbox backlinks when body search has hits
          const nonIntersecting = cleanFandomBacklinks.filter(
            (bl) => !intersectedKeys.has(normalizeLookupKey(bl.title)),
          );
          if (cleanFandomSearchMap.size > 0) {
            noiseFilteredCount += nonIntersecting.length;
          } else {
            // Fallback if body search returned nothing: keep clean backlinks as medium-confidence
            for (const bl of nonIntersecting.slice(0, limit)) {
              const key = normalizeLookupKey(bl.title);
              fandomCandidatesMap.set(key, {
                title: bl.title,
                url: bl.url,
                source_site: 'fandom',
                language: 'en',
                entry_type: inferCandidateEntryType(bl.title, ''),
                relation_signal: 'backlink_only',
                confidence: 'medium',
                snippet: '',
                cross_lang_titles: null,
                co_entity_matched: false,
                orderIndex: orderCounter++,
              });
            }
          }
        }

        // Add remaining clean Fandom search hits as `mention_only` (captures pages beyond bllimit or unlinked mentions)
        for (const [key, cand] of cleanFandomSearchMap.entries()) {
          if (fandomCandidatesMap.has(key)) {
            continue;
          }
          if (
            isSameTitle(cand.title, fandomCanonicalTitle) ||
            isSameTitle(cand.title, normalizedEntity)
          ) {
            continue;
          }
          fandomCandidatesMap.set(key, {
            title: cand.title,
            url: cand.url,
            source_site: 'fandom',
            language: 'en',
            entry_type: inferCandidateEntryType(cand.title, cand.snippet),
            relation_signal: 'mention_only',
            confidence: 'medium',
            snippet: cand.snippet,
            cross_lang_titles: null,
            co_entity_matched: false,
            orderIndex: orderCounter++,
          });
        }

        // Fandom `co_entity` cross-entry co-occurrence check
        if (!fandomFailed && normalizedCoEntity) {
          addStrategy('co_occurrence_cross_check');

          // Resolve co_entity English title if Chinese was given and no alias exists
          if (!coEntityEn) {
            try {
              const coSearch = await this.fandomProvider.search(
                normalizedCoEntity,
                5,
              );
              const cleanCo = coSearch.filter(
                (c) => !isFandomRelationNoiseTitle(c.title, queryContext),
              );
              const coTop =
                cleanCo.find((c) => !c.title.includes('/')) ?? cleanCo[0];
              if (coTop) {
                const coIsCjk = hasCjk(normalizedCoEntity);
                try {
                  const parsedCo = await this.fetchAndParse('fandom', coTop.title);
                  if (parsedCo) {
                    const coZhs = parsedCo.cross_lang_titles?.zh ?? null;
                    if (coIsCjk) {
                      if (
                        coZhs &&
                        (normalizeLoose(coZhs) ===
                          normalizeLoose(normalizedCoEntity) ||
                          normalizeLoose(coZhs).includes(
                            normalizeLoose(normalizedCoEntity),
                          ))
                      ) {
                        coEntityEn = parsedCo.canonical_title;
                        if (!coEntityZh) {
                          coEntityZh = coZhs;
                        }
                      }
                    } else {
                      coEntityEn = parsedCo.canonical_title;
                      if (coZhs && !coEntityZh) {
                        coEntityZh = coZhs;
                      }
                    }
                  }
                } catch (err) {
                  if (!coIsCjk) {
                    coEntityEn = coTop.title;
                  } else if (
                    err instanceof ProviderError &&
                    err.code !== 'NOT_FOUND'
                  ) {
                    handleFandomError(err);
                  }
                }
              }
            } catch (err) {
              handleFandomError(err);
            }
          } else if (!coEntityZh) {
            // Try resolving Chinese official name for English `co_entity` so BWIKI can match it too
            try {
              const parsedCo = await this.fetchAndParse('fandom', coEntityEn);
              if (parsedCo?.cross_lang_titles?.zh) {
                coEntityZh = parsedCo.cross_lang_titles.zh;
              }
            } catch {
              // Optional enrichment; ignore errors
            }
          }

          if (!fandomFailed) {
            const entityTermEn = fandomCanonicalTitle ?? initialFandomQuery;
            const coTermEn = coEntityEn ?? normalizedCoEntity;
            const combinedQuery = `${formatFandomSearchTerm(entityTermEn)} ${formatFandomSearchTerm(coTermEn)}`;
            const coCheckTerms = [coTermEn, normalizedCoEntity].filter(
              Boolean,
            ) as string[];

            try {
              const coHits = await this.fandomProvider.search(combinedQuery, 15);
              coOccurrenceCheckedSources.push('fandom');
              const selfTitlesEn = [
                entityTermEn,
                initialFandomQuery,
                normalizedEntity,
                coTermEn,
                normalizedCoEntity,
              ].filter((t): t is string => Boolean(t));
              for (const hit of coHits) {
                if (selfTitlesEn.some((self) => isSameTitle(hit.title, self))) {
                  continue;
                }
                if (isFandomRelationNoiseTitle(hit.title, queryContext)) {
                  noiseFilteredCount += 1;
                  continue;
                }
                const key = normalizeLookupKey(hit.title);
                const existing = fandomCandidatesMap.get(key);
                if (existing) {
                  existing.co_entity_matched = true;
                  existing.confidence = 'high';
                  if (existing.relation_signal === 'mention_only') {
                    existing.relation_signal = 'co_occurrence';
                  }
                  if (!existing.snippet && hit.snippet) {
                    existing.snippet = hit.snippet;
                  }
                } else {
                  fandomCandidatesMap.set(key, {
                    title: hit.title,
                    url: hit.url,
                    source_site: 'fandom',
                    language: 'en',
                    entry_type: inferCandidateEntryType(hit.title, hit.snippet),
                    relation_signal: 'co_occurrence',
                    confidence: 'high',
                    snippet: hit.snippet,
                    cross_lang_titles: null,
                    co_entity_matched: true,
                    orderIndex: orderCounter++,
                  });
                }
              }
            } catch (err) {
              handleFandomError(err);
            }

            // Also mark any existing Fandom candidates whose title/snippet explicitly mentions co_entity
            for (const cand of fandomCandidatesMap.values()) {
              if (
                !cand.co_entity_matched &&
                textMentionsTerm(cand.title, cand.snippet, coCheckTerms)
              ) {
                cand.co_entity_matched = true;
              }
            }
          }
        }
      }
    }

    // --- Step 3: BWIKI Adaptive Relation Discovery (Strictly <= 2 `/ys/api.php` calls!) ---
    if (bwikiEnabled) {
      const bwikiApiSnap = this.circuitBreaker.getSnapshot('bwiki_api');
      if (bwikiApiSnap.state === 'OPEN') {
        bwikiFailed = true;
        degraded = true;
        bwikiLastError = new ProviderError({
          code: 'RATE_LIMITED_COOLDOWN',
          source: 'bwiki',
          message:
            'BWIKI API is in cooldown; do NOT retry lang="zh" in this turn—use Fandom with English terms or synthesize from available results. If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.',
          retryable: true,
          retryAfterSeconds: bwikiApiSnap.retryAfterSeconds,
          circuitShortCircuit: true,
        });
        addSkipped({
          source: 'bwiki',
          reason: 'circuit_open',
          retry_after_seconds: bwikiApiSnap.retryAfterSeconds,
        });
        addWarning({
          code: 'BWIKI_API_COOLDOWN_ACTIVE',
          source: 'bwiki',
          message:
            'BWIKI API is in cooldown; skipping BWIKI relation API requests. Do NOT retry lang="zh" in this turn—use Fandom with English terms or synthesize from available results. If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.',
          retry_after_seconds: bwikiApiSnap.retryAfterSeconds,
        });
      } else {
        // Resolve authoritative Chinese query term (Fandom anchor > alias section_hint/canonical_zh > core entity > raw Chinese entity).
        // When an alias maps a specific lore topic into a broader container page via `section_hint`
        // (e.g. `沙尔·芬德尼尔` -> `蒙德·地理#沙尔·芬德尼尔`), query the specific topic rather than the generic parent page.
        const extractedCore = hasCjk(normalizedEntity)
          ? analyzeQueryForCoreEntity(normalizedEntity).coreEntity
          : null;
        const aliasTopicZh =
          entityAlias?.section_hint ?? entityAlias?.canonical_zh ?? null;
        const bwikiEntityQuery =
          (bilingualAnchor?.source === 'fandom_other_languages'
            ? bilingualAnchor.zh
            : null) ??
          aliasTopicZh ??
          bilingualAnchor?.zh ??
          extractedCore ??
          (hasCjk(normalizedEntity) ? normalizedEntity : null);

        if (bwikiEntityQuery) {
          addQueried('bwiki');

          // Hard BWIKI API call budget per tool invocation (Decision #1):
          // - When `co_entity` is active & Fandom already handled cross-check cleanly, cap BWIKI at 1 call;
          // - Otherwise cap BWIKI at 2 calls (never bursts past G1 `burst=2`).
          const fandomHandledCoOccurrence =
            Boolean(normalizedCoEntity) &&
            fandomEnabled &&
            !fandomFailed &&
            coOccurrenceCheckedSources.includes('fandom');
          const bwikiApiBudget = fandomHandledCoOccurrence
            ? 1
            : MAX_BWIKI_API_CALLS_PER_RELATION;
          let bwikiApiCallsUsed = 0;

          const callBwikiSearch = async (
            q: string,
            lim: number,
          ): Promise<ProviderSearchCandidate[] | null> => {
            if (bwikiApiCallsUsed >= bwikiApiBudget || bwikiFailed) {
              return null;
            }
            bwikiApiCallsUsed += 1;
            try {
              const res = await this.bwikiProvider.search(q, lim);
              bwikiSucceeded = true;
              return res;
            } catch (err) {
              handleBwikiApiError(err);
              return null;
            }
          };

          const callBwikiBacklinks = async (
            title: string,
            lim: number,
          ): Promise<{
            items: ProviderBacklinkCandidate[];
            has_more: boolean;
          } | null> => {
            if (
              bwikiApiCallsUsed >= bwikiApiBudget ||
              bwikiFailed ||
              !this.bwikiProvider.getBacklinks
            ) {
              return null;
            }
            bwikiApiCallsUsed += 1;
            try {
              const res = await this.bwikiProvider.getBacklinks(title, lim);
              bwikiSucceeded = true;
              return res;
            } catch (err) {
              handleBwikiApiError(err);
              return null;
            }
          };

          // Helper to filter & record BWIKI search hits
          const addBwikiSearchCandidates = (
            hits: ProviderSearchCandidate[],
            backlinkSet: Set<string>,
            signalWhenNotInBacklinks: RelationSignal,
            excludeSelf: boolean,
            canonicalSelfTitle: string,
          ) => {
            for (const hit of hits) {
              if (
                excludeSelf &&
                (isSameTitle(hit.title, canonicalSelfTitle) ||
                  isSameTitle(hit.title, bwikiEntityQuery))
              ) {
                continue;
              }
              if (isBwikiRelationNoiseTitle(hit.title, queryContext)) {
                noiseFilteredCount += 1;
                continue;
              }
              const key = normalizeLookupKey(hit.title);
              if (bwikiCandidatesMap.has(key)) {
                continue;
              }
              const inBacklinks = backlinkSet.has(key);
              bwikiCandidatesMap.set(key, {
                title: hit.title,
                url: hit.url,
                source_site: 'bwiki',
                language: 'zh',
                entry_type: inferCandidateEntryType(hit.title, hit.snippet),
                relation_signal: inBacklinks
                  ? 'backlink_and_mention'
                  : signalWhenNotInBacklinks,
                confidence: inBacklinks ? 'high' : 'medium',
                snippet: hit.snippet,
                cross_lang_titles: null,
                co_entity_matched: false,
                orderIndex: orderCounter++,
              });
            }
          };

          if (normalizedCoEntity) {
            // --- BWIKI Co-Occurrence Mode (<= 1 call when Fandom healthy, <= 2 calls when zh-only) ---
            addStrategy('co_occurrence_cross_check');

            const effectiveCoQueryZh =
              coEntityZh ??
              (hasCjk(normalizedCoEntity) ? normalizedCoEntity : null);

            if (effectiveCoQueryZh) {
              // Run a combined MediaWiki full-text AND search (`entity co_entity`) in 1 single API call
              // so high-frequency entities (e.g. `派蒙`, `钟离`) aren't truncated out of a single-entity Top-20 pool.
              const combinedBwikiQuery = `${bwikiEntityQuery} ${effectiveCoQueryZh}`;
              let combinedHits = await callBwikiSearch(combinedBwikiQuery, 20);

              // Only claim `'bwiki'` checked co-occurrence when a real combined co_entity query succeeded
              if (combinedHits !== null && !bwikiFailed) {
                coOccurrenceCheckedSources.push('bwiki');
              }

              // Safe Chinese typo fallback on the entity term if combined search returned 0 hits and budget allows
              if (
                !bwikiFailed &&
                combinedHits !== null &&
                combinedHits.length === 0 &&
                bwikiApiCallsUsed < bwikiApiBudget
              ) {
                const trimmed = buildChinesePrefixTrim(bwikiEntityQuery);
                if (trimmed) {
                  const retryHits = await callBwikiSearch(
                    `${trimmed} ${effectiveCoQueryZh}`,
                    20,
                  );
                  const relevantRetry = retryHits
                    ? filterRelevantPrefixTrimCandidates(retryHits, trimmed)
                    : null;
                  if (relevantRetry && relevantRetry.length > 0) {
                    combinedHits = relevantRetry;
                    addStrategy('bwiki_search_fallback_no_exact_page');
                  }
                }
              }

              const selfTitlesZh = [
                bwikiEntityQuery,
                normalizedEntity,
                effectiveCoQueryZh,
                normalizedCoEntity,
              ].filter((t): t is string => Boolean(t));

              if (combinedHits) {
                for (const hit of combinedHits) {
                  if (selfTitlesZh.some((self) => isSameTitle(hit.title, self))) {
                    continue;
                  }
                  if (isBwikiRelationNoiseTitle(hit.title, queryContext)) {
                    noiseFilteredCount += 1;
                    continue;
                  }
                  const key = normalizeLookupKey(hit.title);
                  if (bwikiCandidatesMap.has(key)) {
                    continue;
                  }
                  bwikiCandidatesMap.set(key, {
                    title: hit.title,
                    url: hit.url,
                    source_site: 'bwiki',
                    language: 'zh',
                    entry_type: inferCandidateEntryType(hit.title, hit.snippet),
                    relation_signal: 'co_occurrence',
                    confidence: 'high',
                    snippet: hit.snippet,
                    cross_lang_titles: null,
                    co_entity_matched: true,
                    orderIndex: orderCounter++,
                  });
                }
              }
            } else {
              // No Chinese equivalent could be resolved for an English-only `co_entity`:
              // run single-entity search for context, but do NOT claim `bwiki` checked `co_entity`.
              const entityHits = await callBwikiSearch(bwikiEntityQuery, 20);
              if (entityHits) {
                addBwikiSearchCandidates(
                  entityHits,
                  new Set<string>(),
                  'mention_only',
                  true,
                  bwikiEntityQuery,
                );
              }
            }
          } else {
            // --- BWIKI Single-Entity Adaptive Quota Mode (U6 Empirical Strategy) ---
            // Zero-API-cost CDN existence & redirect check before spending a `backlinks` token:
            // skips wasted `list=backlinks` on non-standalone concepts or typos (saves 1 token for prefix_trim!).
            let canonicalBwikiTitle = bwikiEntityQuery;
            let knownStandalonePage: boolean | 'unknown' = 'unknown';

            if (isAllowedBwikiPageUrl(bwikiEntityQuery)) {
              const pageSnap = this.circuitBreaker.getSnapshot('bwiki_page');
              if (pageSnap.state !== 'OPEN') {
                try {
                  const parsedBwiki = await this.fetchAndParse(
                    'bwiki',
                    bwikiEntityQuery,
                  );
                  if (parsedBwiki) {
                    canonicalBwikiTitle = parsedBwiki.canonical_title;
                    knownStandalonePage = true;
                  }
                } catch (err) {
                  if (err instanceof ProviderError && err.code === 'NOT_FOUND') {
                    knownStandalonePage = false;
                  } else {
                    knownStandalonePage = 'unknown';
                    // Never silently swallow CDN rate-limit/timeout errors (prevents caching degraded results for 8h)
                    if (
                      err instanceof ProviderError &&
                      (err.code === 'SOURCE_TIMEOUT' ||
                        err.code === 'RATE_LIMITED_COOLDOWN' ||
                        err.code === 'WAF_BLOCKED')
                    ) {
                      degraded = true;
                      const bwikiCdnMsg = err.message
                        .toLowerCase()
                        .includes('do not back-translate')
                        ? err.message
                        : `${err.message} If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.`;
                      addWarning({
                        code:
                          err.code === 'RATE_LIMITED_COOLDOWN' ||
                          err.code === 'WAF_BLOCKED'
                            ? 'CIRCUIT_BREAKER_OPEN'
                            : 'SOURCE_DEGRADED',
                        source: 'bwiki',
                        message: bwikiCdnMsg,
                        ...(err.retryAfterSeconds !== undefined
                          ? { retry_after_seconds: err.retryAfterSeconds }
                          : {}),
                      });
                    }
                  }
                }
              }
            } else {
              knownStandalonePage = false;
            }

            if (knownStandalonePage === false) {
              // Confirmed non-standalone page (e.g. `密合之约印` or typo `密合之约因`):
              // clear dead `bilingual_anchor.bwiki_url` if it points to this confirmed 404 title
              // (without clearing a valid parent page URL when `section_hint` points elsewhere).
              if (
                bilingualAnchor?.bwiki_url &&
                bilingualAnchor.bwiki_url === safeBuildBwikiUrl(bwikiEntityQuery)
              ) {
                bilingualAnchor = {
                  ...bilingualAnchor,
                  bwiki_url: null,
                };
              }
              // skip wasted `list=backlinks` and go directly to `list=search` + safe `prefix_trim`.
              addStrategy('bwiki_search_fallback_no_exact_page');
              let searchHits = await callBwikiSearch(bwikiEntityQuery, 20);
              if (
                !bwikiFailed &&
                searchHits !== null &&
                searchHits.length === 0 &&
                bwikiApiCallsUsed < bwikiApiBudget
              ) {
                const trimmed = buildChinesePrefixTrim(bwikiEntityQuery);
                if (trimmed) {
                  const retryHits = await callBwikiSearch(trimmed, 20);
                  const relevantRetry = retryHits
                    ? filterRelevantPrefixTrimCandidates(retryHits, trimmed)
                    : null;
                  if (relevantRetry && relevantRetry.length > 0) {
                    searchHits = relevantRetry;
                  }
                }
              }
              if (searchHits) {
                addBwikiSearchCandidates(
                  searchHits,
                  new Set<string>(),
                  'mention_only',
                  true,
                  canonicalBwikiTitle,
                );
              }
            } else {
              // Standalone page (or CDN unknown): Call #1 = `list=backlinks`
              const blRes = await callBwikiBacklinks(
                canonicalBwikiTitle,
                BWIKI_BACKLINKS_FETCH_LIMIT,
              );

              if (blRes) {
                const rawBacklinkCount = blRes.items.length;
                const cleanBacklinks: ProviderBacklinkCandidate[] = [];
                for (const bl of blRes.items) {
                  if (
                    isSameTitle(bl.title, canonicalBwikiTitle) ||
                    isSameTitle(bl.title, bwikiEntityQuery)
                  ) {
                    continue;
                  }
                  if (isBwikiRelationNoiseTitle(bl.title, queryContext)) {
                    noiseFilteredCount += 1;
                    continue;
                  }
                  cleanBacklinks.push(bl);
                }

                const isLowDegreeClean =
                  !blRes.has_more &&
                  rawBacklinkCount >= BWIKI_LOW_DEGREE_MIN_BACKLINKS &&
                  rawBacklinkCount <= BWIKI_LOW_DEGREE_MAX_BACKLINKS;

                if (isLowDegreeClean) {
                  // U6 1-Token Victory: pure lore/book/overview pages (`<=30` backlinks, `!has_more`)
                  addStrategy('bwiki_low_degree_backlinks');
                  for (const bl of cleanBacklinks) {
                    const key = normalizeLookupKey(bl.title);
                    bwikiCandidatesMap.set(key, {
                      title: bl.title,
                      url: bl.url,
                      source_site: 'bwiki',
                      language: 'zh',
                      entry_type: inferCandidateEntryType(bl.title, ''),
                      relation_signal: 'backlink_only',
                      confidence: 'high',
                      snippet: '',
                      cross_lang_titles: null,
                      co_entity_matched: false,
                      orderIndex: orderCounter++,
                    });
                  }
                } else {
                  // High-degree Navbox page (`has_more` or `>30`) OR low-count `<3` non-exact page:
                  // Call #2 = `list=search` as primary relevance pool, boosted by `backlinks`.
                  const isHighDegree =
                    blRes.has_more ||
                    rawBacklinkCount > BWIKI_LOW_DEGREE_MAX_BACKLINKS;
                  addStrategy(
                    isHighDegree
                      ? 'bwiki_search_primary_high_degree'
                      : 'bwiki_search_fallback_no_exact_page',
                  );

                  const backlinkKeySet = new Set(
                    cleanBacklinks.map((b) => normalizeLookupKey(b.title)),
                  );

                  let searchHits = await callBwikiSearch(canonicalBwikiTitle, 20);
                  // If `<3` backlinks and search returned 0 hits and we somehow still had budget, try prefix_trim
                  if (
                    !isHighDegree &&
                    !bwikiFailed &&
                    searchHits !== null &&
                    searchHits.length === 0 &&
                    bwikiApiCallsUsed < bwikiApiBudget
                  ) {
                    const trimmed = buildChinesePrefixTrim(canonicalBwikiTitle);
                    if (trimmed) {
                      const retryHits = await callBwikiSearch(trimmed, 20);
                      if (retryHits && retryHits.length > 0) {
                        searchHits = retryHits;
                      }
                    }
                  }

                  if (searchHits && searchHits.length > 0) {
                    addBwikiSearchCandidates(
                      searchHits,
                      backlinkKeySet,
                      'mention_only',
                      true,
                      canonicalBwikiTitle,
                    );
                    // Count non-intersecting high-degree Navbox backlinks as filtered noise
                    if (isHighDegree) {
                      const keptKeys = new Set(bwikiCandidatesMap.keys());
                      for (const bl of cleanBacklinks) {
                        if (!keptKeys.has(normalizeLookupKey(bl.title))) {
                          noiseFilteredCount += 1;
                        }
                      }
                    }
                  } else if (cleanBacklinks.length > 0) {
                    // Fallback if search returned empty/skipped: keep clean backlinks
                    for (const bl of cleanBacklinks.slice(0, limit)) {
                      const key = normalizeLookupKey(bl.title);
                      bwikiCandidatesMap.set(key, {
                        title: bl.title,
                        url: bl.url,
                        source_site: 'bwiki',
                        language: 'zh',
                        entry_type: inferCandidateEntryType(bl.title, ''),
                        relation_signal: 'backlink_only',
                        confidence: isHighDegree ? 'low' : 'medium',
                        snippet: '',
                        cross_lang_titles: null,
                        co_entity_matched: false,
                        orderIndex: orderCounter++,
                      });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    // --- Step 4: Total-Failure Check ---
    const anySourceSucceeded = fandomSucceeded || bwikiSucceeded;
    const allEnabledFailed =
      (!fandomEnabled || fandomFailed) && (!bwikiEnabled || bwikiFailed);

    if (!anySourceSucceeded && allEnabledFailed) {
      const singleError =
        (bwikiEnabled && !fandomEnabled ? bwikiLastError : null) ??
        (fandomEnabled && !bwikiEnabled ? fandomLastError : null);

      const altHint =
        bwikiEnabled &&
        !fandomEnabled &&
        configAllowsFandom &&
        this.circuitBreaker.getSnapshot('fandom').state !== 'OPEN'
          ? ' Fandom is healthy—switch immediately to lang="both" or lang="en" instead of retrying BWIKI.'
          : fandomEnabled &&
              !bwikiEnabled &&
              configAllowsBwiki &&
              this.circuitBreaker.getSnapshot('bwiki_api').state !== 'OPEN'
            ? ' BWIKI is healthy—switch immediately to lang="both" or lang="zh" instead of retrying Fandom.'
            : '';

      const safeSingleErrorCode =
        singleError?.code === 'PARSE_ERROR'
          ? 'SOURCE_TIMEOUT'
          : singleError?.code;

      return createEnvelope<FindLoreRelationsData, 'find_lore_relations'>({
        tool: 'find_lore_relations',
        degraded: true,
        sources_queried: sourcesQueried,
        sources_skipped: sourcesSkipped,
        warnings,
        error:
          singleError && safeSingleErrorCode
            ? {
                code: safeSingleErrorCode,
                source: singleError.source,
                message: `${singleError.message}${altHint}`,
                retryable:
                  safeSingleErrorCode === 'SOURCE_TIMEOUT'
                    ? true
                    : singleError.retryable,
                ...(singleError.retryAfterSeconds !== undefined
                  ? { retry_after_seconds: singleError.retryAfterSeconds }
                  : {}),
              }
            : {
                code: 'ALL_SOURCES_UNAVAILABLE',
                source: null,
                message:
                  'All enabled lore sources are currently unavailable or in cooldown.',
                retryable: true,
              },
        data: null,
      });
    }

    // --- Step 4b: Deterministic Batch Category Enrichment for Fandom Candidates ---
    // Prioritizes co-occurring & top-signal candidates into a single <=20-title
    // `prop=categories` batch call (staying below MediaWiki's 500-row cap) to replace
    // brittle snippet heuristics with real wiki categories and propagate any circuit trip.
    if (
      fandomCandidatesMap.size > 0 &&
      !fandomFailed &&
      this.fandomProvider.getPageCategories
    ) {
      const prioritizedFandomTitles = Array.from(fandomCandidatesMap.values())
        .sort((a, b) => {
          if (a.co_entity_matched !== b.co_entity_matched) {
            return a.co_entity_matched ? -1 : 1;
          }
          const sigDiff =
            SIGNAL_RANK[b.relation_signal] - SIGNAL_RANK[a.relation_signal];
          if (sigDiff !== 0) {
            return sigDiff;
          }
          const confDiff =
            CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence];
          if (confDiff !== 0) {
            return confDiff;
          }
          return a.orderIndex - b.orderIndex;
        })
        .slice(0, 20)
        .map((c) => c.title);

      const fandomWasOpenBefore =
        this.circuitBreaker.getSnapshot('fandom').state === 'OPEN';
      const catsMap = await this.fandomProvider.getPageCategories(
        prioritizedFandomTitles,
      );
      const fandomSnapAfter = this.circuitBreaker.getSnapshot('fandom');
      if (!fandomWasOpenBefore && fandomSnapAfter.state === 'OPEN') {
        fandomFailed = true;
        degraded = true;
        addWarning({
          code: 'CIRCUIT_BREAKER_OPEN',
          source: 'fandom',
          message:
            'Fandom category lookup entered cooldown; returning available relation candidates with heuristic entry types.',
          retry_after_seconds: fandomSnapAfter.retryAfterSeconds,
        });
      }
      if (catsMap.size > 0) {
        for (const cand of fandomCandidatesMap.values()) {
          const cats = catsMap.get(cand.title.toLowerCase());
          if (cats && cats.length > 0) {
            cand.entry_type = inferEntryTypeFromCategories(
              cand.title,
              cats,
              'fandom',
            );
          }
        }
      }
    }

    // --- Step 5: Filter by `entry_types`, Rank, Balance Sources, & Build Co-Occurrence Summary ---
    const excludedByType: Array<{
      title: string;
      entry_type: EntryType;
      co_entity_matched: boolean;
    }> = [];
    const filterAndSort = (
      pool: Iterable<InternalRelationCandidate>,
    ): InternalRelationCandidate[] => {
      const arr: InternalRelationCandidate[] = [];
      for (const item of pool) {
        if (requestedEntryTypes && !requestedEntryTypes.has(item.entry_type)) {
          excludedByType.push({
            title: item.title,
            entry_type: item.entry_type,
            co_entity_matched: item.co_entity_matched,
          });
          continue;
        }
        arr.push(item);
      }
      arr.sort((a, b) => {
        if (a.co_entity_matched !== b.co_entity_matched) {
          return a.co_entity_matched ? -1 : 1;
        }
        const sigDiff =
          SIGNAL_RANK[b.relation_signal] - SIGNAL_RANK[a.relation_signal];
        if (sigDiff !== 0) {
          return sigDiff;
        }
        const confDiff =
          CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence];
        if (confDiff !== 0) {
          return confDiff;
        }
        const aPrimary = PRIMARY_CARRIER_TYPES.has(a.entry_type) ? 1 : 0;
        const bPrimary = PRIMARY_CARRIER_TYPES.has(b.entry_type) ? 1 : 0;
        if (aPrimary !== bPrimary) {
          return bPrimary - aPrimary;
        }
        return a.orderIndex - b.orderIndex;
      });
      return arr;
    };

    const sortedBwiki = filterAndSort(bwikiCandidatesMap.values());
    const sortedFandom = filterAndSort(fandomCandidatesMap.values());

    // Merge with priority to co_entity matches & high-signal hits while preserving dual-source balance
    const mergedPool = filterAndSort([...sortedBwiki, ...sortedFandom]);

    let finalSelected: InternalRelationCandidate[];
    if (
      requestedLang === 'both' &&
      sortedBwiki.length > 0 &&
      sortedFandom.length > 0 &&
      mergedPool.length > limit
    ) {
      // Reserve balanced representation when both sources have candidates, prioritizing co-occurrence matches first
      const selected: InternalRelationCandidate[] = [];
      const seen = new Set<string>();
      const pushUnique = (item: InternalRelationCandidate) => {
        const k = `${item.source_site}:${normalizeLookupKey(item.title)}`;
        if (!seen.has(k) && selected.length < limit) {
          seen.add(k);
          selected.push(item);
        }
      };

      // First: all co_entity_matched candidates across both sources
      for (const item of mergedPool) {
        if (item.co_entity_matched) {
          pushUnique(item);
        }
      }
      // Second: interleave BWIKI and Fandom so neither crowds out the other
      const maxLen = Math.max(sortedBwiki.length, sortedFandom.length);
      for (let i = 0; i < maxLen && selected.length < limit; i++) {
        if (sortedBwiki[i]) {
          pushUnique(sortedBwiki[i]!);
        }
        if (sortedFandom[i]) {
          pushUnique(sortedFandom[i]!);
        }
      }
      finalSelected = selected;
    } else {
      finalSelected = mergedPool.slice(0, limit);
    }

    const relations: RelationItem[] = finalSelected.map((item) => {
      const meta = SOURCE_METADATA[item.source_site];
      return {
        entry_id: `${item.source_site}:${item.title}`,
        title: item.title,
        source_site: item.source_site,
        language: item.language,
        url: item.url,
        license: meta.license,
        attribution: meta.attribution,
        entry_type: item.entry_type,
        relation_signal: item.relation_signal,
        confidence: item.confidence,
        snippet: item.snippet,
        cross_lang_titles: item.cross_lang_titles,
        co_entity_matched: item.co_entity_matched,
      };
    });

    // Compute co_occurrence_summary across all entry_type-filtered candidates
    let coOccurrenceSummary: CoOccurrenceSummary | null = null;
    if (normalizedCoEntity) {
      const allMatched = mergedPool.filter((c) => c.co_entity_matched);
      const highConfidenceTitles: string[] = [];
      for (const m of allMatched) {
        if (
          m.confidence === 'high' &&
          !highConfidenceTitles.includes(m.title)
        ) {
          highConfidenceTitles.push(m.title);
          if (highConfidenceTitles.length >= 10) {
            break;
          }
        }
      }
      coOccurrenceSummary = {
        co_entity: normalizedCoEntity,
        checked_sources: Array.from(new Set(coOccurrenceCheckedSources)),
        matched_count: allMatched.length,
        high_confidence_titles: highConfidenceTitles,
      };
    }

    if (relations.length === 0) {
      let excludedNote = '';
      if (requestedEntryTypes && excludedByType.length > 0) {
        const coMatchedExcluded = excludedByType.filter(
          (e) => e.co_entity_matched,
        );
        const pool =
          coMatchedExcluded.length > 0 ? coMatchedExcluded : excludedByType;
        // Prioritize adjacent primary carriers (e.g. `item` when searching `book`, like `Before Sun and Moon`)
        const prioritized = [...pool].sort((a, b) => {
          const score = (t: EntryType) =>
            requestedEntryTypes.has('book') && t === 'item'
              ? 3
              : PRIMARY_CARRIER_TYPES.has(t)
                ? 2
                : t === 'other'
                  ? 1
                  : 0;
          return score(b.entry_type) - score(a.entry_type);
        });
        const sample = prioritized
          .slice(0, 4)
          .map((e) => `"${e.title}" [${e.entry_type}]`)
          .join(', ');
        const includeItemHint =
          requestedEntryTypes.has('book') &&
          pool.some((e) => e.entry_type === 'item')
            ? ' or include "item"'
            : '';
        excludedNote =
          coMatchedExcluded.length > 0
            ? ` Note: ${coMatchedExcluded.length} co-occurring candidate(s) had other/unverified types (${sample}) and were excluded by entry_types; retry without entry_types${includeItemHint} to inspect them.`
            : ` Note: ${excludedByType.length} candidate(s) had other types (${sample}) and were excluded by entry_types; retry without entry_types${includeItemHint} to inspect them.`;
      }
      let cooldownMismatchNote = '';
      const hasAnyRawCandidates =
        fandomCandidatesMap.size > 0 || bwikiCandidatesMap.size > 0;
      const bwikiIsCooldown =
        this.circuitBreaker.getSnapshot('bwiki_api').state === 'OPEN' ||
        bwikiLastError?.code === 'RATE_LIMITED_COOLDOWN' ||
        bwikiLastError?.code === 'WAF_BLOCKED';
      const fandomIsCooldown =
        this.circuitBreaker.getSnapshot('fandom').state === 'OPEN' ||
        fandomLastError?.code === 'RATE_LIMITED_COOLDOWN' ||
        fandomLastError?.code === 'WAF_BLOCKED';

      if (
        !hasAnyRawCandidates &&
        !Boolean(entityAlias?.canonical_en || bilingualAnchor?.en) &&
        bwikiEnabled &&
        bwikiFailed &&
        !bwikiSucceeded &&
        fandomEnabled &&
        !fandomFailed &&
        hasCjk(normalizedEntity)
      ) {
        cooldownMismatchNote = bwikiIsCooldown
          ? ' Note: Chinese source (BWIKI) is temporarily in cooldown so only Fandom (English) was searched—zero hits for a Chinese entity do NOT mean no related entries exist. Do NOT retry BWIKI/lang="zh" during cooldown; retry with an English entity name on Fandom (lang="en") or try again later. If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.'
          : ' Note: Chinese source (BWIKI) was temporarily unavailable so only Fandom (English) was searched—zero hits for a Chinese entity do NOT mean no related entries exist. Retry with an English entity name on Fandom (lang="en") or try again later. If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.';
      } else if (
        !hasAnyRawCandidates &&
        !Boolean(entityAlias?.canonical_zh || bilingualAnchor?.zh) &&
        fandomEnabled &&
        fandomFailed &&
        !fandomSucceeded &&
        bwikiEnabled &&
        !bwikiFailed &&
        !hasCjk(normalizedEntity)
      ) {
        cooldownMismatchNote = fandomIsCooldown
          ? ' Note: English source (Fandom) is temporarily in cooldown so only BWIKI (Chinese) was searched—zero hits for an English entity do NOT mean no related entries exist. Do NOT retry Fandom/lang="en" during cooldown; retry with a Chinese entity name on BWIKI (lang="zh") or try again later.'
          : ' Note: English source (Fandom) was temporarily unavailable so only BWIKI (Chinese) was searched—zero hits for an English entity do NOT mean no related entries exist. Retry with a Chinese entity name on BWIKI (lang="zh") or try again later.';
      }
      addWarning({
        code: 'NO_SEARCH_MATCH',
        message: normalizedCoEntity
          ? `No related entries found matching "${normalizedEntity}" with co_entity "${normalizedCoEntity}"${requestedEntryTypes ? ` in entry_types [${Array.from(requestedEntryTypes).join(', ')}]` : ''}.${excludedNote}${cooldownMismatchNote}`
          : `No related entries found for "${normalizedEntity}"${requestedEntryTypes ? ` in entry_types [${Array.from(requestedEntryTypes).join(', ')}]` : ''}.${excludedNote}${cooldownMismatchNote}`,
      });
    }

    if (sourcesQueried.includes('bwiki')) {
      addWarning({
        code: 'CACHE_STALENESS_NOTICE',
        source: 'bwiki',
        message: BWIKI_STALENESS_NOTE,
      });
    }

    const data: FindLoreRelationsData = {
      entity: normalizedEntity,
      co_entity: normalizedCoEntity,
      bilingual_anchor: bilingualAnchor,
      strategy_used: strategyUsed,
      relations,
      co_occurrence_summary: coOccurrenceSummary,
      noise_filtered_count: noiseFilteredCount,
      cache_info: {
        hit: false,
        fetched_at: new Date(this.clock.now()).toISOString(),
        ttl_seconds: this.relationsTtlSeconds,
        staleness_note: sourcesQueried.includes('bwiki')
          ? BWIKI_STALENESS_NOTE
          : null,
      },
    };

    return createEnvelope<FindLoreRelationsData, 'find_lore_relations'>({
      tool: 'find_lore_relations',
      degraded,
      sources_queried: sourcesQueried,
      sources_skipped: sourcesSkipped,
      warnings,
      error: null,
      data,
    });
  }
}
