import type {
  ChangeHistoryItem,
  CitationItem,
  CrossLangTitles,
  Language,
  LicenseId,
  Provenance,
  SourceSite,
  WarningItem,
  WikiLinkTarget,
} from '../contracts/v1.js';

export type PageType =
  | 'quest'
  | 'book'
  | 'weapon'
  | 'artifact'
  | 'item'
  | 'character_or_lore_overview'
  | 'unknown';

export interface ParsedSection {
  section_id: string;
  anchor: string;
  heading: string;
  level: 0 | 2 | 3;
  parent_section_id: string | null;
  url: string;
  provenance: Provenance;
  provenance_reason: string;
  downgraded: boolean;
  content: string;
  blocks: string[];
  estimated_tokens: number;
  citation_ids: string[];
  has_citations: boolean;
  citation_count: number;
  has_dialogue_branches: boolean;
  internal_links: WikiLinkTarget[];
}

/**
 * Cache-safe structured page representation produced by the core HTML parser.
 * Contains strictly sanitized text and metadata — never raw HTML.
 */
export interface ParsedPage {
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
  page_type: PageType;
  cross_lang_titles: CrossLangTitles | null;
  is_disambiguation: boolean;
  disambiguation_targets: WikiLinkTarget[];
  lead_summary: string;
  total_estimated_tokens: number;
  sections: ParsedSection[];
  citations: CitationItem[];
  change_history: ChangeHistoryItem[];
  has_change_history: boolean;
  warnings: WarningItem[];
  fetched_at: string;
}

export interface PageContext {
  sourceSite: SourceSite;
  title: string;
  categories: string[];
  pageType: PageType;
  hasBeiluBreadcrumb: boolean;
  isUnreleasedSummaryPage: boolean;
}

export interface SectionProvenanceSignals {
  heading: string;
  parentHeading: string | null;
  level: 0 | 2 | 3;
  hasDialogueBlock: boolean;
  dialogueTextRatio: number;
  hasTranscludedBookBody: boolean;
  hasPreBlock: boolean;
  hasEditorialAnnotationMarkers: boolean;
  hasBlockquote: boolean;
  hasDialogueBranches: boolean;
  rawText: string;
}

export interface ProvenanceDecision {
  provenance: Provenance;
  reason: string;
  downgraded: boolean;
}
