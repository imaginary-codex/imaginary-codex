import { z } from 'zod';
import type {
  GetEntryOutlineInput,
  ReadEntrySectionsInput,
  SearchLoreInput,
} from './v1.js';

export const searchLoreInputSchema = z
  .object({
    query: z.string().trim().min(1).max(200),
    lang: z.enum(['zh', 'en', 'both']).optional(),
    limit: z.number().int().min(1).max(15).optional(),
    include_top_outline: z.boolean().optional(),
  })
  .strict();

export const getEntryOutlineInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    source: z.enum(['bwiki', 'fandom']),
    include_cross_lang: z.boolean().optional(),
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
    keyword: z.string().trim().min(1).max(100).optional(),
    cursor: z.string().trim().min(1).max(256).optional(),
    max_tokens: z.number().int().min(1).optional(),
    include_citations: z.boolean().optional(),
    include_change_history: z.boolean().optional(),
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
    data.keyword !== undefined ||
    data.cursor !== undefined;
  if (!hasSelector) {
    return {
      ok: false,
      message:
        'Provide at least one of `section_ids`, `keyword`, or `cursor`. Call `get_entry_outline` first to select specific sections.',
    };
  }
  return { ok: true, value: data };
}
