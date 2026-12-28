# `schemas/v1` — Structured Lore Contracts

This directory contains the versioned **JSON Schema (Draft 2020-12)** contracts for `imaginary-codex` MCP tools and downstream consumers.

## Files

| File | Purpose |
| :--- | :--- |
| `common.schema.json` | Shared primitives (`provenance`, `licenseId`, `errorObject`, `warningItem`, `citationItem`, `sectionOutlineItem`, `sectionContentItem`, `cacheInfo`). |
| `envelope.schema.json` | Generic self-describing response envelope shared across all `v1` tools. |
| `search-lore.input.schema.json` | Self-contained input schema for `search_lore`. |
| `search-lore.output.schema.json` | Output envelope schema for `search_lore`. |
| `get-entry-outline.input.schema.json` | Self-contained input schema for `get_entry_outline`. |
| `get-entry-outline.output.schema.json` | Output envelope schema for `get_entry_outline`. |
| `read-entry-sections.input.schema.json` | Self-contained input schema for `read_entry_sections`. |
| `read-entry-sections.output.schema.json` | Output envelope schema for `read_entry_sections`. |
| `find-lore-relations.input.schema.json` | Self-contained input schema for `find_lore_relations` (`v0.2`). |
| `find-lore-relations.output.schema.json` | Output envelope schema for `find_lore_relations` (`v0.2`). |

## Versioning & Compatibility

- All responses carry `"schema_version": "1.0"` and optional `"duration_ms"` latency telemetry.
- Additive optional fields or new enum values in `v1.x` minor releases (such as `find_lore_relations`, `bilingual_anchor`, `section_headings`, and `max_bytes` in `v0.2`, or `max_version` filtering in `v1.0`) preserve full backward compatibility for existing `1.0` consumers.
- On single-page Fandom parse reads, `revision_timestamp` may be `null` while `revision_id`, `game_version`, and `change_history` provide revision and release provenance.
- Breaking field removals or semantic changes will be published under a new major directory (`schemas/v2/`).
- Tool `*.input.schema.json` files intentionally avoid external `$ref`s so MCP clients can ingest them directly without external dereferencing.

## Attribution & Licensing

Every retrieved payload includes explicit `source_site`, `license`, `url`, `attribution`, `revision_id`, and `provenance` metadata:
- Community wiki editorial content remains subject to the originating wiki license (Fandom: `CC-BY-SA-3.0`; BWIKI: `CC-BY-NC-SA-4.0`).
- Transcribed in-game text (`ingame_text_transcribed`) remains the intellectual property of miHoYo / HoYoverse and is returned in bounded excerpts (`max_tokens` capped at `6000`) strictly for on-demand lore reference.
