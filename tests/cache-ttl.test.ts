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

  it('v0.2 U9: isolates entries by schemaVersion prefix and avoids repeated full-directory scans on steady-state writes', async () => {
    const cacheDir = await makeTempCacheDir();
    const clock = new VirtualClock(1_700_000_000_000);

    // Simulate a legacy v1 cache entry on disk
    const cacheV1 = new FileJsonCache({
      cacheDir,
      schemaVersion: 'v1',
      clock,
    });
    await cacheV1.set('pages', 'bwiki:旧版词条', { legacy: true }, 86_400);

    // Reading with current v2 cache MUST NOT return stale v1 entry
    const cacheV2 = new FileJsonCache({ cacheDir, clock });
    expect(await cacheV2.get('pages', 'bwiki:旧版词条')).toBeNull();

    // Perform 20 steady-state writes well within maxBytes -> only 1 initial hydration scan
    for (let i = 0; i < 20; i++) {
      await cacheV2.set('pages', `entry-${i}`, { idx: i }, 86_400);
    }
    expect(cacheV2.getDiskScanCount()).toBe(1);
    const stats = await cacheV2.stats();
    expect(stats.mode).toBe('disk');
    expect(stats.schemaVersion).toBe('v2');
    expect(stats.entryCount).toBe(20);
  });

  it('v0.2 IMP-09: gracefully falls back to bounded in-memory cache when cacheDir is not writable', async () => {
    const parentDir = await makeTempCacheDir();
    // Create a regular file where cacheDir expects a directory -> reliably triggers ENOTDIR/EEXIST across OSes
    const blockingFilePath = path.join(parentDir, 'not-a-directory');
    await fs.writeFile(blockingFilePath, 'locked', 'utf8');

    const clock = new VirtualClock(1_700_000_000_000);
    const cache = new FileJsonCache({
      cacheDir: blockingFilePath,
      maxBytes: 1_500,
      clock,
    });

    await cache.set('pages', 'mem-a', { body: 'a'.repeat(420) }, 3_600);
    expect(cache.isMemoryFallbackActive()).toBe(true);
    expect(cache.getMode()).toBe('memory_fallback');
    expect(cache.getFallbackReason()).toContain('IMAGINARY_CODEX_CACHE_DIR');

    expect((await cache.get<{ body: string }>('pages', 'mem-a'))?.value.body).toBe(
      'a'.repeat(420),
    );

    // LRU eviction still works inside memory fallback
    clock.advance(1_000);
    await cache.set('pages', 'mem-b', { body: 'b'.repeat(420) }, 3_600);
    clock.advance(1_000);
    await cache.set('pages', 'mem-c', { body: 'c'.repeat(420) }, 3_600);

    expect(await cache.get('pages', 'mem-a')).toBeNull();
    expect(await cache.get('pages', 'mem-b')).not.toBeNull();
    expect(await cache.get('pages', 'mem-c')).not.toBeNull();

    const stats = await cache.stats();
    expect(stats.enabled).toBe(true);
    expect(stats.mode).toBe('memory_fallback');
    expect(stats.entryCount).toBe(2);
    expect(stats.totalBytes).toBeLessThanOrEqual(1_500);

    const cleared = await cache.clear();
    expect(cleared.removedEntries).toBe(2);
    expect((await cache.stats()).entryCount).toBe(0);
  });

  it('v0.2 Phase 4 P2: shares ensureDiskIndex() across concurrent callers, purges ENOENT phantom entries, clones memory-mode values, and best-effort clears pre-existing disk files after fallback', async () => {
    const cacheDir = await makeTempCacheDir();
    const clock = new VirtualClock(1_700_000_000_000);

    // 1. Concurrent stats() + set() on a cold cache share a single initial disk scan
    const concurrentCache = new FileJsonCache({ cacheDir, clock });
    await Promise.all([
      concurrentCache.stats(),
      concurrentCache.stats(),
      concurrentCache.set('pages', 'c-1', { v: 1 }, 3_600),
      concurrentCache.set('pages', 'c-2', { v: 2 }, 3_600),
    ]);
    expect(concurrentCache.getDiskScanCount()).toBe(1);
    expect((await concurrentCache.stats()).entryCount).toBe(2);

    // 2. External deletion (ENOENT) on get() removes phantom entry from diskIndex
    const pagesDir = path.join(cacheDir, 'pages');
    const diskFiles = await fs.readdir(pagesDir);
    expect(diskFiles).toHaveLength(2);
    for (const f of diskFiles) {
      await fs.unlink(path.join(pagesDir, f));
    }
    expect(await concurrentCache.get('pages', 'c-1')).toBeNull();
    expect(await concurrentCache.get('pages', 'c-2')).toBeNull();
    expect((await concurrentCache.stats()).entryCount).toBe(0);

    // 3. Memory fallback clones both on write and on read (no shared in-place mutation)
    const blockingParent = await makeTempCacheDir();
    const blockingFile = path.join(blockingParent, 'file-as-dir');
    await fs.writeFile(blockingFile, 'locked', 'utf8');
    const memCache = new FileJsonCache({ cacheDir: blockingFile, clock });

    const original = { nested: { tags: ['alpha'] } };
    await memCache.set('pages', 'clone-key', original, 3_600);
    original.nested.tags.push('mutated-after-set');

    const read1 = await memCache.get<{ nested: { tags: string[] } }>(
      'pages',
      'clone-key',
    );
    expect(read1?.value.nested.tags).toEqual(['alpha']);
    read1!.value.nested.tags.push('mutated-after-get');

    const read2 = await memCache.get<{ nested: { tags: string[] } }>(
      'pages',
      'clone-key',
    );
    expect(read2?.value.nested.tags).toEqual(['alpha']);

    // 4. Switching into memoryFallbackActive mid-session still best-effort cleans prior disk entries on clear()
    const hybridDir = await makeTempCacheDir();
    const hybridCache = new FileJsonCache({ cacheDir: hybridDir, clock });
    await hybridCache.set('pages', 'disk-entry', { from: 'disk' }, 3_600);
    // Block the `search` namespace directory with a regular file so a subsequent search write trips memoryFallbackActive
    await fs.writeFile(path.join(hybridDir, 'search'), 'blocked-ns', 'utf8');
    await hybridCache.set('search', 'mem-entry', { from: 'mem' }, 3_600);
    expect(hybridCache.isMemoryFallbackActive()).toBe(true);

    const cleared = await hybridCache.clear();
    expect(cleared.removedEntries).toBe(2); // 1 in memory + 1 pre-existing on disk
    expect(await fs.readdir(path.join(hybridDir, 'pages'))).toHaveLength(0);
  });
});
