import * as cheerio from 'cheerio';
import {
  SOURCE_METADATA,
  type CacheInfo,
  type GetEntryOutlineData,
  type SectionOutlineItem,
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

  const leadSection = sections.find((s) => s.section_id === '__lead__');
  const firstNonEmptySection =
    leadSection ?? sections.find((s) => s.content.length > 0);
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

/**
 * Projects a `ParsedPage` into the `get_entry_outline` v1 contract payload.
 */
export function toOutlineData(
  page: ParsedPage,
  cacheInfo: CacheInfo,
  includeCrossLang = true,
): GetEntryOutlineData {
  const outlineSections: SectionOutlineItem[] = page.sections.map((s) => ({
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

  return {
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
    cache_info: cacheInfo,
  };
}
