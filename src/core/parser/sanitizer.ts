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
].join(', ');

const HIDDEN_STYLE_REGEX =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s*;|$)|font-size\s*:\s*0(?:px|em|rem|%)?(?:\s*;|$))/i;

const BWIKI_NOTICE_BANNER_TEXT_REGEX =
  /(?:严禁.*内鬼|禁止.*内鬼|禁止发布.*测试服|测试服.*泄露|未公开测试内容.*严禁|剧透提醒.*请勿)/;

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
 *    北陆图书馆 top nav bar & anti-leak notice banners — while preserving in-body
 *    `{{折叠}}` / `.dialogue` branches and legitimate `未实装` content.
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

  // Remove inline-hidden elements (`display:none`, `visibility:hidden`, etc.)
  root.find('[style]').each((_idx, el) => {
    const style = $(el).attr('style') ?? '';
    if (HIDDEN_STYLE_REGEX.test(style)) {
      // Never strip an intentional in-body dialogue fold wrapper's content if explicitly marked
      const cls = ($(el).attr('class') ?? '').toLowerCase();
      if (cls.includes('mw-collapsible-content') || cls.includes('bwiki-fold-content')) {
        return;
      }
      $(el).remove();
    }
  });

  // Step 3: Site-specific noise templates & controls
  if (sourceSite === 'fandom') {
    root.find(FANDOM_NOISE_SELECTORS).remove();
  } else {
    root.find(BWIKI_NOISE_SELECTORS).remove();

    // Remove unlabeled BWIKI top notice banners ("禁内鬼" / "北陆图书馆" top nav tables/divs)
    // without touching actual article sections or `未实装` character lists.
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

    // Remove bottom navigation collapsibles while preserving in-body dialogue `{{折叠}}`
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
