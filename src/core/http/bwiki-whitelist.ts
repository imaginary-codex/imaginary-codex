const BWIKI_ORIGIN = 'https://wiki.biligame.com';
const BWIKI_YS_PREFIX = '/ys/';

/**
 * Non-main MediaWiki namespaces disallowed by BWIKI page path policy.
 * Matched case-insensitively after URL decoding and colon normalization.
 */
const DISALLOWED_NAMESPACES = new Set<string>([
  '特殊',
  'special',
  '模板',
  'template',
  '模板讨论',
  'template_talk',
  'template talk',
  '文件',
  'file',
  '文件讨论',
  'file_talk',
  'file talk',
  '图像',
  'image',
  'image_talk',
  'image talk',
  '媒体',
  'media',
  '用户',
  'user',
  '用户讨论',
  'user_talk',
  'user talk',
  'mediawiki',
  'mediawiki_talk',
  'mediawiki talk',
  '分类',
  'category',
  '分类讨论',
  'category_talk',
  'category talk',
  '模块',
  'module',
  '模块讨论',
  'module_talk',
  'module talk',
  '讨论',
  'talk',
  '帮助',
  'help',
  '帮助讨论',
  'help_talk',
  'help talk',
  'widget',
  'widget_talk',
  'widget talk',
  '项目',
  'project',
  'project_talk',
  'project talk',
]);

const FORBIDDEN_SCRIPT_OR_PATH_PATTERNS: RegExp[] = [
  /(?:^|\/)index\.php(?:$|[/?#])/i,
  /(?:^|\/)load\.php(?:$|[/?#])/i,
  /(?:^|\/)api\.php(?:$|[/?#])/i,
  /(?:^|\/)skins(?:$|\/)/i,
  /(?:^|\/)\.\.(?:$|\/)/,
  /\\/,
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F]/,
];

const FORBIDDEN_QUERY_PARAM_PATTERNS: RegExp[] = [
  /(?:^|[?&/])diff=/i,
  /(?:^|[?&/])oldid=/i,
  /(?:^|[?&/])action=/i,
  /(?:^|[?&/])bililogin=/i,
  /(?:^|[?&/])printable=/i,
  /(?:^|[?&/])veaction=/i,
  /(?:^|[?&/])curid=/i,
];

export class BwikiPathWhitelistError extends Error {
  public readonly code = 'PATH_BLOCKED_BY_WHITELIST' as const;
  public readonly rawInput: string;

  constructor(rawInput: string, reason: string) {
    super(`Blocked BWIKI path (${reason}): ${rawInput}`);
    this.name = 'BwikiPathWhitelistError';
    this.rawInput = rawInput;
  }
}

export interface ValidatedBwikiTarget {
  canonicalUrl: string;
  title: string;
  anchor: string | null;
}

function safeDecodeBounded(value: string, maxPasses = 2): string {
  let current = value;
  for (let i = 0; i < maxPasses; i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) {
        break;
      }
      current = next;
    } catch {
      throw new BwikiPathWhitelistError(value, 'malformed percent-encoding');
    }
  }
  return current;
}

function assertCleanSegment(decodedTitle: string, rawInput: string): void {
  if (!decodedTitle || decodedTitle.trim().length === 0) {
    throw new BwikiPathWhitelistError(rawInput, 'empty title');
  }
  if (decodedTitle.startsWith('/') || decodedTitle.endsWith('/')) {
    throw new BwikiPathWhitelistError(rawInput, 'leading or trailing slash');
  }
  if (decodedTitle.startsWith(':') || decodedTitle.startsWith('：')) {
    throw new BwikiPathWhitelistError(rawInput, 'leading namespace colon');
  }
  if (decodedTitle.includes('?') || decodedTitle.includes('#')) {
    throw new BwikiPathWhitelistError(
      rawInput,
      'embedded query or fragment character in title',
    );
  }
  for (const pattern of FORBIDDEN_SCRIPT_OR_PATH_PATTERNS) {
    if (pattern.test(decodedTitle)) {
      throw new BwikiPathWhitelistError(
        rawInput,
        `disallowed script or traversal pattern (${pattern.source})`,
      );
    }
  }
  for (const pattern of FORBIDDEN_QUERY_PARAM_PATTERNS) {
    if (pattern.test(decodedTitle)) {
      throw new BwikiPathWhitelistError(
        rawInput,
        `disallowed query parameter marker (${pattern.source})`,
      );
    }
  }

  // Check MediaWiki non-main namespace prefix (supports ASCII ':' and fullwidth '：')
  const colonMatch = decodedTitle.match(/^([^:：/]+)[:：]/);
  if (colonMatch && colonMatch[1]) {
    const prefix = colonMatch[1].trim().toLowerCase();
    if (DISALLOWED_NAMESPACES.has(prefix)) {
      throw new BwikiPathWhitelistError(
        rawInput,
        `disallowed namespace prefix "${colonMatch[1]}"`,
      );
    }
  }
}

function encodeBwikiTitlePath(title: string): string {
  return title
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Validates and normalizes a BWIKI main-namespace page URL, relative `/ys/...` path,
 * or bare article title. All BWIKI page reads, disambiguation jumps, and internal link
 * extractions MUST pass through this single gatekeeper.
 */
export function validateBwikiPageUrl(rawUrlOrTitle: string): ValidatedBwikiTarget {
  const trimmed = rawUrlOrTitle.trim();
  if (!trimmed) {
    throw new BwikiPathWhitelistError(rawUrlOrTitle, 'empty input');
  }

  let rawTitlePart: string;
  let rawAnchor: string | null = null;

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new BwikiPathWhitelistError(rawUrlOrTitle, 'invalid URL');
    }

    if (parsed.origin !== BWIKI_ORIGIN) {
      throw new BwikiPathWhitelistError(
        rawUrlOrTitle,
        `disallowed origin "${parsed.origin}"`,
      );
    }
    if (parsed.search && parsed.search.length > 0) {
      throw new BwikiPathWhitelistError(
        rawUrlOrTitle,
        `non-empty query string "${parsed.search}"`,
      );
    }
    if (!parsed.pathname.startsWith(BWIKI_YS_PREFIX)) {
      throw new BwikiPathWhitelistError(
        rawUrlOrTitle,
        `pathname outside ${BWIKI_YS_PREFIX}`,
      );
    }

    rawTitlePart = parsed.pathname.slice(BWIKI_YS_PREFIX.length);
    rawAnchor = parsed.hash ? parsed.hash.slice(1) : null;
  } else if (trimmed.startsWith('/')) {
    if (!trimmed.startsWith(BWIKI_YS_PREFIX)) {
      throw new BwikiPathWhitelistError(
        rawUrlOrTitle,
        `relative path outside ${BWIKI_YS_PREFIX}`,
      );
    }
    const [beforeHash, hashPart] = trimmed.split('#', 2);
    if (!beforeHash || beforeHash.includes('?')) {
      throw new BwikiPathWhitelistError(
        rawUrlOrTitle,
        'query string disallowed on BWIKI page paths',
      );
    }
    rawTitlePart = beforeHash.slice(BWIKI_YS_PREFIX.length);
    rawAnchor = hashPart ?? null;
  } else {
    // Bare title (optionally with #anchor)
    const [beforeHash, hashPart] = trimmed.split('#', 2);
    if (!beforeHash || beforeHash.includes('?')) {
      throw new BwikiPathWhitelistError(
        rawUrlOrTitle,
        'query string disallowed in BWIKI page title',
      );
    }
    rawTitlePart = beforeHash;
    rawAnchor = hashPart ?? null;
  }

  const decodedTitle = safeDecodeBounded(rawTitlePart, 2).trim();
  assertCleanSegment(decodedTitle, rawUrlOrTitle);

  const normalizedTitle = decodedTitle
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Re-validate after underscore/whitespace normalization so variants like `User__talk:X`
  // or `_:Special:Search` cannot bypass namespace or leading-colon checks.
  assertCleanSegment(normalizedTitle, rawUrlOrTitle);
  const decodedAnchor =
    rawAnchor !== null && rawAnchor.length > 0
      ? safeDecodeBounded(rawAnchor, 2)
      : null;

  const canonicalUrl = `${BWIKI_ORIGIN}${BWIKI_YS_PREFIX}${encodeBwikiTitlePath(
    normalizedTitle,
  )}`;

  return {
    canonicalUrl,
    title: normalizedTitle,
    anchor: decodedAnchor,
  };
}

export function isAllowedBwikiPageUrl(rawUrlOrTitle: string): boolean {
  try {
    validateBwikiPageUrl(rawUrlOrTitle);
    return true;
  } catch {
    return false;
  }
}
