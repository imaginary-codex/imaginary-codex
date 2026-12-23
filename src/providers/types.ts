import type {
  ErrorCode,
  Language,
  SourceSite,
} from '../core/contracts/v1.js';

export interface ProviderSearchCandidate {
  title: string;
  url: string;
  snippet: string;
  source_site: SourceSite;
  language: Language;
  revision_id: number | null;
  revision_timestamp: string | null;
}

export interface ProviderBacklinkCandidate {
  title: string;
  url: string;
  source_site: SourceSite;
  language: Language;
}

export interface ProviderBacklinksResult {
  items: ProviderBacklinkCandidate[];
  has_more: boolean;
}

export interface ProviderRawPage {
  title: string;
  canonical_title: string;
  url: string;
  source_site: SourceSite;
  language: Language;
  html: string;
  wikitext?: string | null;
  revision_id: number | null;
  revision_timestamp: string | null;
  categories: string[];
  fetched_at: string;
}

export interface ProviderHealthProbe {
  source: SourceSite;
  ok: boolean;
  status?: number;
  latencyMs: number;
  errorCode?: ErrorCode;
  message: string;
}

export class ProviderError extends Error {
  public readonly code: ErrorCode;
  public readonly source: SourceSite;
  public readonly retryable: boolean;
  public readonly retryAfterSeconds?: number;
  public readonly status?: number;
  public readonly circuitShortCircuit?: boolean;

  constructor(params: {
    code: ErrorCode;
    source: SourceSite;
    message: string;
    retryable: boolean;
    retryAfterSeconds?: number;
    status?: number;
    circuitShortCircuit?: boolean;
  }) {
    super(params.message);
    this.name = 'ProviderError';
    this.code = params.code;
    this.source = params.source;
    this.retryable = params.retryable;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.status = params.status;
    this.circuitShortCircuit = params.circuitShortCircuit;
  }
}

/**
 * Clean pluggable provider abstraction (ADR-09).
 * v0.1-v1.0 ships BwikiProvider & FandomProvider; future milestones can add
 * alternative or user-supplied local adapters without modifying core or MCP layers.
 */
export interface LoreProvider {
  readonly sourceSite: SourceSite;
  readonly language: Language;

  search(query: string, limit: number): Promise<ProviderSearchCandidate[]>;

  fetchPage(title: string): Promise<ProviderRawPage>;

  /**
   * Optional main-namespace non-redirect backlinks lookup (v0.2 `find_lore_relations`).
   */
  getBacklinks?(title: string, limit: number): Promise<ProviderBacklinksResult>;

  /**
   * Optional batch category lookup for deterministic `entry_types` classification.
   * Returns a Map keyed by normalized title -> non-hidden category names.
   */
  getPageCategories?(titles: string[]): Promise<Map<string, string[]>>;

  probeHealth(): Promise<ProviderHealthProbe>;
}
