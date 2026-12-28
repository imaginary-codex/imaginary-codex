import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  createEnvelope,
  parseWikiPage,
  readParsedEntrySections,
  toOutlineData,
  type ProviderRawPage,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const LOCAL_SNAPSHOTS_DIR = path.resolve(REPO_ROOT, '.local-snapshots/raw');
const SCHEMAS_V1_DIR = path.resolve(REPO_ROOT, 'schemas/v1');

interface SnapshotRecord {
  id: string;
  source: 'bwiki' | 'fandom';
  title: string;
  role: string;
  latencyMs?: number;
  raw: ProviderRawPage;
}

const HAS_LOCAL_SNAPSHOTS =
  fs.existsSync(LOCAL_SNAPSHOTS_DIR) &&
  fs
    .readdirSync(LOCAL_SNAPSHOTS_DIR)
    .some((file) => file.endsWith('.json'));

// Editorial / list / overview roles where NO section may ever be labeled ingame_text_transcribed
const STRICT_NON_L1_ROLES = new Set([
  'editorial_mixed_pre',
  'unreleased_public_list',
  'geo_editorial_q1',
  'empty_lead_overview',
  'editorial_footnotes_trivia',
  'editorial_history_q1',
]);

function loadSnapshots(): SnapshotRecord[] {
  if (!HAS_LOCAL_SNAPSHOTS) {
    return [];
  }
  return fs
    .readdirSync(LOCAL_SNAPSHOTS_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => {
      const content = fs.readFileSync(
        path.join(LOCAL_SNAPSHOTS_DIR, file),
        'utf8',
      );
      return JSON.parse(content) as SnapshotRecord;
    });
}

function createOutlineValidator() {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const load = (file: string) =>
    JSON.parse(
      fs.readFileSync(path.join(SCHEMAS_V1_DIR, file), 'utf8'),
    ) as Record<string, unknown>;
  ajv.addSchema(load('common.schema.json'));
  ajv.addSchema(load('envelope.schema.json'));
  return ajv.compile(load('get-entry-outline.output.schema.json'));
}

describe.skipIf(!HAS_LOCAL_SNAPSHOTS)(
  'Local private snapshot regression gate (6 page categories, skipped in public CI)',
  () => {
    const snapshots = loadSnapshots();
    const validateOutline = createOutlineValidator();

    it('covers all 6 page categories and parses every snapshot into a schema-valid outline', () => {
      expect(snapshots.length).toBeGreaterThanOrEqual(18);
      const roles = new Set(snapshots.map((s) => s.role));
      expect(roles.has('editorial_mixed_pre')).toBe(true);
      expect(roles.has('quest_dialogue_fold')).toBe(true);
      expect(roles.has('book_collection_q4')).toBe(true);
      expect(roles.has('weapon_lore_q1')).toBe(true);
      expect(roles.has('artifact_lore_5pc')).toBe(true);
      expect(roles.has('empty_lead_overview')).toBe(true);

      for (const snap of snapshots) {
        const parsed = parseWikiPage(snap.raw);
        expect(parsed.sections.length, snap.id).toBeGreaterThan(0);

        const outline = toOutlineData(parsed, {
          hit: true,
          fetched_at: snap.raw.fetched_at,
          ttl_seconds: 86400,
        });
        const envelope = createEnvelope({
          tool: 'get_entry_outline',
          sources_queried: [snap.source],
          data: outline,
        });
        const ok = validateOutline(envelope);
        expect(validateOutline.errors, snap.id).toBeNull();
        expect(ok, snap.id).toBe(true);
      }
    });

    it('maintains strict 0.00% non-L1 false-positive provenance rate across editorial/overview/list snapshots', () => {
      const nonL1Snapshots = snapshots.filter((s) =>
        STRICT_NON_L1_ROLES.has(s.role),
      );
      expect(nonL1Snapshots.length).toBeGreaterThanOrEqual(6);

      let falsePositives = 0;
      for (const snap of nonL1Snapshots) {
        const parsed = parseWikiPage(snap.raw);
        for (const section of parsed.sections) {
          if (section.provenance === 'ingame_text_transcribed') {
            falsePositives += 1;
          }
        }
      }
      expect(falsePositives).toBe(0);
    });

    it('extracts 5-piece artifact L1 lore and emits empty-lead section guidance', () => {
      const artifactSnap = snapshots.find(
        (s) => s.role === 'artifact_lore_5pc',
      );
      expect(artifactSnap).toBeDefined();
      const parsedArtifact = parseWikiPage(artifactSnap!.raw);
      const artifactL1 = parsedArtifact.sections.filter(
        (s) => s.provenance === 'ingame_text_transcribed',
      );
      expect(artifactL1.length).toBeGreaterThanOrEqual(5);

      const emptyLeadSnap = snapshots.find(
        (s) => s.role === 'empty_lead_overview',
      );
      expect(emptyLeadSnap).toBeDefined();
      const parsedEmptyLead = parseWikiPage(emptyLeadSnap!.raw);
      const readLead = readParsedEntrySections(
        parsedEmptyLead,
        {
          source: 'bwiki',
          title: emptyLeadSnap!.title,
          section_ids: ['__lead__'],
        },
        {
          hit: true,
          fetched_at: emptyLeadSnap!.raw.fetched_at,
          ttl_seconds: 86400,
        },
      );
      expect(
        readLead.warnings.some(
          (w) => w.code === 'SHORT_ENTRY_BODY_IN_SUBSECTION',
        ),
      ).toBe(true);
    });
  },
);
