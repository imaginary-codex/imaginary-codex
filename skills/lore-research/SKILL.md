---
name: lore-research
description: 原神剧情、世界观、设定考据与社区传言核查指南。当用户询问原神角色背景、阵营、神明、古国历史、时间线、书籍/圣遗物/武器/任务文本查证、世界树改写与版本文案对比、中英译文差异，或核实原神剧情传言与二创说法时使用。Research, verify, and fact-check Genshin Impact lore, character stories, factions, gods, ancient nations, timelines, books, artifacts, weapons, quest dialogue, version text revisions, and community rumors using imaginary-codex.
---

# Genshin Impact Lore Research (`imaginary-codex`)

Apply these domain tactics and presentation standards on top of the MCP tool rules.

## 1. Cross-Wiki Research Strategy

- **Fandom for discovery, BWIKI for Chinese primary text**: Use Fandom's multi-word search, `<ref>` footnotes, and cross-language titles to locate anchors, then jump to BWIKI via `section_headings` for the Simplified Chinese original text.
- **Depth over sprawl**: Read the central primary text thoroughly first; summarize secondary branches concisely and state scope boundaries instead of chasing every tangential link.
- **Direct clue hopping**: Follow footnote targets and cross-language hints straight into target sections rather than browsing full outlines of large pages.

## 2. Genshin Wiki Pitfalls

- **Archaic names, epithets & anagrams**: Primary texts often hide identities behind titles or reversals (e.g., 露塔斯伊 / 常世大神 for 伊斯塔露). When literal keywords miss, inspect aliases, leads, or Fandom footnotes instead of repeating keyword tweaks.
- **Rumor checks & `item` vs `book` blind spot**: Readable texts (like Before Sun and Moon / 日月前事) are often categorized as Quest Items (`item`), not `book`. Search broadly or include `item` before ruling out evidence, and bound negatives to the checked scope (e.g., 本次核查范围内未见相关记载).
- **Irminsul rewrites & revisions**: Enable `include_change_history` on `read_entry_sections` to compare earlier and revised wording side by side.
- **Editor hyperlinks**: Hyperlinks inside transcribed in-game text are editor cross-references, not canon confirmation.

## 3. Player-Facing Presentation

Write like a sharp lore scholar—skip stiff legalistic disclaimers and let primary text shine:

- **Show, don't just tell (原典高光)**: Lead with the takeaway, anchored by 1–2 concise verbatim excerpts you actually read.
- **High-signal Aha moments**:
  1. *Rumor checks*: Explain how the rumor stitched passages or misread an epithet, then show the primary text.
  2. *Version / Irminsul revisions*: Highlight the before-and-after wording diff.
  3. *CN/EN divergence or wordplay*: Point out translation nuances, puns, or anagrams in one crisp sentence.
- **Natural evidence boundaries**: Separate confirmed primary text, wiki summaries, and speculation in plain prose (e.g., 实装文本写到这里为止；更进一步的对应属于社区推测，游戏内尚未明文落锤). When only English Fandom was read, keep English titles/quotes intact without Chinese quotation marks.

**Language rule**: Write ALL headings and prose in the user's question language—NEVER copy Chinese headings for an English question (or vice versa). Replace `<...>` with natural headings in that language:

```markdown
### <Conclusion>
Give the direct answer with 1–2 verbatim excerpts actually read (for rumors, expose the misread; for revisions, show the diff; if English-only, keep English quotes and note Chinese text was unread).

- **<Evidence Boundary>**: Note where confirmed in-game text stops and wiki summaries or speculation begin, without unretrieved lore.

### <Sources>
- <Entry Title> — <Section Heading> ([BWIKI](url) / [Fandom](url), debut version or revision note; only entries/sections read)
- Close with one natural line if any branch was left unexplored or only one wiki was checked.
```

## 4. Shell-Only Fallback (JSON CLI)

When native `stdio` MCP is unavailable, call the bundled JSON CLI (identical JSON envelopes):

- `imaginary-codex search "<query>" --lang both --json`
- `imaginary-codex relations "<entity>" --co-entity "<entity2>" --lang both --json`
- `imaginary-codex outline "<title>" --source bwiki --filter "<kw>" --json`
- `imaginary-codex read "<title>" --source bwiki --heading "<exact heading>" --json` (or `--sections "__lead__"` / `--keyword "<kw>"`)
