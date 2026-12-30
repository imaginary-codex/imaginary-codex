import type { Cheerio, CheerioAPI } from 'cheerio';
import type { SourceSite } from '../contracts/v1.js';
import { normalizeInlineText } from './text-utils.js';

type AnyCheerioNode = ReturnType<CheerioAPI>[number];
type TagNode = Extract<AnyCheerioNode, { tagName: string }>;

function isTagNode(node: AnyCheerioNode): node is TagNode {
  return node.type === 'tag' && 'tagName' in node;
}

const UNIVERSAL_NOISE_SELECTORS = [
  'script',
  'style',
  'noscript',
  'input',
  'iframe',
  'object',
  'embed',
  'template',
  'svg',
  '.toc',
  '#toc',
  '.mw-editsection',
  '.navbox',
  '.navbox-inner',
  '.navbox-container',
  '.va-navbox',
  '.va-navbox-border',
  '.audio-button',
  '.media-audio',
  '.ad-slot',
  '.advertisement',
  '.share-bar',
  '.printfooter',
  '.catlinks',
  '#catlinks',
  '.mw-empty-elt',
  '.mw-jump-link',
  '.noprint',
  '.mbox-image',
  '.mw-indicators',
  '.mw-collapsible-toggle',
  '[hidden]',
  '[aria-hidden="true"]',
].join(', ');

const FANDOM_NOISE_SELECTORS = [
  '[data-tracking]',
  '.fandom-community-header',
  '.page-header__actions',
  '.reference-accessdate',
  '.wds-dropdown',
  '.portable-infobox',
  '.page-footer',
  '.global-navigation',
].join(', ');

const BWIKI_NOISE_SELECTORS = [
  '.beilu-nav',
  '.library-nav',
  '.bwiki-top-nav',
  '.bwiki-breadcrumb',
  '.beilu-breadcrumb',
  '.breadcrumb',
  '.bwiki-navbox',
  '.bottom-nav',
  '.bwiki-notice',
  '.wiki-notice',
  '.leak-warning',
  '.spoiler-banner',
  '.notice-banner',
  '.ambox',
  '.mbox',
  '.bwiki-infobox',
  '.wikitable.infobox',
  'table.infobox',
  '[data-template="面包屑"]',
  // Observed real BWIKI site-chrome, toggle badges, hover duplicates, and broken file redlinks
  '.bg-snm',
  '.ys-collapse-explain',
  '.panel-heading .badge',
  '.itemhover .iteminfo',
  'a.new[title^="文件:"]',
  'a.new[title^="File:"]',
].join(', ');

const HIDDEN_STYLE_REGEX =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s*;|$)|font-size\s*:\s*0(?:px|em|rem|%)?(?:\s*;|$))/i;

const BWIKI_NOTICE_BANNER_TEXT_REGEX =
  /(?:严禁.*内鬼|禁止.*内鬼|禁止发布.*测试服|测试服.*泄露|未公开测试内容.*严禁|剧透提醒.*请勿|如果是第一次来，按"Ctrl\+D"可以收藏)/;

const BWIKI_TOOLBAR_TEXT_REGEX = /^阅\s+编\s+刷\s+历(?:\s|$)/;

const RAW_CSS_ONLY_TEXT_REGEX =
  /^\s*(?:html|body|[.#]?[a-z][a-z0-9_-]*)\s*\{[^{}]*\}\s*$/i;

const BWIKI_TOP_NAV_TEXT_REGEX = /北陆图书馆/;

/**
 * Recursively removes all HTML comment nodes (`<!-- ... -->`) from a subtree.
 */
function removeAllCommentNodes(
  $: CheerioAPI,
  container: Cheerio<AnyCheerioNode>,
): void {
  container.contents().each((_idx, node) => {
    if (node.type === 'comment') {
      $(node).remove();
      return;
    }
    if (node.type === 'tag') {
      removeAllCommentNodes($, $(node));
    }
  });
}

/**
 * Checks whether an element is a collapsible dialogue/lore container that must
 * be preserved (not a navigation box).
 */
function isDialogueFoldContainer($: CheerioAPI, el: AnyCheerioNode): boolean {
  const $el = $(el);
  const cls = ($el.attr('class') ?? '').toLowerCase();
  if (cls.includes('navbox') || cls.includes('nav-box') || cls.includes('bottom-nav')) {
    return false;
  }
  return (
    cls.includes('mw-collapsible') ||
    cls.includes('bwiki-fold') ||
    cls.includes('bwiki-collapse') ||
    cls.includes('dialogue-fold') ||
    (isTagNode(el) && el.tagName.toLowerCase() === 'details')
  );
}

/**
 * Resolves the primary article content container in a loaded Cheerio document.
 */
export function resolveContentRoot($: CheerioAPI): Cheerio<AnyCheerioNode> {
  const parserOutput = $('#mw-content-text .mw-parser-output').first();
  if (parserOutput.length > 0) {
    return parserOutput;
  }
  const directOutput = $('.mw-parser-output').first();
  if (directOutput.length > 0) {
    return directOutput;
  }
  const body = $('body').first();
  if (body.length > 0) {
    return body;
  }
  return $.root() as unknown as Cheerio<AnyCheerioNode>;
}

/**
 * Applies the mandatory DOM security & noise sanitization pipeline (Contract §6.1)
 * in fixed order prior to section splitting:
 * 1. Remove all HTML comments (`<!-- ... -->`).
 * 2. Remove hidden DOM (`display:none`, `visibility:hidden`, `aria-hidden="true"`)
 *    and active/embedded tags (`<script>`, `<style>`, `<noscript>`, `<input>`, `<iframe>`).
 * 3. Strip site-specific noise templates, `.audio-button`, navboxes, BWIKI
 *    Beilu Library top nav bar & anti-leak notice banners — while preserving in-body
 *    collapsible / `.dialogue` branches and legitimate unreleased-character summary content.
 */
export function sanitizeContentDom(
  $: CheerioAPI,
  root: Cheerio<AnyCheerioNode>,
  sourceSite: SourceSite,
): void {
  // Step 1: Remove every HTML comment node recursively
  removeAllCommentNodes($, root);

  // Step 2: Remove universal noise, active tags, hidden attributes, and audio placeholders
  root.find(UNIVERSAL_NOISE_SELECTORS).remove();

  // Collect visible `.mw-customtoggle-<slug>` tokens on BWIKI so only collapsible
  // panels paired with a real visible toggle (never orphan invisible divs) are preserved.
  const visibleCustomToggleSlugs = new Set<string>();
  if (sourceSite === 'bwiki') {
    root.find('[class*="mw-customtoggle-"]').each((_idx, el) => {
      const $el = $(el);
      const style = $el.attr('style') ?? '';
      if (
        HIDDEN_STYLE_REGEX.test(style) ||
        $el.closest('.navbox, .bwiki-navbox, .bottom-nav').length > 0
      ) {
        return;
      }
      const tokens = ($el.attr('class') ?? '').toLowerCase().split(/\s+/);
      for (const token of tokens) {
        if (token.startsWith('mw-customtoggle-')) {
          const slug = token.slice('mw-customtoggle-'.length);
          if (slug.length > 0) {
            visibleCustomToggleSlugs.add(slug);
          }
        }
      }
    });
  }

  // Remove inline-hidden elements (`display:none`, `visibility:hidden`, etc.)
  root.find('[style]').each((_idx, el) => {
    const $el = $(el);
    const style = $el.attr('style') ?? '';
    if (HIDDEN_STYLE_REGEX.test(style)) {
      // Preserve intentional in-body dialogue fold panels, tabbed artifact/lore containers,
      // and BWIKI character story custom-collapsible table cells (strictly excluding
      // navigation boxes, orphan invisible blocks, and inline spans so hidden prompt-injection nodes stay stripped).
      const cls = ($el.attr('class') ?? '').toLowerCase();
      const classTokens = cls.split(/\s+/).filter(Boolean);
      const elId = ($el.attr('id') ?? '').toLowerCase();
      const customSlug = elId.startsWith('mw-customcollapsible-')
        ? elId.slice('mw-customcollapsible-'.length)
        : '';
      const hasNonDisplayHiding =
        /(?:^|;)\s*(?:visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?|font-size\s*:\s*0(?:px|em|rem|%)?)(?:\s*!important)?(?:\s*;|$)/i.test(
          style,
        );
      const isCustomCollapsibleLorePanel =
        sourceSite === 'bwiki' &&
        !hasNonDisplayHiding &&
        isTagNode(el) &&
        (el.tagName.toLowerCase() === 'td' || el.tagName.toLowerCase() === 'div') &&
        customSlug.length > 0 &&
        visibleCustomToggleSlugs.has(customSlug) &&
        classTokens.includes('mw-collapsible') &&
        classTokens.includes('mw-collapsed') &&
        !cls.includes('navbox') &&
        $el.closest('.navbox, .bwiki-navbox, .bottom-nav').length === 0;
      if (
        cls.includes('mw-collapsible-content') ||
        cls.includes('bwiki-fold-content') ||
        cls.includes('ys-collapse-content') ||
        isCustomCollapsibleLorePanel ||
        (cls.includes('resp-tab-content') &&
          $el.closest('.resp-tabs-container').length > 0 &&
          $el.closest('.navbox, .bwiki-navbox').length === 0)
      ) {
        return;
      }
      $el.remove();
    }
  });

  // Step 3: Site-specific noise templates & controls
  if (sourceSite === 'fandom') {
    root.find(FANDOM_NOISE_SELECTORS).remove();
    // Strip Fandom Change History edit/create UI links (`[Edit History]` / `[Create New History]`)
    root.find('.change-history-header a[href*="action=edit"]').each((_idx, aEl) => {
      const parent = $(aEl).parent();
      const parentText = normalizeInlineText(parent.text());
      if (/^\[?\s*(?:edit history|create new history)\s*\]?$/i.test(parentText)) {
        parent.remove();
      } else {
        $(aEl).remove();
      }
    });
  } else {
    root.find(BWIKI_NOISE_SELECTORS).remove();

    // Strip non-lore `.main-line-wrap` layout shells while preserving `.main-line-wrap.relic`
    // and any wrapper holding tabbed artifact/lore stories (`.resp-tabs-container .story`).
    root.find('.main-line-wrap').each((_idx, el) => {
      const $el = $(el);
      if (
        $el.hasClass('relic') ||
        $el.find('.resp-tabs-container .story, .resp-tab-content .story').length > 0
      ) {
        return;
      }
      $el.remove();
    });

    // Remove leaked raw-CSS-only `<p>` nodes (e.g. `html { scroll-padding-top: 33.3%; }`)
    root.children('p').each((_idx, el) => {
      const text = normalizeInlineText($(el).text());
      if (text && RAW_CSS_ONLY_TEXT_REGEX.test(text)) {
        $(el).remove();
      }
    });

    // Remove unlabeled BWIKI top notice banners (anti-leak notice / Beilu Library nav / view-edit-purge-history toolbar)
    // without touching actual article sections or unreleased-character lists.
    root.children('div, table, aside').each((_idx, el) => {
      if (isDialogueFoldContainer($, el)) {
        return;
      }
      const $el = $(el);
      // Do not touch containers that wrap real H2/H3 article sections
      if ($el.find('h2, h3').length > 0) {
        return;
      }
      const text = normalizeInlineText($el.text());
      if (!text) {
        return;
      }
      if (text.length < 300 && BWIKI_TOOLBAR_TEXT_REGEX.test(text)) {
        $el.remove();
        return;
      }
      if (
        text.length < 400 &&
        BWIKI_NOTICE_BANNER_TEXT_REGEX.test(text)
      ) {
        $el.remove();
        return;
      }
      if (
        text.length < 300 &&
        BWIKI_TOP_NAV_TEXT_REGEX.test(text) &&
        ($el.find('a').length >= 2 || text.includes('>') || text.includes('»'))
      ) {
        $el.remove();
      }
    });

    // Remove bottom navigation collapsibles while preserving in-body dialogue collapsibles
    root.find('.mw-collapsible, .bwiki-collapse').each((_idx, el) => {
      const $el = $(el);
      const cls = ($el.attr('class') ?? '').toLowerCase();
      const headerText = normalizeInlineText(
        $el.find('th, .mw-collapsible-header, .fold-title').first().text(),
      );
      if (
        cls.includes('navbox') ||
        /(?:^|\s)(?:导航|底部导航|相关词条导航|目录导航)(?:\s|$)/.test(headerText)
      ) {
        $el.remove();
      }
    });
  }
}
