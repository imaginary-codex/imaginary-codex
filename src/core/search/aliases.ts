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

const PAIRED_BOOK_QUOTES_REGEX =
  /《([^《》]+)》|「([^「」]+)」|『([^『』]+)』|【([^【】]+)】|"([^"]+)"/g;
const EDGE_QUOTES_REGEX = /^[《「『【"']+|["'】』」》]+$/g;

/**
 * Strips paired CJK/ASCII book quotes (e.g. quoted title + trailing term -> unquoted title + term,
 * or standalone quoted title -> unquoted title) without leaving dangling closing brackets mid-string.
 */
function stripBookQuotesCleanly(raw: string): string {
  const replaced = raw.replace(
    PAIRED_BOOK_QUOTES_REGEX,
    (_m, g1, g2, g3, g4, g5) => {
      const inner = String(g1 ?? g2 ?? g3 ?? g4 ?? g5 ?? '').trim();
      return inner ? ` ${inner} ` : ' ';
    },
  );
  return normalizeInlineText(replaced).replace(EDGE_QUOTES_REGEX, '').trim();
}

/**
 * Normalizes a raw user query for alias lookup and exact title comparison:
 * strips invisible chars, paired book quotes (`《...》`, `「...」`), collapses spaces,
 * and unifies middle dots (`・` -> `·`).
 */
export function normalizeLookupKey(raw: string): string {
  return stripBookQuotesCleanly(normalizeMiddleDot(raw)).toLowerCase();
}

/**
 * Normalizes a query for display / search execution while keeping original casing.
 */
export function normalizeSearchQuery(raw: string): string {
  return stripBookQuotesCleanly(normalizeMiddleDot(normalizeInlineText(raw)));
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
