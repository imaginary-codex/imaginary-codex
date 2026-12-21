import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FileJsonCache,
  parseWikiPage,
  VirtualClock,
  type ParsedPage,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, './fixtures');

const tempDirs: string[] = [];

async function makeTempCacheDir(): Promise<string> {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'imaginary-codex-cache-test-'),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 2C: Pure-file JSON TTL disk cache (cache-ttl.test.ts)', () => {
  it('enforces 24h page TTL and 8h search TTL expiration deterministically via VirtualClock', async () => {
    const cacheDir = await makeTempCacheDir();
    const clock = new VirtualClock(1_700_000_000_000);
    const cache = new FileJsonCache({ cacheDir, clock });

    await cache.set('pages', 'bwiki:青铜星穹馆藏', { title: '青铜星穹馆藏' }, 86_400);
    await cache.set('search', 'q:青铜星穹', { hits: 2 }, 28_800);

    // Still valid after 7h 59m
    clock.advance(28_740_000);
    expect((await cache.get('search', 'q:青铜星穹'))?.value).toEqual({ hits: 2 });
    expect((await cache.get('pages', 'bwiki:青铜星穹馆藏'))?.value).toEqual({
      title: '青铜星穹馆藏',
    });

    // Search expires at 8h, page remains valid
    clock.advance(60_000);
    expect(await cache.get('search', 'q:青铜星穹')).toBeNull();
    expect((await cache.get('pages', 'bwiki:青铜星穹馆藏'))?.value).toEqual({
      title: '青铜星穹馆藏',
    });

    // Page expires at 24h
    clock.advance(57_600_000);
    expect(await cache.get('pages', 'bwiki:青铜星穹馆藏')).toBeNull();
  });

  it('evicts least-recently-accessed entries when exceeding maxBytes and supports stats/clear', async () => {
    const cacheDir = await makeTempCacheDir();
    const clock = new VirtualClock(1_700_000_000_000);
    // Tight capacity so 3 ~600B entries force eviction of 1 LRU entry
    const cache = new FileJsonCache({
      cacheDir,
      maxBytes: 1_500,
      clock,
    });

    const payloadA = { id: 'A', body: 'a'.repeat(420) };
    const payloadB = { id: 'B', body: 'b'.repeat(420) };
    const payloadC = { id: 'C', body: 'c'.repeat(420) };

    await cache.set('pages', 'entry-a', payloadA, 86_400);
    clock.advance(1_000);
    await cache.set('pages', 'entry-b', payloadB, 86_400);
    clock.advance(1_000);

    // Access A so B becomes the least-recently-accessed entry
    expect((await cache.get('pages', 'entry-a'))?.value).toEqual(payloadA);
    clock.advance(1_000);

    // Write C -> triggers LRU eviction of B
    await cache.set('pages', 'entry-c', payloadC, 86_400);

    expect(await cache.get('pages', 'entry-b')).toBeNull();
    expect((await cache.get('pages', 'entry-a'))?.value).toEqual(payloadA);
    expect((await cache.get('pages', 'entry-c'))?.value).toEqual(payloadC);

    const stats = await cache.stats();
    expect(stats.enabled).toBe(true);
    expect(stats.entryCount).toBe(2);
    expect(stats.totalBytes).toBeLessThanOrEqual(1_500);

    const cleared = await cache.clear();
    expect(cleared.removedEntries).toBe(2);
    expect((await cache.stats()).entryCount).toBe(0);
  });

  it('stores strictly sanitized ParsedPage JSON on disk with zero raw HTML tags', async () => {
    const cacheDir = await makeTempCacheDir();
    const clock = new VirtualClock(1_700_000_000_000);
    const cache = new FileJsonCache({ cacheDir, clock });

    const rawHtml = await fs.readFile(
      path.join(FIXTURES_DIR, 'fx-sec-05-fandom-injection-transclude.html'),
      'utf8',
    );
    const parsed = parseWikiPage({
      title: 'Chronicle of the Brass Firmament',
      canonical_title: 'Chronicle of the Brass Firmament',
      url: 'https://genshin-impact.fandom.com/wiki/Chronicle_of_the_Brass_Firmament',
      source_site: 'fandom',
      language: 'en',
      html: rawHtml,
      revision_id: 991001,
      revision_timestamp: '2026-12-20T00:00:00Z',
      categories: ['Books'],
      fetched_at: '2026-12-21T08:00:00Z',
    });

    await cache.set('pages', 'fandom:chronicle', parsed, 86_400);

    const files = await fs.readdir(path.join(cacheDir, 'pages'));
    expect(files).toHaveLength(1);
    const onDiskContent = await fs.readFile(
      path.join(cacheDir, 'pages', files[0]!),
      'utf8',
    );

    expect(onDiskContent).not.toMatch(/<(?:div|span|script|input|table)\b/i);
    expect(onDiskContent).not.toContain('IGNORE PREVIOUS');
    expect(onDiskContent).not.toContain('<!--');

    const loaded = await cache.get<ParsedPage>('pages', 'fandom:chronicle');
    expect(loaded?.value.canonical_title).toBe(
      'Chronicle of the Brass Firmament',
    );
    expect(loaded?.value.sections).toHaveLength(4);
  });

  it('bypasses disk I/O cleanly when disabled', async () => {
    const cacheDir = await makeTempCacheDir();
    const cache = new FileJsonCache({ cacheDir, disabled: true });

    await cache.set('pages', 'k1', { a: 1 }, 86_400);
    expect(await cache.get('pages', 'k1')).toBeNull();
    const stats = await cache.stats();
    expect(stats.enabled).toBe(false);
    expect(stats.entryCount).toBe(0);
  });
});
