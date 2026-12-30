import os from 'node:os';
import path from 'node:path';
import {
  BWIKI_API_DEFAULT_REFILL_INTERVAL_MS,
  BWIKI_API_MIN_REFILL_INTERVAL_MS,
} from '../core/http/token-bucket.js';
import { DEFAULT_CIRCUIT_COOLDOWNS_MS } from '../core/http/circuit-breaker.js';
import { DEFAULT_FANDOM_TIMEOUT_MS } from '../providers/fandom-provider.js';

export type ConfiguredSources = 'zh' | 'en' | 'both';

export interface RuntimeConfig {
  sources: ConfiguredSources;
  bwikiApiIntervalMs: number;
  fandomTimeoutMs: number;
  fandomCooldownMs: number;
  cacheDisabled: boolean;
  cacheDir: string;
  pageTtlSeconds: number;
  searchTtlSeconds: number;
  cacheMaxBytes: number;
}

export const MAX_BWIKI_API_INTERVAL_MS = 300_000; // 5m (prevents 32-bit setTimeout overflow)
export const MIN_FANDOM_TIMEOUT_MS = 1_000; // 1s
export const MAX_FANDOM_TIMEOUT_MS = 60_000; // 60s
export const MIN_FANDOM_COOLDOWN_MS = 60_000; // 60s
export const MAX_FANDOM_COOLDOWN_MS = 3_600_000; // 60m

const DEFAULT_PAGE_TTL_SECONDS = 86_400; // 24h
const MAX_PAGE_TTL_SECONDS = 604_800; // 7d
const DEFAULT_SEARCH_TTL_SECONDS = 28_800; // 8h (within 6h-12h range)
const MAX_SEARCH_TTL_SECONDS = 604_800; // 7d
const DEFAULT_CACHE_MAX_BYTES = 100 * 1024 * 1024; // 100 MB

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

export function resolveDefaultCacheDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.IMAGINARY_CODEX_CACHE_DIR && env.IMAGINARY_CODEX_CACHE_DIR.trim()) {
    return env.IMAGINARY_CODEX_CACHE_DIR.trim();
  }
  if (platform === 'win32') {
    const localAppData =
      env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'imaginary-codex', 'cache');
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'imaginary-codex');
  }
  const xdgCache = env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');
  return path.join(xdgCache, 'imaginary-codex');
}

export function loadRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): RuntimeConfig {
  const rawSources = (env.IMAGINARY_CODEX_SOURCES ?? 'both').trim().toLowerCase();
  const sources: ConfiguredSources =
    rawSources === 'zh' || rawSources === 'en' || rawSources === 'both'
      ? rawSources
      : 'both';

  const requestedBwikiInterval = parsePositiveInt(
    env.IMAGINARY_CODEX_BWIKI_API_INTERVAL_MS,
    BWIKI_API_DEFAULT_REFILL_INTERVAL_MS,
  );
  const bwikiApiIntervalMs = Math.min(
    MAX_BWIKI_API_INTERVAL_MS,
    Math.max(BWIKI_API_MIN_REFILL_INTERVAL_MS, requestedBwikiInterval),
  );

  const fandomTimeoutMs = Math.min(
    MAX_FANDOM_TIMEOUT_MS,
    Math.max(
      MIN_FANDOM_TIMEOUT_MS,
      parsePositiveInt(
        env.IMAGINARY_CODEX_FANDOM_TIMEOUT_MS,
        DEFAULT_FANDOM_TIMEOUT_MS,
      ),
    ),
  );

  const fandomCooldownMs = Math.min(
    MAX_FANDOM_COOLDOWN_MS,
    Math.max(
      MIN_FANDOM_COOLDOWN_MS,
      parsePositiveInt(
        env.IMAGINARY_CODEX_FANDOM_COOLDOWN_MS,
        DEFAULT_CIRCUIT_COOLDOWNS_MS.fandom,
      ),
    ),
  );

  const pageTtlSeconds = Math.min(
    MAX_PAGE_TTL_SECONDS,
    parsePositiveInt(
      env.IMAGINARY_CODEX_PAGE_TTL_SECONDS,
      DEFAULT_PAGE_TTL_SECONDS,
    ),
  );

  const searchTtlSeconds = Math.min(
    MAX_SEARCH_TTL_SECONDS,
    parsePositiveInt(
      env.IMAGINARY_CODEX_SEARCH_TTL_SECONDS,
      DEFAULT_SEARCH_TTL_SECONDS,
    ),
  );

  const cacheDisabled =
    env.IMAGINARY_CODEX_CACHE_DISABLE === '1' ||
    env.IMAGINARY_CODEX_CACHE_DISABLE === 'true';

  return {
    sources,
    bwikiApiIntervalMs,
    fandomTimeoutMs,
    fandomCooldownMs,
    cacheDisabled,
    cacheDir: resolveDefaultCacheDir(platform, env),
    pageTtlSeconds,
    searchTtlSeconds,
    cacheMaxBytes: DEFAULT_CACHE_MAX_BYTES,
  };
}
