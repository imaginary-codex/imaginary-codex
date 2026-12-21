import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Clock, systemClock } from '../http/clock.js';

export type CacheNamespace = 'pages' | 'search' | 'relations';

interface StoredCacheEnvelope<T> {
  version: 1;
  namespace: CacheNamespace;
  key: string;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  ttlSeconds: number;
  value: T;
}

export interface CacheReadResult<T> {
  value: T;
  fetchedAt: string;
  ttlSeconds: number;
  createdAt: number;
  expiresAt: number;
}

export interface FileCacheStats {
  enabled: boolean;
  cacheDir: string;
  entryCount: number;
  totalBytes: number;
  maxBytes: number;
  byNamespace: Record<CacheNamespace, { count: number; bytes: number }>;
}

export interface FileCacheClearResult {
  cacheDir: string;
  removedEntries: number;
  freedBytes: number;
}

export interface FileJsonCacheOptions {
  cacheDir: string;
  maxBytes?: number;
  disabled?: boolean;
  clock?: Clock;
}

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MB
const ALL_NAMESPACES: CacheNamespace[] = ['pages', 'search', 'relations'];

function hashKey(namespace: CacheNamespace, key: string): string {
  return crypto
    .createHash('sha256')
    .update(`${namespace}:${key}`)
    .digest('hex');
}

/**
 * Pure-file JSON TTL disk cache with atomic writes and LRU byte-cap eviction.
 * Zero native/node-gyp dependencies; stores strictly sanitized structured JSON.
 */
export class FileJsonCache {
  public readonly cacheDir: string;
  public readonly maxBytes: number;
  public readonly disabled: boolean;

  private readonly clock: Clock;

  constructor(options: FileJsonCacheOptions) {
    this.cacheDir = options.cacheDir;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.disabled = options.disabled ?? false;
    this.clock = options.clock ?? systemClock;
  }

  private getEntryPath(namespace: CacheNamespace, key: string): string {
    return path.join(this.cacheDir, namespace, `${hashKey(namespace, key)}.json`);
  }

  private async atomicWriteJson(filePath: string, payload: string): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tempPath, payload, 'utf8');
    try {
      await fs.rename(tempPath, filePath);
    } catch (err) {
      // Windows fallback if target exists and rename contends
      try {
        await fs.unlink(filePath);
      } catch {
        // Ignore if missing
      }
      try {
        await fs.rename(tempPath, filePath);
      } catch {
        await fs.unlink(tempPath).catch(() => undefined);
        throw err;
      }
    }
  }

  public async get<T>(
    namespace: CacheNamespace,
    key: string,
  ): Promise<CacheReadResult<T> | null> {
    if (this.disabled) {
      return null;
    }

    const filePath = this.getEntryPath(namespace, key);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch {
      return null;
    }

    let envelope: StoredCacheEnvelope<T>;
    try {
      envelope = JSON.parse(raw) as StoredCacheEnvelope<T>;
    } catch {
      await fs.unlink(filePath).catch(() => undefined);
      return null;
    }

    if (
      envelope.version !== 1 ||
      typeof envelope.expiresAt !== 'number' ||
      typeof envelope.createdAt !== 'number'
    ) {
      await fs.unlink(filePath).catch(() => undefined);
      return null;
    }

    const now = this.clock.now();
    if (now >= envelope.expiresAt) {
      await fs.unlink(filePath).catch(() => undefined);
      return null;
    }

    // Touch lastAccessedAt for LRU tracking (throttled to avoid redundant rewrites within 1s)
    if (now - envelope.lastAccessedAt >= 1_000) {
      envelope.lastAccessedAt = now;
      await this.atomicWriteJson(filePath, JSON.stringify(envelope)).catch(
        () => undefined,
      );
    }

    return {
      value: envelope.value,
      fetchedAt: new Date(envelope.createdAt).toISOString(),
      ttlSeconds: envelope.ttlSeconds,
      createdAt: envelope.createdAt,
      expiresAt: envelope.expiresAt,
    };
  }

  public async set<T>(
    namespace: CacheNamespace,
    key: string,
    value: T,
    ttlSeconds: number,
  ): Promise<void> {
    if (this.disabled || ttlSeconds <= 0) {
      return;
    }

    const now = this.clock.now();
    const envelope: StoredCacheEnvelope<T> = {
      version: 1,
      namespace,
      key,
      createdAt: now,
      lastAccessedAt: now,
      expiresAt: now + ttlSeconds * 1000,
      ttlSeconds,
      value,
    };

    const serialized = JSON.stringify(envelope);
    const filePath = this.getEntryPath(namespace, key);
    await this.atomicWriteJson(filePath, serialized);
    await this.evictIfOverCapacity();
  }

  private async listAllEntries(): Promise<
    Array<{
      filePath: string;
      namespace: CacheNamespace;
      bytes: number;
      lastAccessedAt: number;
      expired: boolean;
    }>
  > {
    const now = this.clock.now();
    const results: Array<{
      filePath: string;
      namespace: CacheNamespace;
      bytes: number;
      lastAccessedAt: number;
      expired: boolean;
    }> = [];

    for (const ns of ALL_NAMESPACES) {
      const nsDir = path.join(this.cacheDir, ns);
      let files: string[];
      try {
        files = await fs.readdir(nsDir);
      } catch {
        continue;
      }

      for (const file of files) {
        if (!file.endsWith('.json')) {
          continue;
        }
        const fullPath = path.join(nsDir, file);
        try {
          const stat = await fs.stat(fullPath);
          let lastAccessedAt = stat.mtimeMs;
          let expired = false;
          try {
            const raw = await fs.readFile(fullPath, 'utf8');
            const parsed = JSON.parse(raw) as Partial<StoredCacheEnvelope<unknown>>;
            if (typeof parsed.lastAccessedAt === 'number') {
              lastAccessedAt = parsed.lastAccessedAt;
            }
            if (typeof parsed.expiresAt === 'number' && now >= parsed.expiresAt) {
              expired = true;
            }
          } catch {
            expired = true;
          }
          results.push({
            filePath: fullPath,
            namespace: ns,
            bytes: stat.size,
            lastAccessedAt,
            expired,
          });
        } catch {
          // Skip files removed concurrently
        }
      }
    }

    return results;
  }

  private async evictIfOverCapacity(): Promise<void> {
    const entries = await this.listAllEntries();
    let totalBytes = 0;
    const liveEntries: typeof entries = [];

    for (const entry of entries) {
      if (entry.expired) {
        await fs.unlink(entry.filePath).catch(() => undefined);
      } else {
        totalBytes += entry.bytes;
        liveEntries.push(entry);
      }
    }

    if (totalBytes <= this.maxBytes) {
      return;
    }

    // Evict least-recently-accessed entries first
    liveEntries.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    for (const entry of liveEntries) {
      if (totalBytes <= this.maxBytes) {
        break;
      }
      await fs.unlink(entry.filePath).catch(() => undefined);
      totalBytes -= entry.bytes;
    }
  }

  public async stats(): Promise<FileCacheStats> {
    const byNamespace: Record<CacheNamespace, { count: number; bytes: number }> =
      {
        pages: { count: 0, bytes: 0 },
        search: { count: 0, bytes: 0 },
        relations: { count: 0, bytes: 0 },
      };

    if (this.disabled) {
      return {
        enabled: false,
        cacheDir: this.cacheDir,
        entryCount: 0,
        totalBytes: 0,
        maxBytes: this.maxBytes,
        byNamespace,
      };
    }

    const entries = await this.listAllEntries();
    let entryCount = 0;
    let totalBytes = 0;

    for (const entry of entries) {
      if (entry.expired) {
        continue;
      }
      entryCount += 1;
      totalBytes += entry.bytes;
      byNamespace[entry.namespace].count += 1;
      byNamespace[entry.namespace].bytes += entry.bytes;
    }

    return {
      enabled: true,
      cacheDir: this.cacheDir,
      entryCount,
      totalBytes,
      maxBytes: this.maxBytes,
      byNamespace,
    };
  }

  public async clear(): Promise<FileCacheClearResult> {
    const entries = await this.listAllEntries();
    let removedEntries = 0;
    let freedBytes = 0;

    for (const entry of entries) {
      try {
        await fs.unlink(entry.filePath);
        removedEntries += 1;
        freedBytes += entry.bytes;
      } catch {
        // Ignore missing
      }
    }

    return {
      cacheDir: this.cacheDir,
      removedEntries,
      freedBytes,
    };
  }

  /**
   * Probes whether the cache directory is writable (used by `imaginary-codex doctor`).
   */
  public async probeWritable(): Promise<{ ok: boolean; message: string }> {
    if (this.disabled) {
      return {
        ok: true,
        message: 'Disabled via IMAGINARY_CODEX_CACHE_DISABLE',
      };
    }
    try {
      await fs.mkdir(this.cacheDir, { recursive: true });
      const probeFile = path.join(
        this.cacheDir,
        `.doctor-probe-${process.pid}.tmp`,
      );
      await fs.writeFile(probeFile, 'ok', 'utf8');
      await fs.unlink(probeFile);
      return { ok: true, message: `Writable (${this.cacheDir})` };
    } catch (err) {
      return {
        ok: false,
        message: `Not writable (${this.cacheDir}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
