import type { ConfiguredSources } from '../../config/runtime-config.js';
import {
  createEnvelope,
  SOURCE_METADATA,
  type AliasMatchInfo,
  type BilingualAnchor,
  type CrossLangTitles,
  type EntryType,
  type FallbackAppliedInfo,
  type Provenance,
  type SearchLoreData,
  type SearchLoreInput,
  type SearchLoreOutput,
  type SearchResultItem,
  type SectionOutlineItem,
  type SkippedSource,
  type SourceSite,
  type TopEntryPreview,
  type WarningItem,
  type ZeroMatchDiagnostics,
} from '../contracts/v1.js';
import {
  isAllowedBwikiPageUrl,
  validateBwikiPageUrl,
} from '../http/bwiki-whitelist.js';
import type { SessionCircuitBreaker } from '../http/circuit-breaker.js';
import { type Clock, systemClock } from '../http/clock.js';
import {
  inferEntryType,
  inferEntryTypeFromCategories,
  parseWikiPage,
} from '../parser/page-parser.js';
import {
  normalizeMiddleDot,
  truncateSummary,
} from '../parser/text-utils.js';
import type { ParsedPage } from '../parser/types.js';
import { buildFandomPageUrl } from '../../providers/fandom-provider.js';
import {
  ProviderError,
  type LoreProvider,
  type ProviderSearchCandidate,
} from '../../providers/types.js';
import {
  AliasRegistry,
  normalizeLookupKey,
  normalizeSearchQuery,
} from './aliases.js';

const CJK_CHAR_PATTERN = /[\u3400-\u9FFF]/;
const PURE_CJK_PATTERN = /^[\u3400-\u9FFF·・]+$/;

const MULTIWORD_STOPWORDS = new Set<string>([
  '原神',
  '剧情',
  '故事',
  '背景',
  '考据',
  '历史',
  '任务',
  '书籍',
  '词条',
  '是什么',
  '有关',
  '关联',
  '有关联',
  '相关',
  '身份',
  '身世',
  '关系',
  '隐喻',
  '结局',
  '真相',
  '台词',
  '语音',
  '原文',
  '对比',
  '区别',
  '什么',
  '哪些',
  'genshin',
  'impact',
  'lore',
  'story',
  'quest',
  'book',
  'history',
]);

/**
 * Analytical / conceptual suffixes that MUST NOT be blindly chopped by `prefix_trim`
 * (prevents mutilating a 2-char concept suffix into a broken 1-char fragment).
 */
const CONCEPT_SUFFIX_LIST = [
  '身份',
  '身世',
  '关系',
  '剧情',
  '故事',
  '历史',
  '背景',
  '隐喻',
  '结局',
  '真相',
  '来源',
  '出处',
  '原型',
  '意义',
  '含义',
  '命运',
  '能力',
  '实力',
  '台词',
  '语音',
  '对话',
  '任务',
  '书籍',
  '武器',
  '圣遗物',
  '道具',
  '秘境',
  '成就',
  '版本',
  '时间线',
  '对比',
  '区别',
  '介绍',
  '攻略',
  '配队',
  '突破',
  '天赋',
  '命座',
  '考据',
  '分析',
  '猜测',
  '假说',
  '伏笔',
  '是谁',
  '在哪',
  '怎么',
  '什么',
  '原文',
  '词条',
  '有关',
  '相关',
  '关联',
];

const CONCEPT_SUFFIX_REGEX = new RegExp(
  `(${CONCEPT_SUFFIX_LIST.join('|')}|吗|呢|的)$`,
);

/**
 * Analytical suffixes safely strippable from short unspaced CJK queries
 * like `派蒙身份` -> `派蒙`, `派蒙是谁` -> `派蒙`, `日月前事原文` -> `日月前事`.
 */
const STRIPPABLE_CONCEPT_SUFFIX_REGEX =
  /^([\u3400-\u9FFF·・]{2,8}?)(的?(?:身份|身世|关系|剧情|历史|故事|背景|隐喻|结局|真相|台词|语音|对话|考据|原型|出处|来源|命运|实力|能力|原文|词条|介绍|时间线|分析|猜测|假说|伏笔|意义|含义|是谁|在哪|有关|相关|关联))$/;

const NATURAL_LANGUAGE_QUESTION_PATTERN =
  /[？?]|(?:是什么|为什么|有没有|怎么|哪些|什么样|实装剧情|什么时候)/;

const NATURAL_LANGUAGE_CLAUSE_EXTRACTION_PATTERN =
  /[？?]|(?:是什么|为什么|有没有|怎么|哪些|什么样|什么时候)|(?:跟|和|与).*(?:有关|关联)|的(?:历史|故事|剧情|背景|身份|隐喻|言行|真相|关系|来源|出处)/;

const LOW_PRIORITY_NON_LORE_TITLE_PATTERN =
  /(?:之顶|秘境|天地万象|成就|一览|图鉴|七圣召唤|尘歌壶|\bdomain\b|\bachievement\b|\blist of\b)/i;

export interface LoreSearchEngineOptions {
  bwikiProvider: LoreProvider;
  fandomProvider: LoreProvider;
  circuitBreaker: SessionCircuitBreaker;
  aliasRegistry?: AliasRegistry;
  configuredSources?: ConfiguredSources;
  searchTtlSeconds?: number;
  clock?: Clock;
  /**
   * Optional hook for disk TTL cache integration.
   * When provided, parsed pages fetched during Tier 2/3/5 are served via or stored into cache.
   */
  resolveParsedPage?: (
    source: SourceSite,
    title: string,
  ) => Promise<ParsedPage | null>;
}

export interface CoreEntityExtractionResult {
  coreEntity: string | null;
  droppedTerms: string[];
}

function hasCjk(text: string): boolean {
  return CJK_CHAR_PATTERN.test(text);
}

function normalizeZhLoose(text: string): string {
  return normalizeMiddleDot(text).replace(/[·\s]/g, '').toLowerCase();
}

/**
 * Extracts a core entity token and records explicitly dropped terms from:
 * 1. Whitespace-separated multi-word queries (`芬德尼尔 公主`, `原神 雾钟回廊 剧情`)
 * 2. Short unspaced `<entity><concept>` queries (`派蒙身份` -> `派蒙`, dropped `['身份']`)
 * 3. Long natural-language Chinese questions (`芬德尼尔古国的历史是什么样的？` -> `芬德尼尔古国`)
 */
export function analyzeQueryForCoreEntity(
  query: string,
): CoreEntityExtractionResult {
  const trimmed = normalizeSearchQuery(query);
  if (!trimmed) {
    return { coreEntity: null, droppedTerms: [] };
  }

  // Case 1: Multi-token query separated by spaces or list punctuation
  if (/[\s　,，、/|]+/.test(trimmed)) {
    const rawTokens = trimmed
      .split(/[\s　,，、/|]+/)
      .map((t) => t.trim())
      .filter(Boolean);

    const contentTokens = rawTokens.filter(
      (t) => t.length >= 2 && !MULTIWORD_STOPWORDS.has(t.toLowerCase()),
    );
    if (contentTokens.length === 0) {
      return { coreEntity: null, droppedTerms: [] };
    }

    const cjkTokens = contentTokens.filter((t) => hasCjk(t));
    const pool = cjkTokens.length > 0 ? cjkTokens : contentTokens;
    const sorted = [...pool].sort((a, b) => b.length - a.length);
    const best = sorted[0];
    if (!best || normalizeLookupKey(best) === normalizeLookupKey(trimmed)) {
      return { coreEntity: null, droppedTerms: [] };
    }
    const droppedTerms = rawTokens.filter(
      (t) => normalizeLookupKey(t) !== normalizeLookupKey(best),
    );
    return { coreEntity: best, droppedTerms };
  }

  // Case 2: Short unspaced `<entity><concept>` compound (e.g., `派蒙身份` -> `派蒙`)
  const compoundMatch = trimmed.match(STRIPPABLE_CONCEPT_SUFFIX_REGEX);
  if (compoundMatch && compoundMatch[1] && compoundMatch[2]) {
    return {
      coreEntity: compoundMatch[1],
      droppedTerms: [compoundMatch[2]],
    };
  }

  // Case 3: Natural-language Chinese question / clause (U7)
  if (hasCjk(trimmed) && NATURAL_LANGUAGE_CLAUSE_EXTRACTION_PATTERN.test(trimmed)) {
    let candidate = trimmed
      .replace(/[？?。！!]+$/g, '')
      .replace(/^(?:请问|想知道|查一下|介绍一下|说说|关于|原神中|原神里|原神)/, '')
      .trim();

    const tailMatch = candidate.match(
      /(?:(?:跟|和|与)哪些.*|哪些.*|(?:是|有)什么.*|为什么.*|怎么.*|的(?:历史|故事|剧情|背景|身份|隐喻|言行|真相|关系|来源|出处).*)$/,
    );
    const dropped: string[] = [];
    if (tailMatch && tailMatch[0]) {
      candidate = candidate.slice(0, candidate.length - tailMatch[0].length).trim();
      dropped.push(tailMatch[0]);
    }
    candidate = candidate.replace(/(?:跟|和|与|的)+$/, '').trim();

    if (
      candidate.length >= 2 &&
      candidate.length <= 14 &&
      normalizeLookupKey(candidate) !== normalizeLookupKey(trimmed)
    ) {
      if (dropped.length === 0) {
        dropped.push(trimmed.replace(candidate, '').trim());
      }
      return {
        coreEntity: candidate,
        droppedTerms: dropped.filter(Boolean),
      };
    }
  }

  return { coreEntity: null, droppedTerms: [] };
}

/**
 * Extracts the core entity token from a multi-word or compound Chinese query.
 */
export function extractCoreEntityToken(query: string): string | null {
  return analyzeQueryForCoreEntity(query).coreEntity;
}

/**
 * Generates up to 2 high-precision algorithmic Chinese particle/suffix variants
 * (e.g. `公主的匣子` -> `公主之匣`, `公主的箱子` -> `公主之箱` / `公主之匣`, `守望者的剑` -> `守望者之剑`)
 * without relying on hardcoded per-item alias tables.
 */
export function generateChineseMorphVariants(query: string): string[] {
  const trimmed = normalizeSearchQuery(query);
  if (!hasCjk(trimmed) || trimmed.includes(' ') || trimmed.length < 3 || trimmed.length > 14) {
    return [];
  }

  const variants: string[] = [];
  const addVariant = (v: string) => {
    const norm = normalizeSearchQuery(v);
    if (
      norm &&
      norm !== trimmed &&
      !variants.includes(norm) &&
      variants.length < 2
    ) {
      variants.push(norm);
    }
  };

  // Pattern 1: `<stem>的<noun>子?` -> `<stem>之<noun>` (e.g., 公主的匣子 -> 公主之匣)
  const deSingleNoun = trimmed.match(
    /^([\u3400-\u9FFF]{2,6})的([匣箱盒剑枪弓书卷戒冠羽杯沙花碑镜灯钟印符珠心眼泪歌诗信记])子?$/,
  );
  if (deSingleNoun && deSingleNoun[1] && deSingleNoun[2]) {
    const [, stem, noun] = deSingleNoun;
    if (noun === '箱') {
      addVariant(`${stem}之匣`);
      addVariant(`${stem}之箱`);
    } else {
      addVariant(`${stem}之${noun}`);
    }
  }

  // Pattern 2: `<stem>的<2-char carrier noun>` -> `<stem>之<noun>`
  const deTwoCharNoun = trimmed.match(
    /^([\u3400-\u9FFF]{2,6})的(笔记|日记|书页|残页|手记|记事|故事|传说|石碑|遗书)$/,
  );
  if (deTwoCharNoun && deTwoCharNoun[1] && deTwoCharNoun[2]) {
    addVariant(`${deTwoCharNoun[1]}之${deTwoCharNoun[2]}`);
  }

  // Pattern 3: `<stem>之<noun>子` -> `<stem>之<noun>` (e.g., 公主之匣子 -> 公主之匣)
  const zhiTrailingZi = trimmed.match(
    /^([\u3400-\u9FFF]{2,6}之[匣箱盒剑枪弓书卷])子$/,
  );
  if (zhiTrailingZi && zhiTrailingZi[1]) {
    addVariant(zhiTrailingZi[1]);
  }

  // Pattern 4: `<stem><container>子` (without `的`/`之`) -> `<stem><container>` (e.g., 银白匣子 -> 银白匣)
  if (!trimmed.includes('的') && !trimmed.includes('之')) {
    const plainTrailingZi = trimmed.match(/^([\u3400-\u9FFF]{2,6}[匣箱盒])子$/);
    if (plainTrailingZi && plainTrailingZi[1]) {
      addVariant(plainTrailingZi[1]);
    }
  }

  return variants;
}

const COOLDOWN_CDN_CLAUSE_PATTERN =
  /[了着过吗呢吧啊呀这那说问道]/;

/**
 * Extracts up to 2 plausible CJK page-title candidates from a multi-word query
 * for zero-API-quota CDN/cache probing when BWIKI `/ys/api.php` is in cooldown.
 * Filters out long narrative clauses (e.g. "留下了这样的话") so cooldown fallback
 * never sends hopeless non-title probes to CDN.
 */
function extractCooldownCdnCandidates(query: string): string[] {
  const tokens = query
    .split(/[\s　,，、/|]+/)
    .map((t) => t.trim())
    .filter(
      (t) =>
        t.length >= 2 &&
        t.length <= 10 &&
        hasCjk(t) &&
        !MULTIWORD_STOPWORDS.has(t.toLowerCase()) &&
        !NATURAL_LANGUAGE_QUESTION_PATTERN.test(t) &&
        !COOLDOWN_CDN_CLAUSE_PATTERN.test(t) &&
        isAllowedBwikiPageUrl(t),
    );

  const deduped: string[] = [];
  const seen = new Set<string>();
  const push = (token: string) => {
    const key = normalizeLookupKey(token);
    if (!key || key === normalizeLookupKey(query) || seen.has(key)) {
      return;
    }
    if (isAllowedBwikiPageUrl(token) && deduped.length < 2) {
      seen.add(key);
      deduped.push(token);
    }
  };

  const sorted = [...tokens].sort((a, b) => b.length - a.length);
  for (const token of sorted) {
    push(token);
  }

  // Also include algorithmic morph variants or unspaced compound core entity during cooldown
  for (const morph of generateChineseMorphVariants(query)) {
    push(morph);
  }
  const analyzed = analyzeQueryForCoreEntity(query);
  if (analyzed.coreEntity) {
    push(analyzed.coreEntity);
  }

  return deduped;
}

/**
 * Builds a conservative prefix-trimmed fallback query for Chinese typo tolerance
 * (e.g. `密合之约因` -> `密合之约`, `青铜星穹错` -> `青铜星穹`).
 * Strictly blocks concept/analytical tails (`派蒙身份`) and natural-language questions
 * so short concept words are never mutilated into meaningless stems (`派蒙身`).
 */
export function buildChinesePrefixTrim(query: string): string | null {
  const trimmed = normalizeSearchQuery(query);
  if (
    !hasCjk(trimmed) ||
    !PURE_CJK_PATTERN.test(trimmed) ||
    trimmed.includes(' ') ||
    trimmed.length < 4 ||
    trimmed.length > 10 ||
    NATURAL_LANGUAGE_QUESTION_PATTERN.test(trimmed) ||
    CONCEPT_SUFFIX_REGEX.test(trimmed)
  ) {
    return null;
  }
  const prefix = trimmed.slice(0, trimmed.length - 1);
  if (prefix.length < 3) {
    return null;
  }
  return prefix;
}

/**
 * Verifies that `prefix_trim` search candidates actually match the trimmed prefix
 * in title or snippet (guards against low-relevance accidental hits).
 */
export function filterRelevantPrefixTrimCandidates(
  candidates: ProviderSearchCandidate[],
  prefixQuery: string,
): ProviderSearchCandidate[] {
  const normPrefix = normalizeZhLoose(prefixQuery);
  if (!normPrefix) {
    return candidates;
  }
  return candidates.filter((c) => {
    const normTitle = normalizeZhLoose(c.title);
    const normSnippet = normalizeZhLoose(c.snippet);
    return normTitle.includes(normPrefix) || normSnippet.includes(normPrefix);
  });
}

const CITATION_REFERENCE_SNIPPET_PATTERNS: RegExp[] = [
  /\b(?:mentioned|referenced|described|recorded|appears?|featured|introduced|recounted|detailed|cited|quoted)\s+in\s+(?:the\s+)?[^.;!?]{0,90}/gi,
  /\baccording\s+to\s+(?:the\s+)?[^.;!?]{0,90}/gi,
  /\bfrom\s+the\s+(?:books?|readables?|weapons?|artifacts?|quests?|items?)\b[^.;!?]{0,70}/gi,
  /(?:见于|出自|收录于|记载于|记录于|出自于)(?:(?!(?:的(?:书籍|藏书|道具|任务道具|武器|圣遗物|任务)|[。；！？\n])).){0,45}/g,
  /在[^。；！？\n]{0,28}(?:任务|书籍|武器|圣遗物|道具)中(?:提及|提到|记载|出现|登场)/g,
];

const ENCYCLOPEDIA_OVERVIEW_TITLE_PATTERN =
  /(?:时间线|世界观|设定集|势力|组织|结社|教团|战争|灾变|执政|罪人|未实装|魔女会|愚人众|龙王|骑士团|七星|降临者|^(?:天空岛|提瓦特|坎瑞亚|渊下宫|雷穆利亚)$|\b(?:timeline|lore|factions?|organizations?|ordo|order|war|cataclysm|shades|sinners|sovereigns|fatui|hexenzirkel|descenders?)\b|^(?:celestia|teyvat|khaenri'ah|enkanomiya|remuria)$)/i;

const EXPLICIT_CARRIER_TITLE_PATTERN =
  /(?:馆藏|书卷|藏书|丛书|书页|残章|手记|记事|日记|书籍|秘典|拾遗|轶事|游览指南|魔神任务|世界任务|传说任务|邀约事件|单手剑|双手剑|长柄武器|法器|之弓|圣遗物|之匣|之钥|残碑|石碑|\b(?:books?|collection|chronicles?|folio|readable|travel guide|vol(?:ume)?\.?|quests?|sword|claymore|polearm|catalyst|bows?|artifacts?|box|tablet)\b)/i;

const OVERVIEW_LOCATION_TITLE_PATTERN =
  /^(?:天空岛|提瓦特|坎瑞亚|渊下宫|雷穆利亚|celestia|teyvat|khaenri'ah|enkanomiya|remuria)$|[·・]地理$/i;

const OVERVIEW_NON_LOCATION_TOPIC_PATTERN =
  /(?:时间线|世界观|设定集|历史|势力|组织|结社|教团|战争|灾变|执政|罪人|未实装|魔女会|愚人众|龙王|骑士团|七星|降临者|\b(?:timeline|lore|history|factions?|organizations?|ordo|order|war|cataclysm|shades|sinners|sovereigns|fatui|hexenzirkel|descenders?)\b)/i;

function stripCitationReferencesFromSnippet(snippet: string): string {
  let cleaned = snippet;
  for (const pattern of CITATION_REFERENCE_SNIPPET_PATTERNS) {
    cleaned = cleaned.replace(pattern, ' ');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * Coarse `EntryType` classifier for search results (uses deterministic `inferEntryType`
 * when a parsed page is available, or improved title/snippet cues otherwise).
 */
export function inferCandidateEntryType(
  title: string,
  snippet: string,
  parsedPage?: ParsedPage | null,
): EntryType {
  if (parsedPage) {
    return inferEntryType(parsedPage);
  }

  const trimmedTitle = title.trim();
  const cleanSnippet = stripCitationReferencesFromSnippet(snippet);

  // Domain / geographic overview pages should not be hijacked by drop lists (e.g. "掉落圣遗物")
  const looksLikeDomainOrGeo =
    /[·・]地理$/.test(trimmedTitle) ||
    /(?:祝圣秘境|炼武秘境|精通秘境)/.test(snippet) ||
    (/(?:之顶|秘境)$/.test(trimmedTitle) &&
      !/(?:任务|书籍|圣遗物|武器)/.test(trimmedTitle));
  if (looksLikeDomainOrGeo) {
    return 'location';
  }

  // Encyclopedia overview / faction / historical-event pages: do not let incidental
  // carrier mentions in snippets misclassify them unless the snippet explicitly defines
  // the entry itself as a primary carrier.
  const looksLikeOverviewTitle =
    ENCYCLOPEDIA_OVERVIEW_TITLE_PATTERN.test(trimmedTitle) &&
    !EXPLICIT_CARRIER_TITLE_PATTERN.test(trimmedTitle);
  if (looksLikeOverviewTitle) {
    if (
      /^(?:a |an |the )?(?:archon |world |story |event )?quest\b|is (?:an? |the )?(?:archon |world |story |event )?quest\b|^(?:新版本)?(?:魔神|世界|传说|活动)?任务/i.test(
        cleanSnippet,
      )
    ) {
      return 'quest';
    }
    if (
      /^(?:a |an |the )?(?:book|readable)\b|is (?:an? |the )?(?:book|readable)\b|是.{0,6}(?:一本|游戏内).{0,6}书籍|(?:书籍|藏书|丛书)合集/i.test(
        cleanSnippet,
      )
    ) {
      return 'book';
    }
    if (
      /^(?:a |an |the )?(?:food |quest |key )?item\b|is (?:an? |the )?(?:food |quest |key )?item\b/i.test(
        cleanSnippet,
      )
    ) {
      return 'item';
    }
    if (
      OVERVIEW_LOCATION_TITLE_PATTERN.test(trimmedTitle) &&
      !OVERVIEW_NON_LOCATION_TOPIC_PATTERN.test(trimmedTitle)
    ) {
      return 'location';
    }
    return 'other';
  }

  const text = `${trimmedTitle} ${cleanSnippet}`;
  if (
    /(?:馆藏|书卷|藏书|丛书|书页|残章|手记|记事|日记|书籍|秘典|编年史|拾遗|轶事|游览指南|\bbooks?\b|\bcollection\b|\bchronicles?\b|\bfolio\b|\breadable\b|\btravel guide\b|\bvol(?:ume)?\.?\b)/i.test(
      text,
    )
  ) {
    return 'book';
  }
  // Check explicit playable/NPC character intros BEFORE weapon class words so characters
  // like `钟离` ("岩元素长柄武器角色") or `Zhongli` ("playable Geo character... polearm")
  // are never misclassified as `weapon`.
  const looksLikeCharacterIntro =
    /(?:playable\s+(?:[a-z]+\s+)?character|is\s+an?\s+(?:playable|historical|quest-exclusive)?\s*(?:anemo|geo|electro|dendro|hydro|pyro|cryo)?\s*(?:character|npc|god|archon)|(?:风|岩|雷|草|水|火|冰)元素.{0,10}角色|角色图鉴|自机角色|可操控角色)/i.test(
      cleanSnippet,
    );
  if (looksLikeCharacterIntro) {
    return 'character';
  }
  if (
    /(?:武器|单手剑|双手剑|长柄武器|法器|弓箭|长弓|短弓|\bweapons?\b|\bsword\b|\bclaymore\b|\bpolearm\b|\bcatalyst\b|\bbows?\b)/i.test(
      text,
    ) ||
    /之弓$/.test(trimmedTitle)
  ) {
    return 'weapon';
  }
  if (
    /(?:圣遗物|生之花|死之羽|时之沙|空之杯|理之冠|\bartifacts?\b|\bflower of life\b|\bcirclet\b)/i.test(
      text,
    )
  ) {
    return 'artifact';
  }
  if (
    /(?:魔神任务|世界任务|传说任务|邀约事件|任务剧情|\barchon quest\b|\bworld quest\b|\bstory quest\b|\bquest\b)/i.test(
      text,
    )
  ) {
    return 'quest';
  }
  if (
    /(?:任务道具|贵重道具|小道具|之匣|之钥|石碑|\bquest item\b|\bkey item\b|\bgadget\b|\bbox\b|\btablet\b)/i.test(
      text,
    )
  ) {
    return 'item';
  }
  if (
    /(?:[·・]地理|遗址|回廊|秘境|之顶|\bdomain\b|\bregion\b|\blocation\b|\bsubarea\b)/i.test(
      text,
    )
  ) {
    return 'location';
  }
  if (
    /(?:角色|执政|神明|未实装|\bcharacter\b|\barchon\b|\bplayable\b|\bnpc\b)/i.test(
      text,
    )
  ) {
    return 'character';
  }
  return 'other';
}

const PRIMARY_CARRIER_TYPES = new Set<EntryType>([
  'book',
  'weapon',
  'artifact',
  'item',
  'quest',
]);

/**
 * Re-ranks search candidates to gently promote primary in-game lore carriers
 * (books/weapons/artifacts/items/quests) and demote pure domains/achievements/indexes
 * unless the query explicitly asked for them (IMP-06).
 */
function rerankCandidatesForPrimaryLore(
  candidates: ProviderSearchCandidate[],
  effectiveQuery: string,
): ProviderSearchCandidate[] {
  if (candidates.length <= 1) {
    return candidates;
  }

  const queryWantsNonLore = LOW_PRIORITY_NON_LORE_TITLE_PATTERN.test(effectiveQuery);
  const normQuery = normalizeLookupKey(effectiveQuery);

  return candidates
    .map((candidate, idx) => {
      let score = 100 - idx * 8;
      const normTitle = normalizeLookupKey(candidate.title);
      if (normTitle === normQuery) {
        score += 120;
      } else if (normQuery && normTitle.includes(normQuery)) {
        score += 20;
      }

      const entryType = inferCandidateEntryType(candidate.title, candidate.snippet);
      if (PRIMARY_CARRIER_TYPES.has(entryType)) {
        score += 15;
      }
      if (
        !queryWantsNonLore &&
        LOW_PRIORITY_NON_LORE_TITLE_PATTERN.test(candidate.title)
      ) {
        score -= 30;
      }

      return { candidate, idx, score };
    })
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((item) => item.candidate);
}

function computePrimaryProvenance(page: ParsedPage): Provenance {
  if (page.sections.some((s) => s.provenance === 'ingame_text_transcribed')) {
    return 'ingame_text_transcribed';
  }
  if (page.sections.some((s) => s.provenance === 'wiki_editorial')) {
    return 'wiki_editorial';
  }
  if (page.sections.some((s) => s.provenance === 'wiki_notes_trivia')) {
    return 'wiki_notes_trivia';
  }
  return 'unclassified';
}

function toOutlineSections(page: ParsedPage): SectionOutlineItem[] {
  return page.sections.map((s) => ({
    section_id: s.section_id,
    anchor: s.anchor,
    heading: s.heading,
    level: s.level,
    parent_section_id: s.parent_section_id,
    estimated_tokens: s.estimated_tokens,
    preliminary_provenance: s.provenance,
    has_citations: s.has_citations,
    citation_count: s.citation_count,
    has_dialogue_branches: s.has_dialogue_branches,
  }));
}

export const MAX_TOP_PREVIEW_SECTIONS = 8;

const PREVIEW_LOW_PRIORITY_HEADING_PATTERN =
  /^(?:gallery|other languages|references|navigation|external links?|video guides?|soundtracks?|change history|see also|画廊|图集|多语言|其他语言|参考资料|参考文献|参考|导航|实装记录|更新记录|版本记录|相关词条)$/i;

function selectTopPreviewSections(
  page: ParsedPage,
  query?: string,
  sectionHint?: string | null,
): {
  sections: SectionOutlineItem[];
  totalSections: number;
  truncated: boolean;
} {
  const allOutline = toOutlineSections(page);
  const totalSections = allOutline.length;
  if (totalSections <= MAX_TOP_PREVIEW_SECTIONS) {
    return {
      sections: allOutline,
      totalSections,
      truncated: false,
    };
  }

  const queryTerms = [
    ...(query ?? '').split(/[\s　,，、/|]+/),
    ...(sectionHint ? [sectionHint] : []),
  ]
    .map((t) => normalizeMiddleDot(t).toLowerCase())
    .filter((t) => t.length >= 2 && !MULTIWORD_STOPWORDS.has(t));

  const scored = allOutline.map((sec, idx) => {
    let score = 0;
    const normHeading = normalizeMiddleDot(sec.heading).toLowerCase();
    const normAnchor = normalizeMiddleDot(sec.anchor.replace(/_/g, ' ')).toLowerCase();

    if (sec.section_id === '__lead__') {
      score += 1000;
    }
    if (queryTerms.length > 0) {
      for (const term of queryTerms) {
        if (normHeading.includes(term) || normAnchor.includes(term)) {
          score += 500;
        }
      }
    }
    if (sec.preliminary_provenance === 'ingame_text_transcribed') {
      score += 120;
    }
    if (sec.level === 2) {
      score += 60;
    }
    if (PREVIEW_LOW_PRIORITY_HEADING_PATTERN.test(sec.heading.trim())) {
      score -= 100;
    }
    score -= idx * 0.5;
    return { sec, idx, score };
  });

  const chosen = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_TOP_PREVIEW_SECTIONS)
    .sort((a, b) => a.idx - b.idx)
    .map((item) => item.sec);

  return {
    sections: chosen,
    totalSections,
    truncated: chosen.length < totalSections,
  };
}

function toTopEntryPreview(
  page: ParsedPage,
  query?: string,
  sectionHint?: string | null,
): TopEntryPreview {
  const preview = selectTopPreviewSections(page, query, sectionHint);
  return {
    entry_id: page.entry_id,
    source_site: page.source_site,
    title: page.canonical_title,
    url: page.url,
    summary: truncateSummary(page.lead_summary, 1200),
    total_estimated_tokens: page.total_estimated_tokens,
    sections: preview.sections,
    cross_lang_titles: page.cross_lang_titles,
    disambiguation_targets: page.disambiguation_targets,
    game_version: page.game_version,
    revision_id: page.revision_id,
    revision_timestamp: page.revision_timestamp,
    total_sections: preview.totalSections,
    sections_truncated: preview.truncated,
  };
}

function extractPageSnippetText(page: ParsedPage): string {
  if (page.lead_summary && page.lead_summary.trim().length > 0) {
    return truncateSummary(page.lead_summary, 500);
  }
  const firstNonEmpty = page.sections.find((s) => s.content.trim().length > 0);
  return firstNonEmpty ? truncateSummary(firstNonEmpty.content, 500) : '';
}

function pageToSearchResult(params: {
  page: ParsedPage;
  confidence: 'high' | 'medium' | 'low';
  alignmentStatus: 'aligned' | 'single_source' | 'unaligned_candidate';
  crossLangTitles: CrossLangTitles | null;
}): SearchResultItem {
  const { page, confidence, alignmentStatus, crossLangTitles } = params;
  return {
    entry_id: page.entry_id,
    title: page.canonical_title,
    source_site: page.source_site,
    language: page.language,
    url: page.url,
    license: page.license,
    attribution: page.attribution,
    snippet: extractPageSnippetText(page),
    confidence,
    alignment_status: alignmentStatus,
    cross_lang_titles: crossLangTitles,
    is_disambiguation: page.is_disambiguation,
    disambiguation_targets: page.disambiguation_targets,
    preliminary_provenance: computePrimaryProvenance(page),
    game_version: page.game_version,
    revision_id: page.revision_id,
    revision_timestamp: page.revision_timestamp,
  };
}

function candidateToSearchResult(params: {
  candidate: ProviderSearchCandidate;
  confidence: 'high' | 'medium' | 'low';
  alignmentStatus: 'aligned' | 'single_source' | 'unaligned_candidate';
  crossLangTitles: CrossLangTitles | null;
}): SearchResultItem {
  const { candidate, confidence, alignmentStatus, crossLangTitles } = params;
  const meta = SOURCE_METADATA[candidate.source_site];
  return {
    entry_id: `${candidate.source_site}:${candidate.title}`,
    title: candidate.title,
    source_site: candidate.source_site,
    language: candidate.language,
    url: candidate.url,
    license: meta.license,
    attribution: meta.attribution,
    snippet: truncateSummary(candidate.snippet, 500),
    confidence,
    alignment_status: alignmentStatus,
    cross_lang_titles: crossLangTitles,
    is_disambiguation: false,
    disambiguation_targets: [],
    preliminary_provenance: 'unclassified',
    game_version: null,
    revision_id: candidate.revision_id,
    revision_timestamp: candidate.revision_timestamp,
  };
}

function scoreCandidateConfidence(
  title: string,
  effectiveQueries: string[],
  rankIndex: number,
): 'high' | 'medium' | 'low' {
  const normTitle = normalizeLookupKey(title);
  for (const q of effectiveQueries) {
    const normQ = normalizeLookupKey(q);
    if (!normQ) {
      continue;
    }
    if (normTitle === normQ) {
      return 'high';
    }
  }
  if (rankIndex === 0) {
    for (const q of effectiveQueries) {
      const normQ = normalizeLookupKey(q);
      if (normQ && (normTitle.includes(normQ) || normQ.includes(normTitle))) {
        return 'high';
      }
    }
    return 'medium';
  }
  return rankIndex <= 2 ? 'medium' : 'low';
}

function safeBuildBwikiUrl(title: string | null | undefined): string | null {
  if (!title) {
    return null;
  }
  try {
    return validateBwikiPageUrl(title).canonicalUrl;
  } catch {
    return null;
  }
}

/**
 * Orchestrates the 5-tier priority search & cross-language entity alignment pipeline:
 * 1. Query normalization + lightweight `aliases.yaml` lookup (`section_hint`).
 * 2. BWIKI direct `/ys/<Title>` CDN HTML probe + algorithmic Chinese particle/suffix normalization (zero `/ys/api.php` quota).
 * 3. Fandom search + `#Other_Languages` bilingual anchoring (locks `bilingual_anchor` even when BWIKI already hit; bridges EN->ZH via CDN or authoritative Tier 4 ZH query).
 * 4. BWIKI `/ys/api.php` token-bucket fallback with core entity extraction (`U7`) & safe Chinese prefix trim (`IMP-02`).
 * 5. Cross-language merging, primary-source re-ranking, `entry_types` filter, transparent rewrite echo, zero-match diagnostics, and throttled `top_entry_preview`.
 */
export class LoreSearchEngine {
  private readonly bwikiProvider: LoreProvider;
  private readonly fandomProvider: LoreProvider;
  private readonly circuitBreaker: SessionCircuitBreaker;
  private readonly aliasRegistry: AliasRegistry;
  private readonly configuredSources: ConfiguredSources;
  private readonly searchTtlSeconds: number;
  private readonly clock: Clock;
  private readonly resolveParsedPage?: (
    source: SourceSite,
    title: string,
  ) => Promise<ParsedPage | null>;

  constructor(options: LoreSearchEngineOptions) {
    this.bwikiProvider = options.bwikiProvider;
    this.fandomProvider = options.fandomProvider;
    this.circuitBreaker = options.circuitBreaker;
    this.aliasRegistry = options.aliasRegistry ?? AliasRegistry.loadDefault();
    this.configuredSources = options.configuredSources ?? 'both';
    this.searchTtlSeconds = options.searchTtlSeconds ?? 28_800;
    this.clock = options.clock ?? systemClock;
    this.resolveParsedPage = options.resolveParsedPage;
  }

  private async fetchAndParse(
    source: SourceSite,
    title: string,
  ): Promise<ParsedPage | null> {
    if (this.resolveParsedPage) {
      return this.resolveParsedPage(source, title);
    }
    const provider =
      source === 'bwiki' ? this.bwikiProvider : this.fandomProvider;
    const raw = await provider.fetchPage(title);
    return parseWikiPage(raw);
  }

  public async search(input: SearchLoreInput): Promise<SearchLoreOutput> {
    const rawQuery = (input.query ?? '').trim();
    const normalizedQuery = normalizeSearchQuery(rawQuery);
    const requestedLang = input.lang ?? 'both';
    const limit = Math.min(15, Math.max(1, Math.floor(input.limit ?? 5)));
    const includeTopOutline = input.include_top_outline ?? true;
    const requestedEntryTypes =
      Array.isArray(input.entry_types) && input.entry_types.length > 0
        ? new Set<EntryType>(input.entry_types)
        : null;

    if (!normalizedQuery || normalizedQuery.length > 200) {
      return createEnvelope<SearchLoreData, 'search_lore'>({
        tool: 'search_lore',
        data: null,
        error: {
          code: 'INVALID_INPUT',
          source: null,
          message: 'Query must be a non-empty string of at most 200 characters.',
          retryable: false,
        },
      });
    }

    const sourcesQueried: SourceSite[] = [];
    const sourcesSkipped: SkippedSource[] = [];
    const warnings: WarningItem[] = [];
    let degraded = false;

    const addQueried = (source: SourceSite) => {
      if (!sourcesQueried.includes(source)) {
        sourcesQueried.push(source);
      }
    };

    const addSkipped = (skipped: SkippedSource) => {
      if (!sourcesSkipped.some((s) => s.source === skipped.source)) {
        sourcesSkipped.push(skipped);
      }
    };

    const addWarning = (warning: WarningItem) => {
      if (
        !warnings.some(
          (w) => w.code === warning.code && w.source === warning.source,
        )
      ) {
        warnings.push(warning);
      }
    };

    // Determine effective enabled sources (intersection of IMAGINARY_CODEX_SOURCES & input.lang)
    const configAllowsBwiki =
      this.configuredSources === 'both' || this.configuredSources === 'zh';
    const configAllowsFandom =
      this.configuredSources === 'both' || this.configuredSources === 'en';
    const langWantsBwiki = requestedLang === 'both' || requestedLang === 'zh';
    const langWantsFandom = requestedLang === 'both' || requestedLang === 'en';

    const bwikiEnabled = configAllowsBwiki && langWantsBwiki;
    const fandomEnabled = configAllowsFandom && langWantsFandom;

    if (!configAllowsBwiki) {
      addSkipped({ source: 'bwiki', reason: 'configured_disabled' });
    } else if (!langWantsBwiki) {
      addSkipped({ source: 'bwiki', reason: 'language_filter' });
    }

    if (!configAllowsFandom) {
      addSkipped({ source: 'fandom', reason: 'configured_disabled' });
    } else if (!langWantsFandom) {
      addSkipped({ source: 'fandom', reason: 'language_filter' });
    }

    if (!bwikiEnabled && !fandomEnabled) {
      return createEnvelope<SearchLoreData, 'search_lore'>({
        tool: 'search_lore',
        degraded: false,
        sources_queried: sourcesQueried,
        sources_skipped: sourcesSkipped,
        warnings,
        error: {
          code: 'INVALID_INPUT',
          source: null,
          message: `Requested lang="${requestedLang}" has no enabled source under IMAGINARY_CODEX_SOURCES="${this.configuredSources}".`,
          retryable: false,
        },
        data: null,
      });
    }

    // --- Tier 1: Query Normalization & Lightweight Alias Lookup ---
    const aliasMatched: AliasMatchInfo | null =
      this.aliasRegistry.lookup(normalizedQuery);
    let fallbackApplied: FallbackAppliedInfo = {
      type: 'none',
      effective_query: null,
    };
    const droppedTerms: string[] = [];
    const addDroppedTerms = (terms: string[]) => {
      for (const t of terms) {
        const clean = t.trim();
        if (clean && !droppedTerms.includes(clean)) {
          droppedTerms.push(clean);
        }
      }
    };

    let bilingualAnchor: BilingualAnchor | null = aliasMatched
      ? {
          zh: aliasMatched.canonical_zh ?? null,
          en: aliasMatched.canonical_en ?? null,
          source: 'alias_registry',
          bwiki_url: safeBuildBwikiUrl(aliasMatched.canonical_zh),
          fandom_url: aliasMatched.canonical_en
            ? buildFandomPageUrl(aliasMatched.canonical_en)
            : null,
          section_hint: aliasMatched.section_hint ?? null,
        }
      : null;

    const parsedPagesByKey = new Map<string, ParsedPage>();
    const attemptedFandomParses = new Set<string>();
    const notFoundBwikiUrls = new Set<string>();
    let bwikiDirectPage: ParsedPage | null = null;
    let bwikiCandidates: ProviderSearchCandidate[] = [];
    let fandomCandidates: ProviderSearchCandidate[] = [];
    let fandomTopParsed: ParsedPage | null = null;

    let bwikiPageFailed = false;
    let bwikiPageSkippedForApiRecovery = false;
    let bwikiPageHitRateLimit = false;
    let bwikiApiFailed = false;
    let bwikiApiSucceeded = false;
    let bwikiApiExecuted = false;
    let fandomSearchExecuted = false;
    let fandomFailed = false;

    const handleBwikiPageError = (err: unknown): void => {
      if (err instanceof ProviderError) {
        if (err.code === 'NOT_FOUND' || err.code === 'PATH_BLOCKED_BY_WHITELIST') {
          return;
        }
        bwikiPageFailed = true;
        if (err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED') {
          bwikiPageHitRateLimit = true;
        }
        degraded = true;
        const bwikiMsg = err.message.toLowerCase().includes('do not back-translate')
          ? err.message
          : `${err.message} If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.`;
        addWarning({
          code:
            err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED'
              ? 'CIRCUIT_BREAKER_OPEN'
              : 'SOURCE_DEGRADED',
          source: 'bwiki',
          message: bwikiMsg,
          ...(err.retryAfterSeconds !== undefined
            ? { retry_after_seconds: err.retryAfterSeconds }
            : {}),
        });
      }
    };

    const tryDirectBwikiCdnProbe = async (
      candidateTitle: string,
      options?: { deferOpenWarningIfApiReady?: boolean },
    ): Promise<ParsedPage | null> => {
      if (!isAllowedBwikiPageUrl(candidateTitle)) {
        return null;
      }
      const canonicalUrl = safeBuildBwikiUrl(candidateTitle);
      if (!canonicalUrl || notFoundBwikiUrls.has(canonicalUrl)) {
        return null;
      }
      const pageSnap = this.circuitBreaker.getSnapshot('bwiki_page');
      if (pageSnap.state === 'OPEN') {
        const apiReady = this.circuitBreaker.getSnapshot('bwiki_api').state !== 'OPEN';
        if (options?.deferOpenWarningIfApiReady && apiReady) {
          // During the independent API recovery window (t=16s..30s after a CDN cooldown),
          // skip Tier 2 CDN silently so Tier 4 API can serve cleanly without emitting a
          // false CIRCUIT_BREAKER_OPEN / degraded flag.
          bwikiPageSkippedForApiRecovery = true;
          return null;
        }
        bwikiPageFailed = true;
        degraded = true;
        addWarning({
          code: 'CIRCUIT_BREAKER_OPEN',
          source: 'bwiki',
          message:
            'BWIKI CDN page reads are in cooldown. Do NOT retry source="bwiki" or lang="zh" in this turn—switch immediately to Fandom or already retrieved sources. If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.',
          retry_after_seconds: pageSnap.retryAfterSeconds,
        });
        return null;
      }
      addQueried('bwiki');
      try {
        const parsed = await this.fetchAndParse('bwiki', candidateTitle);
        if (parsed) {
          parsedPagesByKey.set(parsed.entry_id, parsed);
          return parsed;
        }
      } catch (err) {
        if (err instanceof ProviderError && err.code === 'NOT_FOUND') {
          notFoundBwikiUrls.add(canonicalUrl);
        }
        handleBwikiPageError(err);
      }
      return null;
    };

    // --- Tier 2: BWIKI Direct `/ys/<Title>` CDN HTML Probe + Algorithmic Morph Variants (ZERO API quota) ---
    if (bwikiEnabled) {
      const directCandidateZh =
        aliasMatched?.canonical_zh ??
        (hasCjk(normalizedQuery) &&
        !normalizedQuery.includes(' ') &&
        normalizedQuery.length <= 18 &&
        !NATURAL_LANGUAGE_QUESTION_PATTERN.test(normalizedQuery)
          ? normalizedQuery
          : null);

      if (directCandidateZh) {
        bwikiDirectPage = await tryDirectBwikiCdnProbe(directCandidateZh, {
          deferOpenWarningIfApiReady: true,
        });

        // If exact title 404'd and no alias matched, try algorithmic Chinese particle/suffix
        // variants via zero-API CDN probe (e.g. `公主的匣子` -> `公主之匣`)
        if (
          !bwikiDirectPage &&
          !bwikiPageFailed &&
          !bwikiPageSkippedForApiRecovery &&
          !aliasMatched
        ) {
          const morphVariants = generateChineseMorphVariants(directCandidateZh);
          for (const variant of morphVariants) {
            const hit = await tryDirectBwikiCdnProbe(variant, {
              deferOpenWarningIfApiReady: true,
            });
            if (hit) {
              bwikiDirectPage = hit;
              fallbackApplied = {
                type: 'prefix_trim',
                effective_query: variant,
              };
              break;
            }
            if (bwikiPageFailed || bwikiPageSkippedForApiRecovery) {
              break;
            }
          }
        }
      }
    }

    // --- Tier 3: Fandom Search & `#Other_Languages` Priority Bilingual Anchoring (ZERO BWIKI API quota) ---
    if (fandomEnabled) {
      const fandomSnap = this.circuitBreaker.getSnapshot('fandom');
      if (fandomSnap.state === 'OPEN') {
        fandomFailed = true;
        degraded = true;
        addSkipped({
          source: 'fandom',
          reason: 'circuit_open',
          retry_after_seconds: fandomSnap.retryAfterSeconds,
        });
        addWarning({
          code: 'CIRCUIT_BREAKER_OPEN',
          source: 'fandom',
          message:
            'Fandom is in session cooldown; do NOT retry source="fandom" or lang="en" in this turn—use BWIKI (zh) or already retrieved sources.',
          retry_after_seconds: fandomSnap.retryAfterSeconds,
        });
      } else {
        const fandomQuery = aliasMatched?.canonical_en ?? normalizedQuery;
        addQueried('fandom');
        fandomSearchExecuted = true;
        try {
          fandomCandidates = await this.fandomProvider.search(
            fandomQuery,
            Math.max(limit, 5),
          );
          fandomCandidates = rerankCandidatesForPrimaryLore(
            fandomCandidates,
            fandomQuery,
          );
        } catch (err) {
          fandomFailed = true;
          degraded = true;
          const retryAfter =
            err instanceof ProviderError ? err.retryAfterSeconds : undefined;
          const isCooldownErr =
            err instanceof ProviderError &&
            (err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED');
          addWarning({
            code: isCooldownErr ? 'CIRCUIT_BREAKER_OPEN' : 'SOURCE_DEGRADED',
            source: 'fandom',
            message: isCooldownErr
              ? 'Fandom entered session cooldown; do NOT retry source="fandom" or lang="en" in this turn—use BWIKI (zh) or already retrieved sources.'
              : err instanceof Error
                ? `${err.message} Falling back to available sources.`
                : 'Fandom search failed; falling back to available sources.',
            ...(retryAfter !== undefined
              ? { retry_after_seconds: retryAfter }
              : {}),
          });
        }

        // Priority bilingual anchoring: when `lang="both"` (bwikiEnabled), no confirmed alias
        // already anchored the query, and the query is a single entity (not a spaced multi-entity query),
        // extract `#Other_Languages` from a verified Fandom root match to lock official ZH<->EN anchor.
        const isMultiWordCompound = /\s/.test(normalizedQuery) && hasCjk(normalizedQuery);
        const needsFandomOtherLangAnchor =
          !fandomFailed &&
          fandomCandidates.length > 0 &&
          bwikiEnabled &&
          !aliasMatched &&
          !isMultiWordCompound;

        if (needsFandomOtherLangAnchor) {
          // Prefer root-level Fandom articles (no `/`) so subpages don't shadow the canonical anchor
          const topFandom =
            fandomCandidates.find((c) => !c.title.includes('/')) ??
            fandomCandidates[0];
          if (topFandom) {
            attemptedFandomParses.add(normalizeLookupKey(topFandom.title));
            try {
              const parsedFandom = await this.fetchAndParse(
                'fandom',
                topFandom.title,
              );
              if (parsedFandom) {
                fandomTopParsed = parsedFandom;
                parsedPagesByKey.set(parsedFandom.entry_id, parsedFandom);
                parsedPagesByKey.set(`fandom:${topFandom.title}`, parsedFandom);

                const bridgedZh = parsedFandom.cross_lang_titles?.zh ?? null;
                if (bridgedZh) {
                  const queryHasCjk = hasCjk(normalizedQuery);
                  const normBridgedZh = normalizeZhLoose(bridgedZh);
                  const normQueryZh = normalizeZhLoose(normalizedQuery);
                  const normBwikiDirect = bwikiDirectPage
                    ? normalizeZhLoose(bwikiDirectPage.canonical_title)
                    : null;

                  // Strict relevance verification: never hijack an unrelated query or BWIKI direct hit
                  let anchorMatchesQuery = false;
                  if (normBwikiDirect) {
                    anchorMatchesQuery = normBridgedZh === normBwikiDirect;
                  } else if (queryHasCjk) {
                    anchorMatchesQuery = normBridgedZh === normQueryZh;
                  } else {
                    const normQueryKey = normalizeLookupKey(normalizedQuery);
                    anchorMatchesQuery =
                      normalizeLookupKey(parsedFandom.canonical_title) ===
                        normQueryKey ||
                      normalizeLookupKey(topFandom.title) === normQueryKey ||
                      normalizeLookupKey(parsedFandom.canonical_title).includes(
                        normQueryKey,
                      );
                  }

                  if (anchorMatchesQuery) {
                    const aliasForBridged = this.aliasRegistry.lookup(bridgedZh);
                    bilingualAnchor = {
                      zh: bridgedZh,
                      en: parsedFandom.canonical_title,
                      source: 'fandom_other_languages',
                      bwiki_url: safeBuildBwikiUrl(
                        aliasForBridged?.canonical_zh ?? bridgedZh,
                      ),
                      fandom_url: parsedFandom.url,
                      section_hint: aliasForBridged?.section_hint ?? null,
                    };

                    // If BWIKI hasn't hit yet, probe CDN directly with anchored official ZH title
                    if (
                      !bwikiDirectPage &&
                      !bwikiPageFailed &&
                      !bwikiPageSkippedForApiRecovery
                    ) {
                      const directBridged = await tryDirectBwikiCdnProbe(
                        bridgedZh,
                        { deferOpenWarningIfApiReady: true },
                      );
                      if (directBridged) {
                        bwikiDirectPage = directBridged;
                        fallbackApplied = {
                          type: 'cross_lang_bridge',
                          effective_query: bridgedZh,
                        };
                      } else if (
                        !bwikiPageFailed &&
                        !bwikiPageSkippedForApiRecovery &&
                        aliasForBridged?.canonical_zh &&
                        normalizeLookupKey(aliasForBridged.canonical_zh) !==
                          normalizeLookupKey(bridgedZh)
                      ) {
                        // Official ZH has no standalone BWIKI page, but alias points to its parent page + section_hint
                        const parentHit = await tryDirectBwikiCdnProbe(
                          aliasForBridged.canonical_zh,
                          { deferOpenWarningIfApiReady: true },
                        );
                        if (parentHit) {
                          bwikiDirectPage = parentHit;
                          fallbackApplied = {
                            type: 'cross_lang_bridge',
                            effective_query: aliasForBridged.canonical_zh,
                          };
                        }
                      }
                    }
                  }
                }
              }
            } catch (err) {
              // Propagate upstream outages/timeouts as degraded so broken partial results are never cached for 8h
              if (
                err instanceof ProviderError &&
                (err.code === 'SOURCE_TIMEOUT' ||
                  err.code === 'RATE_LIMITED_COOLDOWN' ||
                  err.code === 'WAF_BLOCKED')
              ) {
                fandomFailed = true;
                degraded = true;
                addWarning({
                  code:
                    err.code === 'RATE_LIMITED_COOLDOWN' ||
                    err.code === 'WAF_BLOCKED'
                      ? 'CIRCUIT_BREAKER_OPEN'
                      : 'SOURCE_DEGRADED',
                  source: 'fandom',
                  message: err.message,
                  ...(err.retryAfterSeconds !== undefined
                    ? { retry_after_seconds: err.retryAfterSeconds }
                    : {}),
                });
              }
            }
          }
        }
      }
    }

    // Helper: zero-API-quota BWIKI CDN/cache direct-read fallback during `bwiki_api` cooldown
    // (invoked both when `bwiki_api` was already OPEN and on first-hit rate-limit/access-denied).
    const tryCooldownCdnFallback = async (queryForCdn: string): Promise<void> => {
      if (
        bwikiDirectPage ||
        bwikiPageFailed ||
        this.circuitBreaker.getSnapshot('bwiki_page').state === 'OPEN'
      ) {
        return;
      }
      const cooldownCandidates = extractCooldownCdnCandidates(queryForCdn);
      for (const rawCandidate of cooldownCandidates) {
        const candidateAlias = this.aliasRegistry.lookup(rawCandidate);
        const probeTitle = candidateAlias?.canonical_zh ?? rawCandidate;
        const parsed = await tryDirectBwikiCdnProbe(probeTitle);
        if (parsed) {
          bwikiDirectPage = parsed;
          const analyzed = analyzeQueryForCoreEntity(queryForCdn);
          if (analyzed.droppedTerms.length > 0) {
            addDroppedTerms(analyzed.droppedTerms);
          }
          if (candidateAlias?.section_hint && !bilingualAnchor) {
            bilingualAnchor = {
              zh: candidateAlias.canonical_zh ?? probeTitle,
              en: candidateAlias.canonical_en ?? null,
              source: 'alias_registry',
              bwiki_url: safeBuildBwikiUrl(probeTitle),
              fandom_url: candidateAlias.canonical_en
                ? buildFandomPageUrl(candidateAlias.canonical_en)
                : null,
              section_hint: candidateAlias.section_hint,
            };
          }
          fallbackApplied = {
            type: 'multiword_split',
            effective_query: probeTitle,
          };
          break;
        }
        if (bwikiPageFailed) {
          break;
        }
      }
    };

    // --- Tier 4: BWIKI `/ys/api.php` Token-Bucket Fallback (ONLY when Tiers 2-3 missed) ---
    // If Tier 2 CDN page probe hit a host-level block/cooldown, skip Tier 4 API
    // so a single search call never double-triggers cooldown on the same host.
    if (bwikiEnabled && !bwikiDirectPage && !bwikiPageHitRateLimit) {
      // Authoritative ZH query priority: verified Fandom `#Other_Languages` anchor -> alias canonical_zh -> normalizedQuery
      const anchoredZhQuery =
        bilingualAnchor?.source === 'fandom_other_languages' && bilingualAnchor.zh
          ? bilingualAnchor.zh
          : null;
      const baseBwikiQuery =
        anchoredZhQuery ?? aliasMatched?.canonical_zh ?? normalizedQuery;

      const apiSnap = this.circuitBreaker.getSnapshot('bwiki_api');
      if (apiSnap.state === 'OPEN') {
        const pageSnap = this.circuitBreaker.getSnapshot('bwiki_page');
        const combinedRetryAfter =
          pageSnap.state === 'OPEN'
            ? Math.max(apiSnap.retryAfterSeconds, pageSnap.retryAfterSeconds)
            : apiSnap.retryAfterSeconds;
        bwikiApiFailed = true;
        degraded = true;
        addWarning({
          code: 'BWIKI_API_COOLDOWN_ACTIVE',
          source: 'bwiki',
          message:
            pageSnap.state === 'OPEN'
              ? 'BWIKI API search and CDN page reads are in cooldown. Only local cache or Fandom remains available—do NOT retry source="bwiki" or lang="zh" in this turn; switch to Fandom with English terms. If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.'
              : 'BWIKI API search is in cooldown. Do NOT repeat this search or call lang="zh" in this turn; direct CDN page reads for known exact titles and Fandom remain available. If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.',
          retry_after_seconds: combinedRetryAfter,
        });

        await tryCooldownCdnFallback(baseBwikiQuery);
      } else {
        // For natural-language Chinese questions (`U7`), extract the core entity BEFORE
        // sending a full question sentence to `/ys/api.php` (saves 1 API token!).
        let initialApiQuery = baseBwikiQuery;
        if (
          !anchoredZhQuery &&
          !aliasMatched &&
          hasCjk(baseBwikiQuery) &&
          NATURAL_LANGUAGE_CLAUSE_EXTRACTION_PATTERN.test(baseBwikiQuery)
        ) {
          const questionAnalysis = analyzeQueryForCoreEntity(baseBwikiQuery);
          if (questionAnalysis.coreEntity) {
            const coreAlias = this.aliasRegistry.lookup(
              questionAnalysis.coreEntity,
            );
            initialApiQuery =
              coreAlias?.canonical_zh ?? questionAnalysis.coreEntity;
            addDroppedTerms(questionAnalysis.droppedTerms);
            if (coreAlias?.section_hint && !bilingualAnchor) {
              bilingualAnchor = {
                zh: coreAlias.canonical_zh ?? initialApiQuery,
                en: coreAlias.canonical_en ?? null,
                source: 'alias_registry',
                bwiki_url: safeBuildBwikiUrl(initialApiQuery),
                fandom_url: coreAlias.canonical_en
                  ? buildFandomPageUrl(coreAlias.canonical_en)
                  : null,
                section_hint: coreAlias.section_hint,
              };
            }
            fallbackApplied = {
              type: 'multiword_split',
              effective_query: initialApiQuery,
            };
          }
        }

        addQueried('bwiki');
        bwikiApiExecuted = true;
        try {
          bwikiCandidates = await this.bwikiProvider.search(
            initialApiQuery,
            limit,
          );
          bwikiApiSucceeded = true;

          if (anchoredZhQuery && bwikiCandidates.length > 0) {
            fallbackApplied = {
              type: 'cross_lang_bridge',
              effective_query: anchoredZhQuery,
            };
          }

          // Multi-word / compound concept-suffix split fallback (e.g. `原神 雾钟回廊 剧情` -> `雾钟回廊`, `派蒙身份` -> `派蒙`)
          if (bwikiCandidates.length === 0) {
            const analyzed = analyzeQueryForCoreEntity(initialApiQuery);
            if (analyzed.coreEntity) {
              const coreAlias = this.aliasRegistry.lookup(analyzed.coreEntity);
              const splitTarget = coreAlias?.canonical_zh ?? analyzed.coreEntity;
              const splitResults = await this.bwikiProvider.search(
                splitTarget,
                limit,
              );
              if (splitResults.length > 0) {
                addDroppedTerms(analyzed.droppedTerms);
                if (coreAlias?.section_hint && !bilingualAnchor) {
                  bilingualAnchor = {
                    zh: coreAlias.canonical_zh ?? splitTarget,
                    en: coreAlias.canonical_en ?? null,
                    source: 'alias_registry',
                    bwiki_url: safeBuildBwikiUrl(splitTarget),
                    fandom_url: coreAlias.canonical_en
                      ? buildFandomPageUrl(coreAlias.canonical_en)
                      : null,
                    section_hint: coreAlias.section_hint,
                  };
                }
                bwikiCandidates = splitResults;
                fallbackApplied = {
                  type: 'multiword_split',
                  effective_query: splitTarget,
                };
              }
            }
          }

          // Safe Chinese trailing typo prefix-trim fallback (e.g. `密合之约因` -> `密合之约`)
          // Strictly guarded against concept suffixes (`派蒙身份`) and irrelevant recall.
          if (bwikiCandidates.length === 0) {
            const prefixQuery = buildChinesePrefixTrim(initialApiQuery);
            if (prefixQuery) {
              const trimmedResults = await this.bwikiProvider.search(
                prefixQuery,
                limit,
              );
              const relevantTrimmed = filterRelevantPrefixTrimCandidates(
                trimmedResults,
                prefixQuery,
              );
              if (relevantTrimmed.length > 0) {
                bwikiCandidates = relevantTrimmed;
                fallbackApplied = {
                  type: 'prefix_trim',
                  effective_query: prefixQuery,
                };
              }
            }
          }

          if (bwikiCandidates.length > 0) {
            bwikiCandidates = rerankCandidatesForPrimaryLore(
              bwikiCandidates,
              fallbackApplied.effective_query ?? initialApiQuery,
            );
          }
        } catch (err) {
          bwikiApiFailed = true;
          degraded = true;
          const isCooldownErr =
            err instanceof ProviderError &&
            (err.code === 'RATE_LIMITED_COOLDOWN' || err.code === 'WAF_BLOCKED');
          const retryAfter =
            err instanceof ProviderError ? err.retryAfterSeconds : undefined;
          const rawBwikiApiMsg =
            err instanceof Error
              ? err.message
              : 'BWIKI API search temporarily unavailable.';
          const bwikiApiMsg = rawBwikiApiMsg
            .toLowerCase()
            .includes('do not back-translate')
            ? rawBwikiApiMsg
            : `${rawBwikiApiMsg} If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.`;
          addWarning({
            code: isCooldownErr ? 'BWIKI_API_COOLDOWN_ACTIVE' : 'SOURCE_DEGRADED',
            source: 'bwiki',
            message: bwikiApiMsg,
            ...(retryAfter !== undefined
              ? { retry_after_seconds: retryAfter }
              : {}),
          });

          // Even on the triggering rate-limit/access-denied call, immediately try zero-API CDN/cache fallback
          if (isCooldownErr) {
            await tryCooldownCdnFallback(baseBwikiQuery);
          }
        }
      }
    }

    // Check if ALL enabled sources failed with zero results.
    // Note: if Tier 4 API completed cleanly with 0 hits after a transient CDN timeout (Audit B6),
    // return empty results with degraded=true. If Tier 4 itself failed (even on a fallback query
    // after an initial empty search, e.g. id:12781), treat BWIKI as failed rather than emitting NO_SEARCH_MATCH.
    const bwikiApiCompletedCleanly = bwikiApiSucceeded && !bwikiApiFailed;
    const bwikiCompletelyFailed =
      bwikiEnabled &&
      !bwikiDirectPage &&
      !bwikiApiCompletedCleanly &&
      bwikiCandidates.length === 0 &&
      (bwikiApiFailed || bwikiPageFailed);
    const fandomCompletelyFailed =
      fandomEnabled && fandomFailed && fandomCandidates.length === 0;

    if (
      (!bwikiEnabled || bwikiCompletelyFailed) &&
      (!fandomEnabled || fandomCompletelyFailed)
    ) {
      const bwikiApiSnap = this.circuitBreaker.getSnapshot('bwiki_api');
      const bwikiPageSnap = this.circuitBreaker.getSnapshot('bwiki_page');
      const fandomSnap = this.circuitBreaker.getSnapshot('fandom');
      const fandomConfiguredHealthy =
        configAllowsFandom && fandomSnap.state !== 'OPEN';
      const bwikiConfiguredHealthy =
        configAllowsBwiki && bwikiApiSnap.state !== 'OPEN';
      const bwikiCdnHealthy =
        configAllowsBwiki && bwikiPageSnap.state !== 'OPEN';

      if (bwikiEnabled && !fandomEnabled) {
        const bwikiCooldownActive =
          bwikiApiSnap.state === 'OPEN' || bwikiPageSnap.state === 'OPEN';
        if (bwikiCooldownActive || fandomConfiguredHealthy) {
          const retryAfter = Math.max(
            bwikiApiSnap.state === 'OPEN' ? bwikiApiSnap.retryAfterSeconds : 0,
            bwikiPageSnap.state === 'OPEN' ? bwikiPageSnap.retryAfterSeconds : 0,
          );
          const knownEnTitle =
            aliasMatched?.canonical_en ?? bilingualAnchor?.en ?? null;
          const cdnNote =
            bwikiCooldownActive && bwikiPageSnap.state !== 'OPEN'
              ? ' Direct BWIKI CDN page reads (get_entry_outline / read_entry_sections) remain available.'
              : '';
          const altNote = fandomConfiguredHealthy
            ? knownEnTitle
              ? ` Fandom is healthy—switch immediately to lang="both" or lang="en" (known English title: "${knownEnTitle}") instead of retrying BWIKI.`
              : ' Fandom is healthy—switch immediately to lang="both" or lang="en" instead of retrying BWIKI.'
            : '';
          return createEnvelope<SearchLoreData, 'search_lore'>({
            tool: 'search_lore',
            degraded: true,
            sources_queried: sourcesQueried,
            sources_skipped: sourcesSkipped,
            warnings,
            error: {
              code: bwikiCooldownActive
                ? 'RATE_LIMITED_COOLDOWN'
                : 'SOURCE_TIMEOUT',
              source: 'bwiki',
              message: bwikiCooldownActive
                ? `BWIKI is currently in cooldown and no exact cached/CDN page matched "${normalizedQuery}".${cdnNote}${altNote} If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.`
                : `BWIKI search temporarily failed for "${normalizedQuery}".${altNote} If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.`,
              retryable: true,
              ...(bwikiCooldownActive ? { retry_after_seconds: retryAfter } : {}),
            },
            data: null,
          });
        }
      }

      if (fandomEnabled && !bwikiEnabled) {
        const isCooldown = fandomSnap.state === 'OPEN';
        if (isCooldown || bwikiConfiguredHealthy) {
          const altNote = bwikiConfiguredHealthy
            ? ' BWIKI is healthy—switch immediately to lang="both" or lang="zh" instead of retrying Fandom.'
            : bwikiCdnHealthy
              ? ' Direct BWIKI CDN page reads (get_entry_outline / read_entry_sections) remain available.'
              : '';
          return createEnvelope<SearchLoreData, 'search_lore'>({
            tool: 'search_lore',
            degraded: true,
            sources_queried: sourcesQueried,
            sources_skipped: sourcesSkipped,
            warnings,
            error: {
              code: isCooldown ? 'RATE_LIMITED_COOLDOWN' : 'SOURCE_TIMEOUT',
              source: 'fandom',
              message: isCooldown
                ? `Fandom is in session cooldown; do NOT retry source="fandom" or lang="en" in this turn.${altNote}`
                : `Fandom is temporarily unavailable.${altNote}`,
              retryable: true,
              ...(isCooldown
                ? { retry_after_seconds: fandomSnap.retryAfterSeconds }
                : {}),
            },
            data: null,
          });
        }
      }

      return createEnvelope<SearchLoreData, 'search_lore'>({
        tool: 'search_lore',
        degraded: true,
        sources_queried: sourcesQueried,
        sources_skipped: sourcesSkipped,
        warnings,
        error: {
          code: 'ALL_SOURCES_UNAVAILABLE',
          source: null,
          message:
            'All enabled wiki sources are currently unavailable or in cooldown. Run `imaginary-codex doctor` to inspect connectivity.',
          retryable: true,
        },
        data: null,
      });
    }

    // --- Tier 5: Cross-Language Merging, `entry_types` Filtering, Diagnostics & `top_entry_preview` ---
    const effectiveZhQueries = [
      normalizedQuery,
      aliasMatched?.canonical_zh ?? '',
      bilingualAnchor?.zh ?? '',
      fallbackApplied.effective_query ?? '',
    ].filter(Boolean);
    const effectiveEnQueries = [
      normalizedQuery,
      aliasMatched?.canonical_en ?? '',
      bilingualAnchor?.en ?? '',
    ].filter(Boolean);

    const bwikiItems: SearchResultItem[] = [];
    if (bwikiDirectPage) {
      bwikiItems.push(
        pageToSearchResult({
          page: bwikiDirectPage,
          confidence: 'high',
          alignmentStatus: 'single_source',
          crossLangTitles: null,
        }),
      );
    } else {
      for (let i = 0; i < bwikiCandidates.length; i++) {
        const candidate = bwikiCandidates[i];
        if (!candidate) {
          continue;
        }
        bwikiItems.push(
          candidateToSearchResult({
            candidate,
            confidence: scoreCandidateConfidence(
              candidate.title,
              effectiveZhQueries,
              i,
            ),
            alignmentStatus: 'single_source',
            crossLangTitles: null,
          }),
        );
      }
    }

    const fandomItems: SearchResultItem[] = [];
    for (let i = 0; i < fandomCandidates.length; i++) {
      const candidate = fandomCandidates[i];
      if (!candidate) {
        continue;
      }
      const parsedMatch = parsedPagesByKey.get(`fandom:${candidate.title}`);
      if (parsedMatch) {
        fandomItems.push(
          pageToSearchResult({
            page: parsedMatch,
            confidence: scoreCandidateConfidence(
              parsedMatch.canonical_title,
              effectiveEnQueries,
              i,
            ),
            alignmentStatus: 'single_source',
            crossLangTitles: parsedMatch.cross_lang_titles,
          }),
        );
      } else {
        fandomItems.push(
          candidateToSearchResult({
            candidate,
            confidence: scoreCandidateConfidence(
              candidate.title,
              effectiveEnQueries,
              i,
            ),
            alignmentStatus: 'single_source',
            crossLangTitles: null,
          }),
        );
      }
    }

    // Cross-language alignment verification
    let hasAlignedPair = false;
    if (bwikiItems.length > 0 && fandomItems.length > 0) {
      const topZh = bwikiItems[0];
      const topEn = fandomItems[0];
      if (topZh && topEn) {
        const aliasAligned =
          aliasMatched?.canonical_zh &&
          aliasMatched?.canonical_en &&
          normalizeZhLoose(topZh.title) ===
            normalizeZhLoose(aliasMatched.canonical_zh) &&
          normalizeLookupKey(topEn.title) ===
            normalizeLookupKey(aliasMatched.canonical_en);

        const bridgeAligned =
          bilingualAnchor?.source === 'fandom_other_languages' &&
          bilingualAnchor.zh !== null &&
          bilingualAnchor.en !== null &&
          normalizeLookupKey(topEn.title) ===
            normalizeLookupKey(bilingualAnchor.en) &&
          (normalizeZhLoose(topZh.title) === normalizeZhLoose(bilingualAnchor.zh) ||
            (bilingualAnchor.section_hint !== null &&
              bilingualAnchor.section_hint !== undefined &&
              bwikiDirectPage !== null));

        const parsedCrossAligned =
          fandomTopParsed?.cross_lang_titles?.zh &&
          normalizeZhLoose(topZh.title) ===
            normalizeZhLoose(fandomTopParsed.cross_lang_titles.zh);

        const topEnCrossAligned =
          topEn.cross_lang_titles?.zh &&
          normalizeZhLoose(topZh.title) ===
            normalizeZhLoose(topEn.cross_lang_titles.zh);

        if (
          aliasAligned ||
          bridgeAligned ||
          parsedCrossAligned ||
          topEnCrossAligned
        ) {
          hasAlignedPair = true;
          const cross: CrossLangTitles = {
            zh: topZh.title,
            en: topEn.title,
            bwiki_url: topZh.url,
            fandom_url: topEn.url,
            confidence: 'high',
          };
          topZh.alignment_status = 'aligned';
          topZh.cross_lang_titles = cross;
          topEn.alignment_status = 'aligned';
          topEn.cross_lang_titles = cross;
        } else {
          for (const item of bwikiItems) {
            item.alignment_status = 'unaligned_candidate';
          }
          for (const item of fandomItems) {
            item.alignment_status = 'unaligned_candidate';
          }
          addWarning({
            code: 'LOW_CONFIDENCE_CROSS_LANG',
            message:
              'Returned candidates from both BWIKI and Fandom without a confirmed cross-language title match; verify correspondence before merging facts.',
          });
        }
      }
    }

    // Interleave results prioritizing query language (Chinese primary for CJK/both, English for ASCII)
    const preferZhFirst =
      requestedLang === 'zh' || hasCjk(normalizedQuery) || !fandomEnabled;
    const rawMergedResults: SearchResultItem[] = [];
    const primaryList = preferZhFirst ? bwikiItems : fandomItems;
    const secondaryList = preferZhFirst ? fandomItems : bwikiItems;

    const maxLen = Math.max(primaryList.length, secondaryList.length);
    for (let i = 0; i < maxLen; i++) {
      const pItem = primaryList[i];
      if (pItem) {
        rawMergedResults.push(pItem);
      }
      const sItem = secondaryList[i];
      if (sItem) {
        rawMergedResults.push(sItem);
      }
    }

    // Optional `entry_types` filtering — enrich Fandom candidates via 1 batch `prop=categories`
    // call so real MediaWiki categories (not brittle snippet regexes) drive classification.
    let fandomBatchCategories = new Map<string, string[]>();
    if (
      requestedEntryTypes &&
      !fandomFailed &&
      this.fandomProvider.getPageCategories
    ) {
      const fandomTitlesToCheck = rawMergedResults
        .filter(
          (item) =>
            item.source_site === 'fandom' && !parsedPagesByKey.has(item.entry_id),
        )
        .map((item) => item.title);
      if (fandomTitlesToCheck.length > 0) {
        fandomBatchCategories = await this.fandomProvider.getPageCategories(
          fandomTitlesToCheck,
        );
      }
    }

    const excludedByEntryType: Array<{ title: string; inferred: EntryType }> = [];
    const filteredResults = requestedEntryTypes
      ? rawMergedResults.filter((item) => {
          const parsed = parsedPagesByKey.get(item.entry_id) ?? null;
          let inferred: EntryType;
          if (parsed) {
            inferred = inferCandidateEntryType(item.title, item.snippet, parsed);
          } else if (item.source_site === 'fandom') {
            const cats = fandomBatchCategories.get(item.title.toLowerCase());
            inferred =
              cats && cats.length > 0
                ? inferEntryTypeFromCategories(item.title, cats, 'fandom')
                : inferCandidateEntryType(item.title, item.snippet, null);
          } else {
            inferred = inferCandidateEntryType(item.title, item.snippet, null);
          }
          if (requestedEntryTypes.has(inferred)) {
            return true;
          }
          excludedByEntryType.push({ title: item.title, inferred });
          return false;
        })
      : rawMergedResults;

    const mergedResults = filteredResults.slice(0, limit);

    // Propagate parser warnings from direct parsed pages (e.g. disambiguation detected)
    if (bwikiDirectPage) {
      for (const w of bwikiDirectPage.warnings) {
        addWarning(w);
      }
    }

    // Build optional `top_entry_preview` for high-confidence top match (saves 1 outline hop)
    let topEntryPreview: TopEntryPreview | null = null;
    const topResult = mergedResults[0];
    if (includeTopOutline && topResult && topResult.confidence === 'high') {
      let topParsed = parsedPagesByKey.get(topResult.entry_id) ?? null;

      if (
        !topParsed &&
        topResult.source_site === 'bwiki' &&
        !bwikiPageFailed &&
        this.circuitBreaker.getSnapshot('bwiki_page').state !== 'OPEN'
      ) {
        topParsed = await tryDirectBwikiCdnProbe(topResult.title);
        if (topParsed) {
          topResult.is_disambiguation = topParsed.is_disambiguation;
          topResult.disambiguation_targets = topParsed.disambiguation_targets;
          topResult.game_version = topParsed.game_version;
          topResult.revision_id = topParsed.revision_id;
          topResult.revision_timestamp = topParsed.revision_timestamp;
          topResult.preliminary_provenance = computePrimaryProvenance(topParsed);
          for (const w of topParsed.warnings) {
            addWarning(w);
          }
        }
      } else if (
        !topParsed &&
        topResult.source_site === 'fandom' &&
        !fandomFailed &&
        !attemptedFandomParses.has(normalizeLookupKey(topResult.title)) &&
        this.circuitBreaker.getSnapshot('fandom').state !== 'OPEN'
      ) {
        attemptedFandomParses.add(normalizeLookupKey(topResult.title));
        try {
          topParsed = await this.fetchAndParse('fandom', topResult.title);
          if (topParsed) {
            parsedPagesByKey.set(topParsed.entry_id, topParsed);
            parsedPagesByKey.set(`fandom:${topResult.title}`, topParsed);
            topResult.is_disambiguation = topParsed.is_disambiguation;
            topResult.disambiguation_targets = topParsed.disambiguation_targets;
            topResult.game_version = topParsed.game_version;
            topResult.revision_id = topParsed.revision_id;
            topResult.revision_timestamp = topParsed.revision_timestamp;
            topResult.preliminary_provenance = computePrimaryProvenance(topParsed);
            if (!topResult.snippet) {
              const recovered = extractPageSnippetText(topParsed);
              if (recovered) {
                topResult.snippet = recovered;
              }
            }
            if (!topResult.cross_lang_titles && topParsed.cross_lang_titles) {
              topResult.cross_lang_titles = topParsed.cross_lang_titles;
            }
            for (const w of topParsed.warnings) {
              addWarning(w);
            }
          }
        } catch (err) {
          if (
            err instanceof ProviderError &&
            (err.code === 'SOURCE_TIMEOUT' ||
              err.code === 'RATE_LIMITED_COOLDOWN' ||
              err.code === 'WAF_BLOCKED')
          ) {
            fandomFailed = true;
            degraded = true;
            addWarning({
              code:
                err.code === 'RATE_LIMITED_COOLDOWN' ||
                err.code === 'WAF_BLOCKED'
                  ? 'CIRCUIT_BREAKER_OPEN'
                  : 'SOURCE_DEGRADED',
              source: 'fandom',
              message: err.message,
              ...(err.retryAfterSeconds !== undefined
                ? { retry_after_seconds: err.retryAfterSeconds }
                : {}),
            });
          }
        }
      }

      if (topParsed) {
        topEntryPreview = toTopEntryPreview(
          topParsed,
          normalizedQuery,
          bilingualAnchor?.section_hint ?? aliasMatched?.section_hint ?? null,
        );
        if (hasAlignedPair && topResult.cross_lang_titles) {
          topEntryPreview.cross_lang_titles = topResult.cross_lang_titles;
        }
      }
    }

    // Backfill empty snippets on high-confidence Fandom items (e.g. rank #1 behind a BWIKI direct hit
    // or pages whose MediaWiki search snippet was empty due to infobox-heavy leads).
    let fandomEmptySnippetBackfills = 0;
    for (const item of mergedResults) {
      if (item.snippet || item.source_site !== 'fandom') {
        continue;
      }
      const existingParsed =
        parsedPagesByKey.get(item.entry_id) ??
        parsedPagesByKey.get(`fandom:${item.title}`) ??
        null;
      if (existingParsed) {
        const recovered = extractPageSnippetText(existingParsed);
        if (recovered) {
          item.snippet = recovered;
        }
        continue;
      }
      if (
        item.confidence === 'high' &&
        includeTopOutline &&
        fandomEmptySnippetBackfills < 1 &&
        !fandomFailed &&
        !attemptedFandomParses.has(normalizeLookupKey(item.title)) &&
        this.circuitBreaker.getSnapshot('fandom').state !== 'OPEN'
      ) {
        fandomEmptySnippetBackfills += 1;
        attemptedFandomParses.add(normalizeLookupKey(item.title));
        try {
          const parsedItem = await this.fetchAndParse('fandom', item.title);
          if (parsedItem) {
            parsedPagesByKey.set(parsedItem.entry_id, parsedItem);
            parsedPagesByKey.set(`fandom:${item.title}`, parsedItem);
            const recovered = extractPageSnippetText(parsedItem);
            if (recovered) {
              item.snippet = recovered;
            }
            item.is_disambiguation = parsedItem.is_disambiguation;
            item.disambiguation_targets = parsedItem.disambiguation_targets;
            item.game_version = parsedItem.game_version;
            item.revision_id = parsedItem.revision_id;
            item.revision_timestamp = parsedItem.revision_timestamp;
            item.preliminary_provenance = computePrimaryProvenance(parsedItem);
            if (!item.cross_lang_titles && parsedItem.cross_lang_titles) {
              item.cross_lang_titles = parsedItem.cross_lang_titles;
            }
            for (const w of parsedItem.warnings) {
              addWarning(w);
            }
          }
        } catch (err) {
          if (
            err instanceof ProviderError &&
            (err.code === 'SOURCE_TIMEOUT' ||
              err.code === 'RATE_LIMITED_COOLDOWN' ||
              err.code === 'WAF_BLOCKED')
          ) {
            fandomFailed = true;
            degraded = true;
            addWarning({
              code:
                err.code === 'RATE_LIMITED_COOLDOWN' ||
                err.code === 'WAF_BLOCKED'
                  ? 'CIRCUIT_BREAKER_OPEN'
                  : 'SOURCE_DEGRADED',
              source: 'fandom',
              message: err.message,
              ...(err.retryAfterSeconds !== undefined
                ? { retry_after_seconds: err.retryAfterSeconds }
                : {}),
            });
          }
        }
      }
    }

    // Determine transparent query-rewrite & scope metadata (IMP-02)
    const effectiveQuery =
      fallbackApplied.effective_query ??
      (preferZhFirst
        ? aliasMatched?.canonical_zh ?? normalizedQuery
        : aliasMatched?.canonical_en ?? normalizedQuery);

    const searchScope: SearchLoreData['search_scope'] =
      bwikiApiExecuted || fandomSearchExecuted
        ? 'title_and_body'
        : aliasMatched !== null
          ? 'alias_redirect'
          : 'direct_title_only';

    // Warn explicitly when `multiword_split` dropped substantive entity terms (e.g. `派蒙 伊斯塔露` -> `伊斯塔露`)
    if (
      fallbackApplied.type === 'multiword_split' &&
      droppedTerms.length > 0 &&
      mergedResults.length > 0
    ) {
      const droppedContentTerms = droppedTerms.filter((t) => {
        const stem = t.replace(/^的/, '').replace(/[？?。！!]+$/g, '').trim();
        const lower = stem.toLowerCase();
        return (
          stem.length >= 2 &&
          !MULTIWORD_STOPWORDS.has(lower) &&
          !CONCEPT_SUFFIX_LIST.includes(stem) &&
          !NATURAL_LANGUAGE_QUESTION_PATTERN.test(t)
        );
      });
      if (droppedContentTerms.length > 0) {
        addWarning({
          code: 'QUERY_TERMS_DROPPED',
          message: `Query "${rawQuery}" was narrowed to "${effectiveQuery}" (dropped terms: ${droppedContentTerms.join(', ')}). Results only match "${effectiveQuery}" and do NOT confirm a link with dropped terms; call find_lore_relations(entity, co_entity) to verify co-occurrence.`,
        });
      }
    }

    // Zero-match structured diagnostics (IMP-02 + single-sided cooldown guidance)
    let zeroMatchDiagnostics: ZeroMatchDiagnostics | null = null;
    if (mergedResults.length === 0) {
      const bwikiApiSnapNow = this.circuitBreaker.getSnapshot('bwiki_api');
      const bwikiPageSnapNow = this.circuitBreaker.getSnapshot('bwiki_page');
      const fandomSnapNow = this.circuitBreaker.getSnapshot('fandom');
      const bwikiFailedWithCooldown =
        bwikiCompletelyFailed &&
        (bwikiApiSnapNow.state === 'OPEN' || bwikiPageSnapNow.state === 'OPEN');
      const fandomFailedWithCooldown =
        fandomCompletelyFailed && fandomSnapNow.state === 'OPEN';
      const bwikiCoolingOnlyFandomHealthy =
        bwikiEnabled &&
        bwikiFailedWithCooldown &&
        fandomEnabled &&
        !fandomFailed &&
        rawMergedResults.length === 0 &&
        hasCjk(normalizedQuery);
      const fandomCoolingOnlyBwikiHealthy =
        fandomEnabled &&
        fandomFailedWithCooldown &&
        bwikiEnabled &&
        !bwikiCompletelyFailed &&
        rawMergedResults.length === 0 &&
        !hasCjk(normalizedQuery);

      const scopeParts: string[] = [
        `sources=[${sourcesQueried.join(', ') || 'none'}]`,
        `scope=${searchScope}`,
      ];
      if (bwikiEnabled && bwikiFailedWithCooldown) {
        scopeParts.push('bwiki=cooldown');
      }
      if (fandomEnabled && fandomFailedWithCooldown) {
        scopeParts.push('fandom=cooldown');
      }
      if (requestedEntryTypes) {
        scopeParts.push(
          `entry_types=[${Array.from(requestedEntryTypes).join(', ')}]`,
        );
      }
      const checkedScope = scopeParts.join('; ');

      const suggestions: string[] = [];
      if (bwikiCoolingOnlyFandomHealthy) {
        suggestions.push(
          'Chinese source (BWIKI) is temporarily in cooldown, so only Fandom (English) was searched—zero hits for a Chinese query do NOT mean the entry does not exist. Do NOT retry lang="zh" during cooldown; search with the English official name/keyword on Fandom (lang="en") or try again later.',
        );
      } else if (fandomCoolingOnlyBwikiHealthy) {
        suggestions.push(
          'English source (Fandom) is temporarily in cooldown, so only BWIKI (Chinese) was searched—zero hits for an English query do NOT mean the entry does not exist. Do NOT retry lang="en" during cooldown; search with the Chinese title on BWIKI (lang="zh") or try again later.',
        );
      }

      if (requestedEntryTypes && rawMergedResults.length > 0) {
        const sampleExcluded = excludedByEntryType
          .slice(0, 3)
          .map((e) => `"${e.title}" [${e.inferred}]`)
          .join(', ');
        suggestions.push(
          `Found ${rawMergedResults.length} candidate(s) outside entry_types=[${Array.from(requestedEntryTypes).join(', ')}]${sampleExcluded ? ` (e.g. ${sampleExcluded})` : ''}; retry without entry_types or broaden the filter (note: some readable in-game books are categorized as "item").`,
        );
      } else {
        suggestions.push(
          'Search a single core entity name (2–6 characters or official title) without question words or combining two unrelated entities.',
        );
      }
      if (requestedLang !== 'both' && this.configuredSources === 'both') {
        suggestions.push(
          'Retry with lang="both" to enable Fandom cross-language anchoring and broader full-text recall.',
        );
      } else {
        suggestions.push(
          'If verifying whether two concepts co-occur across books or quests, check the main entity page and its citations or use find_lore_relations.',
        );
      }

      zeroMatchDiagnostics = {
        checked_scope: checkedScope,
        suggestions: suggestions.slice(0, 3),
      };

      const hasDegradedSource = bwikiApiFailed || bwikiPageFailed || fandomFailed;
      let noMatchMessage: string;
      if (bwikiCoolingOnlyFandomHealthy) {
        noMatchMessage = `Chinese source (BWIKI) is temporarily in cooldown so only Fandom (English) was searched (${checkedScope}); 0 matches for "${rawQuery}" do NOT mean the entry does not exist. Do NOT retry BWIKI or lang="zh" during cooldown—retry with an English term on Fandom (lang="en") or try again later, and do not fabricate canon details. If answering from English Fandom only, keep English wording/titles and do not back-translate into Chinese quotes.`;
      } else if (fandomCoolingOnlyBwikiHealthy) {
        noMatchMessage = `English source (Fandom) is temporarily in cooldown so only BWIKI (Chinese) was searched (${checkedScope}); 0 matches for "${rawQuery}" do NOT mean the entry does not exist. Do NOT retry Fandom or lang="en" during cooldown—retry with a Chinese term on BWIKI (lang="zh") or try again later, and do not fabricate canon details.`;
      } else if (hasDegradedSource) {
        noMatchMessage = `No lore entries matched "${rawQuery}" in the currently available sources (${checkedScope}; another source was temporarily in cooldown). Do not infer or fabricate canon details.`;
      } else {
        noMatchMessage = `No lore entries matched "${rawQuery}" (${checkedScope}). Do not infer or fabricate canon details when no in-game source matches.`;
      }
      addWarning({
        code: 'NO_SEARCH_MATCH',
        message: noMatchMessage,
      });
    }

    // Clear confirmed-404 `bwiki_url` across `bilingual_anchor`, `results[].cross_lang_titles`,
    // and `top_entry_preview.cross_lang_titles` (shallow-cloning to avoid mutating cached pages).
    if (notFoundBwikiUrls.size > 0) {
      if (
        bilingualAnchor?.bwiki_url &&
        notFoundBwikiUrls.has(bilingualAnchor.bwiki_url)
      ) {
        bilingualAnchor = {
          ...bilingualAnchor,
          bwiki_url: null,
        };
      }
      for (const item of mergedResults) {
        if (
          item.cross_lang_titles?.bwiki_url &&
          notFoundBwikiUrls.has(item.cross_lang_titles.bwiki_url)
        ) {
          item.cross_lang_titles = {
            ...item.cross_lang_titles,
            bwiki_url: null,
          };
        }
      }
      if (
        topEntryPreview?.cross_lang_titles?.bwiki_url &&
        notFoundBwikiUrls.has(topEntryPreview.cross_lang_titles.bwiki_url)
      ) {
        topEntryPreview = {
          ...topEntryPreview,
          cross_lang_titles: {
            ...topEntryPreview.cross_lang_titles,
            bwiki_url: null,
          },
        };
      }
    }

    const hasBwikiHit = mergedResults.some((r) => r.source_site === 'bwiki');
    const data: SearchLoreData = {
      normalized_query: normalizedQuery,
      alias_matched: aliasMatched,
      fallback_applied: fallbackApplied,
      results: mergedResults,
      top_entry_preview: topEntryPreview,
      original_query: rawQuery,
      effective_query: effectiveQuery,
      dropped_terms: droppedTerms,
      search_scope: searchScope,
      bilingual_anchor: bilingualAnchor,
      zero_match_diagnostics: zeroMatchDiagnostics,
      cache_info: {
        hit: false,
        fetched_at: new Date(this.clock.now()).toISOString(),
        ttl_seconds: this.searchTtlSeconds,
        staleness_note: hasBwikiHit
          ? 'BWIKI CDN and local cache may lag up to ~48h behind latest wiki edits.'
          : null,
      },
    };

    return createEnvelope({
      tool: 'search_lore',
      degraded,
      sources_queried: sourcesQueried,
      sources_skipped: sourcesSkipped,
      warnings,
      error: null,
      data,
    });
  }
}
