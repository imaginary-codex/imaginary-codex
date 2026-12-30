import * as cheerio from 'cheerio';
import {
  SOURCE_METADATA,
  type CacheInfo,
  type EntryType,
  type GetEntryOutlineData,
  type SectionOutlineItem,
  type SourceSite,
  type WarningItem,
} from '../contracts/v1.js';
import type { ProviderRawPage } from '../../providers/types.js';
import { extractCitations } from './citations.js';
import { dedupeWikiLinks } from './links.js';
import {
  detectDisambiguation,
  extractDocumentMetadata,
} from './metadata.js';
import { inferPageType } from './provenance.js';
import { resolveContentRoot, sanitizeContentDom } from './sanitizer.js';
import { splitAndClassifySections } from './section-splitter.js';
import {
  normalizeMiddleDot,
  normalizeWikiTitle,
  preprocessRawHtml,
  truncateSummary,
} from './text-utils.js';
import type { PageContext, ParsedPage } from './types.js';

/**
 * Parses a raw HTML page from BWIKI (`/ys/<Title>`) or Fandom (`action=parse`)
 * into a sanitized, cache-safe `ParsedPage` with deterministic conservative provenance.
 */
export function parseWikiPage(rawPage: ProviderRawPage): ParsedPage {
  const preprocessedHtml = preprocessRawHtml(rawPage.html);
  const $ = cheerio.load(preprocessedHtml);

  // Step 1: Extract document-level metadata before sanitizer removes <script>, infoboxes, banners
  const docMeta = extractDocumentMetadata({
    $,
    sourceSite: rawPage.source_site,
    title: rawPage.title,
    initialCategories: rawPage.categories,
    initialRevisionId: rawPage.revision_id,
    initialRevisionTimestamp: rawPage.revision_timestamp,
    wikitext: rawPage.wikitext,
  });

  const canonicalTitle = normalizeWikiTitle(
    docMeta.canonicalTitle ?? rawPage.canonical_title ?? rawPage.title,
  );
  const title = normalizeWikiTitle(rawPage.title);

  // Step 2: Infer page type early so we can safely promote deterministic item descriptions
  // from infoboxes/item-tables on pure item/weapon/artifact pages before noise stripping.
  const pageType = inferPageType({
    sourceSite: rawPage.source_site,
    title: canonicalTitle,
    categories: docMeta.categories,
    hasBeiluBreadcrumb: docMeta.hasBeiluBreadcrumb,
    isUnreleasedSummaryPage: docMeta.isUnreleasedSummaryPage,
  });

  // Step 2b: Isolate content root & salvage deterministic item description blocks before infobox stripping
  const root = resolveContentRoot($);

  if (
    rawPage.source_site === 'fandom' &&
    (pageType === 'item' || pageType === 'weapon' || pageType === 'artifact')
  ) {
    const hasExistingCanonicalHeading = root
      .find('h2')
      .toArray()
      .some((h) =>
        /^(?:description|item description|lore|text(?:\s+in\b.*)?)$/i.test(
          $(h).text().replace(/\s+/g, ' ').trim(),
        ),
      );
    if (!hasExistingCanonicalHeading) {
      const descNode = root
        .find('.portable-infobox [data-source="description"] .pi-data-value')
        .first();
      if (descNode.length > 0) {
        const clonedDesc = descNode.clone();
        clonedDesc.find('br').replaceWith('\n');
        const descText = clonedDesc.text().trim();
        if (descText.length >= 15) {
          const wrapper = $('<div class="ic-infobox-description"></div>');
          wrapper.append(
            '<h2><span class="mw-headline" id="Description">Description</span></h2>',
          );
          const p = $('<p></p>');
          p.html(descNode.html() ?? '');
          wrapper.append(p);
          const firstH2 = root.children('h2, .mw-heading2').first();
          if (firstH2.length > 0) {
            firstH2.before(wrapper);
          } else {
            root.append(wrapper);
          }
        }
      }
    }
  }

  // Step 2c: Execute security & noise sanitization pipeline (applies to salvaged blocks too!)
  sanitizeContentDom($, root, rawPage.source_site);

  // Promote BWIKI item-table `描述` cell into a canonical section on non-disambiguation item pages
  if (
    rawPage.source_site === 'bwiki' &&
    pageType === 'item' &&
    !docMeta.hasBeiluBreadcrumb &&
    !docMeta.isUnreleasedSummaryPage &&
    !docMeta.hasDisambiguationMarker
  ) {
    const rootTextSample = root.text().slice(0, 260);
    const looksLikeBwikiDisambig =
      /本条目介绍的是[：:].*以下为名字或内容相近的条目/.test(rootTextSample);
    const hasExistingBwikiDescHeading = root
      .find('h2')
      .toArray()
      .some((h) =>
        /^(?:描述|道具描述|物品描述|故事|背景故事)$/.test(
          $(h).text().replace(/\s+/g, ' ').trim(),
        ),
      );
    if (!looksLikeBwikiDisambig && !hasExistingBwikiDescHeading) {
      let promoted = false;
      root.find('table.wikitable tr').each((_idx, tr) => {
        if (promoted) {
          return;
        }
        const cells = $(tr).children('th, td');
        if (cells.length < 2) {
          return;
        }
        const label = cells.eq(0).text().replace(/\s+/g, ' ').trim();
        if (/^(?:描述|物品描述|道具描述)$/.test(label)) {
          const valCell = cells.eq(1);
          const plain = valCell.text().replace(/\s+/g, ' ').trim();
          if (plain.length >= 20) {
            const wrapper = $('<div class="ic-bwiki-item-description"></div>');
            wrapper.append(
              '<h2><span class="mw-headline" id="描述">描述</span></h2>',
            );
            const p = $('<p></p>');
            p.html(valCell.html() ?? '');
            wrapper.append(p);
            const firstH2 = root.children('h2').first();
            if (firstH2.length > 0) {
              firstH2.before(wrapper);
            } else {
              root.append(wrapper);
            }
            $(tr).remove();
            promoted = true;
          }
        }
      });
    }
  }

  // Promote BWIKI artifact 5-piece `.main-line-wrap.relic` tabbed stories into canonical
  // `<h2>圣遗物故事</h2>` + `<h3>` slot/piece sections so all 5 pieces are deterministically
  // readable and classified as `ingame_text_transcribed`.
  if (
    rawPage.source_site === 'bwiki' &&
    pageType === 'artifact' &&
    !docMeta.hasBeiluBreadcrumb &&
    !docMeta.isUnreleasedSummaryPage &&
    !docMeta.hasDisambiguationMarker
  ) {
    const relicWrap = root
      .find('.main-line-wrap.relic, .resp-tabs')
      .filter((_idx, el) => $(el).find('.resp-tabs-container .story').length > 0)
      .first();
    if (relicWrap.length > 0) {
      const tabLabels = relicWrap
        .find('.resp-tabs-list > *')
        .toArray()
        .map((el) => $(el).text().replace(/\s+/g, ' ').trim());
      const tabContents = relicWrap
        .find('.resp-tabs-container > .resp-tab-content')
        .toArray();
      if (tabContents.length > 0) {
        const wrapper = $('<div class="ic-bwiki-artifact-stories"></div>');
        wrapper.append(
          '<h2><span class="mw-headline" id="圣遗物故事">圣遗物故事</span></h2>',
        );
        let addedPieces = 0;
        tabContents.forEach((tabEl, idx) => {
          const $tab = $(tabEl);
          const rawLabel = tabLabels[idx] || `部件${idx + 1}`;
          const slotMatch = rawLabel.match(
            /^(.*?)(生之花|死之羽|时之沙|空之杯|理之冠)$/,
          );
          const pieceHeading =
            slotMatch && slotMatch[1] && slotMatch[2]
              ? `${slotMatch[2]}·${slotMatch[1].trim()}`
              : rawLabel;

          const itemEl = $tab.find('.item').first();
          const storyEl = $tab.find('.story').first();
          const itemPlain = itemEl.text().replace(/\s+/g, ' ').trim();
          const storyPlain = storyEl.text().replace(/\s+/g, ' ').trim();
          if (!itemPlain && !storyPlain) {
            return;
          }

          const headingEl = $('<h3></h3>');
          const spanEl = $('<span class="mw-headline"></span>');
          spanEl.attr('id', pieceHeading);
          spanEl.text(pieceHeading);
          headingEl.append(spanEl);
          wrapper.append(headingEl);

          if (itemPlain) {
            const pItem = $('<p></p>');
            pItem.html(itemEl.html() ?? '');
            wrapper.append(pItem);
          }
          if (storyPlain) {
            const storyDiv = $('<div class="ic-artifact-story"></div>');
            storyDiv.html(storyEl.html() ?? '');
            wrapper.append(storyDiv);
          }
          addedPieces += 1;
        });
        if (addedPieces > 0) {
          relicWrap.remove();
          // Insert right before the first existing H2 (or at root end when none exist)
          // so non-lore siblings after `.relic` stay in `__lead__` (`wiki_editorial`) and
          // NEVER leak into the 5th artifact piece's L1 section!
          const firstH2 = root.children('h2, .mw-heading2').first();
          if (firstH2.length > 0) {
            firstH2.before(wrapper);
          } else {
            root.append(wrapper);
          }
        }
      }
    }
  }

  // Step 3: Extract decoded structured footnotes (`citations[]`)
  const { citations } = extractCitations($, root, rawPage.source_site);

  // Step 4: Split into unified H2/H3 sections with conservative provenance
  const pageContext: PageContext = {
    sourceSite: rawPage.source_site,
    title: canonicalTitle,
    categories: docMeta.categories,
    pageType,
    hasBeiluBreadcrumb: docMeta.hasBeiluBreadcrumb,
    isUnreleasedSummaryPage: docMeta.isUnreleasedSummaryPage,
  };

  const sections = splitAndClassifySections({
    $,
    root,
    pageContext,
    pageUrl: rawPage.url,
  });

  // Step 5: Compute totals, lead summary, disambiguation detection, and parser warnings
  const totalEstimatedTokens = sections.reduce(
    (sum, s) => sum + s.estimated_tokens,
    0,
  );

  const leadSection = sections.find(
    (s) => s.section_id === '__lead__' && s.content.trim().length > 0,
  );
  const firstNonEmptySection =
    leadSection ?? sections.find((s) => s.content.trim().length > 0);
  const leadSummary = truncateSummary(firstNonEmptySection?.content ?? '', 1500);

  const allInternalLinks = dedupeWikiLinks(
    sections.flatMap((s) => s.internal_links),
  );
  const totalPlainTextLength = sections.reduce(
    (sum, s) => sum + s.content.length,
    0,
  );

  const disambiguation = detectDisambiguation({
    sourceSite: rawPage.source_site,
    currentTitle: canonicalTitle,
    hasDisambiguationMarker: docMeta.hasDisambiguationMarker,
    totalPlainTextLength,
    sectionCount: sections.length,
    allInternalLinks,
    leadText: leadSummary,
    $,
  });

  const warnings: WarningItem[] = [];

  if (sections.some((s) => s.downgraded)) {
    warnings.push({
      code: 'PROVENANCE_CONSERVATIVELY_DOWNGRADED',
      source: rawPage.source_site,
      message:
        'One or more sections contained mixed editorial commentary or non-standard blocks and were conservatively downgraded.',
    });
  }

  if (disambiguation.isDisambiguation) {
    warnings.push({
      code: 'DISAMBIGUATION_DETECTED',
      source: rawPage.source_site,
      message:
        'This entry appears to be a disambiguation or redirect stub; inspect disambiguation_targets for canonical pages.',
    });
  }

  const siteMeta = SOURCE_METADATA[rawPage.source_site];

  return {
    entry_id: `${rawPage.source_site}:${canonicalTitle}`,
    source_site: rawPage.source_site,
    language: siteMeta.language,
    title,
    canonical_title: canonicalTitle,
    url: rawPage.url,
    license: siteMeta.license,
    attribution: siteMeta.attribution,
    revision_id: docMeta.revisionId,
    revision_timestamp: docMeta.revisionTimestamp,
    game_version: docMeta.gameVersion,
    categories: docMeta.categories,
    page_type: pageType,
    cross_lang_titles: docMeta.crossLangTitles,
    is_disambiguation: disambiguation.isDisambiguation,
    disambiguation_targets: disambiguation.targets,
    lead_summary: leadSummary,
    total_estimated_tokens: totalEstimatedTokens,
    sections,
    citations,
    change_history: docMeta.changeHistory,
    has_change_history: docMeta.changeHistory.length > 0,
    warnings,
    fetched_at: rawPage.fetched_at,
  };
}

export const LARGE_OUTLINE_SECTION_THRESHOLD = 25;
export const LARGE_OUTLINE_TOKEN_THRESHOLD = 10_000;
export const DEFAULT_OUTLINE_MAX_BYTES = 16_384;

export interface OutlineProjectionOptions {
  includeCrossLang?: boolean;
  filterKeyword?: string;
  includeH3?: boolean;
  maxBytes?: number;
}

/**
 * Deterministic `EntryType` classifier from raw MediaWiki categories + title.
 * Reusable across full parsed pages and lightweight batch `prop=categories` lookups.
 */
export function inferEntryTypeFromCategories(
  title: string,
  categories: string[],
  sourceSite: SourceSite,
): EntryType {
  const cleanCats = categories.map((c) => c.trim()).filter(Boolean);
  if (cleanCats.length === 0) {
    if (/[·・]地理$/.test(title)) {
      return 'location';
    }
    return 'other';
  }

  // Check primary lore carriers deterministically from categories
  const isBook = cleanCats.some((c) =>
    sourceSite === 'fandom'
      ? /^(?:books?|book collections?|readables?|.* books?|.* readables?)$/i.test(c) &&
        !/^(?:list of|character|weapon|artifact)/i.test(c)
      : /^(?:书籍|阅读物|书卷|藏书|图书|.*书籍)$/.test(c),
  );
  if (isBook) {
    return 'book';
  }

  const isQuest = cleanCats.some((c) =>
    sourceSite === 'fandom'
      ? /^(?:quests|archon quests|story quests|world quests|hangout events|event quests|.* quests|.* quest series|.* quest acts?)$/i.test(
          c,
        )
      : /^(?:任务|魔神任务|传说任务|世界任务|邀约事件|活动任务|剧情任务|.*任务)$/.test(c),
  );
  if (isQuest) {
    return 'quest';
  }

  const isWeapon = cleanCats.some((c) =>
    sourceSite === 'fandom'
      ? /^(?:weapons|swords|claymores|polearms|bows|catalysts|.* (?:weapons|swords|claymores|polearms|bows|catalysts))$/i.test(
          c,
        ) && !/^(?:list of|character)/i.test(c)
      : /^(?:武器|武器图鉴|单手剑|双手剑|长柄武器|弓|法器)$/.test(c),
  );
  if (isWeapon) {
    return 'weapon';
  }

  const isArtifact = cleanCats.some((c) =>
    sourceSite === 'fandom'
      ? /^(?:artifacts|artifact sets|artifact pieces|flower of life|plume of death|sands of eon|goblet of eonothem|circlet of logos|.* artifact sets?)$/i.test(
          c,
        )
      : /^(?:圣遗物|圣遗物套装)$/.test(c),
  );
  if (isArtifact) {
    return 'artifact';
  }

  const isItem = cleanCats.some((c) =>
    sourceSite === 'fandom'
      ? /^(?:quest items|items|gadgets|furnishings|key items|readable items?|.* quest items?)$/i.test(
          c,
        )
      : /^(?:任务道具|任务物品|道具|小道具|贵重道具|摆设)$/.test(c),
  );
  if (isItem) {
    return 'item';
  }

  const isLocation =
    cleanCats.some((c) =>
      /^(?:locations?|regions?|areas?|subareas?|nations?|domains?|domains? of .*|.* (?:locations?|regions?|areas?|subareas?|nations?|domains?)|地点|地区|区域|地理|国家|秘境)$/i.test(
        c,
      ),
    ) || /[·・]地理$/.test(title);
  if (isLocation) {
    return 'location';
  }

  const isCharacter = cleanCats.some((c) =>
    /^(?:characters?|playable characters?|npcs?|historical characters?|mentioned characters?|deceased characters?|quest npcs?|gods?|archons?|.* (?:characters?|npcs?)|角色|人物|NPC|神明|未实装)$/i.test(
      c,
    ),
  );
  if (isCharacter) {
    return 'character';
  }

  return 'other';
}

/**
 * Maps internal `PageType` + categories/title into the v1 contract `EntryType`.
 */
export function inferEntryType(page: ParsedPage): EntryType {
  switch (page.page_type) {
    case 'book':
    case 'weapon':
    case 'artifact':
    case 'quest':
    case 'item':
      return page.page_type;
    default:
      break;
  }

  return inferEntryTypeFromCategories(
    page.canonical_title,
    page.categories,
    page.source_site,
  );
}

function matchesOutlineFilter(
  section: { heading: string; anchor: string },
  filterTerms: string[],
): boolean {
  const haystack = `${normalizeMiddleDot(section.heading)} ${normalizeMiddleDot(
    section.anchor.replace(/_/g, ' '),
  )}`.toLowerCase();
  return filterTerms.some((term) => haystack.includes(term));
}

/**
 * Projects a `ParsedPage` into the `get_entry_outline` v1 contract payload,
 * applying optional `filter_keyword` filtering and automatic H3 collapsing on
 * large index pages (>25 sections or >10k estimated tokens).
 */
export function toOutlineData(
  page: ParsedPage,
  cacheInfo: CacheInfo,
  includeCrossLangOrOptions: boolean | OutlineProjectionOptions = true,
): GetEntryOutlineData {
  const options: OutlineProjectionOptions =
    typeof includeCrossLangOrOptions === 'boolean'
      ? { includeCrossLang: includeCrossLangOrOptions }
      : includeCrossLangOrOptions;

  const includeCrossLang = options.includeCrossLang ?? true;
  const rawFilter = options.filterKeyword?.trim() ?? '';
  const filterTerms = rawFilter
    ? normalizeMiddleDot(rawFilter)
        .toLowerCase()
        .split(/[\s　]+/)
        .filter(Boolean)
    : [];

  const totalSections = page.sections.length;
  const isLargePage =
    totalSections > LARGE_OUTLINE_SECTION_THRESHOLD ||
    page.total_estimated_tokens > LARGE_OUTLINE_TOKEN_THRESHOLD;

  const hasAnyH3 = page.sections.some((s) => s.level === 3);
  const shouldCollapseH3 =
    options.includeH3 === false
      ? true
      : options.includeH3 === true
        ? false
        : filterTerms.length === 0 && isLargePage;

  let projectedSections = page.sections;
  if (shouldCollapseH3) {
    projectedSections = projectedSections.filter((s) => s.level !== 3);
  }
  if (filterTerms.length > 0) {
    projectedSections = projectedSections.filter((s) =>
      matchesOutlineFilter(s, filterTerms),
    );
  }

  const outlineSections: SectionOutlineItem[] = projectedSections.map((s) => ({
    section_id: s.section_id,
    anchor: s.anchor,
    heading: s.heading,
    level: s.level,
    parent_section_id: s.parent_section_id,
    estimated_tokens: s.estimated_tokens,
    preliminary_provenance: s.provenance,
    has_citations: s.has_citations,
    citation_count: s.citation_count,
    has_dialogue_branches: s.has_dialogue_branches,
  }));

  const outlineData: GetEntryOutlineData = {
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
    categories: page.categories,
    cross_lang_titles: includeCrossLang ? page.cross_lang_titles : null,
    is_disambiguation: page.is_disambiguation,
    disambiguation_targets: page.disambiguation_targets,
    lead_summary: page.lead_summary,
    total_estimated_tokens: page.total_estimated_tokens,
    sections: outlineSections,
    has_change_history: page.has_change_history,
    total_sections: totalSections,
    h3_collapsed: shouldCollapseH3 && hasAnyH3,
    entry_type: inferEntryType(page),
    cache_info: cacheInfo,
  };

  // Enforce a safe outline byte guard (default 16 KB) so giant H2-heavy index pages
  // like `北陆图书馆` (80+ H2 sections) stay comfortably under strict 20 KB host thresholds.
  const outlineMaxBytes = options.maxBytes ?? DEFAULT_OUTLINE_MAX_BYTES;
  const OUTLINE_ENVELOPE_RESERVE = 700;
  const measureOutline = () =>
    Buffer.byteLength(JSON.stringify(outlineData), 'utf8') +
    OUTLINE_ENVELOPE_RESERVE;

  if (measureOutline() > outlineMaxBytes) {
    if (outlineData.lead_summary.length > 400) {
      outlineData.lead_summary = truncateSummary(outlineData.lead_summary, 400);
    }
    if (outlineData.disambiguation_targets.length > 20 && measureOutline() > outlineMaxBytes) {
      outlineData.disambiguation_targets = outlineData.disambiguation_targets.slice(0, 20);
    }
    while (outlineData.sections.length > 1 && measureOutline() > outlineMaxBytes) {
      outlineData.sections.pop();
    }
  }

  return outlineData;
}
