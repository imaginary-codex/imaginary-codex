import type {
  CacheInfo,
  CitationItem,
  PaginationInfo,
  ReadEntrySectionsData,
  ReadEntrySectionsInput,
  SectionContentItem,
  TokenBudget,
  WarningItem,
} from '../contracts/v1.js';
import { estimateTokens, normalizeInlineText } from './text-utils.js';
import type { ParsedPage, ParsedSection } from './types.js';

export const DEFAULT_MAX_TOKENS = 4_000;
export const MIN_MAX_TOKENS = 500;
export const HARD_MAX_TOKENS_CAP = 6_000;
const KEYWORD_CONTEXT_RADIUS_BLOCKS = 3;

interface CursorPayload {
  v: 1;
  e: string; // entry_id
  r: number | null; // revision_id
  m: 'sections' | 'keyword_window' | 'subsection_window';
  s?: string[]; // section_ids
  k?: string; // keyword
  si: number; // section list index
  bo: number; // block offset within section (or window index for keyword mode)
}

export class SectionReaderInputError extends Error {
  public readonly code = 'INVALID_INPUT' as const;

  constructor(message: string) {
    super(message);
    this.name = 'SectionReaderInputError';
  }
}

export interface SectionReadResult {
  data: ReadEntrySectionsData;
  warnings: WarningItem[];
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): CursorPayload {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new SectionReaderInputError('Invalid pagination cursor format.');
  }

  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    (decoded as Partial<CursorPayload>).v !== 1 ||
    typeof (decoded as Partial<CursorPayload>).e !== 'string' ||
    typeof (decoded as Partial<CursorPayload>).si !== 'number' ||
    typeof (decoded as Partial<CursorPayload>).bo !== 'number'
  ) {
    throw new SectionReaderInputError('Malformed pagination cursor payload.');
  }

  const cursor = decoded as CursorPayload;
  if (
    cursor.m !== 'sections' &&
    cursor.m !== 'keyword_window' &&
    cursor.m !== 'subsection_window'
  ) {
    throw new SectionReaderInputError('Unknown pagination cursor mode.');
  }

  return cursor;
}

function getSectionBlocks(section: ParsedSection): string[] {
  if (section.blocks.length > 0) {
    return section.blocks;
  }
  if (section.content.trim().length === 0) {
    return [];
  }
  return section.content
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
}

/**
 * Truncates a single oversized block cleanly to stay strictly within `tokenLimit`.
 */
function sliceOversizedBlock(block: string, tokenLimit: number): string {
  if (estimateTokens(block) <= tokenLimit) {
    return block;
  }
  let lo = 1;
  let hi = block.length;
  let best = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = `${block.slice(0, mid).trimEnd()}…`;
    if (estimateTokens(candidate) <= tokenLimit) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best || block.slice(0, 1);
}

/**
 * Expands requested `section_ids` (supporting H2 -> H3 subsection expansion when
 * an H2 header itself has child H3 subsections and the H2 body is empty or oversized).
 */
function resolveTargetSections(
  page: ParsedPage,
  requestedIds: string[],
): {
  sections: ParsedSection[];
  expandedSubsections: boolean;
} {
  const byId = new Map<string, ParsedSection>();
  for (const s of page.sections) {
    byId.set(s.section_id, s);
  }

  const seen = new Set<string>();
  const resolved: ParsedSection[] = [];
  let expandedSubsections = false;

  for (const rawId of requestedIds) {
    const id = rawId.trim();
    const target = byId.get(id);
    if (!target) {
      continue;
    }

    if (!seen.has(target.section_id)) {
      seen.add(target.section_id);
      resolved.push(target);
    }

    // If an H2 section has child H3 subsections and caller did not list them explicitly,
    // include its H3 children in order so `subsection_window` pagination covers the whole H2.
    if (target.level === 2) {
      const children = page.sections.filter(
        (s) => s.parent_section_id === target.section_id,
      );
      if (children.length > 0) {
        expandedSubsections = true;
        for (const child of children) {
          if (!seen.has(child.section_id)) {
            seen.add(child.section_id);
            resolved.push(child);
          }
        }
      }
    }
  }

  return { sections: resolved, expandedSubsections };
}

interface KeywordWindowSlice {
  section: ParsedSection;
  blocks: string[];
  windowIndex: number;
}

/**
 * Builds merged surrounding context windows (`±3` blocks) around keyword matches
 * inside target sections (or across all sections if `section_ids` omitted).
 */
function buildKeywordWindows(
  sections: ParsedSection[],
  keyword: string,
): KeywordWindowSlice[] {
  const needle = normalizeInlineText(keyword).toLowerCase();
  if (!needle) {
    return [];
  }

  const slices: KeywordWindowSlice[] = [];

  for (const section of sections) {
    const blocks = getSectionBlocks(section);
    const hitIndices: number[] = [];

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (block && block.toLowerCase().includes(needle)) {
        hitIndices.push(i);
      }
    }

    if (hitIndices.length === 0) {
      continue;
    }

    // Merge overlapping [start, end] ranges
    const ranges: Array<[number, number]> = [];
    for (const hit of hitIndices) {
      const start = Math.max(0, hit - KEYWORD_CONTEXT_RADIUS_BLOCKS);
      const end = Math.min(blocks.length - 1, hit + KEYWORD_CONTEXT_RADIUS_BLOCKS);
      const prev = ranges[ranges.length - 1];
      if (prev && start <= prev[1] + 1) {
        prev[1] = Math.max(prev[1], end);
      } else {
        ranges.push([start, end]);
      }
    }

    ranges.forEach(([start, end], idx) => {
      slices.push({
        section,
        blocks: blocks.slice(start, end + 1),
        windowIndex: idx,
      });
    });
  }

  return slices;
}

/**
 * Collects unique `CitationItem[]` referenced by the returned sections.
 */
function collectReferencedCitations(
  page: ParsedPage,
  returnedSections: SectionContentItem[],
): CitationItem[] {
  const citationById = new Map<string, CitationItem>();
  for (const item of page.citations) {
    citationById.set(item.id, item);
  }

  const seen = new Set<string>();
  const collected: CitationItem[] = [];

  for (const sec of returnedSections) {
    for (const id of sec.citation_ids) {
      if (seen.has(id)) {
        continue;
      }
      const found = citationById.get(id);
      if (found) {
        seen.add(id);
        collected.push(found);
      }
    }
  }

  return collected;
}

/**
 * Reads bounded section content from a `ParsedPage` (zero raw HTML, cache-friendly),
 * supporting batch `section_ids`, `keyword` context windowing, H3 `subsection_window`
 * pagination, strict `max_tokens <= 6000` capping, and base64url `cursor` resumption.
 */
export function readParsedEntrySections(
  page: ParsedPage,
  input: ReadEntrySectionsInput,
  cacheInfo: CacheInfo,
): SectionReadResult {
  const hasSectionIds =
    Array.isArray(input.section_ids) && input.section_ids.length > 0;
  const hasKeyword =
    typeof input.keyword === 'string' && input.keyword.trim().length > 0;
  const hasCursor =
    typeof input.cursor === 'string' && input.cursor.trim().length > 0;

  if (!hasSectionIds && !hasKeyword && !hasCursor) {
    throw new SectionReaderInputError(
      'Provide at least one of `section_ids`, `keyword`, or `cursor`. Call `get_entry_outline` first to inspect available section_ids.',
    );
  }

  const requestedTokens = Math.max(
    MIN_MAX_TOKENS,
    Math.floor(input.max_tokens ?? DEFAULT_MAX_TOKENS),
  );
  const appliedCap = Math.min(
    HARD_MAX_TOKENS_CAP,
    Math.max(MIN_MAX_TOKENS, requestedTokens),
  );

  const includeCitations = input.include_citations ?? true;
  const includeChangeHistory = input.include_change_history ?? false;

  let cursorState: CursorPayload | null = null;
  if (hasCursor && input.cursor) {
    cursorState = decodeCursor(input.cursor.trim());
    if (cursorState.e !== page.entry_id) {
      throw new SectionReaderInputError(
        `Pagination cursor belongs to "${cursorState.e}", not "${page.entry_id}".`,
      );
    }
  }

  const effectiveSectionIds = cursorState?.s ?? input.section_ids;
  const effectiveKeyword = cursorState?.k ?? input.keyword?.trim();
  const warnings: WarningItem[] = [];

  const returnedSections: SectionContentItem[] = [];
  let estimatedReturned = 0;
  let truncated = false;
  let hasMore = false;
  let nextCursor: string | null = null;
  let windowMode: PaginationInfo['window_mode'];

  if (effectiveKeyword && effectiveKeyword.length > 0) {
    windowMode = 'keyword_window';
    const scopedSections =
      effectiveSectionIds && effectiveSectionIds.length > 0
        ? resolveTargetSections(page, effectiveSectionIds).sections
        : page.sections;

    const windows = buildKeywordWindows(scopedSections, effectiveKeyword);
    const startWindowIdx = cursorState?.bo ?? 0;

    for (let i = startWindowIdx; i < windows.length; i++) {
      const win = windows[i];
      if (!win) {
        continue;
      }

      const contentText = win.blocks.join('\n\n');
      const cost = estimateTokens(contentText);

      if (
        returnedSections.length > 0 &&
        estimatedReturned + cost > appliedCap
      ) {
        truncated = true;
        hasMore = true;
        nextCursor = encodeCursor({
          v: 1,
          e: page.entry_id,
          r: page.revision_id,
          m: 'keyword_window',
          s: effectiveSectionIds,
          k: effectiveKeyword,
          si: 0,
          bo: i,
        });
        break;
      }

      let finalContent = contentText;
      let sectionTruncated = false;
      let finalTokens = cost;

      if (cost > appliedCap) {
        finalContent = sliceOversizedBlock(contentText, appliedCap);
        finalTokens = estimateTokens(finalContent);
        sectionTruncated = true;
        truncated = true;
        if (i + 1 < windows.length) {
          hasMore = true;
          nextCursor = encodeCursor({
            v: 1,
            e: page.entry_id,
            r: page.revision_id,
            m: 'keyword_window',
            s: effectiveSectionIds,
            k: effectiveKeyword,
            si: 0,
            bo: i + 1,
          });
        }
      }

      returnedSections.push({
        section_id: win.section.section_id,
        anchor: win.section.anchor,
        heading: win.section.heading,
        level: win.section.level,
        url: win.section.url,
        provenance: win.section.provenance,
        provenance_reason: win.section.provenance_reason,
        content: finalContent,
        estimated_tokens: finalTokens,
        truncated: sectionTruncated,
        citation_ids: win.section.citation_ids,
        internal_links: win.section.internal_links,
      });
      estimatedReturned += finalTokens;

      if (sectionTruncated) {
        break;
      }
    }
  } else {
    const requestedIds = effectiveSectionIds ?? [];
    const { sections: targetSections, expandedSubsections } =
      resolveTargetSections(page, requestedIds);

    if (targetSections.length === 0) {
      throw new SectionReaderInputError(
        `None of the requested section_ids (${requestedIds.join(', ')}) exist on "${page.canonical_title}". Call get_entry_outline to inspect valid section_ids.`,
      );
    }

    windowMode =
      cursorState?.m ??
      (expandedSubsections ? 'subsection_window' : 'sections');

    const startSectionIdx = cursorState?.si ?? 0;
    const startBlockOffset = cursorState?.bo ?? 0;

    for (let sIdx = startSectionIdx; sIdx < targetSections.length; sIdx++) {
      const sec = targetSections[sIdx];
      if (!sec) {
        continue;
      }

      const blocks = getSectionBlocks(sec);
      const firstBlockIdx = sIdx === startSectionIdx ? startBlockOffset : 0;

      // Empty heading container (e.g., H2 parent whose content lives in child H3s)
      if (blocks.length === 0) {
        if (firstBlockIdx === 0) {
          returnedSections.push({
            section_id: sec.section_id,
            anchor: sec.anchor,
            heading: sec.heading,
            level: sec.level,
            url: sec.url,
            provenance: sec.provenance,
            provenance_reason: sec.provenance_reason,
            content: '',
            estimated_tokens: 0,
            truncated: false,
            citation_ids: sec.citation_ids,
            internal_links: sec.internal_links,
          });
        }
        continue;
      }

      const selectedBlocks: string[] = [];
      let sectionTokens = 0;
      let sectionTruncated = false;
      let nextBlockIdx = blocks.length;

      for (let bIdx = firstBlockIdx; bIdx < blocks.length; bIdx++) {
        const block = blocks[bIdx];
        if (!block) {
          continue;
        }
        const blockCost = estimateTokens(block);
        const remainingBudget = appliedCap - estimatedReturned - sectionTokens;

        if (blockCost <= remainingBudget) {
          selectedBlocks.push(block);
          sectionTokens += blockCost;
          continue;
        }

        // If we haven't returned ANY non-empty tokens yet across the entire response,
        // emit a cleanly sliced chunk of this single oversized block so pagination advances.
        if (estimatedReturned === 0 && selectedBlocks.length === 0) {
          const sliced = sliceOversizedBlock(block, Math.max(100, remainingBudget));
          selectedBlocks.push(sliced);
          sectionTokens += estimateTokens(sliced);
          sectionTruncated = true;
          nextBlockIdx = bIdx + 1;
          break;
        }

        sectionTruncated = true;
        nextBlockIdx = bIdx;
        break;
      }

      if (selectedBlocks.length > 0) {
        const content = selectedBlocks.join('\n\n');
        const actualTokens = estimateTokens(content);
        returnedSections.push({
          section_id: sec.section_id,
          anchor: sec.anchor,
          heading: sec.heading,
          level: sec.level,
          url: sec.url,
          provenance: sec.provenance,
          provenance_reason: sec.provenance_reason,
          content,
          estimated_tokens: actualTokens,
          truncated: sectionTruncated,
          citation_ids: sec.citation_ids,
          internal_links: sec.internal_links,
        });
        estimatedReturned += actualTokens;
      }

      if (sectionTruncated) {
        truncated = true;
        const moreBlocksInCurrent = nextBlockIdx < blocks.length;
        const moreSectionsAfter = sIdx + 1 < targetSections.length;

        if (moreBlocksInCurrent) {
          hasMore = true;
          nextCursor = encodeCursor({
            v: 1,
            e: page.entry_id,
            r: page.revision_id,
            m: windowMode,
            s: requestedIds,
            si: sIdx,
            bo: nextBlockIdx,
          });
        } else if (moreSectionsAfter) {
          hasMore = true;
          nextCursor = encodeCursor({
            v: 1,
            e: page.entry_id,
            r: page.revision_id,
            m: windowMode,
            s: requestedIds,
            si: sIdx + 1,
            bo: 0,
          });
        }
        break;
      }
    }
  }

  if (truncated) {
    warnings.push({
      code: 'CONTENT_TRUNCATED_BY_BUDGET',
      source: page.source_site,
      message: hasMore
        ? `Returned content reached the ${appliedCap}-token budget and was truncated. Pass pagination.next_cursor to read the next window.`
        : `Returned content reached the ${appliedCap}-token budget and was truncated.`,
    });
  }

  if (
    returnedSections.some(
      (s) =>
        page.sections.find((ps) => ps.section_id === s.section_id)?.downgraded ===
        true,
    )
  ) {
    warnings.push({
      code: 'PROVENANCE_CONSERVATIVELY_DOWNGRADED',
      source: page.source_site,
      message:
        'One or more returned sections contained mixed editorial commentary or non-standard blocks and were conservatively downgraded.',
    });
  }

  const tokenBudget: TokenBudget = {
    requested: requestedTokens,
    applied_cap: appliedCap,
    estimated_returned: estimatedReturned,
    truncated,
  };

  const pagination: PaginationInfo = {
    has_more: hasMore,
    next_cursor: nextCursor,
    window_mode: windowMode,
  };

  const citations = includeCitations
    ? collectReferencedCitations(page, returnedSections)
    : [];

  const changeHistory = includeChangeHistory ? page.change_history : [];

  const data: ReadEntrySectionsData = {
    entry_id: page.entry_id,
    source_site: page.source_site,
    language: page.language,
    title: page.title,
    canonical_title: page.canonical_title,
    url: page.url,
    license: page.license,
    attribution: page.attribution,
    revision_id: page.revision_id,
    revision_timestamp: page.revision_timestamp,
    game_version: page.game_version,
    cross_lang_titles: page.cross_lang_titles,
    token_budget: tokenBudget,
    pagination,
    sections: returnedSections,
    citations,
    change_history: changeHistory,
    cache_info: cacheInfo,
  };

  return { data, warnings };
}
