/**
 * Deterministic text normalization, invisible character stripping,
 * HTML entity decoding for citations, and lightweight token estimation.
 */

const INVISIBLE_CHARS_REGEX = /[\u00AD\u200B-\u200F\uFEFF\u202A-\u202E]/g;

const NUMERIC_INVISIBLE_ENTITIES_REGEX =
  /&#(?:173|8203|8204|8205|8206|8207|65279|8234|8235|8236|8237|8238);|&#x(?:0*ad|200[b-f]|feff|202[a-e]);/gi;

const CITE_NOTE_ENTITY_REGEX = /cite(?:&#95;|&#x0*5f;)note-/gi;
const CITE_REF_ENTITY_REGEX = /cite(?:&#95;|&#x0*5f;)ref-/gi;

const CJK_CHAR_REGEX =
  /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g;

/**
 * Decodes Fandom's `cite&#95;note-` / `cite&#95;ref-` HTML entities and strips
 * numeric invisible character entities before DOM parsing so citation IDs
 * and text match deterministically.
 */
export function preprocessRawHtml(rawHtml: string): string {
  return rawHtml
    .replace(CITE_NOTE_ENTITY_REGEX, 'cite_note-')
    .replace(CITE_REF_ENTITY_REGEX, 'cite_ref-')
    .replace(NUMERIC_INVISIBLE_ENTITIES_REGEX, '');
}

/**
 * Decodes `cite&#95;note-` / `cite&#95;ref-` and numeric underscore entities
 * inside an individual anchor or fragment string.
 */
export function decodeCitationId(rawId: string): string {
  return stripInvisibleChars(rawId)
    .replace(CITE_NOTE_ENTITY_REGEX, 'cite_note-')
    .replace(CITE_REF_ENTITY_REGEX, 'cite_ref-')
    .replace(/&#95;|&#x0*5f;/gi, '_')
    .trim();
}

/**
 * Strips soft hyphens, zero-width characters, BOM, and bidirectional control characters.
 */
export function stripInvisibleChars(text: string): string {
  return text.replace(INVISIBLE_CHARS_REGEX, '');
}

/**
 * Normalizes line endings, collapses excess horizontal spaces on each line,
 * and caps consecutive blank lines at one blank line.
 */
export function normalizeWhitespace(text: string): string {
  const cleaned = stripInvisibleChars(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00A0/g, ' ');

  const lines = cleaned.split('\n').map((line) => {
    const leadingSpaces = line.match(/^(\s*)/)?.[1] ?? '';
    const indent = leadingSpaces.replace(/\t/g, '  ');
    const body = line.trim().replace(/[ \t]{2,}/g, ' ');
    return body.length > 0 ? `${indent}${body}` : '';
  });

  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Collapses all whitespace runs into a single space for inline labels/headings.
 */
export function normalizeInlineText(text: string): string {
  return stripInvisibleChars(text)
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes wiki title whitespace and underscores without altering semantic characters.
 */
export function normalizeWikiTitle(title: string): string {
  return normalizeInlineText(title.replace(/_/g, ' '));
}

/**
 * Normalizes fullwidth/halfwidth middle dots (`・` / `·` / `•`) to `·`
 * for cross-language and alias comparison.
 */
export function normalizeMiddleDot(text: string): string {
  return normalizeInlineText(text).replace(/[・•∙]/g, '·');
}

/**
 * Lightweight, deterministic token estimator requiring zero external tokenizer models.
 * Conservatively overestimates slightly so returned chunks stay strictly within budget.
 */
export function estimateTokens(text: string): number {
  const cleaned = stripInvisibleChars(text).trim();
  if (!cleaned) {
    return 0;
  }

  const cjkMatches = cleaned.match(CJK_CHAR_REGEX);
  const cjkChars = cjkMatches ? cjkMatches.length : 0;

  const nonCjkText = cleaned.replace(CJK_CHAR_REGEX, ' ');
  const nonCjkWords = nonCjkText.split(/\s+/).filter(Boolean).length;

  return Math.max(1, Math.ceil(cjkChars * 0.7 + nonCjkWords * 1.3));
}

/**
 * Truncates a summary string cleanly to at most `maxChars` characters.
 */
export function truncateSummary(text: string, maxChars: number): string {
  const normalized = normalizeWhitespace(text);
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 3) {
    return normalized.slice(0, maxChars);
  }
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}
