import {
  BWIKI_BOOK_NON_LORE_HEADINGS,
  BWIKI_CATEGORY_TO_PAGE_TYPE,
  BWIKI_EDITORIAL_HEADINGS,
  BWIKI_ITEM_CANONICAL_LORE_HEADINGS,
  BWIKI_NOTES_TRIVIA_HEADINGS,
  BWIKI_QUEST_DIALOGUE_HEADINGS,
  EDITORIAL_ANNOTATION_PATTERNS,
  FANDOM_BOOK_NON_LORE_HEADINGS,
  FANDOM_CATEGORY_TO_PAGE_TYPE,
  FANDOM_EDITORIAL_HEADINGS,
  FANDOM_ITEM_CANONICAL_LORE_HEADINGS,
  FANDOM_MIN_DIALOGUE_TEXT_RATIO,
  FANDOM_NOTES_TRIVIA_HEADINGS,
} from '../../config/provenance-rules.js';
import type { SourceSite } from '../contracts/v1.js';
import type {
  PageContext,
  PageType,
  ProvenanceDecision,
  SectionProvenanceSignals,
} from './types.js';
import { normalizeInlineText } from './text-utils.js';

/**
 * Detects editorial commentary or inline editor notes mixed into text.
 */
export function hasEditorialAnnotations(text: string): boolean {
  for (const pattern of EDITORIAL_ANNOTATION_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Infers the page type deterministically from categories and page signals.
 * Overview / character / breadcrumb pages take strict precedence over item/book signals
 * to prevent false-positive L1 promotion on overview pages.
 */
export function inferPageType(params: {
  sourceSite: SourceSite;
  title: string;
  categories: string[];
  hasBeiluBreadcrumb: boolean;
  isUnreleasedSummaryPage: boolean;
}): PageType {
  if (params.hasBeiluBreadcrumb || params.isUnreleasedSummaryPage) {
    return 'character_or_lore_overview';
  }

  const normalizedCategories = params.categories.map((c) =>
    normalizeInlineText(c),
  );
  const rules =
    params.sourceSite === 'bwiki'
      ? BWIKI_CATEGORY_TO_PAGE_TYPE
      : FANDOM_CATEGORY_TO_PAGE_TYPE;

  const matchedTypes = new Set<PageType>();
  for (const cat of normalizedCategories) {
    for (const rule of rules) {
      if (rule.pattern.test(cat)) {
        matchedTypes.add(rule.pageType);
      }
    }
  }

  // Conservative precedence: if overview/character category is present alongside anything else,
  // treat as overview so generic headings like "Story" are never promoted to L1.
  if (matchedTypes.has('character_or_lore_overview')) {
    return 'character_or_lore_overview';
  }
  if (matchedTypes.has('quest')) {
    return 'quest';
  }
  if (matchedTypes.has('book')) {
    return 'book';
  }
  if (matchedTypes.has('weapon')) {
    return 'weapon';
  }
  if (matchedTypes.has('artifact')) {
    return 'artifact';
  }
  if (matchedTypes.has('item')) {
    return 'item';
  }

  return 'unknown';
}

function classifyFandomSection(
  ctx: PageContext,
  signals: SectionProvenanceSignals,
): ProvenanceDecision {
  const heading = normalizeInlineText(signals.heading);
  const parentHeading = signals.parentHeading
    ? normalizeInlineText(signals.parentHeading)
    : null;

  // 1. Notes / Trivia / Etymology / Metadata: ALWAYS wiki_notes_trivia (even if citing version text edits)
  if (
    FANDOM_NOTES_TRIVIA_HEADINGS.test(heading) ||
    (parentHeading !== null && FANDOM_NOTES_TRIVIA_HEADINGS.test(parentHeading))
  ) {
    return {
      provenance: 'wiki_notes_trivia',
      reason: 'fandom:notes_trivia_section',
      downgraded: false,
    };
  }

  // 2. Editorial overview sections: ALWAYS wiki_editorial (even with embedded blockquotes)
  if (
    FANDOM_EDITORIAL_HEADINGS.test(heading) ||
    (parentHeading !== null && FANDOM_EDITORIAL_HEADINGS.test(parentHeading))
  ) {
    return {
      provenance: 'wiki_editorial',
      reason: 'fandom:editorial_section',
      downgraded: false,
    };
  }

  // On character/location/lore overview or unknown pages, "Story" is an editorial summary, never L1
  if (
    (/^story$/i.test(heading) || (parentHeading && /^story$/i.test(parentHeading))) &&
    (ctx.pageType === 'character_or_lore_overview' || ctx.pageType === 'unknown')
  ) {
    return {
      provenance: 'wiki_editorial',
      reason: 'fandom:editorial_section',
      downgraded: false,
    };
  }

  // 3. Lead sections are always conservative editorial summaries
  if (signals.level === 0) {
    return {
      provenance: 'wiki_editorial',
      reason: 'fandom:editorial_section',
      downgraded: false,
    };
  }

  // 4. Deterministic `.dialogue` block (after `.audio-button` stripping)
  if (signals.hasDialogueBlock) {
    if (
      signals.dialogueTextRatio < FANDOM_MIN_DIALOGUE_TEXT_RATIO ||
      signals.hasEditorialAnnotationMarkers ||
      signals.hasPreBlock
    ) {
      return {
        provenance: 'wiki_editorial',
        reason: 'fandom:editorial_section',
        downgraded: true,
      };
    }
    return {
      provenance: 'ingame_text_transcribed',
      reason: 'fandom:dialogue_block',
      downgraded: false,
    };
  }

  // 5. Canonical lore blocks (Book / Weapon / Artifact / Item)
  if (ctx.pageType === 'book') {
    const isExcludedHeading =
      FANDOM_BOOK_NON_LORE_HEADINGS.test(heading) ||
      (parentHeading !== null &&
        FANDOM_BOOK_NON_LORE_HEADINGS.test(parentHeading));

    if (!isExcludedHeading) {
      if (signals.hasEditorialAnnotationMarkers || signals.hasPreBlock) {
        return {
          provenance: 'wiki_editorial',
          reason: 'fandom:editorial_section',
          downgraded: true,
        };
      }
      if (
        signals.hasTranscludedBookBody ||
        /^(?:vol\.?|volume|chapter|part|prologue|epilogue|preface|foreword|afterword|postscript|text|content|description|book|folio|act|entry|letter|diary|poem|song|tale)\b/i.test(
          heading,
        ) ||
        (parentHeading !== null &&
          /^(?:vol\.?|volume|chapter|part|text|content|book|folio)\b/i.test(
            parentHeading,
          ))
      ) {
        return {
          provenance: 'ingame_text_transcribed',
          reason: 'fandom:canonical_lore_block',
          downgraded: false,
        };
      }
    }
  }

  if (
    ctx.pageType === 'weapon' ||
    ctx.pageType === 'artifact' ||
    ctx.pageType === 'item'
  ) {
    const matchesCanonicalHeading =
      FANDOM_ITEM_CANONICAL_LORE_HEADINGS.test(heading) ||
      (parentHeading !== null &&
        FANDOM_ITEM_CANONICAL_LORE_HEADINGS.test(parentHeading));

    if (matchesCanonicalHeading) {
      if (signals.hasEditorialAnnotationMarkers || signals.hasPreBlock) {
        return {
          provenance: 'wiki_editorial',
          reason: 'fandom:editorial_section',
          downgraded: true,
        };
      }
      return {
        provenance: 'ingame_text_transcribed',
        reason: 'fandom:canonical_lore_block',
        downgraded: false,
      };
    }
  }

  // 6. Default conservative fallback
  return {
    provenance: 'unclassified',
    reason: 'core:default_conservative_unclassified',
    downgraded: false,
  };
}

function classifyBwikiSection(
  ctx: PageContext,
  signals: SectionProvenanceSignals,
): ProvenanceDecision {
  const heading = normalizeInlineText(signals.heading);
  const parentHeading = signals.parentHeading
    ? normalizeInlineText(signals.parentHeading)
    : null;

  const hasMixedDowngradeSignal =
    signals.hasPreBlock || signals.hasEditorialAnnotationMarkers;

  // 1. Forced editorial guard for Beilu Library overview pages & legitimate unreleased summary list pages
  if (ctx.hasBeiluBreadcrumb || ctx.isUnreleasedSummaryPage) {
    return {
      provenance: 'wiki_editorial',
      reason: 'bwiki:editorial_or_mixed_downgrade',
      downgraded: hasMixedDowngradeSignal,
    };
  }

  // 2. Universal BWIKI negative guard: any <pre> mixed block or editorial note triggers forced downgrade
  if (hasMixedDowngradeSignal) {
    return {
      provenance: 'wiki_editorial',
      reason: 'bwiki:editorial_or_mixed_downgrade',
      downgraded: true,
    };
  }

  // 3. Notes / Trivia / Metadata sections
  if (
    BWIKI_NOTES_TRIVIA_HEADINGS.test(heading) ||
    (parentHeading !== null && BWIKI_NOTES_TRIVIA_HEADINGS.test(parentHeading))
  ) {
    return {
      provenance: 'wiki_notes_trivia',
      reason: 'bwiki:notes_trivia_section',
      downgraded: false,
    };
  }

  // 4. Lead section is always conservative editorial
  if (signals.level === 0) {
    return {
      provenance: 'wiki_editorial',
      reason: 'bwiki:editorial_or_mixed_downgrade',
      downgraded: false,
    };
  }

  // 5. Explicit editorial sections ALWAYS stay wiki_editorial (even on book/quest/weapon pages)
  if (
    BWIKI_EDITORIAL_HEADINGS.test(heading) ||
    (parentHeading !== null && BWIKI_EDITORIAL_HEADINGS.test(parentHeading))
  ) {
    return {
      provenance: 'wiki_editorial',
      reason: 'bwiki:editorial_or_mixed_downgrade',
      downgraded: false,
    };
  }

  // 6. Quest dialogue sections (quest pages -> quest plot/dialogue headings)
  if (
    ctx.pageType === 'quest' &&
    (BWIKI_QUEST_DIALOGUE_HEADINGS.test(heading) ||
      (parentHeading !== null &&
        BWIKI_QUEST_DIALOGUE_HEADINGS.test(parentHeading)))
  ) {
    return {
      provenance: 'ingame_text_transcribed',
      reason: 'bwiki:quest_dialogue',
      downgraded: false,
    };
  }

  // 7. Book volumes (book pages -> H2/H3 volume sections)
  if (ctx.pageType === 'book') {
    const isExcluded =
      BWIKI_BOOK_NON_LORE_HEADINGS.test(heading) ||
      (parentHeading !== null &&
        BWIKI_BOOK_NON_LORE_HEADINGS.test(parentHeading));

    if (!isExcluded && signals.rawText.trim().length > 0) {
      return {
        provenance: 'ingame_text_transcribed',
        reason: 'bwiki:canonical_lore_block',
        downgraded: false,
      };
    }
  }

  // 8. Weapon / Artifact / Item canonical story & description sections
  if (
    ctx.pageType === 'weapon' ||
    ctx.pageType === 'artifact' ||
    ctx.pageType === 'item'
  ) {
    const matchesCanonical =
      BWIKI_ITEM_CANONICAL_LORE_HEADINGS.test(heading) ||
      (parentHeading !== null &&
        BWIKI_ITEM_CANONICAL_LORE_HEADINGS.test(parentHeading));

    if (matchesCanonical) {
      return {
        provenance: 'ingame_text_transcribed',
        reason: 'bwiki:canonical_lore_block',
        downgraded: false,
      };
    }
  }

  // 8b. BWIKI playable character story section (`==角色故事==`, already guarded by negative checks above)
  const isBwikiPlayableCharacterPage = ctx.categories.some((c) =>
    /^(?:角色|五星角色|四星角色|可操控角色)$/.test(normalizeInlineText(c)),
  );
  if (
    ctx.pageType === 'character_or_lore_overview' &&
    isBwikiPlayableCharacterPage &&
    signals.level === 2 &&
    /^角色故事$/.test(heading) &&
    (signals.hasDialogueBranches ||
      /(?:角色详细|角色故事[1-5一二三四五])/.test(signals.rawText))
  ) {
    return {
      provenance: 'ingame_text_transcribed',
      reason: 'bwiki:canonical_lore_block',
      downgraded: false,
    };
  }

  // 9. Default conservative fallback
  return {
    provenance: 'unclassified',
    reason: 'core:default_conservative_unclassified',
    downgraded: false,
  };
}

/**
 * Deterministic conservative provenance classifier.
 * Guarantees 0% false-positive L1 (`ingame_text_transcribed`) rate on
 * editorial, trivia, and mixed commentary blocks.
 */
export function classifySectionProvenance(
  ctx: PageContext,
  signals: SectionProvenanceSignals,
): ProvenanceDecision {
  return ctx.sourceSite === 'bwiki'
    ? classifyBwikiSection(ctx, signals)
    : classifyFandomSection(ctx, signals);
}
