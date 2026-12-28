import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Clock, systemClock } from '../http/clock.js';

export type CacheNamespace = 'pages' | 'search' | 'relations';

export type CacheMode = 'disk' | 'memory_fallback' | 'disabled';

/**
 * Bump whenever the cached `ParsedPage` or search/relations envelope structure changes
 * so stale cache files from older versions are never read back as live data (U9).
 */
export const CACHE_SCHEMA_VERSION = 'v2' as const;

interface StoredCacheEnvelope<T> {
  version: 2;
  schemaVersion: string;
  namespace: CacheNamespace;
  key: string;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  ttlSeconds: number;
  value: T;
}

interface DiskIndexEntry {
  filePath: string;
  namespace: CacheNamespace;
  bytes: number;
  lastAccessedAt: number;
  expiresAt: number;
  invalid: boolean;
}

interface MemoryCacheEntry {
  namespace: CacheNamespace;
  key: string;
  bytes: number;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  ttlSeconds: number;
  value: unknown;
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
  mode: CacheMode;
  schemaVersion: string;
  fallbackReason: string | null;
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
  schemaVersion?: string;
  clock?: Clock;
}

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MB
const PERIODIC_SWEEP_WRITE_INTERVAL = 64;
const ALL_NAMESPACES: CacheNamespace[] = ['pages', 'search', 'relations'];

function hashKey(
  schemaVersion: string,
  namespace: CacheNamespace,
  key: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${schemaVersion}:${namespace}:${key}`)
    .digest('hex');
}

function buildMemoryKey(
  schemaVersion: string,
  namespace: CacheNamespace,
  key: string,
): string {
  return `${schemaVersion}:${namespace}:${key}`;
}

function cloneCacheValue<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

/**
 * Pure-file JSON TTL disk cache with versioned keys, lightweight in-memory disk index
 * (eliminating O(N) full-directory JSON.parse write amplification), LRU byte-cap eviction,
 * and automatic graceful in-memory fallback on read-only / EPERM / EACCES filesystems.
 * Zero native/node-gyp dependencies; stores strictly sanitized structured JSON.
 */
export class FileJsonCache {
  public readonly cacheDir: string;
  public readonly maxBytes: number;
  public readonly disabled: boolean;
  public readonly schemaVersion: string;

  private readonly clock: Clock;
  private diskIndex: Map<string, DiskIndexEntry> | null = null;
  private diskIndexPromise: Promise<Map<string, DiskIndexEntry>> | null = null;
  private diskIndexedBytes = 0;
  private writesSinceSweep = 0;
  private diskScanCount = 0;

  private memoryFallbackActive = false;
  private fallbackReason: string | null = null;
  private readonly memoryStore = new Map<string, MemoryCacheEntry>();
  private memoryTotalBytes = 0;

  constructor(options: FileJsonCacheOptions) {
    this.cacheDir = options.cacheDir;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.disabled = options.disabled ?? false;
    this.schemaVersion = options.schemaVersion ?? CACHE_SCHEMA_VERSION;
    this.clock = options.clock ?? systemClock;
  }

  public getMode(): CacheMode {
    if (this.disabled) {
      return 'disabled';
    }
    return this.memoryFallbackActive ? 'memory_fallback' : 'disk';
  }

  public isMemoryFallbackActive(): boolean {
    return this.memoryFallbackActive;
  }

  public getFallbackReason(): string | null {
    return this.fallbackReason;
  }

  /**
   * Number of full-directory disk hydration scans performed by this instance
   * (used in tests to assert O(1) steady-state writes with zero write amplification).
   */
  public getDiskScanCount(): number {
    return this.diskScanCount;
  }

  private activateMemoryFallback(err: unknown): void {
    if (!this.memoryFallbackActive) {
      this.memoryFallbackActive = true;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.fallbackReason = `Disk cache at "${this.cacheDir}" is not writable (${errMsg}); switched to in-memory session cache. Set IMAGINARY_CODEX_CACHE_DIR to a writable path for persistent caching.`;
    }
  }

  private getEntryPath(namespace: CacheNamespace, key: string): string {
    return path.join(
      this.cacheDir,
      namespace,
      `${hashKey(this.schemaVersion, namespace, key)}.json`,
    );
  }

  private async atomicWriteJson(
    filePath: string,
    payload: string,
  ): Promise<void> {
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

  private setInMemory<T>(
    namespace: CacheNamespace,
    key: string,
    value: T,
    ttlSeconds: number,
    serializedBytes?: number,
  ): void {
    const now = this.clock.now();
    const memKey = buildMemoryKey(this.schemaVersion, namespace, key);
    const bytes =
      serializedBytes ?? Buffer.byteLength(JSON.stringify(value), 'utf8');

    const prev = this.memoryStore.get(memKey);
    if (prev) {
      this.memoryTotalBytes -= prev.bytes;
    }

    this.memoryStore.set(memKey, {
      namespace,
      key,
      bytes,
      createdAt: now,
      lastAccessedAt: now,
      expiresAt: now + ttlSeconds * 1000,
      ttlSeconds,
      value: cloneCacheValue(value),
    });
    this.memoryTotalBytes += bytes;

    this.evictMemoryIfOverCapacity(now);
  }

  private evictMemoryIfOverCapacity(now: number): void {
    if (this.memoryTotalBytes <= this.maxBytes) {
      return;
    }

    for (const [k, entry] of this.memoryStore.entries()) {
      if (now >= entry.expiresAt) {
        this.memoryStore.delete(k);
        this.memoryTotalBytes -= entry.bytes;
      }
    }

    if (this.memoryTotalBytes <= this.maxBytes) {
      return;
    }

    const sorted = Array.from(this.memoryStore.entries()).sort(
      (a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt,
    );
    for (const [k, entry] of sorted) {
      if (this.memoryTotalBytes <= this.maxBytes) {
        break;
      }
      this.memoryStore.delete(k);
      this.memoryTotalBytes -= entry.bytes;
    }
  }

  private getFromMemory<T>(
    namespace: CacheNamespace,
    key: string,
  ): CacheReadResult<T> | null {
    const memKey = buildMemoryKey(this.schemaVersion, namespace, key);
    const entry = this.memoryStore.get(memKey);
    if (!entry) {
      return null;
    }
    const now = this.clock.now();
    if (now >= entry.expiresAt) {
      this.memoryStore.delete(memKey);
      this.memoryTotalBytes -= entry.bytes;
      return null;
    }
    entry.lastAccessedAt = now;
    return {
      value: cloneCacheValue(entry.value as T),
      fetchedAt: new Date(entry.createdAt).toISOString(),
      ttlSeconds: entry.ttlSeconds,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  private async ensureDiskIndex(): Promise<Map<string, DiskIndexEntry>> {
    if (this.diskIndex !== null) {
      return this.diskIndex;
    }
    if (this.diskIndexPromise !== null) {
      return this.diskIndexPromise;
    }

    const scanPromise = (async () => {
      this.diskScanCount += 1;
      const index = new Map<string, DiskIndexEntry>();
      let totalBytes = 0;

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
            let expiresAt = 0;
            let invalid = false;

            try {
              const raw = await fs.readFile(fullPath, 'utf8');
              const parsed = JSON.parse(raw) as Partial<
                StoredCacheEnvelope<unknown>
              >;
              if (
                parsed.version !== 2 ||
                parsed.schemaVersion !== this.schemaVersion ||
                typeof parsed.expiresAt !== 'number'
              ) {
                invalid = true;
              } else {
                expiresAt = parsed.expiresAt;
                if (typeof parsed.lastAccessedAt === 'number') {
                  lastAccessedAt = parsed.lastAccessedAt;
                }
              }
            } catch {
              invalid = true;
            }

            index.set(fullPath, {
              filePath: fullPath,
              namespace: ns,
              bytes: stat.size,
              lastAccessedAt,
              expiresAt,
              invalid,
            });
            totalBytes += stat.size;
          } catch {
            // Skip files removed concurrently
          }
        }
      }

      this.diskIndex = index;
      this.diskIndexedBytes = totalBytes;
      return index;
    })().finally(() => {
      this.diskIndexPromise = null;
    });

    this.diskIndexPromise = scanPromise;
    return scanPromise;
  }

  private async evictDiskIfNeeded(): Promise<void> {
    const index = await this.ensureDiskIndex();
    const now = this.clock.now();

    // Fast path: under capacity and below periodic sweep threshold -> zero disk I/O
    if (
      this.diskIndexedBytes <= this.maxBytes &&
      this.writesSinceSweep < PERIODIC_SWEEP_WRITE_INTERVAL
    ) {
      return;
    }

    this.writesSinceSweep = 0;
    const liveEntries: DiskIndexEntry[] = [];

    for (const [filePath, entry] of index.entries()) {
      if (entry.invalid || now >= entry.expiresAt) {
        await fs.unlink(filePath).catch(() => undefined);
        index.delete(filePath);
        this.diskIndexedBytes = Math.max(0, this.diskIndexedBytes - entry.bytes);
      } else {
        liveEntries.push(entry);
      }
    }

    if (this.diskIndexedBytes <= this.maxBytes) {
      return;
    }

    liveEntries.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    for (const entry of liveEntries) {
      if (this.diskIndexedBytes <= this.maxBytes) {
        break;
      }
      await fs.unlink(entry.filePath).catch(() => undefined);
      index.delete(entry.filePath);
      this.diskIndexedBytes = Math.max(0, this.diskIndexedBytes - entry.bytes);
    }
  }

  public async get<T>(
    namespace: CacheNamespace,
    key: string,
  ): Promise<CacheReadResult<T> | null> {
    if (this.disabled) {
      return null;
    }

    if (this.memoryFallbackActive) {
      const memHit = this.getFromMemory<T>(namespace, key);
      if (memHit) {
        return memHit;
      }
    }

    const filePath = this.getEntryPath(namespace, key);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.removeFromDiskIndex(filePath);
      }
      return null;
    }

    let envelope: StoredCacheEnvelope<T>;
    try {
      envelope = JSON.parse(raw) as StoredCacheEnvelope<T>;
    } catch {
      await fs.unlink(filePath).catch(() => undefined);
      this.removeFromDiskIndex(filePath);
      return null;
    }

    if (
      envelope.version !== 2 ||
      envelope.schemaVersion !== this.schemaVersion ||
      typeof envelope.expiresAt !== 'number' ||
      typeof envelope.createdAt !== 'number'
    ) {
      await fs.unlink(filePath).catch(() => undefined);
      this.removeFromDiskIndex(filePath);
      return null;
    }

    const now = this.clock.now();
    if (now >= envelope.expiresAt) {
      await fs.unlink(filePath).catch(() => undefined);
      this.removeFromDiskIndex(filePath);
      return null;
    }

    // Update in-memory disk index LRU timestamp immediately (O(1))
    const indexed = this.diskIndex?.get(filePath);
    if (indexed) {
      indexed.lastAccessedAt = now;
    }

    // Touch on-disk lastAccessedAt when in disk mode (throttled to avoid redundant rewrites within 1s)
    if (!this.memoryFallbackActive && now - envelope.lastAccessedAt >= 1_000) {
      envelope.lastAccessedAt = now;
      const updatedPayload = JSON.stringify(envelope);
      await this.atomicWriteJson(filePath, updatedPayload).catch(() => undefined);
      if (indexed) {
        const newBytes = Buffer.byteLength(updatedPayload, 'utf8');
        this.diskIndexedBytes += newBytes - indexed.bytes;
        indexed.bytes = newBytes;
      }
    }

    return {
      value: envelope.value,
      fetchedAt: new Date(envelope.createdAt).toISOString(),
      ttlSeconds: envelope.ttlSeconds,
      createdAt: envelope.createdAt,
      expiresAt: envelope.expiresAt,
    };
  }

  private removeFromDiskIndex(filePath: string): void {
    const existing = this.diskIndex?.get(filePath);
    if (existing) {
      this.diskIndex?.delete(filePath);
      this.diskIndexedBytes = Math.max(0, this.diskIndexedBytes - existing.bytes);
    }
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
      version: 2,
      schemaVersion: this.schemaVersion,
      namespace,
      key,
      createdAt: now,
      lastAccessedAt: now,
      expiresAt: now + ttlSeconds * 1000,
      ttlSeconds,
      value,
    };

    const serialized = JSON.stringify(envelope);
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');

    if (this.memoryFallbackActive) {
      this.setInMemory(namespace, key, value, ttlSeconds, serializedBytes);
      return;
    }

    const filePath = this.getEntryPath(namespace, key);
    try {
      await this.atomicWriteJson(filePath, serialized);
    } catch (err) {
      // Graceful degradation on EPERM / EACCES / EROFS / sandboxed cacheDir (IMP-09)
      this.activateMemoryFallback(err);
      this.setInMemory(namespace, key, value, ttlSeconds, serializedBytes);
      return;
    }

    const index = await this.ensureDiskIndex();
    const prev = index.get(filePath);
    if (prev) {
      this.diskIndexedBytes = Math.max(0, this.diskIndexedBytes - prev.bytes);
    }
    index.set(filePath, {
      filePath,
      namespace,
      bytes: serializedBytes,
      lastAccessedAt: now,
      expiresAt: envelope.expiresAt,
      invalid: false,
    });
    this.diskIndexedBytes += serializedBytes;
    this.writesSinceSweep += 1;

    await this.evictDiskIfNeeded();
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
        mode: 'disabled',
        schemaVersion: this.schemaVersion,
        fallbackReason: null,
        cacheDir: this.cacheDir,
        entryCount: 0,
        totalBytes: 0,
        maxBytes: this.maxBytes,
        byNamespace,
      };
    }

    const now = this.clock.now();

    if (this.memoryFallbackActive) {
      let entryCount = 0;
      let totalBytes = 0;
      for (const entry of this.memoryStore.values()) {
        if (now >= entry.expiresAt) {
          continue;
        }
        entryCount += 1;
        totalBytes += entry.bytes;
        byNamespace[entry.namespace].count += 1;
        byNamespace[entry.namespace].bytes += entry.bytes;
      }
      return {
        enabled: true,
        mode: 'memory_fallback',
        schemaVersion: this.schemaVersion,
        fallbackReason: this.fallbackReason,
        cacheDir: this.cacheDir,
        entryCount,
        totalBytes,
        maxBytes: this.maxBytes,
        byNamespace,
      };
    }

    const index = await this.ensureDiskIndex();
    let entryCount = 0;
    let totalBytes = 0;

    for (const entry of index.values()) {
      if (entry.invalid || now >= entry.expiresAt) {
        continue;
      }
      entryCount += 1;
      totalBytes += entry.bytes;
      byNamespace[entry.namespace].count += 1;
      byNamespace[entry.namespace].bytes += entry.bytes;
    }

    return {
      enabled: true,
      mode: 'disk',
      schemaVersion: this.schemaVersion,
      fallbackReason: null,
      cacheDir: this.cacheDir,
      entryCount,
      totalBytes,
      maxBytes: this.maxBytes,
      byNamespace,
    };
  }

  public async clear(): Promise<FileCacheClearResult> {
    if (this.diskIndexPromise !== null) {
      await this.diskIndexPromise.catch(() => undefined);
    }

    let removedEntries = 0;
    let freedBytes = 0;

    if (this.memoryStore.size > 0) {
      for (const entry of this.memoryStore.values()) {
        removedEntries += 1;
        freedBytes += entry.bytes;
      }
      this.memoryStore.clear();
      this.memoryTotalBytes = 0;
    }

    if (!this.disabled) {
      // Best-effort disk cleanup even if memoryFallbackActive was tripped mid-session,
      // so previously written disk entries are also removed when permissions allow.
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
            await fs.unlink(fullPath);
            removedEntries += 1;
            freedBytes += stat.size;
          } catch {
            // Ignore missing or read-only entries
          }
        }
      }
      this.diskIndex = new Map();
      this.diskIndexedBytes = 0;
      this.writesSinceSweep = 0;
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
        message: `Not writable (${this.cacheDir}): ${err instanceof Error ? err.message : String(err)} (runtime will gracefully fall back to in-memory session cache; set IMAGINARY_CODEX_CACHE_DIR to persist)`,
      };
    }
  }
}
