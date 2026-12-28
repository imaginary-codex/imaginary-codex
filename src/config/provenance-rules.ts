import type { PageType } from '../core/parser/types.js';

/**
 * Declarative per-site classification & conservative provenance rule tables
 * for Genshin Impact (BWIKI & Fandom).
 *
 * Principle: Default is always conservative (`wiki_editorial` or `unclassified`).
 * A section may ONLY receive `ingame_text_transcribed` when it matches a
 * deterministic positive rule AND passes all negative/mixed-content guards.
 */

export const EDITORIAL_ANNOTATION_PATTERNS: RegExp[] = [
  /[（(【]\s*编者[按注]/,
  /编者[按注]\s*[：:]/,
  /编辑者[按注]\s*[：:]/,
  /(?:此处|这里|以上|下文)?(?:指代|推测|疑为|可能指|玩家推测|社区推测)/,
  /\[\s*editor'?s?\s+note\s*[:\]]/i,
  /\(\s*editor'?s?\s+note\s*:/i,
];

export const FANDOM_NOTES_TRIVIA_HEADINGS =
  /^(?:notes?|trivia|etymology|gallery|other languages|references|navigation|change history|video guides?|external links?|soundtracks?|see also)$/i;

export const FANDOM_EDITORIAL_HEADINGS =
  /^(?:history|profile|overview|character mentions?|lore overview|appearance|personality|abilities|background|summary|synopsis|plot|storyline|relationships|legacy|mentions?|gameplay notes?|locations?|how to obtain|obtain|availability|quests and events|character stories?|voice-overs?)$/i;

export const FANDOM_BOOK_NON_LORE_HEADINGS =
  /^(?:location|locations|how to obtain|obtain|availability|overview|summary|notes?|trivia|etymology|gallery|other languages|references|navigation|change history|see also)$/i;

export const FANDOM_ITEM_CANONICAL_LORE_HEADINGS =
  /^(?:lore|description|story|text(?:\s+in\b.*)?|content|flavor text|item description|piece descriptions?|flower of life|plume of death|sands of eon|goblet of eonothem|circlet of logos)$/i;

export const BWIKI_NOTES_TRIVIA_HEADINGS =
  /^(?:注释|注记|考据|人物考据|角色考据|背景考据|杂谈|花絮|彩蛋|琐事|琐闻|备注|参考|参考资料|参考文献|多语言|其他语言|实装记录|更新记录|版本记录|更新日志|历史变更|版本沿革|文本修改|修改记录|历史版本|\d+\.\d+(?:\.\d+)?版本(?:改动|更新|调整)|相关词条|导航|图集|画廊)$/;

export const BWIKI_QUEST_DIALOGUE_HEADINGS =
  /^(?:任务剧情|剧情对话|任务对话|对话剧情|剧情文本|过场动画|剧情内容|任务流程与对话)$/;

export const BWIKI_ITEM_CANONICAL_LORE_HEADINGS =
  /^(?:故事|武器故事|圣遗物故事|介绍|描述|道具描述|物品描述|背景故事|生之花|死之羽|时之沙|空之杯|理之冠|文本|正文|内容)$/;

export const BWIKI_BOOK_NON_LORE_HEADINGS =
  /^(?:获取|获取方式|获取途径|位置|简介|概述|目录|背景|相关|评价|画廊|图集|注释|注记|考据|杂谈|参考|参考资料|多语言|其他语言|更新记录|版本记录|实装记录|更新日志|历史变更|版本沿革|文本修改|修改记录|历史版本|\d+\.\d+(?:\.\d+)?版本(?:改动|更新|调整)|导航)$/;

export const BWIKI_EDITORIAL_HEADINGS =
  /^(?:简介|概述|背景|历史|经历|角色关系|相关剧情|词条简介|生平|设定|考据分析|剧情汇总|人物简介|角色简介|词条概述|概要|相关人物|关联剧情|未实装.*)$/;

export const FANDOM_CATEGORY_TO_PAGE_TYPE: Array<{
  pattern: RegExp;
  pageType: PageType;
}> = [
  {
    pattern: /^(?:quests|archon quests|story quests|world quests|hangout events|event quests)$/i,
    pageType: 'quest',
  },
  {
    pattern: /^(?:books|book collections|readables|readable)$/i,
    pageType: 'book',
  },
  {
    pattern: /^(?:weapons|swords|claymores|polearms|bows|catalysts)$/i,
    pageType: 'weapon',
  },
  {
    pattern: /^(?:artifacts|artifact sets)$/i,
    pageType: 'artifact',
  },
  {
    pattern: /^(?:quest items|items|gadgets|furnishings|key items)$/i,
    pageType: 'item',
  },
  {
    pattern:
      /^(?:characters|playable characters|npcs|historical characters|locations|organizations|factions|lore|gods|archons|disambiguation)$/i,
    pageType: 'character_or_lore_overview',
  },
];

export const BWIKI_CATEGORY_TO_PAGE_TYPE: Array<{
  pattern: RegExp;
  pageType: PageType;
}> = [
  {
    pattern: /^(?:任务|魔神任务|传说任务|世界任务|邀约事件|活动任务|剧情任务)$/,
    pageType: 'quest',
  },
  {
    pattern: /^(?:书籍|阅读物|书卷|藏书|图书)$/,
    pageType: 'book',
  },
  {
    pattern: /^(?:武器|武器图鉴|单手剑|双手剑|长柄武器|弓|法器)$/,
    pageType: 'weapon',
  },
  {
    pattern: /^(?:圣遗物|圣遗物套装)$/,
    pageType: 'artifact',
  },
  {
    pattern: /^(?:任务道具|道具|小道具|贵重道具|摆设)$/,
    pageType: 'item',
  },
  {
    pattern: /^(?:北陆图书馆|角色|NPC|组织|地点|人物|势力|神明|未实装|消歧义|世界观)$/,
    pageType: 'character_or_lore_overview',
  },
];

/**
 * Minimum proportion of `.dialogue` text within a Fandom dialogue section
 * required to treat the section as pure transcribed in-game dialogue.
 */
export const FANDOM_MIN_DIALOGUE_TEXT_RATIO = 0.7;
