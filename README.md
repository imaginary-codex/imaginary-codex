![imaginary-codex — Bilingual Lore Research MCP Server](./docs/assets/social-preview.jpg)

# imaginary-codex

**English** | [简体中文](./README.zh-CN.md)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)

A local-only, bilingual **Genshin Impact** lore research **MCP server** and **stateless JSON CLI** (*虚数典籍*).

`imaginary-codex` connects AI assistants to public community wikis (**BWIKI** for Simplified Chinese original text and **Fandom** for English structured discovery and citations), returning structured outlines, bounded section reads, provenance labels, and source links so lore answers stay grounded in verifiable text rather than memory or speculation.

---

## Why `imaginary-codex`?

- **Bilingual Cross-Wiki Synthesis**: Combines Fandom's multi-word search, `<ref>` footnotes, and cross-language links with BWIKI's Simplified Chinese primary script—automatically anchoring matching entries across both languages.
- **Provenance Separation**: Tags retrieved sections as transcribed in-game text (`ingame_text_transcribed`), wiki editorial summaries (`wiki_editorial`), or notes/trivia (`wiki_notes_trivia`), helping models keep canon facts distinct from community theories.
- **Bounded, Context-Friendly Reads**: Inspect page outlines first, jump directly by exact heading or keyword (supporting `|` OR clauses), paginate with cursors, and enforce token/byte budgets instead of dumping massive raw pages into context.
- **Polite & Local-First**: Runs strictly as a local `stdio` process with default disk caching (24h page TTL / 8h search TTL), conservative per-host rate limiting, strict path allowlists, and graceful single-source fallback.
- **MCP + Skill + JSON CLI**: Works with any `stdio` MCP client, ships with an optional agent skill ([`skills/lore-research/SKILL.md`](./skills/lore-research/SKILL.md)), and exposes identical structured JSON envelopes via CLI for shell-only workflows.

---

## Example: Ordinary LLM vs. `imaginary-codex`

### 1. Fact-Checking a Community Rumor or Archaic Epithet

| Approach | Typical Outcome |
| :--- | :--- |
| **Plain LLM (pretraining only)** | Often conflates community theories with canon, misses texts filed under Quest Items (`item`) instead of Books (`book`), or fabricates plausible-sounding quotes from memory. |
| **With `imaginary-codex`** | Calls `find_lore_relations` / `search_lore` across both wikis, locates the exact readable item section (e.g., *Before Sun and Moon* / 《日月前事》), quotes only verified passages actually read, notes any CN/EN wordplay or reversed epithets, and clearly marks where confirmed in-game text stops and speculation begins—with direct source URLs. |

### 2. Checking CN Original Wording vs. EN Localization (or Text Revisions)

| Approach | Typical Outcome |
| :--- | :--- |
| **Plain LLM (pretraining only)** | Relies on whichever translation was prominent in training data, silently back-translates English phrasing into invented Chinese quotes, or misses post-quest / version text revisions. |
| **With `imaginary-codex`** | Anchors both the BWIKI and Fandom pages, reads the matching sections (with optional `include_change_history: true` for text revisions), keeps English quotes intact if only English was read, and surfaces translation nuances alongside verifiable entry and section citations. |

---

## Architecture

```mermaid
flowchart LR
  subgraph Local["Local Machine"]
    Server["imaginary-codex (Local Process)"] --> Service["LoreService<br/>Search · Outline · Sections · Relations"]
    Service --> Cache["Local Disk Cache<br/>(24h pages / 8h search)"]
    Service --> Guard["Rate Limiter & Circuit Breaker<br/>(Per-host serial queue + allowlist)"]
    Guard --> Parser["HTML / Wikitext Parser<br/>& Provenance Classifier"]
  end
  Client["MCP Client / Agent<br/>(Claude Desktop, Claude Code, CLI)"] -->|stdio JSON-RPC or JSON CLI| Server
  Guard -->|Direct HTTPS| BWIKI["BWIKI (Simplified Chinese)"]
  Guard -->|Direct HTTPS| Fandom["Genshin Impact Wiki on Fandom (English)"]
```

---

## Quick Start

### Prerequisites

- **Node.js `>= 20.0.0`**

### 1. Run Connectivity Diagnostics (Optional)

Before connecting an MCP client, verify network reachability and local cache status:

```bash
npx -y imaginary-codex doctor
```

### 2. Configure Your MCP Client

Add `imaginary-codex` to your MCP client configuration (Claude Desktop, Claude Code, Cursor, or any `stdio`-compatible host):

```json
{
  "mcpServers": {
    "imaginary-codex": {
      "command": "npx",
      "args": ["-y", "imaginary-codex"]
    }
  }
}
```

For **Claude Code**, you can also register it via CLI:

```bash
claude mcp add imaginary-codex -- npx -y imaginary-codex
```

To restrict queries to a single wiki source (for example, `"en"` for Fandom-only in commercial contexts or `"zh"` for BWIKI-only when Fandom is unreachable; default is `"both"`), pass `IMAGINARY_CODEX_SOURCES`:

```json
{
  "mcpServers": {
    "imaginary-codex": {
      "command": "npx",
      "args": ["-y", "imaginary-codex"],
      "env": {
        "IMAGINARY_CODEX_SOURCES": "en"
      }
    }
  }
}
```

### 3. Optional: Companion Agent Skill

For agents that support Agent Skills, copy or symlink [`skills/lore-research/SKILL.md`](./skills/lore-research/SKILL.md) into your client's skills directory. It provides concise Genshin lore research tactics (cross-wiki anchoring, `item` vs. `book` lookup awareness, and citation formatting) on top of the built-in MCP server instructions.

---

## MCP Tools & Prompts

All tool inputs and responses adhere to versioned JSON Schema contracts documented in [`schemas/v1/README.md`](./schemas/v1/README.md).

### Tools

| Tool | Purpose |
| :--- | :--- |
| `search_lore` | Search across BWIKI (`zh`) and Fandom (`en`) with automatic bilingual anchoring and top-entry outline preview. |
| `get_entry_outline` | Retrieve structured H2/H3 headings, cross-language titles, debut `game_version`, disambiguation targets, and preliminary provenance. |
| `read_entry_sections` | Read bounded sections by `section_headings`, `section_ids`, windowed `keyword` (supports `\|` OR), or `cursor`, with optional citations and change history. |
| `find_lore_relations` | Discover related quests, books, items, factions, and two-entity co-occurrences (`co_entity`) across both wikis. |

### Built-in Prompts

- `lore_deep_research` — Structured, source-cited lore investigation separating confirmed in-game text from community summaries and hypotheses.
- `lore_fact_check` — Verifies whether a lore claim or rumor is supported by transcribed in-game text without fabricating details.

---

## Stateless JSON CLI & Maintenance Commands

Every MCP tool is also available as a stateless CLI subcommand returning the exact same JSON envelope:

```bash
npx -y imaginary-codex search "Sal Vindagnyr" --lang both --json
npx -y imaginary-codex relations "Istaroth" --co-entity "Enkanomiya" --lang both --json
npx -y imaginary-codex outline "Before Sun and Moon" --source fandom --json
npx -y imaginary-codex read "白夜国馆藏" --source bwiki --heading "日月前事" --json
```

Diagnostics and local cache management:

```bash
npx -y imaginary-codex doctor
npx -y imaginary-codex cache stats
npx -y imaginary-codex cache clear
```

---

## Configuration & Troubleshooting

### Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `IMAGINARY_CODEX_SOURCES` | `both` | Active wiki sources: `both`, `zh` (BWIKI only), or `en` (Fandom only). |
| `IMAGINARY_CODEX_FANDOM_TIMEOUT_MS` | `6500` | Per-request timeout for Fandom in milliseconds. |
| `IMAGINARY_CODEX_CACHE_DIR` | OS cache dir | Override the local JSON cache directory. |
| `IMAGINARY_CODEX_CACHE_DISABLE` | unset | Set to `1` or `true` to disable local disk caching (memory-only mode). |
| `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` | unset | Standard proxy environment variables honored by outbound requests. |

### Troubleshooting

- **One wiki is slow or unreachable**: Run `npx -y imaginary-codex doctor` to inspect connectivity and follow the printed `Recommendation` / `Troubleshooting` hints. Configure `HTTPS_PROXY` / `NO_PROXY` as needed, raise `IMAGINARY_CODEX_FANDOM_TIMEOUT_MS`, or switch temporarily to `IMAGINARY_CODEX_SOURCES=zh` or `en`.
- **Stale wiki data**: Clear the local cache with `npx -y imaginary-codex cache clear` (cached pages expire automatically after 24 hours; search results after 8 hours).
- **Read-only filesystem / sandboxed environment**: Point `IMAGINARY_CODEX_CACHE_DIR` to a writable directory or set `IMAGINARY_CODEX_CACHE_DISABLE=1`.

---

## Known Limitations

- **No strict game-version spoiler filtering**: Because `imaginary-codex` queries live community wikis on demand, retrieved articles reflect current wiki revisions. The `game_version` field indicates an entry's debut version, not a spoiler cutoff.

---

## Privacy & Data Flow

- **Direct local requests**: Outbound requests go directly from your machine to public community wikis (Fandom and/or BWIKI).
- **Local disk cache**: Retrieved pages and search responses are cached locally on disk by default (clearable via `cache clear` or disableable via `IMAGINARY_CODEX_CACHE_DISABLE=1`).
- **No central server**: `imaginary-codex` runs purely locally over `stdio` and does not route traffic through any hosted backend.
- **Zero telemetry**: No analytics, tracking, or user query data is collected or transmitted anywhere else.

## Intended Use

`imaginary-codex` is built for personal, local, on-demand lore research, with built-in caching and conservative per-host rate limiting. Please use it responsibly and avoid using it for high-frequency bulk scraping or shared multi-user proxy deployments.

## License & Unofficial Notice

The source code, schemas, and original documentation in this repository are licensed under the [Apache License, Version 2.0](./LICENSE); this repository does not contain game text, game assets, or offline wiki dumps. Content retrieved at runtime remains governed by its originating wiki's license—Fandom under **CC BY-SA 3.0** and BWIKI under **CC BY-NC-SA 4.0** (which includes NonCommercial and ShareAlike obligations)—and users are responsible for complying with applicable site terms and licenses. *Genshin Impact* (原神) and all related in-game texts and trademarks belong to miHoYo / HoYoverse; `imaginary-codex` is an independent, unofficial community project not affiliated with miHoYo / HoYoverse, Fandom, or Bilibili / BWIKI. See [`NOTICE`](./NOTICE) for full attribution and contact details.

## Contributing

Contributions are welcome—please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) and our [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) before opening a pull request.
