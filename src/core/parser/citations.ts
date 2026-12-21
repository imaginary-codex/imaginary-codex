import type { Cheerio, CheerioAPI } from 'cheerio';
import type { CitationItem, SourceSite, WikiLinkTarget } from '../contracts/v1.js';
import { dedupeWikiLinks, parseInternalWikiLink } from './links.js';
import { decodeCitationId, normalizeInlineText } from './text-utils.js';

type CheerioElement = ReturnType<CheerioAPI>[number];

export interface ExtractedCitationsResult {
  citations: CitationItem[];
  byId: Map<string, CitationItem>;
}

/**
 * Extracts all structured footnotes from `#References` / `ol.references` / `.references`
 * after DOM sanitization, decoding `cite&#95;note-` IDs and validating all internal links.
 * Removes the processed reference list nodes from the content tree so they are not
 * duplicated verbatim in section prose.
 */
export function extractCitations(
  $: CheerioAPI,
  root: Cheerio<CheerioElement>,
  sourceSite: SourceSite,
): ExtractedCitationsResult {
  const citations: CitationItem[] = [];
  const byId = new Map<string, CitationItem>();

  // Map each decoded `cite_note-*` id to its exact inline superscript label (e.g. `[Note 1]`, `[1]`, `[3]`)
  // so pages with separate `#Notes` and `#References` lists never suffer off-by-N label shifts.
  const inlineLabelsById = new Map<string, string>();
  root
    .find('a[href*="#cite_note-"], a[href*="#cite&#95;note-"]')
    .each((_idx, aEl) => {
      const href = $(aEl).attr('href') ?? '';
      const hashIdx = href.indexOf('#');
      if (hashIdx < 0) {
        return;
      }
      const decodedTarget = decodeCitationId(href.slice(hashIdx + 1));
      if (!decodedTarget || inlineLabelsById.has(decodedTarget)) {
        return;
      }
      const rawLabel = normalizeInlineText($(aEl).text());
      if (rawLabel.length > 0 && rawLabel.length <= 24) {
        inlineLabelsById.set(
          decodedTarget,
          rawLabel.startsWith('[') && rawLabel.endsWith(']')
            ? rawLabel
            : `[${rawLabel}]`,
        );
      }
    });

  const refLists = root.find('ol.references, .references ol, ul.references');
  let indexCounter = 0;

  refLists.each((_listIdx, listEl) => {
    $(listEl)
      .children('li')
      .each((_itemIdx, liEl) => {
        indexCounter += 1;
        const $li = $(liEl);
        const rawId = $li.attr('id') ?? `cite_note-${indexCounter}`;
        const decodedId = decodeCitationId(rawId) || `cite_note-${indexCounter}`;

        if (byId.has(decodedId)) {
          return;
        }

        const $clone = $li.clone();
        // Strip backlinks (`↑`, `^`) and access dates
        $clone
          .find(
            '.mw-cite-backlink, .cite-backlink, .reference-accessdate, .mw-editsection',
          )
          .remove();

        const targets: WikiLinkTarget[] = [];
        $clone.find('a[href]').each((_aIdx, aEl) => {
          const href = $(aEl).attr('href');
          if (!href) {
            return;
          }
          const target = parseInternalWikiLink(sourceSite, href, $(aEl).text());
          if (target) {
            targets.push(target);
          }
        });

        // Clean leading backlink arrow glyphs if not wrapped in a backlink span
        const text = normalizeInlineText($clone.text()).replace(/^[↑^]+\s*/, '');

        const item: CitationItem = {
          id: decodedId,
          label: inlineLabelsById.get(decodedId) ?? `[${indexCounter}]`,
          text,
          targets: dedupeWikiLinks(targets),
        };

        citations.push(item);
        byId.set(decodedId, item);
      });
  });

  // Remove extracted reference lists from content tree to prevent token duplication
  refLists.remove();
  root.find('.reflist, .mw-references-wrap').each((_idx, el) => {
    if (normalizeInlineText($(el).text()).length === 0) {
      $(el).remove();
    }
  });

  return { citations, byId };
}

/**
 * Extracts unique decoded `cite_note-*` identifiers referenced inside a section's DOM nodes.
 */
export function extractSectionCitationIds(
  $: CheerioAPI,
  nodes: CheerioElement[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const pushId = (raw: string) => {
    const decoded = decodeCitationId(raw).replace(/^#/, '');
    if (!decoded) {
      return;
    }
    const normalized = decoded.startsWith('cite_ref-')
      ? decoded.replace(/^cite_ref-/, 'cite_note-').replace(/-\d+$/, '')
      : decoded;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  };

  for (const node of nodes) {
    const $node = $(node);

    // 1. Anchors pointing to `#cite_note-...`
    $node.find('a[href*="#cite_note-"], a[href*="#cite&#95;note-"]').each(
      (_idx, aEl) => {
        const href = $(aEl).attr('href') ?? '';
        const hashIdx = href.indexOf('#');
        if (hashIdx >= 0) {
          pushId(href.slice(hashIdx + 1));
        }
      },
    );

    // 2. Fallback: `<sup id="cite_ref-1">` without explicit href
    $node.find('sup[id^="cite_ref-"], sup[id^="cite&#95;ref-"]').each(
      (_idx, supEl) => {
        const hasAnchor =
          $(supEl).find('a[href*="#cite_note-"], a[href*="#cite&#95;note-"]')
            .length > 0;
        if (hasAnchor) {
          return;
        }
        const idAttr = $(supEl).attr('id');
        if (idAttr) {
          pushId(idAttr);
        }
      },
    );
  }

  return result;
}
