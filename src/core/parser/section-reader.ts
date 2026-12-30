import type {
  CacheInfo,
  CitationItem,
  KeywordMatchInfo,
  PaginationInfo,
  ReadEntrySectionsData,
  ReadEntrySectionsInput,
  SectionContentItem,
  TokenBudget,
  WarningItem,
} from '../contracts/v1.js';
import {
  estimateTokens,
  normalizeInlineText,
  normalizeMiddleDot,
} from './text-utils.js';
import type { ParsedPage, ParsedSection } from './types.js';

export const DEFAULT_MAX_TOKENS = 4_000;
export const MIN_MAX_TOKENS = 500;
export const HARD_MAX_TOKENS_CAP = 6_000;

export const DEFAULT_MAX_BYTES = 15_360;
export const MIN_MAX_BYTES = 2_048;
export const HARD_MAX_BYTES_CAP = 24_576;

export const SHORT_ENTRY_LEAD_MAX_TOKENS = 80;
export const SHORT_ENTRY_TOTAL_MAX_TOKENS = 600;
export const SHORT_ENTRY_CARRIER_LEAD_MAX_TOKENS = 160;
export const SHORT_ENTRY_CARRIER_L1_MAX_TOKENS = 600;
export const EMPTY_SHELL_LEAD_MAX_TOKENS = 60;

const KEYWORD_CONTEXT_RADIUS_LINES = 3;
const MAX_SINGLE_LINE_CHARS_FOR_WINDOW = 420;

function computeEnvelopeOverheadReserveBytes(maxBytes: number): number {
  return Math.min(640, Math.max(360, Math.floor(maxBytes * 0.05)));
}

const SHORT_ENTRY_NON_BODY_HEADING_PATTERN =
  /^(?:gallery|other languages|references|navigation|external links?|video guides?|soundtracks?|change history|see also|trivia|notes?|how to obtain|obtain|availability|画廊|图集|多语言|其他语言|参考资料|参考文献|参考|导航|实装记录|更新记录|版本记录|更新日志|历史变更|版本沿革|文本修改|修改记录|历史版本|\d+\.\d+(?:\.\d+)?版本(?:改动|更新|调整)|相关词条|注记|注释|彩蛋|杂谈|花絮|琐事|琐闻|备注|获取|获取方式|获取途径|基本信息|基础信息|属性|详细面板|突破材料|推荐角色|目录)$/i;

interface CursorPayload {
  v: 1;
  e: string; // entry_id
  r: number | null; // revision_id
  m: 'sections' | 'keyword_window' | 'subsection_window';
  s?: string[]; // resolved section_ids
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

/**
 * Normalizes a section heading or anchor string for case-insensitive,
 * middle-dot-agnostic, underscore-agnostic matching.
 */
export function normalizeSectionLookupKey(raw: string): string {
  let decoded = raw.trim().replace(/^#+/, '');
  if (decoded.includes('%')) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep original text if not valid percent-encoding
    }
  }
  return normalizeMiddleDot(decoded.replace(/_/g, ' ')).toLowerCase();
}

/**
 * Resolves a human heading or HTML anchor fragment (e.g. `Sal_Vindagnyr`, `Volume_1`, `#Before_Sun_and_Moon`)
 * to a parsed `section_id` on the given page, or `null` if no section matches.
 */
export function resolveSectionIdByHeading(
  page: ParsedPage,
  headingOrAnchor: string,
): string | null {
  const key = normalizeSectionLookupKey(headingOrAnchor);
  if (!key) {
    return null;
  }

  // 1. Exact match on section_id, heading, or anchor
  for (const sec of page.sections) {
    if (
      sec.section_id.toLowerCase() === key ||
      normalizeSectionLookupKey(sec.heading) === key ||
      (sec.anchor && normalizeSectionLookupKey(sec.anchor) === key)
    ) {
      return sec.section_id;
    }
  }

  // 2. Prefix match on heading or anchor
  const prefixMatches = page.sections.filter((sec) => {
    const h = normalizeSectionLookupKey(sec.heading);
    const a = sec.anchor ? normalizeSectionLookupKey(sec.anchor) : '';
    return h.startsWith(key) || (a.length > 0 && a.startsWith(key));
  });
  if (prefixMatches.length > 0) {
    const h2First = prefixMatches.find((s) => s.level === 2);
    return (h2First ?? prefixMatches[0])?.section_id ?? null;
  }

  // 3. Substring match on heading or anchor
  const containsMatches = page.sections.filter((sec) => {
    const h = normalizeSectionLookupKey(sec.heading);
    const a = sec.anchor ? normalizeSectionLookupKey(sec.anchor) : '';
    return h.includes(key) || (a.length > 0 && a.includes(key));
  });
  if (containsMatches.length > 0) {
    const h2First = containsMatches.find((s) => s.level === 2);
    return (h2First ?? containsMatches[0])?.section_id ?? null;
  }

  return null;
}

function getSectionBlocks(section: ParsedSection): string[] {
  if (section.blocks.length > 0) {
    return section.blocks.filter(Boolean);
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
 * Splits oversized single-line paragraphs into sentence/chunk segments so
 * keyword windowing never dumps an entire 20KB+ wall of text on one hit.
 */
function splitLongLineForWindow(line: string): string[] {
  if (line.length <= MAX_SINGLE_LINE_CHARS_FOR_WINDOW) {
    return [line];
  }

  // Split after Chinese sentence punctuation without requiring spaces, and after ASCII `.!?` with whitespace
  // so decimal version numbers (e.g. `3.2`) are never split mid-token.
  const sentenceParts = line
    .split(/(?<=[。！？；])\s*|(?<=[.!?])\s+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const OVERLAP_CHARS = 24;
  const chunks: string[] = [];
  for (const part of sentenceParts.length > 1 ? sentenceParts : [line]) {
    if (part.length <= MAX_SINGLE_LINE_CHARS_FOR_WINDOW) {
      chunks.push(part);
      continue;
    }
    let offset = 0;
    while (offset < part.length) {
      const end = Math.min(part.length, offset + MAX_SINGLE_LINE_CHARS_FOR_WINDOW);
      chunks.push(part.slice(offset, end).trim());
      if (end >= part.length) {
        break;
      }
      offset = Math.max(offset + 1, end - OVERLAP_CHARS);
    }
  }
  return chunks.filter(Boolean);
}

/**
 * Extracts granular lines/segments from a section for true line-level keyword windowing.
 */
function getSectionLines(section: ParsedSection): string[] {
  const blocks = getSectionBlocks(section);
  const lines: string[] = [];
  for (const block of blocks) {
    const rawLines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    for (const rawLine of rawLines) {
      lines.push(...splitLongLineForWindow(rawLine));
    }
  }
  return lines;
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
 * Truncates text cleanly so its UTF-8 serialized JSON string byte length stays <= `byteBudget`.
 */
export function sliceTextToByteBudget(text: string, byteBudget: number): string {
  if (byteBudget <= 8) {
    return '';
  }
  if (Buffer.byteLength(JSON.stringify(text), 'utf8') <= byteBudget) {
    return text;
  }
  let lo = 1;
  let hi = text.length;
  let best = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = `${text.slice(0, mid).trimEnd()}…`;
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= byteBudget) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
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
  lines: string[];
  windowIndex: number;
}

interface KeywordSearchComputation {
  terms: string[];
  matchedTerms: string[];
  totalMatchedLines: number;
  windows: KeywordWindowSlice[];
}

interface NormalizedKeywordToken {
  raw: string;
  normalized: string;
  isShortAscii: boolean;
}

interface ParsedKeywordClause {
  rawPhrase: string;
  normalizedPhrase: string;
  contentTerms: NormalizedKeywordToken[];
}

const ENGLISH_KEYWORD_STOPWORDS = new Set<string>([
  'a',
  'an',
  'the',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'by',
  'with',
  'from',
  'as',
  'is',
  'am',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'and',
  'or',
  'but',
  'nor',
  'not',
  'so',
  'yet',
  'it',
  'its',
  'this',
  'that',
  'these',
  'those',
  'he',
  'she',
  'they',
  'we',
  'you',
  'i',
  'his',
  'her',
  'their',
  'our',
  'your',
  'my',
  'has',
  'have',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'shall',
  'should',
  'can',
  'could',
  'may',
  'might',
  'must',
  'into',
  'onto',
  'upon',
  'about',
  'above',
  'below',
  'over',
  'under',
  'between',
  'through',
  'during',
  'before',
  'after',
  'than',
  'then',
  'there',
  'here',
  'when',
  'where',
  'who',
  'whom',
  'whose',
  'which',
  'what',
  'how',
  'if',
  'all',
  'any',
  'both',
  'each',
  'more',
  'most',
  'some',
  'such',
  'no',
  'only',
  'same',
  'very',
  'just',
]);

function normalizeForKeywordMatch(text: string): string {
  return normalizeMiddleDot(normalizeInlineText(text))
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase();
}

function stripWrapperPunctuation(raw: string): string {
  return raw
    .trim()
    .replace(/^["'‘’“”()[\]《》「」『』【】<>]+/, '')
    .replace(/["'‘’“”()[\]《》「」『』【】<>.?!。？！：:;；]+$/, '')
    .trim();
}

function isShortAsciiToken(normalized: string): boolean {
  return normalized.length > 0 && normalized.length <= 2 && /^[a-z0-9]+$/.test(normalized);
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function lineMatchesNormalizedToken(
  normLine: string,
  token: NormalizedKeywordToken,
): boolean {
  if (!token.isShortAscii) {
    return normLine.includes(token.normalized);
  }
  let searchFrom = 0;
  const needle = token.normalized;
  while (searchFrom <= normLine.length - needle.length) {
    const idx = normLine.indexOf(needle, searchFrom);
    if (idx === -1) {
      return false;
    }
    const prev = idx > 0 ? normLine[idx - 1] : undefined;
    const next =
      idx + needle.length < normLine.length
        ? normLine[idx + needle.length]
        : undefined;
    if (!isAsciiWordChar(prev) && !isAsciiWordChar(next)) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

/**
 * Matches a normalized phrase in `normLine`, enforcing ASCII word boundaries on
 * leading/trailing short ASCII tokens (e.g. `"Act I"` must not match `"Act II"` or `"act in"`).
 */
function lineMatchesNormalizedPhrase(normLine: string, phrase: string): boolean {
  const words = phrase.split(/\s+/).filter(Boolean);
  const firstWord = words[0] ?? '';
  const lastWord = words[words.length - 1] ?? '';
  const requireLeftBoundary = isShortAsciiToken(firstWord);
  const requireRightBoundary = isShortAsciiToken(lastWord);

  if (!requireLeftBoundary && !requireRightBoundary) {
    return normLine.includes(phrase);
  }

  let searchFrom = 0;
  while (searchFrom <= normLine.length - phrase.length) {
    const idx = normLine.indexOf(phrase, searchFrom);
    if (idx === -1) {
      return false;
    }
    const prev = idx > 0 ? normLine[idx - 1] : undefined;
    const next =
      idx + phrase.length < normLine.length
        ? normLine[idx + phrase.length]
        : undefined;
    const leftOk = !requireLeftBoundary || !isAsciiWordChar(prev);
    const rightOk = !requireRightBoundary || !isAsciiWordChar(next);
    if (leftOk && rightOk) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

interface ParsedKeywordClauseWithMeta extends ParsedKeywordClause {
  allStopwords: boolean;
}

/**
 * Parses a keyword query into explicit OR clauses (when separated by `|`, `,`, `，`, `、`)
 * or a single multi-word phrase/AND/OR clause, stripping outer wrapper punctuation and
 * filtering high-frequency English stopwords from token-level matching so phrases like
 * `"Seal of Chymical Marriage"` never match noise lines via `"of"`.
 */
function parseKeywordClauses(keyword: string): {
  hasPipeOr: boolean;
  hasCommaOr: boolean;
  verbatimPhrase: { raw: string; normalized: string } | null;
  clauses: ParsedKeywordClause[];
  allContentTerms: NormalizedKeywordToken[];
} {
  const trimmedFull = stripWrapperPunctuation(keyword);
  const hasPipeOr = keyword.includes('|');
  const hasCommaOr = !hasPipeOr && /[,，、]/.test(keyword);
  const hasExplicitOr = hasPipeOr || hasCommaOr;

  const verbatimNorm = trimmedFull ? normalizeForKeywordMatch(trimmedFull) : '';
  const verbatimPhrase =
    hasCommaOr && verbatimNorm
      ? { raw: trimmedFull, normalized: verbatimNorm }
      : null;

  const rawClauses = hasPipeOr
    ? keyword
        .split(/\|+/)
        .map((c) => stripWrapperPunctuation(c))
        .filter(Boolean)
    : hasExplicitOr
      ? keyword
          .split(/[,，、]+/)
          .map((c) => stripWrapperPunctuation(c))
          .filter(Boolean)
      : [trimmedFull].filter(Boolean);

  const rawParsedClauses: ParsedKeywordClauseWithMeta[] = [];

  for (const rawClause of rawClauses) {
    const normalizedPhrase = normalizeForKeywordMatch(rawClause);
    if (!normalizedPhrase) {
      continue;
    }

    const rawWords = rawClause
      .split(/[\s　]+/)
      .map((w) => stripWrapperPunctuation(w))
      .filter(Boolean);

    const parsedWords: NormalizedKeywordToken[] = [];
    const seenInClause = new Set<string>();
    for (const raw of rawWords) {
      const normalized = normalizeForKeywordMatch(raw);
      if (!normalized || seenInClause.has(normalized)) {
        continue;
      }
      seenInClause.add(normalized);
      parsedWords.push({
        raw,
        normalized,
        isShortAscii: isShortAsciiToken(normalized),
      });
    }

    if (parsedWords.length === 0) {
      continue;
    }

    const filtered = parsedWords.filter(
      (w) => !ENGLISH_KEYWORD_STOPWORDS.has(w.normalized),
    );
    const allStopwords = filtered.length === 0;
    // Guard: if every word was a stopword (e.g. `"the of"`), retain original words
    const contentTerms = allStopwords ? parsedWords : filtered;

    rawParsedClauses.push({
      rawPhrase: rawClause,
      normalizedPhrase,
      contentTerms,
      allStopwords,
    });
  }

  // If multiple OR clauses exist and at least one has substantive non-stopword terms,
  // drop purely stopword clauses (e.g. `"A, Seal of Chymical Marriage"` -> drop `"A"`).
  const hasNonStopwordClause = rawParsedClauses.some((c) => !c.allStopwords);
  const clauses: ParsedKeywordClause[] = hasNonStopwordClause
    ? rawParsedClauses.filter((c) => !c.allStopwords)
    : rawParsedClauses;

  const allContentTerms: NormalizedKeywordToken[] = [];
  const seenGlobal = new Set<string>();
  for (const clause of clauses) {
    for (const term of clause.contentTerms) {
      if (!seenGlobal.has(term.normalized)) {
        seenGlobal.add(term.normalized);
        allContentTerms.push(term);
      }
    }
  }

  return { hasPipeOr, hasCommaOr, verbatimPhrase, clauses, allContentTerms };
}

/**
 * Builds merged surrounding line-level context windows (`±3` lines) around
 * tiered keyword matches inside target sections:
 * 0. Verbatim comma-title phrase check (preserves titles like `"O, Archon, Hear Me!"`);
 * 1. Exact phrase match (enforcing short-ASCII boundaries like `"Act I"`);
 * 2. Multi-word AND match (all non-stopword content terms on the same line);
 *    - For explicit `|` OR clauses, each clause is evaluated independently at its best
 *      matching tier (Phrase -> AND) before merging windows so a single-word hit never
 *      suppresses a multi-word sibling clause;
 * 3. Non-stopword OR fallback (guarantees high recall without English stopword noise).
 */
function buildKeywordWindows(
  sections: ParsedSection[],
  keyword: string,
): KeywordSearchComputation {
  const { hasPipeOr, verbatimPhrase, clauses, allContentTerms } =
    parseKeywordClauses(keyword);
  if (clauses.length === 0 || allContentTerms.length === 0) {
    return {
      terms: [],
      matchedTerms: [],
      totalMatchedLines: 0,
      windows: [],
    };
  }

  const sectionLinesCache = sections.map((section) => {
    const lines = getSectionLines(section);
    return {
      section,
      lines,
      normLines: lines.map((l) => normalizeForKeywordMatch(l)),
    };
  });

  const evaluateTier = (
    matchLine: (normLine: string) => string[],
  ): {
    slices: KeywordWindowSlice[];
    matchedTerms: string[];
    totalMatchedLines: number;
  } => {
    const slices: KeywordWindowSlice[] = [];
    const matchedTermsOrdered: string[] = [];
    const matchedTermSet = new Set<string>();
    let totalMatchedLines = 0;

    for (const { section, lines, normLines } of sectionLinesCache) {
      const hitIndices: number[] = [];

      for (let i = 0; i < lines.length; i++) {
        const normLine = normLines[i];
        if (!normLine) {
          continue;
        }
        const hits = matchLine(normLine);
        if (hits.length > 0) {
          hitIndices.push(i);
          totalMatchedLines += 1;
          for (const h of hits) {
            if (!matchedTermSet.has(h)) {
              matchedTermSet.add(h);
              matchedTermsOrdered.push(h);
            }
          }
        }
      }

      if (hitIndices.length === 0) {
        continue;
      }

      // Merge overlapping [start, end] line ranges
      const ranges: Array<[number, number]> = [];
      for (const hit of hitIndices) {
        const start = Math.max(0, hit - KEYWORD_CONTEXT_RADIUS_LINES);
        const end = Math.min(lines.length - 1, hit + KEYWORD_CONTEXT_RADIUS_LINES);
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
          lines: lines.slice(start, end + 1),
          windowIndex: idx,
        });
      });
    }

    return {
      slices,
      matchedTerms: matchedTermsOrdered,
      totalMatchedLines,
    };
  };

  // Tier 0: Verbatim comma-containing title/quote phrase match before splitting on `,`
  if (verbatimPhrase) {
    const verbatimTier = evaluateTier((normLine) =>
      lineMatchesNormalizedPhrase(normLine, verbatimPhrase.normalized)
        ? [verbatimPhrase.raw]
        : [],
    );
    if (verbatimTier.totalMatchedLines > 0) {
      return {
        terms: [verbatimPhrase.raw],
        matchedTerms: verbatimTier.matchedTerms,
        totalMatchedLines: verbatimTier.totalMatchedLines,
        windows: verbatimTier.slices,
      };
    }
  }

  const clauseMatchesPhrase = (
    normLine: string,
    clause: ParsedKeywordClause,
  ): boolean => {
    const singleToken =
      clause.contentTerms.length === 1 && !/\s/.test(clause.normalizedPhrase)
        ? clause.contentTerms[0]
        : null;
    return singleToken
      ? lineMatchesNormalizedToken(normLine, singleToken)
      : lineMatchesNormalizedPhrase(normLine, clause.normalizedPhrase);
  };

  // Explicit `|` OR mode: evaluate each clause at its own best tier (Phrase -> AND)
  // so a single-word match in one clause does not suppress a multi-word AND hit in a sibling clause.
  if (hasPipeOr && clauses.length > 1) {
    const clauseModes = clauses.map((clause) => {
      const hasPhraseHit = sectionLinesCache.some(({ normLines }) =>
        normLines.some((nl) => nl && clauseMatchesPhrase(nl, clause)),
      );
      if (hasPhraseHit) {
        return { clause, mode: 'phrase' as const };
      }
      if (clause.contentTerms.length >= 2) {
        const hasAndHit = sectionLinesCache.some(({ normLines }) =>
          normLines.some(
            (nl) =>
              nl &&
              clause.contentTerms.every((t) => lineMatchesNormalizedToken(nl, t)),
          ),
        );
        if (hasAndHit) {
          return { clause, mode: 'and' as const };
        }
      }
      return { clause, mode: 'none' as const };
    });

    if (clauseModes.some((cm) => cm.mode !== 'none')) {
      const combinedPipeTier = evaluateTier((normLine) => {
        const hits: string[] = [];
        for (const { clause, mode } of clauseModes) {
          if (mode === 'phrase' && clauseMatchesPhrase(normLine, clause)) {
            hits.push(clause.rawPhrase);
          } else if (
            mode === 'and' &&
            clause.contentTerms.every((t) =>
              lineMatchesNormalizedToken(normLine, t),
            )
          ) {
            for (const t of clause.contentTerms) {
              hits.push(t.raw);
            }
          }
        }
        return hits;
      });
      if (combinedPipeTier.totalMatchedLines > 0) {
        return {
          terms: clauses.map((c) => c.rawPhrase),
          matchedTerms: combinedPipeTier.matchedTerms,
          totalMatchedLines: combinedPipeTier.totalMatchedLines,
          windows: combinedPipeTier.slices,
        };
      }
    }
  }

  // Tier 1: Exact phrase match (for multi-word clauses or explicit OR phrases)
  const hasMultiWordClause = clauses.some(
    (c) => c.contentTerms.length > 1 || /\s/.test(c.normalizedPhrase),
  );
  if (hasMultiWordClause) {
    const phraseTier = evaluateTier((normLine) => {
      const hits: string[] = [];
      for (const clause of clauses) {
        if (clauseMatchesPhrase(normLine, clause)) {
          hits.push(clause.rawPhrase);
        }
      }
      return hits;
    });
    if (phraseTier.totalMatchedLines > 0) {
      return {
        terms: clauses.map((c) => c.rawPhrase),
        matchedTerms: phraseTier.matchedTerms,
        totalMatchedLines: phraseTier.totalMatchedLines,
        windows: phraseTier.slices,
      };
    }

    // Tier 2: Multi-word AND match (all non-stopword content terms in a clause on the same line)
    const andClauses = clauses.filter((c) => c.contentTerms.length >= 2);
    if (andClauses.length > 0) {
      const andTier = evaluateTier((normLine) => {
        const hits: string[] = [];
        for (const clause of andClauses) {
          if (
            clause.contentTerms.every((term) =>
              lineMatchesNormalizedToken(normLine, term),
            )
          ) {
            for (const term of clause.contentTerms) {
              hits.push(term.raw);
            }
          }
        }
        return hits;
      });
      if (andTier.totalMatchedLines > 0) {
        return {
          terms: allContentTerms.map((t) => t.raw),
          matchedTerms: andTier.matchedTerms,
          totalMatchedLines: andTier.totalMatchedLines,
          windows: andTier.slices,
        };
      }
    }
  }

  // Tier 3: Filtered content-term OR fallback
  const orTier = evaluateTier((normLine) => {
    const hits: string[] = [];
    for (const term of allContentTerms) {
      if (lineMatchesNormalizedToken(normLine, term)) {
        hits.push(term.raw);
      }
    }
    return hits;
  });

  return {
    terms: allContentTerms.map((t) => t.raw),
    matchedTerms: orTier.matchedTerms,
    totalMatchedLines: orTier.totalMatchedLines,
    windows: orTier.slices,
  };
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
 * Finds primary lore/description body section(s) on a short item/weapon/artifact entry
 * when the caller only requested `__lead__` (prevents missed `s1`/`s4` lore text even when
 * metadata tables like `Other Languages` or weapon ascension tables push total page tokens > 600).
 */
function detectShortEntryBodySubsections(page: ParsedPage): ParsedSection[] {
  if (page.is_disambiguation) {
    return [];
  }

  const lead = page.sections.find((s) => s.section_id === '__lead__');
  if (!lead) {
    return [];
  }

  const candidates = page.sections.filter(
    (s) =>
      s.section_id !== '__lead__' &&
      s.content.trim().length > 0 &&
      !SHORT_ENTRY_NON_BODY_HEADING_PATTERN.test(s.heading.trim()),
  );
  if (candidates.length === 0) {
    return [];
  }

  const l1Candidates = candidates.filter(
    (s) => s.provenance === 'ingame_text_transcribed',
  );

  // 1. Primary lore carrier pages (item/weapon/artifact): ignore metadata/stats bloat
  // and auto-include compact L1 description/story sections when lead is concise (<160 tok).
  if (
    (page.page_type === 'item' ||
      page.page_type === 'weapon' ||
      page.page_type === 'artifact') &&
    lead.estimated_tokens < SHORT_ENTRY_CARRIER_LEAD_MAX_TOKENS &&
    l1Candidates.length > 0
  ) {
    const l1Tokens = l1Candidates.reduce((sum, s) => sum + s.estimated_tokens, 0);
    if (l1Tokens <= SHORT_ENTRY_CARRIER_L1_MAX_TOKENS) {
      return l1Candidates;
    }
  }

  // 2. Generic short entries: measure body sections (excluding metadata/navigation headings)
  const substantiveTokens =
    lead.estimated_tokens +
    candidates.reduce((sum, s) => sum + s.estimated_tokens, 0);
  if (
    lead.estimated_tokens >= SHORT_ENTRY_LEAD_MAX_TOKENS ||
    substantiveTokens >= SHORT_ENTRY_TOTAL_MAX_TOKENS
  ) {
    return [];
  }

  if (l1Candidates.length > 0) {
    return l1Candidates;
  }

  // Otherwise surface the first substantive H2 body section (e.g. s1)
  return candidates.slice(0, 1);
}

/**
 * Estimates serialized byte length of a `ReadEntrySectionsData` payload plus
 * a conservative reserve for the surrounding `ResponseEnvelope`.
 */
function estimateDataBytesWithEnvelopeReserve(
  data: ReadEntrySectionsData,
  maxBytes: number,
): number {
  return (
    Buffer.byteLength(JSON.stringify(data), 'utf8') +
    computeEnvelopeOverheadReserveBytes(maxBytes)
  );
}

/**
 * Reads bounded section content from a `ParsedPage` (zero raw HTML, cache-friendly),
 * supporting batch `section_ids`, `section_headings` direct resolution, line-level
 * multi-term OR `keyword` windowing, H3 `subsection_window` pagination, short-entry
 * `s1` expansion/hints, `max_tokens <= 6000` capping, `max_bytes <= 24576` total
 * JSON byte guard, and base64url `cursor` resumption.
 */
export function readParsedEntrySections(
  page: ParsedPage,
  input: ReadEntrySectionsInput,
  cacheInfo: CacheInfo,
): SectionReadResult {
  const hasSectionIds =
    Array.isArray(input.section_ids) && input.section_ids.length > 0;
  const hasSectionHeadings =
    Array.isArray(input.section_headings) && input.section_headings.length > 0;
  const hasKeyword =
    typeof input.keyword === 'string' && input.keyword.trim().length > 0;
  const hasCursor =
    typeof input.cursor === 'string' && input.cursor.trim().length > 0;

  if (!hasSectionIds && !hasSectionHeadings && !hasKeyword && !hasCursor) {
    throw new SectionReaderInputError(
      'Missing required section selector: provide at least one of `section_ids` (e.g. ["__lead__"] or ["s1"]), `section_headings` (e.g. ["History"]), `keyword`, or `cursor`. Use `section_ids: ["__lead__"]` for an entry overview or call `get_entry_outline` first.',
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
  const maxBytes = Math.min(
    HARD_MAX_BYTES_CAP,
    Math.max(MIN_MAX_BYTES, Math.floor(input.max_bytes ?? DEFAULT_MAX_BYTES)),
  );

  const includeCitations = input.include_citations ?? true;
  const includeChangeHistory = input.include_change_history ?? false;
  const includeInternalLinks = input.include_internal_links ?? false;
  const autoExpandShortEntry = input.auto_expand_short_entry ?? true;

  let cursorState: CursorPayload | null = null;
  if (hasCursor && input.cursor) {
    cursorState = decodeCursor(input.cursor.trim());
    if (cursorState.e !== page.entry_id) {
      throw new SectionReaderInputError(
        `Pagination cursor belongs to "${cursorState.e}", not "${page.entry_id}".`,
      );
    }
  }

  // Merge section_ids + resolved section_headings (deduplicated, preserving order)
  let resolvedInputSectionIds: string[] | undefined = cursorState?.s;
  if (!cursorState) {
    const mergedIds: string[] = [];
    const seenIds = new Set<string>();
    const addId = (id: string) => {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        mergedIds.push(id);
      }
    };

    if (hasSectionIds && input.section_ids) {
      for (const rawId of input.section_ids) {
        addId(rawId.trim());
      }
    }
    if (hasSectionHeadings && input.section_headings) {
      for (const heading of input.section_headings) {
        const resolved = resolveSectionIdByHeading(page, heading);
        if (resolved) {
          addId(resolved);
        }
      }
    }

    if (mergedIds.length > 0) {
      resolvedInputSectionIds = mergedIds;
    } else if (hasSectionHeadings && !hasKeyword) {
      const sample = page.sections
        .slice(0, 8)
        .map((s) => `${s.section_id}:${s.heading}`)
        .join(', ');
      throw new SectionReaderInputError(
        `None of the requested section_headings (${input.section_headings!.join(', ')}) matched on "${page.canonical_title}". Available sections include: ${sample}.`,
      );
    }
  }

  const effectiveSectionIds = resolvedInputSectionIds;
  const effectiveKeyword = cursorState?.k ?? input.keyword?.trim();
  const warnings: WarningItem[] = [];

  const returnedSections: SectionContentItem[] = [];
  // Tracks cursor coordinates & source blocks for each emitted section/window so final byte-guard
  // drops or trims can still emit an exact resumption `next_cursor` instead of silently losing text.
  const returnedSectionCursors: Array<{
    si: number;
    bo: number;
    blocks?: string[];
  }> = [];
  let requestedSectionIdsForCursor: string[] | undefined = effectiveSectionIds;
  let estimatedReturned = 0;
  let truncated = false;
  let truncatedByBytes = false;
  let hasMore = false;
  let nextCursor: string | null = null;
  let windowMode: PaginationInfo['window_mode'];
  let keywordMatchInfo: KeywordMatchInfo | undefined;
  let shortEntryHint: string | null = null;

  // Approximate remaining byte budget available for section content while building chunks
  // (exclude trimmable `change_history` here so section body gets priority; final guard trims change_history first).
  const basePayloadOverhead =
    computeEnvelopeOverheadReserveBytes(maxBytes) +
    Buffer.byteLength(
      JSON.stringify({
        entry_id: page.entry_id,
        title: page.title,
        canonical_title: page.canonical_title,
        url: page.url,
        attribution: page.attribution,
        cross_lang_titles: page.cross_lang_titles,
        cache_info: cacheInfo,
      }),
      'utf8',
    ) +
    280;
  const contentByteBudget = Math.max(400, maxBytes - basePayloadOverhead);
  let accumulatedContentBytes = 0;

  const projectLinks = (sec: ParsedSection) =>
    includeInternalLinks ? sec.internal_links : [];

  if (effectiveKeyword && effectiveKeyword.length > 0) {
    windowMode = 'keyword_window';
    const scopedSections =
      effectiveSectionIds && effectiveSectionIds.length > 0
        ? resolveTargetSections(page, effectiveSectionIds).sections
        : page.sections;

    const kwResult = buildKeywordWindows(scopedSections, effectiveKeyword);
    const windows = kwResult.windows;
    const startWindowIdx = cursorState?.bo ?? 0;

    if (windows.length === 0) {
      const sampleHeadings = page.sections
        .slice(0, 8)
        .map((s) => `${s.section_id}:${s.heading}`)
        .join(', ');
      warnings.push({
        code: 'NO_KEYWORD_MATCH',
        source: page.source_site,
        message: `No lines matched keyword "${effectiveKeyword}" in "${page.canonical_title}"${effectiveSectionIds?.length ? ` (scoped to ${effectiveSectionIds.join(', ')})` : ''}. Available sections (${page.sections.length} total): ${sampleHeadings}. Pick a section_id/section_heading directly or try an alternate term instead of retrying the same keyword.`,
      });
      keywordMatchInfo = {
        query: effectiveKeyword,
        matched_terms: [],
        matched_lines: 0,
        windows_returned: 0,
        truncated: false,
      };
    } else {
      for (let i = startWindowIdx; i < windows.length; i++) {
        const win = windows[i];
        if (!win) {
          continue;
        }

        const contentText = win.lines.join('\n');
        const cost = estimateTokens(contentText);
        const rawBytes =
          Buffer.byteLength(JSON.stringify(contentText), 'utf8') + 260;

        const exceedsTokens =
          returnedSections.length > 0 && estimatedReturned + cost > appliedCap;
        const exceedsBytes =
          returnedSections.length > 0 &&
          accumulatedContentBytes + rawBytes > contentByteBudget;

        if (exceedsTokens || exceedsBytes) {
          truncated = true;
          if (exceedsBytes) {
            truncatedByBytes = true;
          }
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
        }
        const remainingBytesForChunk = Math.max(
          400,
          contentByteBudget - accumulatedContentBytes - 260,
        );
        if (
          Buffer.byteLength(JSON.stringify(finalContent), 'utf8') >
          remainingBytesForChunk
        ) {
          finalContent = sliceTextToByteBudget(
            finalContent,
            remainingBytesForChunk,
          );
          finalTokens = estimateTokens(finalContent);
          sectionTruncated = true;
          truncated = true;
          truncatedByBytes = true;
        }

        if (sectionTruncated && i + 1 < windows.length) {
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
          internal_links: projectLinks(win.section),
        });
        returnedSectionCursors.push({ si: 0, bo: i });
        estimatedReturned += finalTokens;
        accumulatedContentBytes +=
          Buffer.byteLength(JSON.stringify(finalContent), 'utf8') + 260;

        if (sectionTruncated) {
          break;
        }
      }

      keywordMatchInfo = {
        query: effectiveKeyword,
        matched_terms: kwResult.matchedTerms,
        matched_lines: kwResult.totalMatchedLines,
        windows_returned: returnedSections.length,
        truncated: truncated || startWindowIdx + returnedSections.length < windows.length,
      };
    }
  } else {
    const requestedIds = [...(effectiveSectionIds ?? [])];

    // Short-entry protection (IMP-03): when requesting `__lead__` alone on a short item/weapon page,
    // automatically expand or hint the primary body section (e.g. `s1` 描述/故事) so lore isn't missed.
    if (
      !cursorState &&
      requestedIds.length === 1 &&
      requestedIds[0] === '__lead__'
    ) {
      const bodySubsections = detectShortEntryBodySubsections(page);
      if (bodySubsections.length > 0) {
        const labelList = bodySubsections
          .map((s) => `${s.section_id} (${s.heading})`)
          .join(', ');
        if (autoExpandShortEntry) {
          for (const sub of bodySubsections) {
            requestedIds.push(sub.section_id);
          }
          shortEntryHint = `Short entry detected: primary lore text resides in ${labelList} and was automatically included.`;
        } else {
          shortEntryHint = `Short entry detected: primary lore text resides in ${labelList}. Read those sections to retrieve the full in-game description/story.`;
        }
        warnings.push({
          code: 'SHORT_ENTRY_BODY_IN_SUBSECTION',
          source: page.source_site,
          message: shortEntryHint,
        });
      } else if (!page.is_disambiguation && page.sections.length > 1) {
        // Empty-shell lead fallback (e.g. BWIKI editorial copyright notice or multi-piece artifact lead):
        // surface available substantive section IDs/headings so callers don't guess blind keywords.
        const leadSec = page.sections.find((s) => s.section_id === '__lead__');
        if (leadSec && leadSec.estimated_tokens < EMPTY_SHELL_LEAD_MAX_TOKENS) {
          const substantiveSections = page.sections.filter(
            (s) =>
              s.section_id !== '__lead__' &&
              !SHORT_ENTRY_NON_BODY_HEADING_PATTERN.test(s.heading.trim()),
          );
          const hintPool =
            substantiveSections.length > 0
              ? substantiveSections
              : page.sections.filter((s) => s.section_id !== '__lead__');
          if (hintPool.length > 0) {
            const availableSample = hintPool
              .slice(0, 6)
              .map((s) => `${s.section_id}:${s.heading}`)
              .join(', ');
            shortEntryHint = `Lead section is a brief stub (${leadSec.estimated_tokens} tokens); main content resides in subsections: ${availableSample}. Read those sections via section_ids or section_headings.`;
            warnings.push({
              code: 'SHORT_ENTRY_BODY_IN_SUBSECTION',
              source: page.source_site,
              message: shortEntryHint,
            });
          }
        }
      }
    }

    const { sections: targetSections, expandedSubsections } =
      resolveTargetSections(page, requestedIds);
    requestedSectionIdsForCursor = requestedIds;

    if (targetSections.length === 0) {
      throw new SectionReaderInputError(
        `None of the requested sections (${requestedIds.join(', ')}) exist on "${page.canonical_title}". Call get_entry_outline to inspect valid section_ids.`,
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
            internal_links: projectLinks(sec),
          });
          returnedSectionCursors.push({ si: sIdx, bo: 0 });
          accumulatedContentBytes += 240;
        }
        continue;
      }

      const selectedBlocks: string[] = [];
      let sectionTokens = 0;
      let sectionBytes = 260;
      let sectionTruncated = false;
      let nextBlockIdx = blocks.length;

      for (let bIdx = firstBlockIdx; bIdx < blocks.length; bIdx++) {
        const block = blocks[bIdx];
        if (!block) {
          continue;
        }
        const blockCost = estimateTokens(block);
        const blockBytes = Buffer.byteLength(JSON.stringify(block), 'utf8') + 4;
        const remainingBudget = appliedCap - estimatedReturned - sectionTokens;
        const remainingBytes =
          contentByteBudget - accumulatedContentBytes - sectionBytes;

        if (blockCost <= remainingBudget && blockBytes <= remainingBytes) {
          selectedBlocks.push(block);
          sectionTokens += blockCost;
          sectionBytes += blockBytes;
          continue;
        }

        // If we haven't returned ANY non-empty tokens yet across the entire response,
        // emit a cleanly sliced chunk of this single oversized block so pagination advances.
        if (estimatedReturned === 0 && selectedBlocks.length === 0) {
          let sliced =
            blockCost > remainingBudget
              ? sliceOversizedBlock(block, Math.max(100, remainingBudget))
              : block;
          if (
            Buffer.byteLength(JSON.stringify(sliced), 'utf8') >
            Math.max(400, remainingBytes)
          ) {
            sliced = sliceTextToByteBudget(sliced, Math.max(400, remainingBytes));
            truncatedByBytes = true;
          }
          selectedBlocks.push(sliced);
          sectionTokens += estimateTokens(sliced);
          sectionBytes += Buffer.byteLength(JSON.stringify(sliced), 'utf8') + 4;
          sectionTruncated = true;
          nextBlockIdx = bIdx + 1;
          break;
        }

        if (blockBytes > remainingBytes) {
          truncatedByBytes = true;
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
          internal_links: projectLinks(sec),
        });
        returnedSectionCursors.push({
          si: sIdx,
          bo: firstBlockIdx,
          blocks: selectedBlocks,
        });
        estimatedReturned += actualTokens;
        accumulatedContentBytes += sectionBytes;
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

  let citations = includeCitations
    ? collectReferencedCitations(page, returnedSections)
    : [];

  let changeHistory = includeChangeHistory ? [...page.change_history] : [];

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

  const buildData = (currentResponseBytes: number): ReadEntrySectionsData => ({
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
    token_budget: {
      requested: requestedTokens,
      applied_cap: appliedCap,
      estimated_returned: estimatedReturned,
      truncated,
    },
    pagination: {
      has_more: hasMore,
      next_cursor: nextCursor,
      window_mode: windowMode,
    },
    sections: returnedSections,
    citations,
    change_history: changeHistory,
    response_bytes: currentResponseBytes,
    ...(keywordMatchInfo ? { keyword_match_info: keywordMatchInfo } : {}),
    ...(shortEntryHint ? { short_entry_hint: shortEntryHint } : {}),
    cache_info: cacheInfo,
  });

  // Final full-payload byte guard (covers citations, internal_links if enabled, change_history & metadata)
  let trimmedMetadataOnly = false;
  let data = buildData(0);
  if (estimateDataBytesWithEnvelopeReserve(data, maxBytes) > maxBytes) {
    const hadBodyTruncationBeforeGuard = truncated;
    truncated = true;
    truncatedByBytes = true;

    // 1. Trim trailing citations first (keeps section body intact where possible)
    while (
      citations.length > 0 &&
      estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) > maxBytes
    ) {
      citations = citations.slice(0, citations.length - 1);
    }

    // 1b. Trim trailing change_history entries before dropping or emptying sections
    while (
      changeHistory.length > 0 &&
      estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) > maxBytes
    ) {
      changeHistory = changeHistory.slice(0, changeHistory.length - 1);
    }

    // 2. If internal_links were explicitly requested and still over budget, trim trailing links
    if (
      includeInternalLinks &&
      estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) > maxBytes
    ) {
      for (let idx = returnedSections.length - 1; idx >= 0; idx--) {
        const sec = returnedSections[idx];
        if (!sec || sec.internal_links.length === 0) {
          continue;
        }
        sec.internal_links = [];
        if (estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) <= maxBytes) {
          break;
        }
      }
    }

    if (
      !hadBodyTruncationBeforeGuard &&
      estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) <= maxBytes
    ) {
      trimmedMetadataOnly = true;
    }

    // 3. If still over budget, drop trailing sections (keeping at least 1 section)
    // and update `has_more` / `next_cursor` so dropped sections are never silently lost.
    let earliestDroppedCursor: { si: number; bo: number } | null = null;
    while (
      returnedSections.length > 1 &&
      estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) > maxBytes
    ) {
      const removed = returnedSections.pop();
      const droppedPos = returnedSectionCursors.pop();
      if (droppedPos) {
        earliestDroppedCursor = droppedPos;
      }
      if (removed) {
        estimatedReturned = Math.max(0, estimatedReturned - removed.estimated_tokens);
      }
    }

    if (earliestDroppedCursor) {
      hasMore = true;
      nextCursor = encodeCursor({
        v: 1,
        e: page.entry_id,
        r: page.revision_id,
        m: windowMode,
        ...(requestedSectionIdsForCursor
          ? { s: requestedSectionIdsForCursor }
          : {}),
        ...(effectiveKeyword ? { k: effectiveKeyword } : {}),
        si: earliestDroppedCursor.si,
        bo: earliestDroppedCursor.bo,
      });
    }

    // 4. If single remaining section still exceeds maxBytes, drop trailing blocks first
    // (preserving an exact block-level next_cursor) before slicing block 0 in place.
    if (
      returnedSections.length === 1 &&
      estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) > maxBytes
    ) {
      const only = returnedSections[0]!;
      const onlyMeta = returnedSectionCursors[0];
      if (
        windowMode !== 'keyword_window' &&
        onlyMeta?.blocks &&
        onlyMeta.blocks.length > 1
      ) {
        const keptBlocks = [...onlyMeta.blocks];
        while (
          keptBlocks.length > 1 &&
          estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) > maxBytes
        ) {
          keptBlocks.pop();
          only.content = keptBlocks.join('\n\n');
          only.estimated_tokens = estimateTokens(only.content);
          only.truncated = true;
          estimatedReturned = only.estimated_tokens;
        }
        if (keptBlocks.length < onlyMeta.blocks.length) {
          hasMore = true;
          nextCursor = encodeCursor({
            v: 1,
            e: page.entry_id,
            r: page.revision_id,
            m: windowMode,
            ...(requestedSectionIdsForCursor
              ? { s: requestedSectionIdsForCursor }
              : {}),
            si: onlyMeta.si,
            bo: onlyMeta.bo + keptBlocks.length,
          });
        }
      }

      if (estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) > maxBytes) {
        const excess =
          estimateDataBytesWithEnvelopeReserve(buildData(0), maxBytes) - maxBytes;
        const currentContentBytes = Buffer.byteLength(
          JSON.stringify(only.content),
          'utf8',
        );
        const targetContentBytes = Math.max(0, currentContentBytes - excess - 64);
        only.content = sliceTextToByteBudget(only.content, targetContentBytes);
        only.estimated_tokens = estimateTokens(only.content);
        only.truncated = true;
        estimatedReturned = only.estimated_tokens;
      }
    }

    if (keywordMatchInfo) {
      keywordMatchInfo = {
        ...keywordMatchInfo,
        windows_returned: returnedSections.length,
        truncated: true,
      };
    }
  }

  if (truncated) {
    const budgetLabel = truncatedByBytes
      ? `${maxBytes}-byte / ${appliedCap}-token`
      : `${appliedCap}-token`;
    warnings.push({
      code: 'CONTENT_TRUNCATED_BY_BUDGET',
      source: page.source_site,
      message: hasMore
        ? `Returned payload reached the ${budgetLabel} budget and was truncated. Pass pagination.next_cursor to read the next window.`
        : trimmedMetadataOnly
          ? `Section text is complete; trailing citations/metadata were trimmed to stay within the ${maxBytes}-byte budget (set include_citations=false to preserve more budget).`
          : `Single section or keyword window exceeded the ${budgetLabel} budget and was truncated in place. Narrow with a more specific keyword, or retry with include_citations=false and higher max_bytes (up to ${HARD_MAX_BYTES_CAP}).`,
    });
  }

  data = buildData(0);
  data.response_bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
  return { data, warnings };
}
