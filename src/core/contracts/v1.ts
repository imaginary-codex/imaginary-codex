export const SCHEMA_VERSION = '1.0' as const;

export type SchemaVersion = typeof SCHEMA_VERSION;

export type SourceSite = 'bwiki' | 'fandom';

export type Language = 'zh' | 'en';

export type Provenance =
  | 'ingame_text_transcribed'
  | 'wiki_editorial'
  | 'wiki_notes_trivia'
  | 'unclassified';

export type LicenseId = 'CC-BY-NC-SA-4.0' | 'CC-BY-SA-3.0';

export type ToolName =
  | 'search_lore'
  | 'get_entry_outline'
  | 'read_entry_sections'
  | 'find_lore_relations';

export type ErrorCode =
  | 'SOURCE_TIMEOUT'
  | 'RATE_LIMITED_COOLDOWN'
  | 'WAF_BLOCKED'
  | 'NOT_FOUND'
  | 'AMBIGUOUS_DISAMBIGUATION'
  | 'INVALID_INPUT'
  | 'PATH_BLOCKED_BY_WHITELIST'
  | 'PARSE_ERROR'
  | 'ALL_SOURCES_UNAVAILABLE';

export type WarningCode =
  | 'SOURCE_DEGRADED'
  | 'CIRCUIT_BREAKER_OPEN'
  | 'CACHE_STALENESS_NOTICE'
  | 'CONTENT_TRUNCATED_BY_BUDGET'
  | 'PROVENANCE_CONSERVATIVELY_DOWNGRADED'
  | 'LOW_CONFIDENCE_CROSS_LANG'
  | 'DISAMBIGUATION_DETECTED'
  | 'BWIKI_API_COOLDOWN_ACTIVE';

export interface WarningItem {
  code: WarningCode;
  source?: SourceSite;
  message: string;
  retry_after_seconds?: number;
}

export interface ErrorObject {
  code: ErrorCode;
  source?: SourceSite | null;
  message: string;
  retryable: boolean;
  retry_after_seconds?: number;
}

export type SkippedSourceReason =
  | 'configured_disabled'
  | 'circuit_open'
  | 'not_needed_direct_hit'
  | 'language_filter';

export interface SkippedSource {
  source: SourceSite;
  reason: SkippedSourceReason;
  retry_after_seconds?: number;
}

export interface CrossLangTitles {
  zh?: string | null;
  en?: string | null;
  bwiki_url?: string | null;
  fandom_url?: string | null;
  confidence?: 'high' | 'medium' | 'low';
}

export interface WikiLinkTarget {
  label: string;
  target_title: string;
  target_section?: string | null;
  source_site: SourceSite;
  url: string;
}

export interface CitationItem {
  id: string;
  label: string;
  text: string;
  targets: WikiLinkTarget[];
}

export interface ChangeHistoryItem {
  version: string;
  summary: string;
}

export interface SectionOutlineItem {
  section_id: string;
  anchor: string;
  heading: string;
  level: 0 | 2 | 3;
  parent_section_id: string | null;
  estimated_tokens: number;
  preliminary_provenance: Provenance;
  has_citations: boolean;
  citation_count: number;
  has_dialogue_branches: boolean;
}

export interface SectionContentItem {
  section_id: string;
  anchor: string;
  heading: string;
  level: 0 | 2 | 3;
  url: string;
  provenance: Provenance;
  provenance_reason: string;
  content: string;
  estimated_tokens: number;
  truncated: boolean;
  citation_ids: string[];
  internal_links: WikiLinkTarget[];
}

export interface CacheInfo {
  hit: boolean;
  fetched_at: string;
  ttl_seconds: number;
  staleness_note?: string | null;
}

export interface ResponseEnvelope<TData, TTool extends ToolName = ToolName> {
  schema_version: SchemaVersion;
  tool: TTool;
  degraded: boolean;
  sources_queried: SourceSite[];
  sources_skipped: SkippedSource[];
  warnings: WarningItem[];
  error: ErrorObject | null;
  data: TData | null;
}

// --- search_lore ---

export interface SearchLoreInput {
  query: string;
  lang?: 'zh' | 'en' | 'both';
  limit?: number;
  include_top_outline?: boolean;
}

export interface AliasMatchInfo {
  matched_from: string;
  canonical_zh?: string | null;
  canonical_en?: string | null;
}

export interface FallbackAppliedInfo {
  type: 'none' | 'multiword_split' | 'prefix_trim' | 'cross_lang_bridge';
  effective_query?: string | null;
}

export interface SearchResultItem {
  entry_id: string;
  title: string;
  source_site: SourceSite;
  language: Language;
  url: string;
  license: LicenseId;
  attribution: string;
  snippet: string;
  confidence: 'high' | 'medium' | 'low';
  alignment_status: 'aligned' | 'single_source' | 'unaligned_candidate';
  cross_lang_titles: CrossLangTitles | null;
  is_disambiguation: boolean;
  disambiguation_targets: WikiLinkTarget[];
  preliminary_provenance: Provenance;
  game_version: string | null;
  revision_id: number | null;
  revision_timestamp: string | null;
}

export interface TopEntryPreview {
  entry_id: string;
  source_site: SourceSite;
  title: string;
  url: string;
  summary: string;
  total_estimated_tokens: number;
  sections: SectionOutlineItem[];
  cross_lang_titles: CrossLangTitles | null;
  disambiguation_targets: WikiLinkTarget[];
  game_version: string | null;
  revision_id: number | null;
  revision_timestamp: string | null;
}

export interface SearchLoreData {
  normalized_query: string;
  alias_matched: AliasMatchInfo | null;
  fallback_applied: FallbackAppliedInfo;
  results: SearchResultItem[];
  top_entry_preview: TopEntryPreview | null;
  cache_info: CacheInfo;
}

export type SearchLoreOutput = ResponseEnvelope<SearchLoreData, 'search_lore'>;

// --- get_entry_outline ---

export interface GetEntryOutlineInput {
  title: string;
  source: SourceSite;
  include_cross_lang?: boolean;
}

export interface GetEntryOutlineData {
  entry_id: string;
  source_site: SourceSite;
  language: Language;
  title: string;
  canonical_title: string;
  url: string;
  license: LicenseId;
  attribution: string;
  revision_id: number | null;
  revision_timestamp: string | null;
  game_version: string | null;
  categories: string[];
  cross_lang_titles: CrossLangTitles | null;
  is_disambiguation: boolean;
  disambiguation_targets: WikiLinkTarget[];
  lead_summary: string;
  total_estimated_tokens: number;
  sections: SectionOutlineItem[];
  has_change_history: boolean;
  cache_info: CacheInfo;
}

export type GetEntryOutlineOutput = ResponseEnvelope<
  GetEntryOutlineData,
  'get_entry_outline'
>;

// --- read_entry_sections ---

export interface ReadEntrySectionsInput {
  title: string;
  source: SourceSite;
  section_ids?: string[];
  keyword?: string;
  cursor?: string;
  max_tokens?: number;
  include_citations?: boolean;
  include_change_history?: boolean;
}

export interface TokenBudget {
  requested: number;
  applied_cap: number;
  estimated_returned: number;
  truncated: boolean;
}

export interface PaginationInfo {
  has_more: boolean;
  next_cursor: string | null;
  window_mode: 'sections' | 'keyword_window' | 'subsection_window';
}

export interface ReadEntrySectionsData {
  entry_id: string;
  source_site: SourceSite;
  language: Language;
  title: string;
  canonical_title: string;
  url: string;
  license: LicenseId;
  attribution: string;
  revision_id: number | null;
  revision_timestamp: string | null;
  game_version: string | null;
  cross_lang_titles: CrossLangTitles | null;
  token_budget: TokenBudget;
  pagination: PaginationInfo;
  sections: SectionContentItem[];
  citations: CitationItem[];
  change_history: ChangeHistoryItem[];
  cache_info: CacheInfo;
}

export type ReadEntrySectionsOutput = ResponseEnvelope<
  ReadEntrySectionsData,
  'read_entry_sections'
>;

// --- Site Metadata & Envelope Helpers ---

export interface SourceMetadata {
  site: SourceSite;
  language: Language;
  license: LicenseId;
  attribution: string;
  baseUrl: string;
}

export const SOURCE_METADATA: Record<SourceSite, SourceMetadata> = {
  bwiki: {
    site: 'bwiki',
    language: 'zh',
    license: 'CC-BY-NC-SA-4.0',
    attribution:
      'BWIKI Genshin Impact Wiki contributors (CC BY-NC-SA 4.0); in-game text © miHoYo / HoYoverse',
    baseUrl: 'https://wiki.biligame.com/ys',
  },
  fandom: {
    site: 'fandom',
    language: 'en',
    license: 'CC-BY-SA-3.0',
    attribution:
      'Genshin Impact Wiki on Fandom contributors (CC BY-SA 3.0); in-game text © miHoYo / HoYoverse',
    baseUrl: 'https://genshin-impact.fandom.com',
  },
};

export function createEnvelope<TData, TTool extends ToolName>(params: {
  tool: TTool;
  data: TData | null;
  degraded?: boolean;
  sources_queried?: SourceSite[];
  sources_skipped?: SkippedSource[];
  warnings?: WarningItem[];
  error?: ErrorObject | null;
}): ResponseEnvelope<TData, TTool> {
  return {
    schema_version: SCHEMA_VERSION,
    tool: params.tool,
    degraded: params.degraded ?? false,
    sources_queried: Array.from(new Set(params.sources_queried ?? [])),
    sources_skipped: params.sources_skipped ?? [],
    warnings: params.warnings ?? [],
    error: params.error ?? null,
    data: params.data,
  };
}
