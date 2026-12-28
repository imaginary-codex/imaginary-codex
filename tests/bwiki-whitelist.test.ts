import { describe, expect, it } from 'vitest';
import {
  BwikiPathWhitelistError,
  isAllowedBwikiPageUrl,
  validateBwikiPageUrl,
} from '../src/core/http/bwiki-whitelist.js';

describe('BWIKI main-namespace path whitelist validator', () => {
  it('allows valid main-namespace titles, subpages, anchors, and legitimate 未实装 page', () => {
    const allowedCases = [
      '白夜国馆藏',
      '白夜国馆藏#日月前事',
      '未实装',
      '万国诸卷拾遗/蒙德',
      '蒙德·地理',
      '/ys/大慈树王',
      '/ys/%E7%99%BD%E5%A4%9C%E5%9B%BD%E9%A6%86%E8%97%8F#%E6%97%A5%E6%9C%88%E5%89%8D%E4%BA%8B',
      'https://wiki.biligame.com/ys/%E6%9C%AA%E5%AE%9E%E8%A3%85',
      'https://wiki.biligame.com/ys/魔神任务：序章',
    ];

    for (const input of allowedCases) {
      const validated = validateBwikiPageUrl(input);
      expect(validated.canonicalUrl.startsWith('https://wiki.biligame.com/ys/')).toBe(
        true,
      );
      expect(validated.canonicalUrl).not.toContain('#');
      expect(isAllowedBwikiPageUrl(input)).toBe(true);
    }

    const withAnchor = validateBwikiPageUrl('白夜国馆藏#日月前事');
    expect(withAnchor.title).toBe('白夜国馆藏');
    expect(withAnchor.anchor).toBe('日月前事');
  });

  it('blocks all robots.txt disallowed scripts, query params, and non-main namespaces', () => {
    const blockedCases = [
      'https://wiki.biligame.com/ys/index.php?title=原神',
      'https://wiki.biligame.com/ys/load.php?modules=site',
      'https://wiki.biligame.com/ys/api.php?action=query',
      'https://wiki.biligame.com/ys/api.php',
      'https://wiki.biligame.com/ys/skins/common/foo.css',
      '/ys/特殊:搜索',
      '/ys/Special:RecentChanges',
      '/ys/模板:折叠',
      '/ys/Template:Navbox',
      '/ys/文件:Test.png',
      '/ys/File:Test.png',
      '/ys/User:Example',
      '/ys/用户:某编者',
      '/ys/MediaWiki:Common.css',
      '/ys/分类:书籍',
      '/ys/Category:Books',
      '/ys/模块:Data',
      '/ys/Module:Data',
      '/ys/:Special:Search',
      '/ys/:文件:Test.png',
      '特殊：所有页面',
      'https://wiki.biligame.com/ys/原神?diff=123',
      'https://wiki.biligame.com/ys/原神?oldid=456',
      'https://wiki.biligame.com/ys/原神?biliLogin=1',
      'https://wiki.biligame.com/ys/原神?action=edit',
      'https://evil.example.com/ys/原神',
      '/other/原神',
      '',
    ];

    for (const input of blockedCases) {
      expect(() => validateBwikiPageUrl(input), `should block: ${input}`).toThrow(
        BwikiPathWhitelistError,
      );
      expect(isAllowedBwikiPageUrl(input), `should be false: ${input}`).toBe(
        false,
      );
    }
  });

  it('defeats percent-encoded, double-encoded, and path-traversal bypass attempts', () => {
    const bypassAttempts = [
      '/ys/%E7%89%B9%E6%AE%8A%3A%E6%90%9C%E7%B4%A2', // 特殊:搜索
      '/ys/%25E7%2589%25B9%25E6%25AE%258A%253A%25E6%2590%259C%25E7%25B4%25A2', // double-encoded 特殊:搜索
      '/ys/File%253ASecret.png',
      '/ys/..%2F..%2Fetc%2Fpasswd',
      '/ys/%252E%252E/skins/foo',
      '/ys/index.php%3Faction%3Dhistory',
      '/ys/foo%3Fdiff%3D1',
      '/ys/foo%3FbiliLogin%3D1',
      '/ys/%E0%A4%A', // malformed percent-encoding
      // Audit H-1: pre-normalization multi-underscore/whitespace & built-in namespace aliases
      '/ys/User__talk:Example',
      '/ys/Template__talk:Navbox',
      '/ys/Category  talk:Books',
      '/ys/_:Special:Search',
      '/ys/Image:Test.png',
      '/ys/图像:Test.png',
      '/ys/Media:Test.ogg',
      '/ys/媒体:Test.ogg',
      '/ys/Widget talk:Foo',
    ];

    for (const attempt of bypassAttempts) {
      expect(() => validateBwikiPageUrl(attempt), `should block bypass: ${attempt}`).toThrow(
        BwikiPathWhitelistError,
      );
    }
  });
});
