#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createEnvelope,
  type EntryType,
  type FindLoreRelationsInput,
  type GetEntryOutlineInput,
  type ReadEntrySectionsInput,
  type SearchLoreInput,
  type SourceSite,
  type ToolName,
} from '../core/contracts/v1.js';
import { DEFAULT_PACKAGE_VERSION } from '../core/http/http-client.js';
import { LoreService } from '../core/service/lore-service.js';
import { startStdioMcpServer } from './server.js';

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatHelp(): string {
  return [
    `imaginary-codex v${DEFAULT_PACKAGE_VERSION} — Bilingual Genshin Impact lore research MCP server & JSON CLI`,
    '',
    'Usage:',
    '  imaginary-codex                          Start the stdio MCP server (default)',
    '  imaginary-codex doctor                   Check BWIKI / Fandom connectivity, proxy, and cache status',
    '  imaginary-codex cache stats              Display local file cache statistics',
    '  imaginary-codex cache clear              Clear all local cached wiki entries',
    '  imaginary-codex --version                Print version',
    '  imaginary-codex --help                   Show this help message',
    '',
    'Stateless JSON CLI Subcommands (for sandboxed / shell-only agents):',
    '  imaginary-codex search <query> [--lang both|zh|en] [--limit N] [--types book,item] [--no-preview] [--json]',
    '  imaginary-codex outline <title> --source bwiki|fandom [--filter <kw>] [--include-h3|--no-h3] [--no-cross-lang] [--json]',
    '  imaginary-codex read <title> --source bwiki|fandom (--sections s1,s2 | --headings H1,H2 | --heading <exact> | --keyword <kw> | --cursor <c>) [--max-tokens N] [--max-bytes N] [--no-citations] [--change-history] [--internal-links] [--no-auto-expand] [--json]',
    '  imaginary-codex relations <entity> [--co-entity <entity2>] [--lang both|zh|en] [--types book,item] [--limit N] [--json]',
    '',
    'Environment Variables:',
    '  IMAGINARY_CODEX_SOURCES=both|zh|en        Select active wiki sources (default: both)',
    '  IMAGINARY_CODEX_FANDOM_TIMEOUT_MS=<ms>    Fandom request timeout in ms (default: 6500)',
    '  IMAGINARY_CODEX_CACHE_DIR=<path>          Override local JSON cache directory',
    '  IMAGINARY_CODEX_CACHE_DISABLE=1           Disable local disk caching',
    '  HTTPS_PROXY / HTTP_PROXY / NO_PROXY       Standard proxy settings',
  ].join('\n');
}

interface ParsedCliArgs {
  positionals: string[];
  values: Map<string, string[]>;
  flags: Set<string>;
}

function parseCliFlags(
  args: string[],
  valueFlags: Set<string>,
  booleanFlags: Set<string>,
): { ok: true; parsed: ParsedCliArgs } | { ok: false; message: string } {
  const positionals: string[] = [];
  const values = new Map<string, string[]>();
  const flags = new Set<string>();

  const pushValue = (key: string, val: string) => {
    const existing = values.get(key);
    if (existing) {
      existing.push(val);
    } else {
      values.set(key, [val]);
    }
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('-') && !token.startsWith('--') && token.length > 1) {
      return {
        ok: false,
        message: `Unknown flag "${token}". Use long "--flag" options; run "imaginary-codex --help" for valid options.`,
      };
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const key = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    if (booleanFlags.has(key)) {
      if (inlineVal !== undefined) {
        return {
          ok: false,
          message: `Flag "${key}" does not accept a value.`,
        };
      }
      flags.add(key);
      continue;
    }

    if (valueFlags.has(key)) {
      let val = inlineVal;
      if (val === undefined) {
        if (i + 1 >= args.length) {
          return {
            ok: false,
            message: `Flag "${key}" requires a value.`,
          };
        }
        val = args[++i]!;
      }
      pushValue(key, val);
      continue;
    }

    return {
      ok: false,
      message: `Unknown flag "${key}". Run "imaginary-codex --help" for valid options.`,
    };
  }

  return { ok: true, parsed: { positionals, values, flags } };
}

function parseIntegerFlag(
  values: Map<string, string[]>,
  flag: string,
): { ok: true; value?: number } | { ok: false; message: string } {
  const list = values.get(flag);
  if (!list || list.length === 0) {
    return { ok: true };
  }
  const raw = list[list.length - 1]!.trim();
  if (!/^-?\d+$/.test(raw)) {
    return {
      ok: false,
      message: `Flag "${flag}" must be an integer (received "${raw}").`,
    };
  }
  return { ok: true, value: Number.parseInt(raw, 10) };
}

function parseCommaListFlag(
  values: Map<string, string[]>,
  flagNames: string[],
): { ok: true; items?: string[] } | { ok: false; message: string } {
  let provided = false;
  const out: string[] = [];
  for (const name of flagNames) {
    const list = values.get(name);
    if (!list || list.length === 0) {
      continue;
    }
    provided = true;
    for (const raw of list) {
      const parts = raw
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length === 0) {
        return {
          ok: false,
          message: `Flag "${name}" must not be empty.`,
        };
      }
      out.push(...parts);
    }
  }
  return { ok: true, ...(provided ? { items: out } : {}) };
}

function emitInvalidCliEnvelope(
  io: { stdout: (line: string) => void },
  tool: ToolName,
  message: string,
): number {
  const envelope = createEnvelope({
    tool,
    data: null,
    error: {
      code: 'INVALID_INPUT',
      source: null,
      message,
      retryable: false,
    },
  });
  io.stdout(JSON.stringify(envelope));
  return 1;
}

async function runToolSubcommand(
  command: 'search' | 'outline' | 'read' | 'relations',
  rest: string[],
  io: { stdout: (line: string) => void },
  serviceFactory: () => LoreService,
): Promise<number> {
  if (rest.includes('--help') || rest.includes('-h')) {
    io.stdout(formatHelp());
    return 0;
  }

  if (command === 'search') {
    const parsed = parseCliFlags(
      rest,
      new Set(['--lang', '--limit', '--types', '--entry-types']),
      new Set(['--json', '--no-preview']),
    );
    if (!parsed.ok) {
      return emitInvalidCliEnvelope(io, 'search_lore', parsed.message);
    }
    const { positionals, values, flags } = parsed.parsed;
    const query = positionals.join(' ').trim();
    const limitRes = parseIntegerFlag(values, '--limit');
    if (!limitRes.ok) {
      return emitInvalidCliEnvelope(io, 'search_lore', limitRes.message);
    }
    const langRaw = values.get('--lang')?.at(-1)?.trim();
    const typesRes = parseCommaListFlag(values, ['--types', '--entry-types']);
    if (!typesRes.ok) {
      return emitInvalidCliEnvelope(io, 'search_lore', typesRes.message);
    }

    const input: SearchLoreInput = {
      query,
      ...(langRaw !== undefined ? { lang: langRaw as SearchLoreInput['lang'] } : {}),
      ...(limitRes.value !== undefined ? { limit: limitRes.value } : {}),
      ...(flags.has('--no-preview') ? { include_top_outline: false } : {}),
      ...(typesRes.items ? { entry_types: typesRes.items as EntryType[] } : {}),
    };
    const result = await serviceFactory().searchLore(input);
    io.stdout(JSON.stringify(result));
    return result.error === null ? 0 : 1;
  }

  if (command === 'outline') {
    const parsed = parseCliFlags(
      rest,
      new Set(['--source', '--filter', '--filter-keyword']),
      new Set(['--json', '--include-h3', '--no-h3', '--no-cross-lang']),
    );
    if (!parsed.ok) {
      return emitInvalidCliEnvelope(io, 'get_entry_outline', parsed.message);
    }
    const { positionals, values, flags } = parsed.parsed;
    if (flags.has('--include-h3') && flags.has('--no-h3')) {
      return emitInvalidCliEnvelope(
        io,
        'get_entry_outline',
        'Cannot pass both "--include-h3" and "--no-h3".',
      );
    }
    const title = positionals.join(' ').trim();
    const sourceRaw = values.get('--source')?.at(-1)?.trim();
    const filterRaw =
      values.get('--filter-keyword')?.at(-1) ?? values.get('--filter')?.at(-1);

    const input: GetEntryOutlineInput = {
      title,
      source: (sourceRaw ?? '') as SourceSite,
      ...(filterRaw !== undefined ? { filter_keyword: filterRaw } : {}),
      ...(flags.has('--include-h3')
        ? { include_h3: true }
        : flags.has('--no-h3')
          ? { include_h3: false }
          : {}),
      ...(flags.has('--no-cross-lang') ? { include_cross_lang: false } : {}),
    };
    const result = await serviceFactory().getEntryOutline(input);
    io.stdout(JSON.stringify(result));
    return result.error === null ? 0 : 1;
  }

  if (command === 'read') {
    const parsed = parseCliFlags(
      rest,
      new Set([
        '--source',
        '--section',
        '--sections',
        '--section-id',
        '--section-ids',
        '--headings',
        '--section-headings',
        '--heading',
        '--keyword',
        '--cursor',
        '--max-tokens',
        '--max-bytes',
      ]),
      new Set([
        '--json',
        '--no-citations',
        '--change-history',
        '--internal-links',
        '--no-auto-expand',
      ]),
    );
    if (!parsed.ok) {
      return emitInvalidCliEnvelope(io, 'read_entry_sections', parsed.message);
    }
    const { positionals, values, flags } = parsed.parsed;
    const maxTokensRes = parseIntegerFlag(values, '--max-tokens');
    if (!maxTokensRes.ok) {
      return emitInvalidCliEnvelope(
        io,
        'read_entry_sections',
        maxTokensRes.message,
      );
    }
    const maxBytesRes = parseIntegerFlag(values, '--max-bytes');
    if (!maxBytesRes.ok) {
      return emitInvalidCliEnvelope(
        io,
        'read_entry_sections',
        maxBytesRes.message,
      );
    }

    const title = positionals.join(' ').trim();
    const sourceRaw = values.get('--source')?.at(-1)?.trim();
    const sectionIdsRes = parseCommaListFlag(values, [
      '--section',
      '--sections',
      '--section-id',
      '--section-ids',
    ]);
    if (!sectionIdsRes.ok) {
      return emitInvalidCliEnvelope(
        io,
        'read_entry_sections',
        sectionIdsRes.message,
      );
    }
    const headingsCommaRes = parseCommaListFlag(values, [
      '--headings',
      '--section-headings',
    ]);
    if (!headingsCommaRes.ok) {
      return emitInvalidCliEnvelope(
        io,
        'read_entry_sections',
        headingsCommaRes.message,
      );
    }
    const exactHeadingValues = values.get('--heading') ?? [];
    if (exactHeadingValues.some((h) => h.trim().length === 0)) {
      return emitInvalidCliEnvelope(
        io,
        'read_entry_sections',
        'Flag "--heading" must not be empty.',
      );
    }
    const exactHeadings = exactHeadingValues.map((h) => h.trim());
    const mergedHeadings = [...(headingsCommaRes.items ?? []), ...exactHeadings];
    const keyword = values.get('--keyword')?.at(-1);
    const cursor = values.get('--cursor')?.at(-1);

    const input: ReadEntrySectionsInput = {
      title,
      source: (sourceRaw ?? '') as SourceSite,
      ...(sectionIdsRes.items ? { section_ids: sectionIdsRes.items } : {}),
      ...(mergedHeadings.length > 0 ? { section_headings: mergedHeadings } : {}),
      ...(keyword !== undefined ? { keyword } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(maxTokensRes.value !== undefined
        ? { max_tokens: maxTokensRes.value }
        : {}),
      ...(maxBytesRes.value !== undefined
        ? { max_bytes: maxBytesRes.value }
        : {}),
      ...(flags.has('--no-citations') ? { include_citations: false } : {}),
      ...(flags.has('--change-history') ? { include_change_history: true } : {}),
      ...(flags.has('--internal-links') ? { include_internal_links: true } : {}),
      ...(flags.has('--no-auto-expand')
        ? { auto_expand_short_entry: false }
        : {}),
    };
    const result = await serviceFactory().readEntrySections(input);
    io.stdout(JSON.stringify(result));
    return result.error === null ? 0 : 1;
  }

  // command === 'relations'
  const parsed = parseCliFlags(
    rest,
    new Set(['--co-entity', '--lang', '--limit', '--types', '--entry-types']),
    new Set(['--json']),
  );
  if (!parsed.ok) {
    return emitInvalidCliEnvelope(io, 'find_lore_relations', parsed.message);
  }
  const { positionals, values } = parsed.parsed;
  const limitRes = parseIntegerFlag(values, '--limit');
  if (!limitRes.ok) {
    return emitInvalidCliEnvelope(io, 'find_lore_relations', limitRes.message);
  }
  const entity = positionals.join(' ').trim();
  const coEntity = values.get('--co-entity')?.at(-1);
  const langRaw = values.get('--lang')?.at(-1)?.trim();
  const typesRes = parseCommaListFlag(values, ['--types', '--entry-types']);
  if (!typesRes.ok) {
    return emitInvalidCliEnvelope(io, 'find_lore_relations', typesRes.message);
  }

  const input: FindLoreRelationsInput = {
    entity,
    ...(coEntity !== undefined ? { co_entity: coEntity } : {}),
    ...(langRaw !== undefined
      ? { lang: langRaw as FindLoreRelationsInput['lang'] }
      : {}),
    ...(limitRes.value !== undefined ? { limit: limitRes.value } : {}),
    ...(typesRes.items ? { entry_types: typesRes.items as EntryType[] } : {}),
  };
  const result = await serviceFactory().findLoreRelations(input);
  io.stdout(JSON.stringify(result));
  return result.error === null ? 0 : 1;
}

export async function runCli(
  argv: string[],
  io: {
    stdout: (line: string) => void;
    stderr: (line: string) => void;
  } = {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  },
  serviceFactory: () => LoreService = () => new LoreService(),
): Promise<number> {
  const [command, subcommand] = argv;

  if (!command) {
    await startStdioMcpServer({ service: serviceFactory() });
    return 0;
  }

  if (command === '--help' || command === '-h' || command === 'help') {
    io.stdout(formatHelp());
    return 0;
  }

  if (command === '--version' || command === '-v') {
    io.stdout(DEFAULT_PACKAGE_VERSION);
    return 0;
  }

  if (
    command === 'search' ||
    command === 'outline' ||
    command === 'read' ||
    command === 'relations'
  ) {
    return runToolSubcommand(command, argv.slice(1), io, serviceFactory);
  }

  if (command === 'doctor') {
    const service = serviceFactory();
    const report = await service.runDoctor();

    io.stdout(`imaginary-codex doctor (v${DEFAULT_PACKAGE_VERSION})`);
    io.stdout(`  Node.js:            ${report.nodeVersion}`);
    io.stdout(`  Configured sources: ${report.configuredSources}`);
    io.stdout(`  Fandom timeout:     ${report.fandomTimeoutMs} ms`);
    io.stdout(
      `  Proxy env:          HTTPS_PROXY=${report.proxyDetected.httpsProxy ? 'set' : 'unset'}, HTTP_PROXY=${report.proxyDetected.httpProxy ? 'set' : 'unset'}, NO_PROXY=${report.proxyDetected.noProxy ? 'set' : 'unset'}`,
    );
    io.stdout(
      `  Cache:              ${report.cache.ok ? 'OK' : 'ERROR'} — ${report.cache.message}`,
    );
    io.stdout(
      `  BWIKI (zh):         ${report.probes.bwiki.ok ? 'OK' : 'UNAVAILABLE'} (${report.probes.bwiki.latencyMs} ms) — ${report.probes.bwiki.message}`,
    );
    io.stdout(
      `  Fandom (en):        ${report.probes.fandom.ok ? 'OK' : 'UNAVAILABLE'} (${report.probes.fandom.latencyMs} ms) — ${report.probes.fandom.message}`,
    );
    io.stdout('');
    io.stdout(
      `Recommendation: IMAGINARY_CODEX_SOURCES=${report.recommendedSources}`,
    );
    io.stdout(`  ${report.recommendationReason}`);

    if (!report.probes.fandom.ok || !report.probes.bwiki.ok || !report.cache.ok) {
      io.stdout('');
      io.stdout('Troubleshooting:');
      if (!report.probes.fandom.ok) {
        io.stdout(
          '  - Fandom unreachable: set HTTPS_PROXY / HTTP_PROXY if needed, or raise IMAGINARY_CODEX_FANDOM_TIMEOUT_MS (default: 6500).',
        );
      }
      if (!report.probes.bwiki.ok) {
        io.stdout(
          '  - BWIKI unavailable: wait a few minutes and retry, or check NO_PROXY so wiki.biligame.com is not misrouted.',
        );
      }
      if (!report.cache.ok) {
        io.stdout(
          '  - Cache not writable: set IMAGINARY_CODEX_CACHE_DIR=<writable-path> (or IMAGINARY_CODEX_CACHE_DISABLE=1 for memory-only mode).',
        );
      }
    }

    return report.probes.bwiki.ok || report.probes.fandom.ok ? 0 : 1;
  }

  if (command === 'cache') {
    const service = serviceFactory();

    if (subcommand === 'stats') {
      const stats = await service.getCacheStats();
      io.stdout(`imaginary-codex cache stats`);
      io.stdout(`  Enabled:     ${stats.enabled ? 'yes' : 'no'} (mode: ${stats.mode}, schema: ${stats.schemaVersion})`);
      io.stdout(`  Directory:   ${stats.cacheDir}`);
      io.stdout(`  Entries:     ${stats.entryCount} (pages: ${stats.byNamespace.pages.count}, search: ${stats.byNamespace.search.count}, relations: ${stats.byNamespace.relations.count})`);
      io.stdout(
        `  Size:        ${formatBytes(stats.totalBytes)} / ${formatBytes(stats.maxBytes)}`,
      );
      return 0;
    }

    if (subcommand === 'clear') {
      const cleared = await service.clearCache();
      io.stdout(
        `Cleared ${cleared.removedEntries} cached entries (${formatBytes(cleared.freedBytes)}) from ${cleared.cacheDir}.`,
      );
      return 0;
    }

    io.stderr(
      `Unknown cache subcommand: "${subcommand ?? ''}". Use "cache stats" or "cache clear".`,
    );
    return 1;
  }

  io.stderr(`Unknown command: "${command}". Run "imaginary-codex --help" for usage.`);
  return 1;
}

function isDirectCliInvocation(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const resolvedEntry = fs.realpathSync(entryArg);
    const resolvedSelf = fs.realpathSync(fileURLToPath(import.meta.url));
    return resolvedEntry === resolvedSelf;
  } catch {
    return import.meta.url === pathToFileURL(entryArg).href;
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2))
    .then((exitCode) => {
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    })
    .catch((err) => {
      console.error(
        `imaginary-codex fatal error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    });
}
