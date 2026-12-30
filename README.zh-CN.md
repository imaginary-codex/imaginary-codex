![imaginary-codex（虚数典籍）——《原神》双语考据 MCP Server](./docs/assets/social-preview.jpg)

# imaginary-codex（虚数典籍）

[English](./README.md) | **简体中文**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)

面向《原神》剧情与世界观考据的本机双语 **MCP Server** 与**无状态 JSON CLI**。

`imaginary-codex` 让 AI 助手按需实时检索公开社区维基（**BWIKI** 提供简体中文原典文本，**Fandom** 提供英文多词检索、脚注与跨语锚定），返回结构化目录、受控分段正文、证据来源标注与直达链接，帮助考据回答立足可核验的原典文本，而非模型记忆或主观脑补。

---

## 核心特性

- **中英双源协同**：结合 Fandom 的多词检索、`<ref>` 脚注与跨语言链接，以及 BWIKI 的简体中文一手原文，自动完成中英文词条锚定与互补降级。
- **证据来源分层**：为读取到的段落标注来源属性——游戏内转录文本（`ingame_text_transcribed`）、维基编者综述（`wiki_editorial`）与注释/趣闻（`wiki_notes_trivia`），帮助模型自然区分“游戏明文”与“社区推测”。
- **按需分段与上下文友好**：支持先查目录大纲，再按精确标题、关键词（支持 `|` 多词匹配）或分页游标定点读取，严格控制单次返回 token 与字节上限，避免整页灌入撑爆上下文。
- **克制礼貌、本机优先**：纯本机 `stdio` 运行，默认启用本地磁盘缓存（页面 24 小时 / 检索 8 小时），内置保守主机级限流、路径白名单与单源平滑降级。
- **MCP + Skill + JSON CLI 三位一体**：开箱兼容各类 `stdio` MCP 客户端，附带可选伴生 Skill（[`skills/lore-research/SKILL.md`](./skills/lore-research/SKILL.md)），同时提供输出格式完全一致的无状态 JSON CLI 供命令行 Agent 调用。

---

## 效果对比：普通大模型 vs. 接入 `imaginary-codex`

### 1. 社区传言与古名/别称考据核查

| 方式 | 常见表现 |
| :--- | :--- |
| **普通大模型（仅靠预训练记忆）** | 容易把二创推测与官方设定混为一谈，漏查被归类在「任务道具（`item`）」而非「书籍（`book`）」下的可读文本，甚至凭空拼凑看似逼真的引号原句。 |
| **接入 `imaginary-codex`** | 通过 `find_lore_relations` / `search_lore` 跨源定位精确载体（如《日月前事》/ *Before Sun and Moon*），只引用本次实际读到的原典段落，点出古名/倒写与中英表达差异，并明确交代“游戏实装文本写到这里为止，更进一步属于社区推测”，附带可点开的条目链接。 |

### 2. 中英原典对照与文本改写核查

| 方式 | 常见表现 |
| :--- | :--- |
| **普通大模型（仅靠预训练记忆）** | 易受训练语料语言偏向影响，在未读中文原文时把英文翻译“回译”成伪造中文引号，或忽略任务推进与版本更新后的文案修订。 |
| **接入 `imaginary-codex`** | 自动锚定 BWIKI 中文页与 Fandom 英文页，按需读取对应章节（支持开启 `include_change_history: true` 比对历史修订），仅读到英文时保留英文原文绝不臆造中译引号，完整呈现译文分歧与出处。 |

---

## 工作架构

```mermaid
flowchart LR
  subgraph Local["用户本机"]
    Server["imaginary-codex（本机进程）"] --> Service["LoreService<br/>检索 · 目录 · 分段阅读 · 关联发现"]
    Service --> Cache["本机磁盘缓存<br/>(页面 24h / 检索 8h)"]
    Service --> Guard["限流与熔断保护<br/>(主机级串行队列 + 路径白名单)"]
    Guard --> Parser["页面解析与证据分层器"]
  end
  Client["MCP 客户端 / Agent<br/>(Claude Desktop, Claude Code, CLI)"] -->|stdio JSON-RPC 或 JSON CLI| Server
  Guard -->|本机直连 HTTPS| BWIKI["BWIKI（简体中文原典）"]
  Guard -->|本机直连 HTTPS| Fandom["Genshin Impact Wiki on Fandom（英文）"]
```

---

## 快速开始

### 环境要求

- **Node.js `>= 20.0.0`**

### 1. 运行连通性体检（推荐）

在接入客户端前，可先检查双源网络连通性、代理与本机缓存状态：

```bash
npx -y imaginary-codex doctor
```

### 2. 配置 MCP 客户端

在 Claude Desktop、Claude Code、Cursor 或任意支持 `stdio` 的 MCP 客户端中添加：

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

**Claude Code** 也可通过命令一行注册：

```bash
claude mcp add imaginary-codex -- npx -y imaginary-codex
```

如需指定仅启用单一维基源（例如 `"en"` 仅查 Fandom，或网络受限时 `"zh"` 仅查 BWIKI；默认 `"both"`），可通过环境变量 `IMAGINARY_CODEX_SOURCES` 切换：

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

### 3. 可选：配置伴生 Agent Skill

若你的宿主支持 Agent Skills，可将 [`skills/lore-research/SKILL.md`](./skills/lore-research/SKILL.md) 复制或链接至客户端 Skill 目录。它会在 MCP 内置指令之上补充精炼的原神考据策略（跨源战术、道具/书籍盲区提醒与自然引证排版）。

---

## MCP 工具与内置提示词

全部工具的输入输出均遵循版本化 JSON Schema 契约，详见 [`schemas/v1/README.md`](./schemas/v1/README.md)。

### 工具一览

| 工具名 | 作用 |
| :--- | :--- |
| `search_lore` | 跨 BWIKI（中文）与 Fandom（英文）检索词条，自动返回双语锚点与首条目录预览。 |
| `get_entry_outline` | 获取词条结构化 H2/H3 目录、跨语言标题、实装版本（`game_version`）、消歧义目标与初步来源分类。 |
| `read_entry_sections` | 按 `section_headings`、`section_ids`、窗口关键词 `keyword`（支持 `\|` 或查询）或分页游标 `cursor` 定点读取受控正文，可选附带脚注与修订记录。 |
| `find_lore_relations` | 发现与目标实体相关的任务、书籍、道具与阵营，或检索双实体共现关系（`co_entity`）。 |

### 内置 MCP Prompts

- `lore_deep_research` — 结构化深度考据流程，清晰区分游戏原典、维基综述与推测。
- `lore_fact_check` — 针对特定剧情说法或社区传言进行原典查证，绝不无中生有。

---

## 无状态 JSON CLI 与维护命令

对于仅支持命令行的 Agent 或脚本调试，全部 4 个工具均提供返回完全一致 JSON 信封的子命令：

```bash
npx -y imaginary-codex search "日月前事" --lang both --json
npx -y imaginary-codex relations "伊斯塔露" --co-entity "渊下宫" --lang both --json
npx -y imaginary-codex outline "日月前事" --source bwiki --json
npx -y imaginary-codex read "白夜国馆藏" --source bwiki --heading "日月前事" --json
```

诊断与本机缓存管理：

```bash
npx -y imaginary-codex doctor
npx -y imaginary-codex cache stats
npx -y imaginary-codex cache clear
```

---

## 配置与排障

### 环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `IMAGINARY_CODEX_SOURCES` | `both` | 启用数据源：`both`（双源）、`zh`（仅 BWIKI）或 `en`（仅 Fandom）。 |
| `IMAGINARY_CODEX_FANDOM_TIMEOUT_MS` | `6500` | Fandom 单次请求超时（毫秒）。 |
| `IMAGINARY_CODEX_CACHE_DIR` | 系统缓存目录 | 自定义本机 JSON 缓存目录路径。 |
| `IMAGINARY_CODEX_CACHE_DISABLE` | 未设置 | 设为 `1` 或 `true` 可关闭磁盘缓存（仅内存模式）。 |
| `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` | 未设置 | 标准代理环境变量，出站请求自动遵循。 |

### 常见排障

- **某一数据源较慢或暂时不可达**：先运行 `npx -y imaginary-codex doctor` 查看探活与 `Troubleshooting` 建议；按需检查 `HTTPS_PROXY` / `NO_PROXY` 配置、适当提高 `IMAGINARY_CODEX_FANDOM_TIMEOUT_MS`，或临时通过 `IMAGINARY_CODEX_SOURCES=zh` / `en` 切换单源。
- **希望刷新已缓存词条**：执行 `npx -y imaginary-codex cache clear` 清空本机缓存（默认页面缓存 24 小时、检索缓存 8 小时后自动过期）。
- **只读文件系统或受限沙箱环境**：通过 `IMAGINARY_CODEX_CACHE_DIR` 指定可写目录，或设置 `IMAGINARY_CODEX_CACHE_DISABLE=1`。

---

## 已知边界

- **暂不提供按游戏版本硬过滤剧透**：由于本工具按需实时查询在线公开维基，词条正文反映的是维基当前最新修订状态；返回字段中的 `game_version` 仅代表词条首次实装版本，并非防剧透截断开关。

---

## 隐私与数据流向

- **本机直连公开维基**：所有出站请求均由你的设备直接发往公开社区维基（Fandom 与/或 BWIKI）。
- **默认本机磁盘缓存**：检索结果与页面默认缓存在本机磁盘中，可随时通过 `cache clear` 清空或通过 `IMAGINARY_CODEX_CACHE_DISABLE=1` 关闭。
- **无中心服务器**：`imaginary-codex` 纯本机 `stdio` 运行，不经由任何托管后端或中转服务。
- **零遥测**：不收集、不上报任何用户提问、使用统计或设备信息。

## 使用边界

`imaginary-codex` 定位于个人本机按需剧情考据，内置本地缓存与保守限流机制。请合理使用，勿将其用于高频批量抓取或多用户集中转发部署。

## 许可协议与非官方声明

本仓库内的源码、Schema 与原创文档采用 [Apache License, Version 2.0](./LICENSE) 开源许可；仓库本身不包含任何游戏文本、游戏资产或维基离线镜像。运行时实时检索的第三方维基内容不适用 Apache-2.0，仍受原站点许可与条款约束——Fandom 适用 **CC BY-SA 3.0**，BWIKI 适用 **CC BY-NC-SA 4.0**（包含非商业与相同方式共享要求），请用户与下游集成方自行遵守（如需规避非商业限制可配置仅启用单一源）。《原神》及相关游戏内文本、设定与商标归属米哈游 / HoYoverse；本项目为独立非官方社区开源工具，与米哈游 / HoYoverse、Fandom 及哔哩哔哩 / BWIKI 均无隶属、合作或背书关系。完整权属与联络说明请见 [`NOTICE`](./NOTICE)。

## 参与贡献

欢迎提交 Issue 与 Pull Request，贡献前请先阅读 [`CONTRIBUTING.md`](./CONTRIBUTING.md) 与 [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)。
