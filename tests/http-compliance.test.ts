import { describe, expect, it } from 'vitest';
import {
  assertCompliantHeaders,
  buildHonestUserAgent,
  CompliantHttpClient,
  HttpComplianceError,
  shouldBypassProxy,
  type HttpRequest,
  type HttpTransport,
} from '../src/core/http/http-client.js';

describe('HTTP request header compliance assertions', () => {
  it('sends an honest custom User-Agent without browser tokens or Referer', async () => {
    const captured: HttpRequest[] = [];
    const mockTransport: HttpTransport = {
      async request(req) {
        captured.push(req);
        return { status: 200, headers: {}, body: '<html></html>' };
      },
    };

    const client = new CompliantHttpClient({ transport: mockTransport });
    await client.get('https://wiki.biligame.com/ys/%E5%8E%9F%E7%A5%9E');

    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    const headerKeysLower = Object.keys(req.headers).map((k) => k.toLowerCase());

    expect(headerKeysLower).not.toContain('referer');
    expect(headerKeysLower).not.toContain('origin');
    expect(headerKeysLower.some((k) => k.startsWith('sec-fetch-'))).toBe(false);
    expect(headerKeysLower.some((k) => k.startsWith('sec-ch-ua'))).toBe(false);

    const ua = req.headers['user-agent']!;
    expect(ua).toBe(buildHonestUserAgent());
    expect(ua).toMatch(/^imaginary-codex\/\d+\.\d+\.\d+/);
    expect(ua).not.toMatch(/Mozilla|AppleWebKit|Chrome|Safari|Firefox|Edg|Gecko/i);
  });

  it('always attaches format=json, formatversion=2, and maxlag=5 on MediaWiki API calls', async () => {
    const captured: HttpRequest[] = [];
    const mockTransport: HttpTransport = {
      async request(req) {
        captured.push(req);
        return { status: 200, headers: {}, body: '{}' };
      },
    };

    const client = new CompliantHttpClient({ transport: mockTransport });
    await client.getMediaWikiApi('https://wiki.biligame.com/ys/api.php', {
      action: 'query',
      list: 'search',
      srsearch: '白夜国馆藏',
    });

    expect(captured).toHaveLength(1);
    const parsedUrl = new URL(captured[0]!.url);
    expect(parsedUrl.searchParams.get('format')).toBe('json');
    expect(parsedUrl.searchParams.get('formatversion')).toBe('2');
    expect(parsedUrl.searchParams.get('maxlag')).toBe('5');
    expect(Object.keys(captured[0]!.headers).map((k) => k.toLowerCase())).not.toContain(
      'referer',
    );
  });

  it('rejects any attempt to inject Referer or spoofed browser headers', async () => {
    const mockTransport: HttpTransport = {
      async request() {
        return { status: 200, headers: {}, body: '' };
      },
    };
    const client = new CompliantHttpClient({ transport: mockTransport });

    await expect(
      client.get('https://wiki.biligame.com/ys/api.php', {
        extraHeaders: { Referer: 'https://wiki.biligame.com/ys/' },
      }),
    ).rejects.toThrow(HttpComplianceError);

    await expect(
      client.get('https://wiki.biligame.com/ys/api.php', {
        extraHeaders: { 'Sec-Fetch-Site': 'same-origin' },
      }),
    ).rejects.toThrow(HttpComplianceError);
  });

  it('rejects spoofed browser User-Agent strings at assertion layer', () => {
    expect(() =>
      assertCompliantHeaders({
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0',
      }),
    ).toThrow(HttpComplianceError);

    expect(() =>
      assertCompliantHeaders({
        'user-agent': 'imaginary-codex/0.1.0 Mozilla/5.0',
      }),
    ).toThrow(HttpComplianceError);

    expect(() =>
      assertCompliantHeaders({
        'user-agent': 'imaginary-codex/0.1.0 (+https://github.com/imaginary-codex/imaginary-codex)',
        referer: 'https://wiki.biligame.com/ys/',
      }),
    ).toThrow(HttpComplianceError);
  });

  it('Audit H-4: handles wildcard (*.domain) and :port entries in NO_PROXY cleanly', () => {
    expect(
      shouldBypassProxy('https://wiki.biligame.com/ys/原神', '*.biligame.com'),
    ).toBe(true);
    expect(
      shouldBypassProxy(
        'https://wiki.biligame.com/ys/原神',
        'wiki.biligame.com:443',
      ),
    ).toBe(true);
    expect(
      shouldBypassProxy('https://wiki.biligame.com/ys/原神', '.biligame.com'),
    ).toBe(true);
    expect(
      shouldBypassProxy(
        'https://genshin-impact.fandom.com/api.php',
        '*.biligame.com,localhost:8080',
      ),
    ).toBe(false);
    expect(
      shouldBypassProxy('https://genshin-impact.fandom.com/api.php', '*'),
    ).toBe(true);
  });
});
