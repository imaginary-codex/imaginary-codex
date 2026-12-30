# Contributing to `imaginary-codex`

Thank you for your interest in contributing to `imaginary-codex`! Contributions that improve lore parsing accuracy, cross-language discovery, documentation, or test coverage are welcome.

## Development Setup

### Prerequisites

- Node.js `>= 20.0.0`
- npm (included with Node.js)

### Local Commands

```bash
npm ci
npm run check      # TypeScript typecheck + offline Vitest test suite
npm run build      # Compile TypeScript to dist/
npm pack --dry-run # Verify package contents before publishing
```

### Code & Repository Conventions

- **Line endings**: Follow `.gitattributes` (LF for source, docs, JSON, and YAML files).
- **Schema compatibility**: `schemas/v1/` contracts are strictly backward-compatible within `v1.x`. Additive optional fields are allowed; breaking removals or semantic changes belong to a future major version (`schemas/v2/`).
- **Tests**: Unit tests must run offline without live network requests. Use small synthetic fixtures in `tests/fixtures/` rather than real wiki HTML dumps.
- **Documentation & prompts**: Keep MCP tool descriptions, schemas, and `skills/lore-research/SKILL.md` concise, accurate, and free of redundant boilerplate.

## Content & Request Etiquette Rules

To protect contributors, users, and upstream community wikis, pull requests that violate any of the following rules will be declined:

1. **No leaked, unreleased, or datamined data**: Do not submit beta content, unreleased story details, or datamined game text/tables.
2. **No copyrighted game text or wiki dumps**: Do not commit full in-game dialogue, books, character stories, game assets, or archived wiki page snapshots to the repository.
3. **No header spoofing or rate-limit bypasses**: Do not modify HTTP requests to impersonate browser User-Agent strings, forge `Referer`/`Origin` headers, circumvent site access controls, or weaken built-in rate limiting and circuit breakers.
4. **No bulk scraping features**: `imaginary-codex` is designed for local, on-demand lore research—not full-site crawling, bulk export, or multi-user proxy hosting.

## Submitting a Pull Request

1. Fork the repository and create a topic branch from `main`.
2. Make focused, well-tested changes and verify `npm run check && npm run build` passes locally.
3. Open a pull request describing the motivation, changes, and verification steps.

By submitting a contribution to this repository, you agree that your contribution is licensed under the [Apache License, Version 2.0](./LICENSE), consistent with Section 5 of the license.
