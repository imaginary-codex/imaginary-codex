import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import type { AliasMatchInfo } from '../contracts/v1.js';
import {
  normalizeInlineText,
  normalizeMiddleDot,
} from '../parser/text-utils.js';

export interface AliasEntry {
  canonical_zh?: string | null;
  canonical_en?: string | null;
  section_hint?: string | null;
  variants?: string[];
}

interface AliasFileSchema {
  version?: number;
  game?: string;
  aliases?: AliasEntry[];
}

const OUTER_QUOTES_REGEX = /^[《「『【"']+|["'】』」》]+$/g;

/**
 * Normalizes a raw user query for alias lookup and exact title comparison:
 * strips invisible chars, outer book quotes (`《...》`, `「...」`), collapses spaces,
 * and unifies middle dots (`・` -> `·`).
 */
export function normalizeLookupKey(raw: string): string {
  return normalizeMiddleDot(raw)
    .replace(OUTER_QUOTES_REGEX, '')
    .trim()
    .toLowerCase();
}

/**
 * Normalizes a query for display / search execution while keeping original casing.
 */
export function normalizeSearchQuery(raw: string): string {
  return normalizeMiddleDot(normalizeInlineText(raw))
    .replace(OUTER_QUOTES_REGEX, '')
    .trim();
}

/**
 * Lightweight pure-entity alias registry backed by `data/aliases.yaml`.
 * Contains strictly entity title mappings and common typos — zero game text.
 */
export class AliasRegistry {
  private readonly index = new Map<string, AliasEntry>();

  constructor(entries: AliasEntry[] = []) {
    for (const entry of entries) {
      this.register(entry);
    }
  }

  private register(entry: AliasEntry): void {
    const keys: string[] = [];
    if (entry.canonical_zh) {
      keys.push(entry.canonical_zh);
    }
    if (entry.canonical_en) {
      keys.push(entry.canonical_en);
    }
    if (entry.variants) {
      keys.push(...entry.variants);
    }

    for (const key of keys) {
      const normalized = normalizeLookupKey(key);
      if (normalized && !this.index.has(normalized)) {
        this.index.set(normalized, {
          canonical_zh: entry.canonical_zh
            ? normalizeInlineText(entry.canonical_zh)
            : null,
          canonical_en: entry.canonical_en
            ? normalizeInlineText(entry.canonical_en)
            : null,
          section_hint: entry.section_hint
            ? normalizeMiddleDot(entry.section_hint)
            : null,
          variants: entry.variants,
        });
      }
    }
  }

  public lookup(query: string): AliasMatchInfo | null {
    const key = normalizeLookupKey(query);
    if (!key) {
      return null;
    }
    const entry = this.index.get(key);
    if (!entry) {
      return null;
    }
    return {
      matched_from: normalizeSearchQuery(query),
      canonical_zh: entry.canonical_zh ?? null,
      canonical_en: entry.canonical_en ?? null,
      ...(entry.section_hint ? { section_hint: entry.section_hint } : {}),
    };
  }

  public static fromEntries(entries: AliasEntry[]): AliasRegistry {
    return new AliasRegistry(entries);
  }

  public static fromFile(filePath: string): AliasRegistry {
    const content = fs.readFileSync(filePath, 'utf8');
    const parsed = YAML.parse(content) as AliasFileSchema | null;
    const entries = Array.isArray(parsed?.aliases) ? parsed.aliases : [];
    return new AliasRegistry(entries);
  }

  public static loadDefault(): AliasRegistry {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const defaultPath = path.resolve(currentDir, '../../../data/aliases.yaml');
    if (!fs.existsSync(defaultPath)) {
      return new AliasRegistry([]);
    }
    return AliasRegistry.fromFile(defaultPath);
  }
}
