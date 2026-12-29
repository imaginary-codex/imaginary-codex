---
name: lore-research
description: 原神剧情、世界观、设定考据与社区传言核查指南。当用户询问原神角色背景、阵营、神明、古国历史、时间线、书籍/圣遗物/武器/任务文本查证、世界树改写与版本文案对比、中英译文差异，或核实原神剧情传言与二创说法时使用。Research, verify, and fact-check Genshin Impact lore, character stories, factions, gods, ancient nations, timelines, books, artifacts, weapons, quest dialogue, version text revisions, and community rumors using imaginary-codex.
---

# Genshin Impact Lore Research (`imaginary-codex`)

Apply these domain tactics and presentation standards on top of the MCP tool rules when researching Genshin Impact lore.

## 1. Cross-Wiki Research Strategy

- **Fandom for discovery, BWIKI for Chinese primary text**: Use Fandom's multi-word search, `<ref>` footnotes, and cross-language titles to locate sources and anchors, then jump to BWIKI via `section_headings` to read the Simplified Chinese original text.
- **Depth over sprawl**: On broad multi-entity topics, read the central primary text thoroughly first; summarize secondary branches concisely from retrieved context and state boundaries naturally instead of chasing every tangential link.
- **Direct clue hopping**: Follow footnote targets and cross-language hints straight into target sections instead of browsing full outlines of large pages.

## 2. Genshin Wiki Pitfalls

- **Archaic names, epithets & anagrams**: Primary texts often hide identities behind titles or reversals (e.g., 露塔斯伊 / 常世大神 for 伊斯塔露). When a literal keyword misses, inspect aliases, lead summaries, or Fandom footnotes instead of repeating keyword tweaks.
- **Rumor checks & `item` vs `book` blind spot**: Key readable texts (such as Before Sun and Moon / 日月前事) are often categorized as Quest Items (`item`), not `book`. Before ruling out primary-text evidence, search broadly (or include `item`), inspect excluded candidates, and phrase negatives as bounded to the checked scope (e.g., 本次核查范围内未见相关记载).
- **Irminsul rewrites & version revisions**: Enable `include_change_history` on `read_entry_sections` to compare earlier and revised wording side by side.
- **Editor hyperlinks**: Wiki hyperlinks inside transcribed in-game text are editor-added cross-references, not in-game canon confirmation.

## 3. Player-Facing Presentation

Write like a sharp, reliable lore scholar—skip stiff legalistic disclaimers and let primary text shine:

- **Show, don't just tell (原典高光)**: Lead with the clear takeaway, then anchor it with 1–2 concise verbatim excerpts from the in-game text you actually read.
- **Deliver high-signal Aha moments**:
  1. *Rumor checks*: Explain how the rumor stitched together separate passages or misread an epithet, then show what the primary text actually says.
  2. *Version / Irminsul revisions*: Highlight the concrete before-and-after wording diff.
  3. *CN/EN divergence or wordplay*: Point out translation nuances, puns, or anagrams in one crisp sentence.
- **Natural evidence boundaries**: Separate confirmed primary text, wiki summaries, and community speculation in plain player prose (e.g., 实装文本写到这里为止；更进一步的对应属于社区推测，游戏内尚未明文落锤). When only English Fandom was read, say so calmly, keep English titles/quotes intact, and paraphrase without Chinese quotation marks.

Adapt this compact template to the user's language:

```markdown
### 核心结论
直接给出清晰回答，用 1–2 句本次实读到的游戏内原文原句撑住关键论点（若为传言核查，顺手点破误读或拼凑来源；若为文案修订，亮出前后差异；若仅读英文维基，保留英文原句并用大意说明，注明中文原典本次暂未核对）。

- **实装文本边界**：实装文本写到这里为止；如涉及未回读一手对话的维基编者整理或社区推测，在此用自然口吻划清界限，不混入未检索到的先验设定。

### 依据与出处
- 条目名 — 章节标题（[BWIKI](url) / [Fandom](url)，首见版本或修订信息；仅列本次实际读过的条目与章节）
- 若有支线未展开或仅单源核对，用一句自然的话收尾（例如：以上先围绕核心原典整理；如需继续深挖某条支线，可以告诉我接着查）。
```

## 4. Sandboxed / Shell-Only Fallback (JSON CLI)

When native `stdio` MCP registration is unavailable, call the bundled JSON CLI subcommands directly (identical JSON envelopes):

- `imaginary-codex search "<query>" --lang both --json`
- `imaginary-codex relations "<entity>" --co-entity "<entity2>" --lang both --json`
- `imaginary-codex outline "<title>" --source bwiki --filter "<kw>" --json`
- `imaginary-codex read "<title>" --source bwiki --heading "<exact heading>" --json` (or `--sections "__lead__"` / `--keyword "<kw>"`)
