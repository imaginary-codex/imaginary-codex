import type { CheerioAPI } from 'cheerio';
import type {
  ChangeHistoryItem,
  CrossLangTitles,
  SourceSite,
  WikiLinkTarget,
} from '../contracts/v1.js';
import { validateBwikiPageUrl } from '../http/bwiki-whitelist.js';
import { dedupeWikiLinks, parseInternalWikiLink } from './links.js';
import {
  normalizeInlineText,
  normalizeMiddleDot,
  normalizeWikiTitle,
} from './text-utils.js';

export interface BwikiRlconfMetadata {
  revisionId: number | null;
  categories: string[];
  title: string | null;
}

export interface ExtractedDocumentMetadata {
  revisionId: number | null;
  revisionTimestamp: string | null;
  canonicalTitle: string | null;
  categories: string[];
  gameVersion: string | null;
  changeHistory: ChangeHistoryItem[];
  crossLangTitles: CrossLangTitles | null;
  hasBeiluBreadcrumb: boolean;
  isUnreleasedSummaryPage: boolean;
  hasDisambiguationMarker: boolean;
}

const FANDOM_ORIGIN = 'https://genshin-impact.fandom.com';

/**
 * Extracts `RLCONF` metadata (`wgRevisionId`, `wgCategories`, `wgTitle`) from
 * BWIKI HTML `<script>` blocks before scripts are stripped by the sanitizer.
 */
export function extractBwikiRlconf($: CheerioAPI): BwikiRlconfMetadata {
  let revisionId: number | null = null;
  let categories: string[] = [];
  let title: string | null = null;

  $('script').each((_idx, el) => {
    const scriptText = $(el).text();
    if (!scriptText || !scriptText.includes('RLCONF')) {
      return;
    }

    // Try extracting RLCONF object body or individual keys safely without eval
    const revMatch = scriptText.match(/"wgRevisionId"\s*:\s*(\d+)/);
    if (revMatch && revMatch[1]) {
      const parsed = Number.parseInt(revMatch[1], 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        revisionId = parsed;
      }
    }

    const titleMatch = scriptText.match(/"wgTitle"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (titleMatch && titleMatch[1]) {
      try {
        title = normalizeWikiTitle(JSON.parse(`"${titleMatch[1]}"`) as string);
      } catch {
        title = normalizeWikiTitle(titleMatch[1]);
      }
    }

    const catMatch = scriptText.match(/"wgCategories"\s*:\s*(\[[\s\S]*?\])/);
    if (catMatch && catMatch[1]) {
      try {
        const parsedCats = JSON.parse(catMatch[1]) as unknown;
        if (Array.isArray(parsedCats)) {
          categories = parsedCats
            .filter((item): item is string => typeof item === 'string')
            .map((item) => normalizeInlineText(item))
            .filter(Boolean);
        }
      } catch {
        // Ignore malformed script fragments
      }
    }
  });

  return { revisionId, categories, title };
}

/**
 * Parses BWIKI `#footer-info-lastmod` Chinese or ISO timestamps into ISO-8601 date-time strings.
 */
export function extractBwikiLastModified($: CheerioAPI): string | null {
  const raw = normalizeInlineText(
    $('#footer-info-lastmod, .footer-info-lastmod').first().text(),
  );
  if (!raw) {
    return null;
  }

  // Pattern: 2026年11月15日 (星期日) 14:30 or 2026年11月15日 14:30:22
  const cnMatch = raw.match(
    /(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*[（(][^）)]*[）)])?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/,
  );
  if (cnMatch) {
    const [, y, m, d, hh, mm, ss] = cnMatch;
    if (y && m && d && hh && mm) {
      const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:${(ss ?? '00').padStart(2, '0')}+08:00`;
      const date = new Date(iso);
      if (!Number.isNaN(date.getTime())) {
        return date.toISOString();
      }
    }
  }

  // Pattern: ISO or YYYY-MM-DD HH:MM(:SS)
  const isoMatch = raw.match(
    /(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?))?/,
  );
  if (isoMatch && isoMatch[1]) {
    const timePart = isoMatch[2] ?? '00:00:00Z';
    const candidate = /[Z+-]/.test(timePart)
      ? `${isoMatch[1]}T${timePart}`
      : `${isoMatch[1]}T${timePart.length === 5 ? `${timePart}:00` : timePart}Z`;
    const date = new Date(candidate);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }

  return null;
}

/**
 * Extracts BWIKI breadcrumb (`北陆图书馆`) signal before top navigation bars are stripped.
 */
export function detectBwikiBeiluBreadcrumb(
  $: CheerioAPI,
  categories: string[],
): boolean {
  if (categories.some((cat) => cat.includes('北陆图书馆'))) {
    return true;
  }

  const breadcrumbText = normalizeInlineText(
    $(
      '.breadcrumb, .bwiki-breadcrumb, .beilu-breadcrumb, .beilu-nav, .library-nav, .bwiki-top-nav, [data-template="面包屑"]',
    ).text(),
  );
  if (breadcrumbText.includes('北陆图书馆')) {
    return true;
  }

  // Fallback: check top-level nav/breadcrumb box in content root
  let found = false;
  $('.mw-parser-output > div, .mw-parser-output > table')
    .slice(0, 4)
    .each((_idx, el) => {
      const text = normalizeInlineText($(el).text());
      if (
        text.includes('北陆图书馆') &&
        (text.includes('>') || text.includes('»') || text.includes('/'))
      ) {
        found = true;
      }
    });

  return found;
}

/**
 * Extracts `实装版本` / `所属版本` from BWIKI infoboxes or metadata tables.
 */
export function extractBwikiGameVersion($: CheerioAPI): string | null {
  let version: string | null = null;

  $('tr').each((_idx, tr) => {
    if (version !== null) {
      return;
    }
    const cells = $(tr).children('th, td');
    if (cells.length < 2) {
      return;
    }
    const label = normalizeInlineText(cells.eq(0).text());
    if (/^(?:实装版本|所属版本|上线版本|版本)$/.test(label)) {
      const valueText = normalizeInlineText(cells.eq(1).text());
      const verMatch = valueText.match(/\b(\d+\.\d+(?:\.\d+)?)\b/);
      if (verMatch && verMatch[1]) {
        version = verMatch[1];
      }
    }
  });

  if (version !== null) {
    return version;
  }

  // Fallback for key-value infobox divs
  $('.infobox-row, .pi-item, .bwiki-infobox-item').each((_idx, el) => {
    if (version !== null) {
      return;
    }
    const text = normalizeInlineText($(el).text());
    const match = text.match(/(?:实装版本|所属版本|上线版本)\s*[：:]?\s*(?:v|V|版本)?\s*(\d+\.\d+(?:\.\d+)?)/);
    if (match && match[1]) {
      version = match[1];
    }
  });

  return version;
}

/**
 * Extracts Fandom `Change History` entries and infers the earliest release `game_version`.
 */
export function extractFandomChangeHistory($: CheerioAPI): {
  items: ChangeHistoryItem[];
  gameVersion: string | null;
} {
  const items: ChangeHistoryItem[] = [];
  const seen = new Set<string>();

  const pushEntry = (rawLine: string) => {
    const cleaned = normalizeInlineText(rawLine);
    if (!cleaned) {
      return;
    }
    const verMatch = cleaned.match(
      /(?:Version\s+|v\.?\s*)?(\d+\.\d+(?:\.\d+)?)\b/i,
    );
    if (!verMatch || !verMatch[1]) {
      return;
    }
    const version = verMatch[1];
    const summary = cleaned
      .replace(/^(?:Version\s+|v\.?\s*)?\d+\.\d+(?:\.\d+)?\s*[-–—:：]?\s*/i, '')
      .trim() || cleaned;

    const key = `${version}::${summary}`;
    if (!seen.has(key)) {
      seen.add(key);
      items.push({ version, summary });
    }
  };

  // Case 1: Dedicated `.change-history` wrapper
  $('.change-history li, .change-history p, .change-history tr').each(
    (_idx, el) => {
      pushEntry($(el).text());
    },
  );

  // Case 2: Under `#Change_History` heading
  if (items.length === 0) {
    const headingNode = $(
      'h2:has(#Change_History), h2#Change_History, .mw-heading:has(#Change_History)',
    ).first();

    if (headingNode.length > 0) {
      let cursor = headingNode.next();
      while (cursor.length > 0) {
        const tag = cursor.prop('tagName')?.toLowerCase();
        if (
          tag === 'h2' ||
          cursor.hasClass('mw-heading2') ||
          cursor.find('h2').length > 0
        ) {
          break;
        }
        const listItems = cursor.find('li');
        if (listItems.length > 0) {
          listItems.each((_i, li) => pushEntry($(li).text()));
        } else {
          pushEntry(cursor.text());
        }
        cursor = cursor.next();
      }
    }
  }

  let gameVersion: string | null = null;
  if (items.length > 0) {
    // Sort versions ascending (major.minor.patch) so the earliest appearance/release is always chosen
    const sorted = [...items].sort((a, b) => {
      const aParts = a.version.split('.').map(Number);
      const bParts = b.version.split('.').map(Number);
      for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
        const av = aParts[i] ?? 0;
        const bv = bParts[i] ?? 0;
        if (av !== bv) {
          return av - bv;
        }
      }
      return 0;
    });
    gameVersion = sorted[0]?.version ?? null;
  }

  return { items, gameVersion };
}

/**
 * Extracts Simplified Chinese title from Fandom `{{Other Languages}}` Wikitext.
 * Compatible with both `|zhs=...` and numbered variants `|1_zhs=...`, `|2_zhs=...`.
 */
export function extractZhsFromWikitext(wikitext: string): string | null {
  const regex = /\|\s*(?:\d+_)?zhs\s*=\s*([^\n|}]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(wikitext)) !== null) {
    const rawValue = match[1];
    if (!rawValue) {
      continue;
    }
    const cleaned = normalizeMiddleDot(
      rawValue
        .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '')
        .replace(/<ref[^/]*\/>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g, '$1')
        .replace(/'{2,}/g, '')
        .replace(/<[^>]+>/g, ''),
    );
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return null;
}

/**
 * Extracts Simplified Chinese official title from Fandom `#Other_Languages` rendered HTML table,
 * with fallback to optional raw Wikitext `{{Other Languages}}`.
 */
export function extractFandomCrossLangTitles(
  $: CheerioAPI,
  englishTitle: string,
  wikitext?: string | null,
): CrossLangTitles | null {
  let zhsTitle: string | null = null;

  const findZhsInTable = (tableSelector: ReturnType<CheerioAPI>) => {
    tableSelector.find('tr').each((_idx, tr) => {
      if (zhsTitle !== null) {
        return;
      }
      const cells = $(tr).children('th, td');
      if (cells.length < 2) {
        return;
      }
      const langCell = normalizeInlineText(cells.eq(0).text());
      if (
        /chinese\s*\(simplified\)|simplified\s*chinese|简体中文/i.test(
          langCell,
        )
      ) {
        const rawCell = cells.eq(1);
        const zhSpan = rawCell
          .find('[lang="zh-Hans"], [lang="zh-hans"], [lang="zh-CN"], [lang="zh-cn"]')
          .first();

        let rawText = '';
        if (zhSpan.length > 0) {
          const spanClone = zhSpan.clone();
          spanClone.find('sup, rt, rp, .reference, .mw-editsection').remove();
          rawText = normalizeMiddleDot(spanClone.text());
        } else {
          const valueCell = rawCell.clone();
          valueCell
            .find(
              'sup, rt, rp, .reference, .mw-editsection, [lang$="-rm"], [lang*="Latn"], small, i',
            )
            .remove();
          valueCell.find('br').replaceWith('\n');
          rawText =
            valueCell
              .text()
              .split('\n')
              .map((line) => normalizeMiddleDot(line))
              .find((line) => line.length > 0) ?? '';
        }

        if (rawText.length > 0) {
          zhsTitle = rawText;
        }
      }
    });
  };

  // Look after #Other_Languages heading
  const headingNode = $(
    'h2:has(#Other_Languages), h2#Other_Languages, .mw-heading:has(#Other_Languages)',
  ).first();

  if (headingNode.length > 0) {
    let cursor = headingNode.next();
    while (cursor.length > 0 && zhsTitle === null) {
      const tag = cursor.prop('tagName')?.toLowerCase();
      if (
        tag === 'h2' ||
        cursor.hasClass('mw-heading2') ||
        cursor.find('h2').length > 0
      ) {
        break;
      }
      if (tag === 'table') {
        findZhsInTable(cursor);
      } else {
        const nestedTables = cursor.find('table');
        if (nestedTables.length > 0) {
          findZhsInTable(nestedTables);
        }
      }
      cursor = cursor.next();
    }
  }

  // Fallback: Wikitext auxiliary path (ADR-02 / ADR-04)
  if (zhsTitle === null && wikitext) {
    zhsTitle = extractZhsFromWikitext(wikitext);
  }

  if (zhsTitle === null) {
    return null;
  }

  let bwikiUrl: string | null = null;
  try {
    bwikiUrl = validateBwikiPageUrl(zhsTitle).canonicalUrl;
  } catch {
    bwikiUrl = null;
  }

  const normalizedEn = normalizeWikiTitle(englishTitle);
  const fandomUrl = `${FANDOM_ORIGIN}/wiki/${normalizedEn
    .replace(/ /g, '_')
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/')}`;

  return {
    zh: zhsTitle,
    en: normalizedEn,
    bwiki_url: bwikiUrl,
    fandom_url: fandomUrl,
    confidence: 'high',
  };
}

/**
 * Extracts all document-level metadata from raw DOM before scripts/banners/infoboxes
 * are stripped by the sanitizer.
 */
export function extractDocumentMetadata(params: {
  $: CheerioAPI;
  sourceSite: SourceSite;
  title: string;
  initialCategories: string[];
  initialRevisionId: number | null;
  initialRevisionTimestamp: string | null;
  wikitext?: string | null;
}): ExtractedDocumentMetadata {
  const { $, sourceSite, title } = params;

  const categoriesSet = new Set<string>(
    params.initialCategories.map((c) => normalizeInlineText(c)).filter(Boolean),
  );

  // Also harvest visible category links from `#catlinks` if present
  $('#catlinks li a, .catlinks li a, .page-header__categories a').each(
    (_idx, el) => {
      const cat = normalizeInlineText($(el).text());
      if (cat && !/^(?:categories|分类)$/i.test(cat)) {
        categoriesSet.add(cat);
      }
    },
  );

  let revisionId = params.initialRevisionId;
  let revisionTimestamp = params.initialRevisionTimestamp;
  let canonicalTitle: string | null = null;
  let gameVersion: string | null = null;
  let changeHistory: ChangeHistoryItem[] = [];
  let crossLangTitles: CrossLangTitles | null = null;
  let hasBeiluBreadcrumb = false;

  if (sourceSite === 'bwiki') {
    const rlconf = extractBwikiRlconf($);
    if (revisionId === null && rlconf.revisionId !== null) {
      revisionId = rlconf.revisionId;
    }
    for (const cat of rlconf.categories) {
      categoriesSet.add(cat);
    }
    if (rlconf.title) {
      canonicalTitle = rlconf.title;
    }
    if (revisionTimestamp === null) {
      revisionTimestamp = extractBwikiLastModified($);
    }
    const categoriesArr = Array.from(categoriesSet);
    hasBeiluBreadcrumb = detectBwikiBeiluBreadcrumb($, categoriesArr);
    gameVersion = extractBwikiGameVersion($);
  } else {
    const ch = extractFandomChangeHistory($);
    changeHistory = ch.items;
    gameVersion = ch.gameVersion;
    crossLangTitles = extractFandomCrossLangTitles($, title, params.wikitext);
  }

  const categories = Array.from(categoriesSet);
  const normalizedTitle = normalizeWikiTitle(canonicalTitle ?? title);

  const isUnreleasedSummaryPage =
    sourceSite === 'bwiki' &&
    (normalizedTitle === '未实装' ||
      normalizedTitle.startsWith('未实装/') ||
      categories.some((c) => c === '未实装'));

  const hasDisambiguationMarker =
    categories.some((c) => /^(?:消歧义|同名|消歧义页|disambiguation)$/i.test(c)) ||
    $('#disambigbox, .disambig, .dmbox, .disambiguation').length > 0;

  return {
    revisionId,
    revisionTimestamp,
    canonicalTitle,
    categories,
    gameVersion,
    changeHistory,
    crossLangTitles,
    hasBeiluBreadcrumb,
    isUnreleasedSummaryPage,
    hasDisambiguationMarker,
  };
}

/**
 * Determines whether a parsed page is a disambiguation / redirect-stub page
 * (e.g., BWIKI `日月前事` -> `白夜国馆藏#日月前事`) and extracts validated targets.
 */
export function detectDisambiguation(params: {
  sourceSite: SourceSite;
  currentTitle?: string;
  hasDisambiguationMarker: boolean;
  totalPlainTextLength: number;
  sectionCount: number;
  allInternalLinks: WikiLinkTarget[];
  leadText: string;
  $: CheerioAPI;
}): {
  isDisambiguation: boolean;
  targets: WikiLinkTarget[];
} {
  const {
    sourceSite,
    currentTitle,
    hasDisambiguationMarker,
    totalPlainTextLength,
    sectionCount,
    allInternalLinks,
    leadText,
    $,
  } = params;

  const explicitJumpPattern =
    /(?:消歧义|可能指|可以指|请参见|详见|重定向至|跳转至|名字或内容相近的条目|may refer to|disambiguation|see\s+also)/i;

  const hasExplicitJumpText = explicitJumpPattern.test(leadText);
  const isShortStubWithLinks =
    totalPlainTextLength < 300 &&
    sectionCount <= 2 &&
    allInternalLinks.length > 0 &&
    (hasExplicitJumpText ||
      allInternalLinks.some((link) => link.target_section !== null));

  const isDisambiguation = hasDisambiguationMarker || isShortStubWithLinks;
  if (!isDisambiguation) {
    return { isDisambiguation: false, targets: [] };
  }

  // Gather links from disambiguation boxes first, then fallback to body links (validated through site whitelist)
  const collected: WikiLinkTarget[] = [];
  $('#disambigbox a[href], .disambig a[href], .dmbox a[href]').each(
    (_idx, el) => {
      const href = $(el).attr('href');
      if (!href) {
        return;
      }
      const target = parseInternalWikiLink(sourceSite, href, $(el).text());
      if (target) {
        collected.push(target);
      }
    },
  );

  // Also detect BWIKI's standard top disambiguation box (`本条目介绍的是：...以下为名字或内容相近的条目`)
  if (sourceSite === 'bwiki') {
    $('.mw-parser-output > div').slice(0, 3).each((_idx, el) => {
      const boxText = normalizeInlineText($(el).text());
      if (/本条目介绍的是[：:].*以下为名字或内容相近的条目/.test(boxText)) {
        $(el)
          .find('a[href]')
          .each((_aIdx, aEl) => {
            const href = $(aEl).attr('href');
            if (!href) {
              return;
            }
            const target = parseInternalWikiLink(sourceSite, href, $(aEl).text());
            if (target) {
              collected.push(target);
            }
          });
      }
    });
  }

  const basePool = collected.length > 0 ? collected : allInternalLinks;
  const normalizedCurrent = currentTitle ? normalizeWikiTitle(currentTitle) : null;
  const filtered = basePool.filter((link) => {
    // Drop self-links without a section anchor and generic site navigation chrome
    if (
      normalizedCurrent &&
      link.target_title === normalizedCurrent &&
      link.target_section === null
    ) {
      return false;
    }
    if (
      sourceSite === 'bwiki' &&
      /^(?:首页|创建新页面|.*一览)$/.test(link.target_title)
    ) {
      return false;
    }
    return true;
  });

  return {
    isDisambiguation: true,
    targets: dedupeWikiLinks(filtered.length > 0 ? filtered : basePool),
  };
}
