import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  createEnvelope,
  ENTRY_TYPES,
  ERROR_CODES,
  SOURCE_METADATA,
  TOOL_NAMES,
  WARNING_CODES,
  type FindLoreRelationsOutput,
  type GetEntryOutlineOutput,
  type ReadEntrySectionsOutput,
  type SearchLoreOutput,
} from '../src/core/contracts/v1.js';
import {
  validateFindLoreRelationsInput,
  validateGetEntryOutlineInput,
  validateReadEntrySectionsInput,
  validateSearchLoreInput,
} from '../src/core/contracts/validators.js';
import { DEFAULT_PACKAGE_VERSION } from '../src/core/http/http-client.js';
import { getToolDefinitions } from '../src/mcp/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCHEMAS_V1_DIR = path.resolve(REPO_ROOT, 'schemas/v1');
const SRC_DIR = path.resolve(REPO_ROOT, 'src');
const SKILL_MD_PATH = path.resolve(REPO_ROOT, 'skills/lore-research/SKILL.md');

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

function loadJson(filename: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(SCHEMAS_V1_DIR, filename), 'utf8'),
  ) as Record<string, unknown>;
}

function createValidator() {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(loadJson('common.schema.json'));
  ajv.addSchema(loadJson('envelope.schema.json'));
  return ajv;
}

describe('schemas/v1 JSON Schema validation & contract alignment', () => {
  const schemaFiles = [
    'common.schema.json',
    'envelope.schema.json',
    'search-lore.input.schema.json',
    'search-lore.output.schema.json',
    'get-entry-outline.input.schema.json',
    'get-entry-outline.output.schema.json',
    'read-entry-sections.input.schema.json',
    'read-entry-sections.output.schema.json',
    'find-lore-relations.input.schema.json',
    'find-lore-relations.output.schema.json',
  ];

  it('compiles all v1 JSON Schemas under Draft 2020-12 strict mode', () => {
    const ajv = createValidator();
    for (const file of schemaFiles) {
      if (file === 'common.schema.json' || file === 'envelope.schema.json') {
        continue;
      }
      const validate = ajv.compile(loadJson(file));
      expect(typeof validate).toBe('function');
    }
  });

  it('keeps all *.input.schema.json self-contained without external $ref or top-level anyOf/oneOf', () => {
    const inputFiles = schemaFiles.filter((f) =>
      f.endsWith('.input.schema.json'),
    );
    expect(inputFiles).toHaveLength(4);

    for (const file of inputFiles) {
      const raw = fs.readFileSync(path.join(SCHEMAS_V1_DIR, file), 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      expect(raw).not.toContain('"$ref"');
      expect(parsed.type).toBe('object');
      expect(parsed.anyOf).toBeUndefined();
      expect(parsed.oneOf).toBeUndefined();
    }
  });

  it('validates synthetic search_lore output against search-lore.output.schema.json', () => {
    const ajv = createValidator();
    const validate = ajv.compile(loadJson('search-lore.output.schema.json'));

    const sample: SearchLoreOutput = createEnvelope({
      tool: 'search_lore',
      sources_queried: ['bwiki', 'fandom'],
      data: {
        normalized_query: 'synthetic chronicle',
        alias_matched: null,
        fallback_applied: { type: 'none', effective_query: null },
        results: [
          {
            entry_id: 'bwiki:虚构古籍',
            title: '虚构古籍',
            source_site: 'bwiki',
            language: 'zh',
            url: 'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%8F%A4%E7%B1%8D',
            license: SOURCE_METADATA.bwiki.license,
            attribution: SOURCE_METADATA.bwiki.attribution,
            snippet: 'A synthetic summary snippet for contract validation.',
            confidence: 'high',
            alignment_status: 'aligned',
            cross_lang_titles: {
              zh: '虚构古籍',
              en: 'Synthetic Chronicle',
              bwiki_url:
                'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%8F%A4%E7%B1%8D',
              fandom_url:
                'https://genshin-impact.fandom.com/wiki/Synthetic_Chronicle',
              confidence: 'high',
            },
            is_disambiguation: false,
            disambiguation_targets: [],
            preliminary_provenance: 'wiki_editorial',
            game_version: '2.4',
            revision_id: 123456,
            revision_timestamp: '2026-12-20T08:00:00Z',
          },
        ],
        top_entry_preview: null,
        cache_info: {
          hit: false,
          fetched_at: '2026-12-21T08:00:00Z',
          ttl_seconds: 28800,
          staleness_note: null,
        },
      },
    });

    const ok = validate(sample);
    expect(validate.errors).toBeNull();
    expect(ok).toBe(true);
  });

  it('validates synthetic get_entry_outline output against get-entry-outline.output.schema.json', () => {
    const ajv = createValidator();
    const validate = ajv.compile(
      loadJson('get-entry-outline.output.schema.json'),
    );

    const sample: GetEntryOutlineOutput = createEnvelope({
      tool: 'get_entry_outline',
      sources_queried: ['fandom'],
      data: {
        entry_id: 'fandom:Synthetic_Chronicle',
        source_site: 'fandom',
        language: 'en',
        title: 'Synthetic Chronicle',
        canonical_title: 'Synthetic Chronicle',
        url: 'https://genshin-impact.fandom.com/wiki/Synthetic_Chronicle',
        license: SOURCE_METADATA.fandom.license,
        attribution: SOURCE_METADATA.fandom.attribution,
        revision_id: 987654,
        revision_timestamp: '2026-12-19T12:00:00Z',
        game_version: '2.4',
        categories: ['Books'],
        cross_lang_titles: {
          zh: '虚构古籍',
          en: 'Synthetic Chronicle',
          confidence: 'high',
        },
        is_disambiguation: false,
        disambiguation_targets: [],
        lead_summary: 'Synthetic lead description.',
        total_estimated_tokens: 920,
        sections: [
          {
            section_id: 's1',
            anchor: 'Volume_1',
            heading: 'Volume 1',
            level: 2,
            parent_section_id: null,
            estimated_tokens: 920,
            preliminary_provenance: 'ingame_text_transcribed',
            has_citations: true,
            citation_count: 1,
            has_dialogue_branches: false,
          },
        ],
        has_change_history: true,
        cache_info: {
          hit: true,
          fetched_at: '2026-12-21T08:00:00Z',
          ttl_seconds: 86400,
        },
      },
    });

    const ok = validate(sample);
    expect(validate.errors).toBeNull();
    expect(ok).toBe(true);
  });

  it('validates synthetic read_entry_sections output against read-entry-sections.output.schema.json', () => {
    const ajv = createValidator();
    const validate = ajv.compile(
      loadJson('read-entry-sections.output.schema.json'),
    );

    const sample: ReadEntrySectionsOutput = createEnvelope({
      tool: 'read_entry_sections',
      degraded: true,
      sources_queried: ['bwiki'],
      sources_skipped: [
        { source: 'fandom', reason: 'circuit_open', retry_after_seconds: 540 },
      ],
      warnings: [
        {
          code: 'CIRCUIT_BREAKER_OPEN',
          source: 'fandom',
          message: 'Fandom is currently in session cooldown.',
          retry_after_seconds: 540,
        },
      ],
      data: {
        entry_id: 'bwiki:虚构古籍',
        source_site: 'bwiki',
        language: 'zh',
        title: '虚构古籍',
        canonical_title: '虚构古籍',
        url: 'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%8F%A4%E7%B1%8D',
        license: SOURCE_METADATA.bwiki.license,
        attribution: SOURCE_METADATA.bwiki.attribution,
        revision_id: 123456,
        revision_timestamp: '2026-12-20T08:00:00Z',
        game_version: '2.4',
        cross_lang_titles: null,
        token_budget: {
          requested: 4000,
          applied_cap: 4000,
          estimated_returned: 320,
          truncated: false,
        },
        pagination: {
          has_more: false,
          next_cursor: null,
          window_mode: 'sections',
        },
        sections: [
          {
            section_id: 's1',
            anchor: '卷一',
            heading: '卷一',
            level: 2,
            url: 'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%8F%A4%E7%B1%8D#%E5%8D%B7%E4%B8%80',
            provenance: 'wiki_editorial',
            provenance_reason: 'bwiki:editorial_or_mixed_downgrade',
            content: 'Synthetic sanitized section body.',
            estimated_tokens: 320,
            truncated: false,
            citation_ids: ['cite_note-1'],
            internal_links: [],
          },
        ],
        citations: [
          {
            id: 'cite_note-1',
            label: '[1]',
            text: 'Synthetic footnote reference.',
            targets: [],
          },
        ],
        change_history: [{ version: '2.4', summary: 'Released.' }],
        cache_info: {
          hit: false,
          fetched_at: '2026-12-21T08:00:00Z',
          ttl_seconds: 86400,
          staleness_note: 'May lag up to ~48h behind latest wiki edits.',
        },
      },
    });

    const ok = validate(sample);
    expect(validate.errors).toBeNull();
    expect(ok).toBe(true);
  });

  it('validates synthetic find_lore_relations output against find-lore-relations.output.schema.json', () => {
    const ajv = createValidator();
    const validate = ajv.compile(
      loadJson('find-lore-relations.output.schema.json'),
    );

    const sample: FindLoreRelationsOutput = createEnvelope({
      tool: 'find_lore_relations',
      sources_queried: ['fandom', 'bwiki'],
      duration_ms: 412,
      data: {
        entity: '虚构密印',
        co_entity: '虚构结社',
        bilingual_anchor: {
          zh: '虚构密印',
          en: 'Synthetic Seal',
          source: 'fandom_other_languages',
          bwiki_url:
            'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E5%AF%86%E5%8D%B0',
          fandom_url:
            'https://genshin-impact.fandom.com/wiki/Synthetic_Seal',
          section_hint: null,
        },
        strategy_used: [
          'fandom_other_languages_anchor',
          'fandom_backlinks_intersection',
          'bwiki_low_degree_backlinks',
          'co_occurrence_cross_check',
        ],
        relations: [
          {
            entry_id: 'bwiki:虚构结社',
            title: '虚构结社',
            source_site: 'bwiki',
            language: 'zh',
            url: 'https://wiki.biligame.com/ys/%E8%99%9A%E6%9E%84%E7%BB%93%E7%A4%BE',
            license: SOURCE_METADATA.bwiki.license,
            attribution: SOURCE_METADATA.bwiki.attribution,
            entry_type: 'other',
            relation_signal: 'backlink_and_mention',
            confidence: 'high',
            snippet: 'Synthetic relation snippet.',
            cross_lang_titles: {
              zh: '虚构结社',
              en: 'Synthetic Order',
              confidence: 'high',
            },
            co_entity_matched: true,
          },
        ],
        co_occurrence_summary: {
          co_entity: '虚构结社',
          checked_sources: ['fandom', 'bwiki'],
          matched_count: 1,
          high_confidence_titles: ['虚构结社'],
        },
        noise_filtered_count: 14,
        cache_info: {
          hit: false,
          fetched_at: '2026-12-22T08:55:00Z',
          ttl_seconds: 28800,
          staleness_note: null,
        },
      },
    });

    const ok = validate(sample);
    expect(validate.errors).toBeNull();
    expect(ok).toBe(true);
  });

  it('Code-as-Contract drift gate: enforces 1:1 parity between v1.ts enums, schemas/v1, README index, and Zod validators', () => {
    const common = loadJson('common.schema.json') as {
      $defs: Record<string, { enum?: string[] }>;
    };
    const envelope = loadJson('envelope.schema.json') as {
      properties: { tool: { enum: string[] } };
    };

    expect([...TOOL_NAMES]).toEqual(envelope.properties.tool.enum);
    expect(getToolDefinitions().map((t) => t.name)).toEqual([...TOOL_NAMES]);
    expect([...ERROR_CODES]).toEqual(common.$defs.errorCode?.enum);
    expect([...WARNING_CODES]).toEqual(common.$defs.warningCode?.enum);
    expect([...ENTRY_TYPES]).toEqual(common.$defs.entryType?.enum);

    const readme = fs.readFileSync(path.join(SCHEMAS_V1_DIR, 'README.md'), 'utf8');
    for (const file of schemaFiles) {
      expect(readme, `schemas/v1/README.md missing ${file}`).toContain(file);
    }

    // Verify package.json version stays synced with DEFAULT_PACKAGE_VERSION, ships skills/, and never ships eval/
    const pkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as { version: string; files: string[] };
    expect(DEFAULT_PACKAGE_VERSION).toBe(pkg.version);
    expect(pkg.files).toContain('skills');
    expect(pkg.files.some((entry) => entry === 'eval' || entry.startsWith('eval/'))).toBe(
      false,
    );
  });

  it('enforces real compiled Ajv vs Zod parity across all 4 *.input.schema.json files (max_tokens [500,6000], entry_types uniqueItems, strict fields)', () => {
    const ajv = createValidator();
    const ajvSearch = ajv.compile(loadJson('search-lore.input.schema.json'));
    const ajvOutline = ajv.compile(loadJson('get-entry-outline.input.schema.json'));
    const ajvRead = ajv.compile(loadJson('read-entry-sections.input.schema.json'));
    const ajvRelations = ajv.compile(
      loadJson('find-lore-relations.input.schema.json'),
    );

    const searchCases: Array<{ payload: unknown; expected: boolean }> = [
      { payload: { query: '虚构古籍' }, expected: true },
      {
        payload: {
          query: '虚构古籍',
          lang: 'both',
          limit: 15,
          include_top_outline: false,
          entry_types: ['book', 'item'],
        },
        expected: true,
      },
      { payload: { query: '' }, expected: false },
      { payload: { query: '虚构古籍', limit: 0 }, expected: false },
      { payload: { query: '虚构古籍', limit: 16 }, expected: false },
      {
        payload: { query: '虚构古籍', entry_types: ['book', 'book'] },
        expected: false,
      },
      { payload: { query: '虚构古籍', extra: true }, expected: false },
    ];
    for (const tc of searchCases) {
      expect(ajvSearch(tc.payload), JSON.stringify(tc.payload)).toBe(tc.expected);
      expect(
        validateSearchLoreInput(tc.payload).ok,
        JSON.stringify(tc.payload),
      ).toBe(tc.expected);
    }

    const outlineCases: Array<{ payload: unknown; expected: boolean }> = [
      { payload: { title: '虚构古籍', source: 'bwiki' }, expected: true },
      {
        payload: {
          title: 'Synthetic Chronicle',
          source: 'fandom',
          include_cross_lang: false,
          filter_keyword: 'Volume',
          include_h3: true,
        },
        expected: true,
      },
      { payload: { title: '虚构古籍', source: 'zh' }, expected: false },
      { payload: { title: '', source: 'bwiki' }, expected: false },
      {
        payload: { title: '虚构古籍', source: 'bwiki', unknown_flag: 1 },
        expected: false,
      },
    ];
    for (const tc of outlineCases) {
      expect(ajvOutline(tc.payload), JSON.stringify(tc.payload)).toBe(tc.expected);
      expect(
        validateGetEntryOutlineInput(tc.payload).ok,
        JSON.stringify(tc.payload),
      ).toBe(tc.expected);
    }

    const readCases: Array<{ payload: unknown; expected: boolean }> = [
      {
        payload: {
          title: '虚构古籍',
          source: 'bwiki',
          section_headings: ['卷一'],
          max_tokens: 500,
          max_bytes: 2048,
          include_internal_links: false,
          auto_expand_short_entry: true,
        },
        expected: true,
      },
      {
        payload: {
          title: '虚构古籍',
          source: 'fandom',
          section_ids: ['s1'],
          max_tokens: 6000,
          max_bytes: 24576,
        },
        expected: true,
      },
      {
        payload: {
          title: '虚构古籍',
          source: 'bwiki',
          section_ids: ['s1'],
          max_tokens: 499,
        },
        expected: false,
      },
      {
        payload: {
          title: '虚构古籍',
          source: 'bwiki',
          section_ids: ['s1'],
          max_tokens: 6001,
        },
        expected: false,
      },
      {
        payload: {
          title: '虚构古籍',
          source: 'bwiki',
          section_ids: ['s1'],
          max_bytes: 1024,
        },
        expected: false,
      },
      {
        payload: {
          title: '虚构古籍',
          source: 'bwiki',
          section_ids: ['s1'],
          extra: 'nope',
        },
        expected: false,
      },
    ];
    for (const tc of readCases) {
      expect(ajvRead(tc.payload), JSON.stringify(tc.payload)).toBe(tc.expected);
      expect(
        validateReadEntrySectionsInput(tc.payload).ok,
        JSON.stringify(tc.payload),
      ).toBe(tc.expected);
    }

    const relationsCases: Array<{ payload: unknown; expected: boolean }> = [
      {
        payload: {
          entity: '虚构密印',
          co_entity: '虚构结社',
          lang: 'both',
          entry_types: ['book', 'item'],
          limit: 20,
        },
        expected: true,
      },
      { payload: { entity: '虚构密印' }, expected: true },
      { payload: { entity: '' }, expected: false },
      {
        payload: { entity: '虚构密印', entry_types: ['book', 'book'] },
        expected: false,
      },
      { payload: { entity: '虚构密印', limit: 21 }, expected: false },
      { payload: { entity: '虚构密印', source: 'bwiki' }, expected: false },
    ];
    for (const tc of relationsCases) {
      expect(ajvRelations(tc.payload), JSON.stringify(tc.payload)).toBe(
        tc.expected,
      );
      expect(
        validateFindLoreRelationsInput(tc.payload).ok,
        JSON.stringify(tc.payload),
      ).toBe(tc.expected);
    }
  });

  it('rejects internal risk or non-public vocabulary across schemas/v1, skills/lore-research/SKILL.md, and src/**/*.ts JSDoc comments', () => {
    const schemaForbiddenTokens = [
      'edgeone',
      '567',
      'referer',
      'bypass',
      '内鬼',
      '风控',
      '对抗',
    ];
    for (const file of [...schemaFiles, 'README.md']) {
      const content = fs
        .readFileSync(path.join(SCHEMAS_V1_DIR, file), 'utf8')
        .toLowerCase();
      for (const token of schemaForbiddenTokens) {
        expect(content, `${file} leaked forbidden token ${token}`).not.toContain(
          token,
        );
      }
    }

    // Verify skills/lore-research/SKILL.md exists, has valid frontmatter, and is strictly product-pure
    expect(fs.existsSync(SKILL_MD_PATH)).toBe(true);
    const skillRaw = fs.readFileSync(SKILL_MD_PATH, 'utf8');
    expect(skillRaw).toMatch(/^---\r?\nname:\s*lore-research\r?\n/);
    const skillLower = skillRaw.toLowerCase();
    for (const token of [...schemaForbiddenTokens, 'waf']) {
      expect(
        skillLower,
        `skills/lore-research/SKILL.md leaked forbidden token ${token}`,
      ).not.toContain(token);
    }
    // Player-facing template block inside SKILL.md must not emit raw technical enums
    const templateMatch = skillRaw.match(/```markdown[\s\S]*?```/);
    expect(templateMatch).not.toBeNull();
    const templateBlock = templateMatch![0];
    for (const rawEnum of [
      'ingame_text_transcribed',
      'wiki_editorial',
      'wiki_notes_trivia',
      'section_ids',
    ]) {
      expect(templateBlock).not.toContain(rawEnum);
    }

    // Verify exported JSDoc comments across src/**/*.ts stay product-pure
    const jsdocForbiddenPattern =
      /(?:edgeone|\b567\b|\bwaf\b|referer|bypass|内鬼|风控|对抗)/i;
    for (const tsFile of collectTsFiles(SRC_DIR)) {
      const source = fs.readFileSync(tsFile, 'utf8');
      const relPath = path.relative(REPO_ROOT, tsFile);
      const jsdocs = source.match(/\/\*\*[\s\S]*?\*\//g) ?? [];
      for (const block of jsdocs) {
        expect(
          block,
          `${relPath} JSDoc leaked internal vocabulary: ${block.slice(0, 120)}`,
        ).not.toMatch(jsdocForbiddenPattern);
      }
    }
  });

  it('enforces product purity, literal URL domain allowlist, secret hygiene, and public benchmark excerpt guards across eval/', () => {
    const evalDir = path.resolve(REPO_ROOT, 'eval');
    if (!fs.existsSync(evalDir)) {
      return;
    }

    const collectEvalFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...collectEvalFiles(full));
        } else if (
          entry.isFile() &&
          /\.(?:ts|mjs|json|md)$/i.test(entry.name)
        ) {
          out.push(full);
        }
      }
      return out;
    };

    const allowedExactHosts = new Set([
      'github.com',
      'wiki.biligame.com',
      'generativelanguage.googleapis.com',
      'api.deepseek.com',
      'api.openai.com',
      'api.anthropic.com',
      'dashscope.aliyuncs.com',
      'api.xiaomimimo.com',
      'localhost',
      '127.0.0.1',
      '[::1]',
      'example.com',
      'example.org',
      'example.net',
    ]);

    const isAllowedEvalUrlHost = (hostname: string): boolean => {
      const host = hostname.toLowerCase();
      if (allowedExactHosts.has(host)) return true;
      if (host.endsWith('.fandom.com')) return true;
      if (
        host.endsWith('.test') ||
        host.endsWith('.example') ||
        host.endsWith('.invalid')
      ) {
        return true;
      }
      return false;
    };

    const evalForbiddenPattern =
      /(?:\bedgeone\b|\b567\b|\bwaf\b|\breferer\b|内鬼|风控)/i;
    const secretPattern =
      /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/;
    const urlPattern = /https?:\/\/[^\s"'`<>(){}]+/g;

    const evalFiles = collectEvalFiles(evalDir);
    const evalTestFiles = fs
      .readdirSync(path.resolve(REPO_ROOT, 'tests'))
      .filter((name) => /^eval-.*\.test\.ts$/.test(name))
      .map((name) => path.resolve(REPO_ROOT, 'tests', name));
    const allScannedFiles = [...evalFiles, ...evalTestFiles];
    expect(evalFiles.length).toBeGreaterThan(0);

    for (const file of allScannedFiles) {
      const relPath = path.relative(REPO_ROOT, file);
      const content = fs.readFileSync(file, 'utf8');

      expect(
        content,
        `${relPath} leaked internal risk vocabulary`,
      ).not.toMatch(evalForbiddenPattern);

      expect(
        content,
        `${relPath} appears to contain a plaintext secret`,
      ).not.toMatch(secretPattern);

      const matches = content.match(urlPattern) ?? [];
      for (const rawUrl of matches) {
        let cleaned = rawUrl.replace(/[.,;:!?。，；：！？*_~、]+$/, '');
        if (!cleaned.includes('[::1]') && cleaned.endsWith(']')) {
          cleaned = cleaned.replace(/\]+$/, '');
        }
        // Skip regex pattern literals (e.g. https?:\/\/...)
        if (cleaned.includes('\\')) {
          continue;
        }
        const parsed = new URL(cleaned);
        expect(
          parsed.username || parsed.password,
          `${relPath} contains credentials in URL: ${cleaned}`,
        ).toBeFalsy();
        expect(
          isAllowedEvalUrlHost(parsed.hostname),
          `${relPath} contains non-allowlisted literal URL host: ${cleaned}`,
        ).toBe(true);
      }
    }

    // Public benchmark JSON guard: no >= 20 total CJK chars inside any quoted span; prompt/key_points/redlines <= 200 chars
    const benchmarksDir = path.join(evalDir, 'benchmarks');
    if (fs.existsSync(benchmarksDir)) {
      const quoteSpanExtractors = [
        /「([^「」]+)」/g,
        /『([^『』]+)』/g,
        /“([^“”]+)”/g,
        /"([^"]+)"/g,
      ];

      const scanStrings = (node: unknown, fileLabel: string): void => {
        if (typeof node === 'string') {
          for (const regex of quoteSpanExtractors) {
            for (const m of node.matchAll(regex)) {
              const inner = m[1] ?? '';
              const cjkCount = (inner.match(/[\u4e00-\u9fff]/g) ?? []).length;
              expect(
                cjkCount,
                `${fileLabel} contains >=20 CJK chars inside quoted excerpt: ${m[0]}`,
              ).toBeLessThan(20);
            }
          }
        } else if (Array.isArray(node)) {
          for (const item of node) scanStrings(item, fileLabel);
        } else if (node && typeof node === 'object') {
          for (const val of Object.values(node)) scanStrings(val, fileLabel);
        }
      };

      for (const entry of fs.readdirSync(benchmarksDir)) {
        if (!entry.endsWith('.json')) continue;
        const full = path.join(benchmarksDir, entry);
        const relPath = path.relative(REPO_ROOT, full);
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as Array<{
          case_id?: string;
          turns?: Array<{
            prompt?: string;
            key_points?: string[];
            redlines?: string[];
          }>;
        }>;
        scanStrings(parsed, relPath);
        for (const item of parsed) {
          for (const turn of item.turns ?? []) {
            expect(
              (turn.prompt ?? '').length,
              `${relPath} ${item.case_id} prompt exceeds 200 chars`,
            ).toBeLessThanOrEqual(200);
            for (const kp of turn.key_points ?? []) {
              expect(
                kp.length,
                `${relPath} ${item.case_id} key_point exceeds 200 chars`,
              ).toBeLessThanOrEqual(200);
            }
            for (const rl of turn.redlines ?? []) {
              expect(
                rl.length,
                `${relPath} ${item.case_id} redline exceeds 200 chars`,
              ).toBeLessThanOrEqual(200);
            }
          }
        }
      }
    }
  });
});
