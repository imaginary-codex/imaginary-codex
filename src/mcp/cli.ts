#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
    `imaginary-codex v${DEFAULT_PACKAGE_VERSION} — Bilingual Genshin Impact lore research MCP server`,
    '',
    'Usage:',
    '  imaginary-codex                Start the stdio MCP server (default)',
    '  imaginary-codex doctor         Check BWIKI / Fandom connectivity, proxy, and cache status',
    '  imaginary-codex cache stats    Display local file cache statistics',
    '  imaginary-codex cache clear    Clear all local cached wiki entries',
    '  imaginary-codex --version      Print version',
    '  imaginary-codex --help         Show this help message',
    '',
    'Environment Variables:',
    '  IMAGINARY_CODEX_SOURCES=both|zh|en        Select active wiki sources (default: both)',
    '  IMAGINARY_CODEX_FANDOM_TIMEOUT_MS=<ms>    Fandom request timeout in ms (default: 6500)',
    '  IMAGINARY_CODEX_CACHE_DIR=<path>          Override local JSON cache directory',
    '  IMAGINARY_CODEX_CACHE_DISABLE=1           Disable local disk caching',
    '  HTTPS_PROXY / HTTP_PROXY / NO_PROXY       Standard proxy settings',
  ].join('\n');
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
