import type { Cheerio, CheerioAPI } from 'cheerio';
import type { SourceSite, WikiLinkTarget } from '../contracts/v1.js';
import { extractSectionCitationIds } from './citations.js';
import {
  buildSectionUrl,
  dedupeWikiLinks,
  parseInternalWikiLink,
} from './links.js';
import { classifySectionProvenance, hasEditorialAnnotations } from './provenance.js';
import {
  estimateTokens,
  normalizeInlineText,
  normalizeWhitespace,
} from './text-utils.js';
import type {
  PageContext,
  ParsedSection,
  SectionProvenanceSignals,
} from './types.js';

type AnyCheerioNode = ReturnType<CheerioAPI>[number];
type TagNode = Extract<AnyCheerioNode, { tagName: string }>;

function isTagNode(node: AnyCheerioNode): node is TagNode {
  return node.type === 'tag' && 'tagName' in node;
}

interface RawSectionBucket {
  sectionId: string;
  anchor: string;
  heading: string;
  level: 0 | 2 | 3;
  parentSectionId: string | null;
  parentHeading: string | null;
  nodes: AnyCheerioNode[];
  fromTranscludeWrapper: boolean;
}

const STRUCTURAL_WRAPPER_TAGS = new Set([
  'div',
  'section',
  'article',
  'main',
  'span',
]);

const SKIP_EMPTY_META_HEADINGS =
  /^(?:references|参考资料|参考文献|参考链接|参考连结|navigation|导航)$/i;

function isFoldContainer($: CheerioAPI, el: TagNode): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'details') {
    return true;
  }
  const cls = ($(el).attr('class') ?? '').toLowerCase();
  return (
    cls.includes('mw-collapsible') ||
    cls.includes('bwiki-fold') ||
    cls.includes('bwiki-collapse') ||
    cls.includes('ys-collapse-frame') ||
    cls.includes('dialogue-fold')
  );
}

function isDialogueContainer($: CheerioAPI, el: TagNode): boolean {
  const cls = ($(el).attr('class') ?? '').toLowerCase();
  return (
    cls.split(/\s+/).includes('dialogue') ||
    cls.includes('dialogue-container') ||
    cls.includes('quest-dialogue')
  );
}

/**
 * Checks whether a DOM element represents an `<h2>` or `<h3>` section heading
 * (supporting both direct `<h2>`/`<h3>` and MediaWiki `.mw-heading` wrappers).
 */
function extractHeadingInfo(
  $: CheerioAPI,
  el: TagNode,
): { level: 2 | 3; heading: string; anchor: string } | null {
  const tag = el.tagName.toLowerCase();
  let $heading: Cheerio<AnyCheerioNode> | null = null;
  let level: 2 | 3 | null = null;

  if (tag === 'h2') {
    $heading = $(el);
    level = 2;
  } else if (tag === 'h3') {
    $heading = $(el);
    level = 3;
  } else if (
    tag === 'div' &&
    ($(el).hasClass('mw-heading') ||
      $(el).hasClass('mw-heading2') ||
      $(el).hasClass('mw-heading3'))
  ) {
    const childH2 = $(el).children('h2').first();
    const childH3 = $(el).children('h3').first();
    if (childH2.length > 0) {
      $heading = childH2;
      level = 2;
    } else if (childH3.length > 0) {
      $heading = childH3;
      level = 3;
    }
  }

  if (!$heading || level === null) {
    return null;
  }

  const $clone = $heading.clone();
  $clone.find('.mw-editsection').remove();

  const $headline = $heading.find('.mw-headline').first();
  const anchor = normalizeInlineText(
    $headline.attr('id') ?? $heading.attr('id') ?? '',
  );
  const heading = normalizeInlineText($clone.text());

  if (!heading) {
    return null;
  }

  return { level, heading, anchor };
}

/**
 * Formats an individual DOM node into clean structured text / dialogue markdown
 * blocks while preserving dialogue trees (`<dl>` nesting) and BWIKI collapsible branches.
 */
function formatNodeToBlocks(
  $: CheerioAPI,
  node: AnyCheerioNode,
  indentLevel = 0,
): string[] {
  const indent = '  '.repeat(indentLevel);

  if (node.type === 'text') {
    const text = normalizeInlineText(node.data ?? '');
    return text ? [`${indent}${text}`] : [];
  }

  if (!isTagNode(node)) {
    return [];
  }

  const el = node;
  const tag = el.tagName.toLowerCase();
  const $el = $(el);

  // Preserve `<pre>` text line-by-line (note: provenance engine flags `<pre>` separately)
  if (tag === 'pre') {
    const text = normalizeWhitespace($el.text());
    return text ? [text] : [];
  }

  // Inline headings inside H2/H3 (`<h4>`, `<h5>`, `<h6>`)
  if (tag === 'h4' || tag === 'h5' || tag === 'h6') {
    const text = normalizeInlineText($el.text());
    return text ? [`${'#'.repeat(Number(tag[1]))} ${text}`] : [];
  }

  // Blockquotes
  if (tag === 'blockquote') {
    const text = normalizeWhitespace($el.text());
    if (!text) {
      return [];
    }
    const quoted = text
      .split('\n')
      .map((line) => `${indent}> ${line}`)
      .join('\n');
    return [quoted];
  }

  // BWIKI `{{折叠}}` / `.ys-collapse-frame` / `<details>` dialogue branch preservation
  if (isFoldContainer($, el)) {
    const blocks: string[] = [];
    const summaryEl = $el
      .children(
        'summary, .mw-collapsible-header, .fold-title, .bwiki-fold-title, .ys-collapse-name',
      )
      .first();
    const titleEl = summaryEl.find('.ys-collapse-title').first();
    const titleText =
      normalizeInlineText(titleEl.length > 0 ? titleEl.text() : summaryEl.text()) ||
      normalizeInlineText($el.attr('data-collapsetext') ?? '') ||
      normalizeInlineText($el.attr('title') ?? '');

    if (titleText) {
      blocks.push(`${indent}[分支: ${titleText}]`);
    }

    const contentContainer = $el
      .children(
        '.mw-collapsible-content, .bwiki-fold-content, .fold-content, .ys-collapse-content',
      )
      .first();
    const targetChildren =
      contentContainer.length > 0
        ? contentContainer.contents().toArray()
        : $el
            .contents()
            .toArray()
            .filter((child) => child !== summaryEl.get(0));

    for (const child of targetChildren) {
      blocks.push(...formatNodeToBlocks($, child, indentLevel + 1));
    }

    return blocks;
  }

  // Definition lists (`<dl>` / `<dt>` / `<dd>`) — core structure for Fandom `.dialogue` and BWIKI quest choices
  if (tag === 'dl') {
    const lines: string[] = [];
    $el.children('dt, dd').each((_idx, childEl) => {
      const childTag = childEl.tagName.toLowerCase();
      const $child = $(childEl);
      const nestedDls = $child.children('dl, ul, ol, div.mw-collapsible, details');

      if (nestedDls.length > 0) {
        // Emit direct inline text first, then recurse nested structures with +1 indent
        const directParts: string[] = [];
        const nestedBlocks: string[] = [];
        $child.contents().each((_cIdx, grandChild) => {
          if (
            grandChild.type === 'tag' &&
            ['dl', 'ul', 'ol', 'details'].includes(grandChild.tagName.toLowerCase())
          ) {
            nestedBlocks.push(
              ...formatNodeToBlocks($, grandChild, indentLevel + 1),
            );
          } else if (isTagNode(grandChild) && isFoldContainer($, grandChild)) {
            nestedBlocks.push(
              ...formatNodeToBlocks($, grandChild, indentLevel + 1),
            );
          } else {
            const snippet = normalizeInlineText($(grandChild).text());
            if (snippet) {
              directParts.push(snippet);
            }
          }
        });

        const directLine = directParts.join(' ').trim();
        if (directLine) {
          lines.push(
            childTag === 'dt'
              ? `${indent}**${directLine}**`
              : `${indent}- ${directLine}`,
          );
        }
        lines.push(...nestedBlocks);
      } else {
        const text = normalizeInlineText($child.text());
        if (text) {
          lines.push(
            childTag === 'dt' ? `${indent}**${text}**` : `${indent}- ${text}`,
          );
        }
      }
    });
    return lines.length > 0 ? [lines.join('\n')] : [];
  }

  // Unordered / Ordered lists
  if (tag === 'ul' || tag === 'ol') {
    const lines: string[] = [];
    $el.children('li').each((idx, liEl) => {
      const $li = $(liEl);
      const bullet = tag === 'ol' ? `${idx + 1}.` : '-';

      const directParts: string[] = [];
      const nestedBlocks: string[] = [];

      $li.contents().each((_cIdx, child) => {
        if (
          isTagNode(child) &&
          (['ul', 'ol', 'dl', 'details'].includes(child.tagName.toLowerCase()) ||
            isFoldContainer($, child))
        ) {
          nestedBlocks.push(...formatNodeToBlocks($, child, indentLevel + 1));
        } else {
          const snippet = normalizeInlineText($(child).text());
          if (snippet) {
            directParts.push(snippet);
          }
        }
      });

      const directText = directParts.join(' ').trim();
      if (directText) {
        lines.push(`${indent}${bullet} ${directText}`);
      }
      lines.push(...nestedBlocks);
    });
    return lines.length > 0 ? [lines.join('\n')] : [];
  }

  // Simple data tables
  if (tag === 'table') {
    const rows: string[] = [];
    $el.find('tr').each((_rIdx, trEl) => {
      const cells: string[] = [];
      $(trEl)
        .children('th, td')
        .each((_cIdx, cellEl) => {
          const $cellClone = $(cellEl).clone();
          $cellClone.find('br').replaceWith(' ');
          const cellText = normalizeInlineText($cellClone.text());
          if (cellText) {
            cells.push(cellText);
          }
        });
      if (cells.length > 0) {
        rows.push(`${indent}${cells.join(' | ')}`);
      }
    });
    return rows.length > 0 ? [rows.join('\n')] : [];
  }

  // Paragraphs
  if (tag === 'p') {
    // Preserve intentional `<br>` line breaks inside poems / books / dialogue
    const $clone = $el.clone();
    $clone.find('br').replaceWith('\n');
    const text = normalizeWhitespace($clone.text());
    if (!text) {
      return [];
    }
    return [
      indent
        ? text
            .split('\n')
            .map((line) => `${indent}${line}`)
            .join('\n')
        : text,
    ];
  }

  // Generic container (`div`, `section`, etc.): recurse into children to keep block granularity
  const childBlocks: string[] = [];
  const inlineParts: string[] = [];

  const flushInline = () => {
    const combined = normalizeInlineText(inlineParts.join(' '));
    inlineParts.length = 0;
    if (combined) {
      childBlocks.push(`${indent}${combined}`);
    }
  };

  for (const child of $el.contents().toArray()) {
    if (
      child.type === 'tag' &&
      [
        'p',
        'div',
        'section',
        'article',
        'dl',
        'ul',
        'ol',
        'table',
        'blockquote',
        'pre',
        'details',
        'h4',
        'h5',
        'h6',
      ].includes(child.tagName.toLowerCase())
    ) {
      flushInline();
      childBlocks.push(...formatNodeToBlocks($, child, indentLevel));
    } else {
      const text = normalizeInlineText($(child).text());
      if (text) {
        inlineParts.push(text);
      }
    }
  }
  flushInline();

  return childBlocks;
}

/**
 * Analyzes DOM signals for a single section to feed the conservative provenance classifier.
 */
function analyzeSectionSignals(
  $: CheerioAPI,
  bucket: RawSectionBucket,
  rawText: string,
): SectionProvenanceSignals {
  const elementNodes = bucket.nodes.filter(isTagNode);

  let hasDialogueBlock = false;
  let dialogueChars = 0;
  let hasPreBlock = false;
  let hasBlockquote = false;
  let hasDialogueBranches = false;
  let hasTranscludedBookBody = bucket.fromTranscludeWrapper;

  for (const el of elementNodes) {
    const $el = $(el);
    const tag = el.tagName.toLowerCase();

    if (tag === 'pre' || $el.find('pre').length > 0) {
      hasPreBlock = true;
    }
    if (tag === 'blockquote' || $el.find('blockquote').length > 0) {
      hasBlockquote = true;
    }

    if (
      isFoldContainer($, el) ||
      $el.find('.mw-collapsible, .bwiki-fold, .bwiki-collapse, .ys-collapse-frame, details').length > 0
    ) {
      hasDialogueBranches = true;
    }
    if (
      (tag === 'dl' && $el.find('dl').length > 0) ||
      $el.find('dl dl, .dialogue-option, .dialogue-choice').length > 0
    ) {
      hasDialogueBranches = true;
    }

    if (
      ($el.attr('data-transclude') ?? '').length > 0 ||
      ($el.attr('class') ?? '').toLowerCase().includes('transclude') ||
      $el.hasClass('description-wrapper') ||
      $el.find('[data-transclude], .transclude, .book-text, .description-wrapper').length > 0
    ) {
      hasTranscludedBookBody = true;
    }

    if (isDialogueContainer($, el)) {
      hasDialogueBlock = true;
      dialogueChars += normalizeInlineText($el.text()).length;
    } else {
      const nestedDialogues = $el
        .find('.dialogue, .dialogue-container, .quest-dialogue')
        .filter(
          (_idx, dEl) =>
            $(dEl)
              .parents('.dialogue, .dialogue-container, .quest-dialogue')
              .length === 0,
        );
      if (nestedDialogues.length > 0) {
        hasDialogueBlock = true;
        nestedDialogues.each((_idx, dEl) => {
          dialogueChars += normalizeInlineText($(dEl).text()).length;
        });
      }
    }
  }

  const totalChars = normalizeInlineText(rawText).length;
  const dialogueTextRatio =
    totalChars > 0 ? Math.min(1, dialogueChars / totalChars) : 0;

  return {
    heading: bucket.heading,
    parentHeading: bucket.parentHeading,
    level: bucket.level,
    hasDialogueBlock,
    dialogueTextRatio,
    hasTranscludedBookBody,
    hasPreBlock,
    hasEditorialAnnotationMarkers: hasEditorialAnnotations(rawText),
    hasBlockquote,
    hasDialogueBranches,
    rawText,
  };
}

/**
 * Extracts validated internal wiki links from all DOM elements in a section.
 */
function extractSectionInternalLinks(
  $: CheerioAPI,
  nodes: AnyCheerioNode[],
  sourceSite: SourceSite,
): WikiLinkTarget[] {
  const links: WikiLinkTarget[] = [];

  for (const node of nodes) {
    if (!isTagNode(node)) {
      continue;
    }
    const $el = $(node);
    const anchors =
      node.tagName.toLowerCase() === 'a' ? $el : $el.find('a[href]');

    anchors.each((_idx, aEl) => {
      const $a = $(aEl);
      // Skip citation footnote jumps (`#cite_note-*`)
      const href = $a.attr('href') ?? '';
      if (!href || href.startsWith('#')) {
        return;
      }
      if ($a.closest('sup.reference').length > 0) {
        return;
      }
      const target = parseInternalWikiLink(sourceSite, href, $a.text());
      if (target) {
        links.push(target);
      }
    });
  }

  return dedupeWikiLinks(links);
}

/**
 * Splits sanitized content root into unified `H2`/`H3` sections in document order,
 * recursing through structural transclusion wrappers so `fromtitle=false`/`index=""`
 * sections receive deterministic, stable `section_id`s.
 */
export function splitAndClassifySections(params: {
  $: CheerioAPI;
  root: Cheerio<AnyCheerioNode>;
  pageContext: PageContext;
  pageUrl: string;
}): ParsedSection[] {
  const { $, root, pageContext, pageUrl } = params;

  const buckets: RawSectionBucket[] = [];
  let h2Counter = 0;
  let h3Counter = 0;
  let currentH2Id: string | null = null;
  let currentH2Heading: string | null = null;

  let activeBucket: RawSectionBucket = {
    sectionId: '__lead__',
    anchor: '',
    heading: pageContext.sourceSite === 'bwiki' ? '导语' : 'Lead',
    level: 0,
    parentSectionId: null,
    parentHeading: null,
    nodes: [],
    fromTranscludeWrapper: false,
  };
  buckets.push(activeBucket);

  const walkChildren = (
    container: Cheerio<AnyCheerioNode>,
    insideTransclude: boolean,
  ) => {
    for (const child of container.contents().toArray()) {
      if (child.type === 'text') {
        if (normalizeInlineText(child.data ?? '').length > 0) {
          activeBucket.nodes.push(child);
        }
        continue;
      }
      if (!isTagNode(child)) {
        continue;
      }

      const el = child;
      const headingInfo = extractHeadingInfo($, el);

      if (headingInfo) {
        if (headingInfo.level === 2) {
          h2Counter += 1;
          h3Counter = 0;
          currentH2Id = `s${h2Counter}`;
          currentH2Heading = headingInfo.heading;

          activeBucket = {
            sectionId: currentH2Id,
            anchor: headingInfo.anchor,
            heading: headingInfo.heading,
            level: 2,
            parentSectionId: null,
            parentHeading: null,
            nodes: [],
            fromTranscludeWrapper: insideTransclude,
          };
          buckets.push(activeBucket);
        } else {
          h3Counter += 1;
          const sectionId =
            currentH2Id !== null ? `${currentH2Id}.${h3Counter}` : `s0.${h3Counter}`;
          activeBucket = {
            sectionId,
            anchor: headingInfo.anchor,
            heading: headingInfo.heading,
            level: 3,
            parentSectionId: currentH2Id,
            parentHeading: currentH2Heading,
            nodes: [],
            fromTranscludeWrapper: insideTransclude,
          };
          buckets.push(activeBucket);
        }
        continue;
      }

      const tag = el.tagName.toLowerCase();
      const $el = $(el);
      const isTranscludeDiv =
        insideTransclude ||
        ($el.attr('data-transclude') ?? '').length > 0 ||
        ($el.attr('class') ?? '').toLowerCase().includes('transclude');

      // Recurse into structural wrappers that contain H2/H3 (e.g. Fandom {{Transclude}} wrappers)
      if (
        STRUCTURAL_WRAPPER_TAGS.has(tag) &&
        !isFoldContainer($, el) &&
        !isDialogueContainer($, el) &&
        $el.find('h2, h3').length > 0
      ) {
        walkChildren($el, isTranscludeDiv);
        continue;
      }

      activeBucket.nodes.push(el);
      if (isTranscludeDiv) {
        activeBucket.fromTranscludeWrapper = true;
      }
    }
  };

  walkChildren(root, false);

  const sections: ParsedSection[] = [];

  for (const bucket of buckets) {
    const blocks: string[] = [];
    for (const node of bucket.nodes) {
      blocks.push(...formatNodeToBlocks($, node, 0));
    }

    const content = normalizeWhitespace(blocks.join('\n\n'));

    // Skip empty lead or empty References/Navigation shells
    if (bucket.level === 0 && content.length === 0) {
      continue;
    }
    if (
      bucket.level > 0 &&
      content.length === 0 &&
      SKIP_EMPTY_META_HEADINGS.test(bucket.heading)
    ) {
      continue;
    }

    const elementNodes = bucket.nodes.filter(isTagNode);
    const citationIds = extractSectionCitationIds($, elementNodes);
    const internalLinks = extractSectionInternalLinks(
      $,
      bucket.nodes,
      pageContext.sourceSite,
    );
    const signals = analyzeSectionSignals($, bucket, content);
    const decision = classifySectionProvenance(pageContext, signals);

    sections.push({
      section_id: bucket.sectionId,
      anchor: bucket.anchor,
      heading: bucket.heading,
      level: bucket.level,
      parent_section_id: bucket.parentSectionId,
      url: buildSectionUrl(pageUrl, bucket.anchor),
      provenance: decision.provenance,
      provenance_reason: decision.reason,
      downgraded: decision.downgraded,
      content,
      blocks,
      estimated_tokens: estimateTokens(content),
      citation_ids: citationIds,
      has_citations: citationIds.length > 0,
      citation_count: citationIds.length,
      has_dialogue_branches: signals.hasDialogueBranches,
      internal_links: internalLinks,
    });
  }

  return sections;
}
