import type { SourceSite, WikiLinkTarget } from '../contracts/v1.js';
import { validateBwikiPageUrl } from '../http/bwiki-whitelist.js';
import { normalizeInlineText, normalizeWikiTitle } from './text-utils.js';

const FANDOM_ORIGIN = 'https://genshin-impact.fandom.com';
const FANDOM_WIKI_PREFIX = '/wiki/';

const FANDOM_DISALLOWED_NAMESPACES = new Set<string>([
  'file',
  'image',
  'category',
  'special',
  'template',
  'template_talk',
  'template talk',
  'user',
  'user_talk',
  'user talk',
  'user_blog',
  'user blog',
  'talk',
  'help',
  'help_talk',
  'help talk',
  'module',
  'module_talk',
  'module talk',
  'mediawiki',
  'mediawiki_talk',
  'forum',
  'message_wall',
  'message wall',
  'thread',
  'board',
  'genshin_impact_wiki',
  'genshin impact wiki',
  'project',
]);

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function encodeWikiPathSegments(title: string, spaceChar: '_' | ' '): string {
  const formatted = spaceChar === '_' ? title.replace(/ /g, '_') : title;
  return formatted
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Builds a canonical section URL with an encoded fragment when `anchor` is non-empty.
 */
export function buildSectionUrl(baseUrl: string, anchor: string): string {
  const cleanAnchor = anchor.trim();
  if (!cleanAnchor) {
    return baseUrl;
  }
  const strippedBase = baseUrl.split('#', 1)[0] ?? baseUrl;
  return `${strippedBase}#${encodeURIComponent(cleanAnchor)}`;
}

/**
 * Validates and normalizes an internal Fandom `/wiki/<Title>` link into a `WikiLinkTarget`.
 * Rejects non-main namespaces, query strings, external domains, and traversal patterns.
 */
export function parseFandomLinkTarget(
  rawHref: string,
  rawLabel: string,
): WikiLinkTarget | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) {
    return null;
  }

  let pathname: string;
  let rawAnchor: string | null = null;

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.origin !== FANDOM_ORIGIN || parsed.search.length > 0) {
      return null;
    }
    pathname = parsed.pathname;
    rawAnchor = parsed.hash ? parsed.hash.slice(1) : null;
  } else if (trimmed.startsWith('/')) {
    const [beforeHash, hashPart] = trimmed.split('#', 2);
    if (!beforeHash || beforeHash.includes('?')) {
      return null;
    }
    pathname = beforeHash;
    rawAnchor = hashPart ?? null;
  } else {
    return null;
  }

  if (!pathname.startsWith(FANDOM_WIKI_PREFIX)) {
    return null;
  }

  const rawTitle = pathname.slice(FANDOM_WIKI_PREFIX.length);
  const decoded = safeDecode(rawTitle);
  if (!decoded || decoded.includes('..') || decoded.includes('\\')) {
    return null;
  }

  const normalizedTitle = normalizeWikiTitle(decoded);
  if (!normalizedTitle) {
    return null;
  }

  const colonMatch = normalizedTitle.match(/^([^:/]+):/);
  if (colonMatch && colonMatch[1]) {
    if (FANDOM_DISALLOWED_NAMESPACES.has(colonMatch[1].trim().toLowerCase())) {
      return null;
    }
  }

  const decodedAnchor =
    rawAnchor && rawAnchor.length > 0 ? safeDecode(rawAnchor) : null;
  const targetSection =
    decodedAnchor && decodedAnchor.trim().length > 0
      ? normalizeInlineText(decodedAnchor.replace(/_/g, ' '))
      : null;

  const baseUrl = `${FANDOM_ORIGIN}${FANDOM_WIKI_PREFIX}${encodeWikiPathSegments(
    normalizedTitle,
    '_',
  )}`;
  const url =
    decodedAnchor && decodedAnchor.trim().length > 0
      ? `${baseUrl}#${encodeURIComponent(decodedAnchor)}`
      : baseUrl;

  const label = normalizeInlineText(rawLabel) || normalizedTitle;

  return {
    label,
    target_title: normalizedTitle,
    target_section: targetSection,
    source_site: 'fandom',
    url,
  };
}

/**
 * Validates and normalizes an internal BWIKI `/ys/<Title>` link through the
 * single authoritative BWIKI main-namespace path whitelist gatekeeper.
 */
export function parseBwikiLinkTarget(
  rawHref: string,
  rawLabel: string,
): WikiLinkTarget | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) {
    return null;
  }

  // Only accept absolute BWIKI URLs or `/ys/...` relative links
  if (
    !/^https?:\/\/wiki\.biligame\.com\/ys\//i.test(trimmed) &&
    !trimmed.startsWith('/ys/')
  ) {
    return null;
  }

  try {
    const validated = validateBwikiPageUrl(trimmed);
    const label = normalizeInlineText(rawLabel) || validated.title;
    const url = validated.anchor
      ? `${validated.canonicalUrl}#${encodeURIComponent(validated.anchor)}`
      : validated.canonicalUrl;

    return {
      label,
      target_title: validated.title,
      target_section: validated.anchor,
      source_site: 'bwiki',
      url,
    };
  } catch {
    return null;
  }
}

/**
 * Site-aware internal link validator and normalizer.
 */
export function parseInternalWikiLink(
  sourceSite: SourceSite,
  rawHref: string,
  rawLabel: string,
): WikiLinkTarget | null {
  return sourceSite === 'bwiki'
    ? parseBwikiLinkTarget(rawHref, rawLabel)
    : parseFandomLinkTarget(rawHref, rawLabel);
}

/**
 * Deduplicates `WikiLinkTarget[]` by canonical URL while preserving appearance order.
 */
export function dedupeWikiLinks(links: WikiLinkTarget[]): WikiLinkTarget[] {
  const seen = new Set<string>();
  const result: WikiLinkTarget[] = [];
  for (const link of links) {
    if (seen.has(link.url)) {
      continue;
    }
    seen.add(link.url);
    result.push(link);
  }
  return result;
}
