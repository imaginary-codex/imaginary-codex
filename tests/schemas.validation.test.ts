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
  validateReadEntrySectionsInput,
} from '../src/core/contracts/validators.js';
import { getToolDefinitions } from '../src/mcp/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_V1_DIR = path.resolve(__dirname, '../schemas/v1');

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

    // Verify new v0.2 Zod validators accept valid inputs and reject invalid ones
    expect(
      validateFindLoreRelationsInput({
        entity: '虚构密印',
        co_entity: '虚构结社',
        entry_types: ['book', 'quest'],
        limit: 10,
      }).ok,
    ).toBe(true);
    expect(validateFindLoreRelationsInput({ entity: '' }).ok).toBe(false);
    expect(
      validateReadEntrySectionsInput({
        title: '虚构古籍',
        source: 'bwiki',
        section_headings: ['卷一'],
        include_internal_links: false,
        max_bytes: 15360,
      }).ok,
    ).toBe(true);
  });

  it('rejects public schema files containing internal risk or non-public vocabulary', () => {
    const forbiddenTokens = ['edgeone', '567', 'referer', 'bypass', '内鬼'];
    for (const file of [...schemaFiles, 'README.md']) {
      const content = fs
        .readFileSync(path.join(SCHEMAS_V1_DIR, file), 'utf8')
        .toLowerCase();
      for (const token of forbiddenTokens) {
        expect(content, `${file} leaked forbidden token ${token}`).not.toContain(
          token,
        );
      }
    }
  });
});
