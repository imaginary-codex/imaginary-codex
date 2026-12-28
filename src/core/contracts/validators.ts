import { z } from 'zod';
import {
  ENTRY_TYPES,
  type FindLoreRelationsInput,
  type GetEntryOutlineInput,
  type ReadEntrySectionsInput,
  type SearchLoreInput,
} from './v1.js';

const entryTypesSchema = z
  .array(z.enum(ENTRY_TYPES))
  .min(1)
  .max(8)
  .refine((items) => new Set(items).size === items.length, {
    message: 'entry_types must not contain duplicate values',
  })
  .optional();

export const searchLoreInputSchema = z
  .object({
    query: z.string().trim().min(1).max(200),
    lang: z.enum(['zh', 'en', 'both']).optional(),
    limit: z.number().int().min(1).max(15).optional(),
    include_top_outline: z.boolean().optional(),
    entry_types: entryTypesSchema,
  })
  .strict();

export const getEntryOutlineInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    source: z.enum(['bwiki', 'fandom']),
    include_cross_lang: z.boolean().optional(),
    filter_keyword: z.string().trim().min(1).max(100).optional(),
    include_h3: z.boolean().optional(),
  })
  .strict();

export const readEntrySectionsInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    source: z.enum(['bwiki', 'fandom']),
    section_ids: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(10)
      .optional(),
    section_headings: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(10)
      .optional(),
    keyword: z.string().trim().min(1).max(100).optional(),
    cursor: z.string().trim().min(1).max(256).optional(),
    max_tokens: z.number().int().min(500).max(6000).optional(),
    include_citations: z.boolean().optional(),
    include_change_history: z.boolean().optional(),
    include_internal_links: z.boolean().optional(),
    max_bytes: z.number().int().min(2048).max(24576).optional(),
    auto_expand_short_entry: z.boolean().optional(),
  })
  .strict();

export const findLoreRelationsInputSchema = z
  .object({
    entity: z.string().trim().min(1).max(200),
    co_entity: z.string().trim().min(1).max(200).optional(),
    lang: z.enum(['zh', 'en', 'both']).optional(),
    entry_types: entryTypesSchema,
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string };

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const loc = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${loc}${issue.message}`;
    })
    .join('; ');
}

export function validateSearchLoreInput(
  raw: unknown,
): ValidationResult<SearchLoreInput> {
  const parsed = searchLoreInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }
  return { ok: true, value: parsed.data };
}

export function validateGetEntryOutlineInput(
  raw: unknown,
): ValidationResult<GetEntryOutlineInput> {
  const parsed = getEntryOutlineInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }
  return { ok: true, value: parsed.data };
}

export function validateReadEntrySectionsInput(
  raw: unknown,
): ValidationResult<ReadEntrySectionsInput> {
  const parsed = readEntrySectionsInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }
  const data = parsed.data;
  const hasSelector =
    (data.section_ids !== undefined && data.section_ids.length > 0) ||
    (data.section_headings !== undefined && data.section_headings.length > 0) ||
    data.keyword !== undefined ||
    data.cursor !== undefined;
  if (!hasSelector) {
    return {
      ok: false,
      message:
        'Missing required section selector: provide at least one of `section_ids` (e.g. ["__lead__"] or ["s1"]), `section_headings` (e.g. ["History"]), `keyword`, or `cursor`. Use `section_ids: ["__lead__"]` for an entry overview or call `get_entry_outline` first.',
    };
  }
  return { ok: true, value: data };
}

export function validateFindLoreRelationsInput(
  raw: unknown,
): ValidationResult<FindLoreRelationsInput> {
  const parsed = findLoreRelationsInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }
  return { ok: true, value: parsed.data };
}
