import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  assertDshFinalTreeAllowlist,
  detectDshPiAiProtocol,
  discoverDshRuntime,
  generateDshPatchList,
  isDshJsExpr,
  parseDshConfigYaml,
  parseDshJsonStream,
  pathExistsOrInsideAsar,
  type DshPluginEntry,
} from '../eval/adapters/dsh.js';
import {
  assertIsolatedHermesHome,
  buildHermesConfigObject,
  buildHermesDotEnvContent,
  discoverHermesRuntime,
  findSelfGeneratedSkillFiles,
  parseHermesStreamJson,
  parseHermesVersionFingerprint,
} from '../eval/adapters/hermes.js';
import type { HarnessAdapter } from '../eval/adapters/types.js';
import { runContractSentinelForSlots } from '../eval/sentinel.js';
import type {
  ContractCheckResult,
  EvalSlotConfig,
  HarnessVersionInfo,
} from '../eval/types.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_DSH_DEFAULT_YAML = `
- id: tool-plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager/tools'
  disabled: true
- id: plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager'
  disabled: !!js "!ctx.get('profileContext')"
- id: auxiliary-model
  name: '@deepseek-ai/dsh-auxiliary-model'
- id: auxiliary-model-session-title
  name: '@deepseek-ai/dsh-auxiliary-model/slot'
- id: session-title
  name: '@deepseek-ai/dsh-session-title'
- id: session-title-llm
  name: '@deepseek-ai/dsh-session-title-first-prompt-llm'
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-official
    model: deepseek-flash
- id: session-telemetry-otel
  name: '@deepseek-ai/dsh-session-telemetry-otel'
- id: tool-bash
  name: '@deepseek-ai/dsh-tool-bash'
  disabled: !!js process.platform === 'win32'
- id: tool-pwsh
  name: '@deepseek-ai/dsh-tool-pwsh'
  disabled: !!js process.platform !== 'win32'
- id: tool-jobs
  name: '@deepseek-ai/dsh-tool-jobs'
- id: tool-fs
  name: '@deepseek-ai/dsh-tool-fs'
- id: tool-fs-search
  name: '@deepseek-ai/dsh-tool-fs-search'
- id: skill
  name: '@deepseek-ai/dsh-skill'
- id: skill-filesystem
  name: '@deepseek-ai/dsh-skill-filesystem'
- id: tool-skill
  name: '@deepseek-ai/dsh-tool-skill'
- id: upstream-skills
  name: '@deepseek-ai/dsh-upstream-skills'
- id: tool-subagent
  name: '@deepseek-ai/dsh-tool-subagent'
- id: tool-agent-team
  name: '@deepseek-ai/dsh-tool-agent-team'
- id: tool-todo
  name: '@deepseek-ai/dsh-tool-todo'
- id: tool-goal
  name: '@deepseek-ai/dsh-tool-goal'
- id: timeout-policy
  name: '@deepseek-ai/dsh-tool-call-timeout-policy'
- id: tool-result-pruner
  name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
  config:
    thresholdChars: 8192
    headChars: 4096
    tailChars: 1024
- id: web
  name: '@deepseek-ai/dsh-web'
- id: web-search-deepseek
  name: '@deepseek-ai/dsh-web-search-deepseek'
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
- id: mcp-resources
  name: '@deepseek-ai/dsh-mcp-resources'
- id: tools
  name: '@deepseek-ai/dsh-tools'
- id: tool-registry-native
  name: '@deepseek-ai/dsh-tool-registry-native'
- id: tool-registry-ptc
  name: '@deepseek-ai/dsh-tool-registry-ptc'
  disabled: true
`;

function applyMockPatches(
  defaults: DshPluginEntry[],
  patches: Array<Record<string, unknown>>,
): DshPluginEntry[] {
  const result = defaults.map((e) => ({
    ...e,
    config: e.config ? { ...e.config } : undefined,
  }));
  for (const patch of patches) {
    if (Array.isArray(patch.insert)) {
      for (const item of patch.insert as Array<Record<string, unknown>>) {
        result.push({
          id: String(item.id),
          name: String(item.name),
          disabled: item.disabled,
          config: item.config as Record<string, unknown> | undefined,
        });
      }
      continue;
    }
    const target = result.find((e) => e.id === patch.id);
    if (!target) continue;
    if ('disabled' in patch) {
      target.disabled = patch.disabled;
    }
    if (patch.config && typeof patch.config === 'object') {
      target.config = {
        ...(target.config ?? {}),
        ...(patch.config as Record<string, unknown>),
      };
    }
  }
  return result;
}

describe('eval/adapters/hermes', () => {
  it('parses Hermes version fingerprint with commit hash', () => {
    const raw = [
      'Hermes Agent v1.1.1 (2026.9.24) · stable · local 4f19896848cf',
      'Install directory: C:\\example\\hermes-agent',
      'Python: 3.14.9',
    ].join('\n');
    expect(parseHermesVersionFingerprint(raw)).toBe('1.1.1@4f19896848cf');
    expect(parseHermesVersionFingerprint('Hermes Agent v1.2.0')).toBe('1.2.0');
  });

  it('rejects unsafe HERMES_HOME inside default host directory or with sticky active_profile', () => {
    const fakeLocalAppData = makeTempDir('hermes-localappdata-');
    const hostHermes = path.join(fakeLocalAppData, 'hermes');
    const subInsideHost = path.join(hostHermes, 'eval-sandbox');
    fs.mkdirSync(subInsideHost, { recursive: true });

    const env = { LOCALAPPDATA: fakeLocalAppData, HERMES_HOME: hostHermes };
    expect(() => assertIsolatedHermesHome(hostHermes, env)).toThrow(
      /Refusing unsafe HERMES_HOME/,
    );
    expect(() => assertIsolatedHermesHome(subInsideHost, env)).toThrow(
      /Refusing unsafe HERMES_HOME/,
    );

    const safeSandbox = makeTempDir('hermes-safe-sandbox-');
    expect(() => assertIsolatedHermesHome(safeSandbox, env)).not.toThrow();

    fs.writeFileSync(path.join(safeSandbox, 'active_profile'), 'work', 'utf8');
    expect(() => assertIsolatedHermesHome(safeSandbox, env)).toThrow(
      /sticky active_profile/,
    );
  });

  it('discovers committed venv Python from installs/*/facts.json for fast isolated execution', () => {
    const fakeLocal = makeTempDir('hermes-discover-');
    const hermesBin = path.join(fakeLocal, 'hermes', 'bin', 'hermes.exe');
    const venvDir = path.join(fakeLocal, 'hermes', 'installs', 'abc123', 'environments', 'env1', 'venv');
    const pyPath = path.join(
      venvDir,
      process.platform === 'win32' ? 'Scripts' : 'bin',
      process.platform === 'win32' ? 'python.exe' : 'python',
    );
    fs.mkdirSync(path.dirname(hermesBin), { recursive: true });
    fs.mkdirSync(path.dirname(pyPath), { recursive: true });
    fs.writeFileSync(hermesBin, 'bin', 'utf8');
    fs.writeFileSync(pyPath, 'py', 'utf8');
    fs.writeFileSync(
      path.join(fakeLocal, 'hermes', 'installs', 'abc123', 'facts.json'),
      JSON.stringify({ packages: { venv: { environment: venvDir } } }),
      'utf8',
    );

    const runtime = discoverHermesRuntime({ LOCALAPPDATA: fakeLocal });
    expect(runtime.hermesBin).toBe(hermesBin);
    expect(runtime.isolatedCommand).toBe(pyPath);
    expect(runtime.isolatedBaseArgs).toEqual(['-m', 'hermes_cli.main']);
    expect(runtime.usedCommittedVenv).toBe(true);
  });

  it('builds minimal declarative config without _config_version and enforces A/B isolation', () => {
    const baseSlot: EvalSlotConfig = {
      slot_id: 'g3-hermes-a',
      harness_adapter: 'hermes',
      provider_name: 'custom',
      model_id: 'mimo-v2.6-pro',
      api_key_env: 'MIMO_API_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'pure_mcp',
      cache_mode: 'cold-live',
      harness_options: {
        hermes_prune_min_chars: 32768,
      },
    };

    const cfgA = buildHermesConfigObject({
      slot: baseSlot,
      proxyScriptPath: '/repo/eval/mcp-trace-proxy.mjs',
      mcpServerEntryPath: '/repo/dist/mcp/cli.js',
      traceOutPath: '/tmp/trace.jsonl',
      cacheDir: '/tmp/cache',
      turnIndex: 1,
      seqOffset: 0,
      mcpServerEnv: { IMAGINARY_CODEX_SOURCES: 'both' },
      unsetEnvKeys: ['HTTPS_PROXY'],
      resolvedBaseUrl: 'https://api.xiaomimimo.com/v1',
    });

    expect('_config_version' in cfgA).toBe(false);
    expect((cfgA.agent as Record<string, unknown> | undefined)).toBeUndefined();
    expect((cfgA.auth as Record<string, unknown>).adopt_external_logins).toBe(false);
    expect((cfgA.platform_toolsets as Record<string, unknown>).cli).toEqual([
      'imaginary-codex',
    ]);
    expect((cfgA.skills as Record<string, unknown>).external_dirs).toEqual([]);
    expect((cfgA.model as Record<string, unknown>).key_env).toBe('HERMES_EVAL_API_KEY');
    const mcpEnv = (
      (cfgA.mcp_servers as Record<string, Record<string, unknown>>)['imaginary-codex']!
        .env as Record<string, string>
    );
    expect(mcpEnv.IMAGINARY_CODEX_UNSET_ENV).toBe('HTTPS_PROXY');
    expect(mcpEnv.EVAL_TURN_INDEX).toBe('1');

    // Group B discover mode enables skills toolset, mounts sandbox skills-readonly copy, and sets agent.run_budget_seconds
    const cfgBDiscover = buildHermesConfigObject({
      slot: {
        ...baseSlot,
        skill_mode: 'mcp_skill',
        harness_options: { hermes_skill_delivery: 'discover', run_budget_sec: 180 },
      },
      proxyScriptPath: '/repo/eval/mcp-trace-proxy.mjs',
      mcpServerEntryPath: '/repo/dist/mcp/cli.js',
      traceOutPath: '/tmp/trace.jsonl',
      cacheDir: '/tmp/cache',
      turnIndex: 2,
      seqOffset: 3,
      mcpServerEnv: {},
      unsetEnvKeys: [],
      skillsReadonlyDir: '/sandbox/skills-readonly',
    });

    expect((cfgBDiscover.agent as Record<string, unknown>).run_budget_seconds).toBe(180);

    expect((cfgBDiscover.platform_toolsets as Record<string, unknown>).cli).toEqual([
      'imaginary-codex',
      'skills',
    ]);
    expect((cfgBDiscover.skills as Record<string, unknown>).external_dirs).toEqual([
      '/sandbox/skills-readonly',
    ]);
    // Verify generated YAML serializes cleanly and has no _config_version
    const dumpedYaml = YAML.stringify(cfgBDiscover);
    expect(dumpedYaml).not.toContain('_config_version');
  });

  it('parses Hermes stream-json events, distinguishes sanitized MCP tools, and tracks preload/discover skill evidence', () => {
    const stdout = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'deepseek-v4.1-flash', session_id: 'hermes-sess-1' }),
      JSON.stringify({ type: 'tool_use', name: 'mcp__imaginary_codex__search_lore', input: { query: 'Sal Vindagnyr' } }),
      JSON.stringify({ type: 'tool_result', name: 'mcp__imaginary_codex__search_lore', output: 'ok', is_error: false }),
      JSON.stringify({ type: 'text', text: 'Partial ' }),
      JSON.stringify({ type: 'text', text: 'answer.' }),
      JSON.stringify({
        type: 'result',
        session_id: 'hermes-sess-1',
        exit_code: 0,
        text: 'Final grounded answer.',
        tokens: { input: 1200, output: 300, cache_read: 400 },
      }),
    ].join('\n');

    const preloadParsed = parseHermesStreamJson({
      stdout,
      skillMode: 'mcp_skill',
      skillDelivery: 'preload',
      turnIndex: 1,
    });
    expect(preloadParsed.sessionId).toBe('hermes-sess-1');
    expect(preloadParsed.assistantAnswer).toBe('Final grounded answer.');
    expect(preloadParsed.nonMcpToolCalls).toEqual([]);
    expect(preloadParsed.skillLoaded).toBe(true);
    expect(preloadParsed.skillLoadEvidence).toContain('preload:--skills lore-research');
    expect(preloadParsed.tokenUsage).toEqual({ input: 1200, output: 300, cache_read: 400 });

    // Discover mode with skill_view + unexpected terminal call
    const discoverStdout = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'm', session_id: '' }),
      JSON.stringify({ type: 'tool_use', name: 'skill_view', input: { name: 'lore-research' } }),
      JSON.stringify({ type: 'tool_use', name: 'terminal', input: { command: 'ls' } }),
      JSON.stringify({ type: 'result', exit_code: 0, text: 'Done' }),
    ].join('\n');
    const discoverParsed = parseHermesStreamJson({
      stdout: discoverStdout,
      stderr: '\nsession_id: fallback-stderr-id\n',
      skillMode: 'mcp_skill',
      skillDelivery: 'discover',
      turnIndex: 1,
    });
    expect(discoverParsed.sessionId).toBe('fallback-stderr-id');
    expect(discoverParsed.skillLoaded).toBe(true);
    expect(discoverParsed.skillLoadEvidence).toContain('skill_view(lore-research)');
    expect(discoverParsed.nonMcpToolCalls.map((c) => c.tool_name)).toEqual([
      'skill_view',
      'terminal',
    ]);
  });

  it('ignores bundled skills tracked in .bundled_manifest while catching agent-created SKILL.md and allows MCP-only tool_describe/tool_search bridge lookups', () => {
    const fakeHome = makeTempDir('hermes-skills-manifest-');
    const skillsDir = path.join(fakeHome, 'skills');
    const bundledDir = path.join(skillsDir, 'built-in-helper');
    const customDir = path.join(skillsDir, 'agent-created-skill');
    fs.mkdirSync(bundledDir, { recursive: true });
    fs.writeFileSync(path.join(skillsDir, '.bundled_manifest'), 'built-in-helper:abc123\n', 'utf8');
    fs.writeFileSync(path.join(bundledDir, 'SKILL.md'), '---\nname: built-in-helper\n---\n', 'utf8');
    expect(findSelfGeneratedSkillFiles(fakeHome)).toEqual([]);

    fs.mkdirSync(customDir, { recursive: true });
    const customSkillFile = path.join(customDir, 'SKILL.md');
    fs.writeFileSync(customSkillFile, '---\nname: agent-created-skill\n---\n', 'utf8');
    expect(findSelfGeneratedSkillFiles(fakeHome)).toEqual([customSkillFile]);

    const bridgeStdout = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'deepseek-v4.1-flash', session_id: 's-bridge' }),
      JSON.stringify({
        type: 'tool_use',
        name: 'tool_describe',
        input: { names: ['mcp__imaginary_codex__search_lore', 'mcp__imaginary_codex__read_entry_sections'] },
      }),
      JSON.stringify({
        type: 'tool_use',
        name: 'tool_search',
        input: { queries: ['imaginary codex'] },
      }),
      JSON.stringify({
        type: 'tool_use',
        name: 'tool_describe',
        input: { names: ['terminal'] },
      }),
      JSON.stringify({ type: 'result', session_id: 's-bridge', exit_code: 0, text: 'ok' }),
    ].join('\n');
    const bridgeParsed = parseHermesStreamJson({
      stdout: bridgeStdout,
      skillMode: 'pure_mcp',
      skillDelivery: 'preload',
      turnIndex: 1,
    });
    expect(bridgeParsed.nonMcpToolCalls).toHaveLength(1);
    expect(bridgeParsed.nonMcpToolCalls[0]!.tool_name).toBe('tool_describe');
    expect(bridgeParsed.nonMcpToolCalls[0]!.args_summary).toContain('terminal');
  });
});

describe('eval/adapters/dsh', () => {
  it('parses DSH YAML containing !!js custom tags without losing non-boolean disabled semantics', () => {
    const entries = parseDshConfigYaml(SAMPLE_DSH_DEFAULT_YAML);
    expect(entries.length).toBeGreaterThan(20);
    const pwsh = entries.find((e) => e.id === 'tool-pwsh');
    expect(pwsh).toBeDefined();
    expect(isDshJsExpr(pwsh?.disabled)).toBe(true);
    expect(pwsh?.disabled === true).toBe(false);
  });

  it('dynamically generates minimal patch with array insert, relaxes pruner, and passes strict final Allowlist for Group A and B', () => {
    const defaults = parseDshConfigYaml(SAMPLE_DSH_DEFAULT_YAML);

    // Group A (pure_mcp) with custom pi-ai provider
    const slotA: EvalSlotConfig = {
      slot_id: 'g2-dsh-bailian-a',
      harness_adapter: 'dsh',
      provider_name: 'bailian-openai',
      model_id: 'deepseek-v4.1-flash',
      api_key_env: 'BAILIAN_TOKEN_PLAN_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'pure_mcp',
      cache_mode: 'cold-live',
    };
    const patchesA = generateDshPatchList({
      defaultEntries: defaults,
      slot: slotA,
      proxyScriptPath: '/repo/eval/mcp-trace-proxy.mjs',
      mcpServerEntryPath: '/repo/dist/mcp/cli.js',
      traceOutPath: '/tmp/trace.jsonl',
      cacheDir: '/tmp/cache',
      turnIndex: 1,
      seqOffset: 0,
      mcpServerEnv: { IMAGINARY_CODEX_SOURCES: 'both' },
      unsetEnvKeys: [],
      resolvedBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    });

    const insertPatch = patchesA.find((p) => 'insert' in p);
    expect(Array.isArray(insertPatch?.insert)).toBe(true);
    const insertedIds = (insertPatch!.insert as Array<{ id: string }>).map((i) => i.id);
    expect(insertedIds).toEqual(['eval-pi-ai-provider', 'imaginary-codex-mcp']);

    const finalA = applyMockPatches(defaults, patchesA);
    const prunerA = finalA.find((e) => e.id === 'tool-result-pruner');
    expect(prunerA?.config).toEqual({
      thresholdChars: 32768,
      headChars: 4096,
      tailChars: 1024,
    });
    const assertA = assertDshFinalTreeAllowlist({
      finalEntries: finalA,
      skillMode: 'pure_mcp',
      expectedProvider: 'bailian-openai',
      expectedModel: 'deepseek-v4.1-flash',
    });
    expect(assertA.ok, assertA.details.join('; ')).toBe(true);

    // Group B (mcp_skill) with deepseek-official (no pi-ai row needed)
    const slotB: EvalSlotConfig = {
      slot_id: 'g2-dsh-ds-b',
      harness_adapter: 'dsh',
      provider_name: 'deepseek-official',
      model_id: 'deepseek-flash',
      api_key_env: 'DEEPSEEK_API_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'mcp_skill',
      cache_mode: 'warm-live',
    };
    const patchesB = generateDshPatchList({
      defaultEntries: defaults,
      slot: slotB,
      proxyScriptPath: '/repo/eval/mcp-trace-proxy.mjs',
      mcpServerEntryPath: '/repo/dist/mcp/cli.js',
      traceOutPath: '/tmp/trace.jsonl',
      cacheDir: '/tmp/cache',
      turnIndex: 1,
      seqOffset: 0,
      mcpServerEnv: {},
      unsetEnvKeys: [],
    });
    const finalB = applyMockPatches(defaults, patchesB);
    expect(finalB.find((e) => e.id === 'upstream-skills')?.disabled).toBe(true);
    expect(finalB.find((e) => e.id === 'tool-skill')?.disabled).not.toBe(true);
    const assertB = assertDshFinalTreeAllowlist({
      finalEntries: finalB,
      skillMode: 'mcp_skill',
      expectedProvider: 'deepseek-official',
      expectedModel: 'deepseek-flash',
    });
    expect(assertB.ok, assertB.details.join('; ')).toBe(true);
  });

  it('Fail-Fast detects simulated upstream drift: unknown tool-unknown, unevaluated !!js disabled, and Group A skill leak', () => {
    const defaults = parseDshConfigYaml(SAMPLE_DSH_DEFAULT_YAML);
    const slotA: EvalSlotConfig = {
      slot_id: 'g2-dsh-drift',
      harness_adapter: 'dsh',
      provider_name: 'deepseek-official',
      model_id: 'deepseek-flash',
      api_key_env: 'DEEPSEEK_API_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'pure_mcp',
      cache_mode: 'cold-live',
    };

    // Drift 1: Upstream adds unknown new tool `tool-unknown` not matched by disable rules
    const driftedDefaults: DshPluginEntry[] = [
      ...defaults,
      { id: 'tool-unknown', name: '@deepseek-ai/dsh-tool-unknown' },
    ];
    const patches = generateDshPatchList({
      defaultEntries: driftedDefaults,
      slot: slotA,
      proxyScriptPath: '/repo/eval/mcp-trace-proxy.mjs',
      mcpServerEntryPath: '/repo/dist/mcp/cli.js',
      traceOutPath: '/tmp/trace.jsonl',
      cacheDir: '/tmp/cache',
      turnIndex: 1,
      seqOffset: 0,
      mcpServerEnv: {},
      unsetEnvKeys: [],
    });
    const finalDrifted = applyMockPatches(driftedDefaults, patches);
    const resUnknown = assertDshFinalTreeAllowlist({
      finalEntries: finalDrifted,
      skillMode: 'pure_mcp',
    });
    expect(resUnknown.ok).toBe(false);
    expect(resUnknown.unexpectedActiveEntries.map((e) => e.id)).toContain('tool-unknown');

    // Drift 2: `tool-pwsh` keeps unevaluated !!js expression instead of literal `disabled: true`
    const cleanFinal = applyMockPatches(
      defaults,
      generateDshPatchList({
        defaultEntries: defaults,
        slot: slotA,
        proxyScriptPath: '/repo/eval/mcp-trace-proxy.mjs',
        mcpServerEntryPath: '/repo/dist/mcp/cli.js',
        traceOutPath: '/tmp/trace.jsonl',
        cacheDir: '/tmp/cache',
        turnIndex: 1,
        seqOffset: 0,
        mcpServerEnv: {},
        unsetEnvKeys: [],
      }),
    );
    const withJsDisabled = cleanFinal.map((e) =>
      e.id === 'tool-pwsh'
        ? { ...e, disabled: { __dsh_js_expr: "process.platform !== 'win32'" } }
        : e,
    );
    const resJs = assertDshFinalTreeAllowlist({
      finalEntries: withJsDisabled,
      skillMode: 'pure_mcp',
    });
    expect(resJs.ok).toBe(false);
    expect(resJs.unexpectedActiveEntries.map((e) => e.id)).toContain('tool-pwsh');

    // Drift 3: `tool-skill` left active in Group A (pure_mcp)
    const withSkillLeak = cleanFinal.map((e) =>
      e.id === 'tool-skill' ? { ...e, disabled: false } : e,
    );
    const resSkillLeak = assertDshFinalTreeAllowlist({
      finalEntries: withSkillLeak,
      skillMode: 'pure_mcp',
    });
    expect(resSkillLeak.ok).toBe(false);
    expect(resSkillLeak.unexpectedActiveEntries.map((e) => e.id)).toContain('tool-skill');
  });

  it('parses DSH --json NDJSON stream, separates MCP vs skill/host tools, and accumulates step token usage', () => {
    const stdout = [
      JSON.stringify({ type: 'session', sessionId: 'dsh-sess-42', cwd: '/tmp' }),
      JSON.stringify({ type: 'status', phase: 'turn_start', turn: 1 }),
      JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'skill', input: { name: 'lore-research' } }),
      JSON.stringify({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'loaded' }),
      JSON.stringify({ type: 'tool_call', callId: 'c2', tool: 'mcp__imaginary-codex__search_lore', input: { query: 'Sal Vindagnyr' } }),
      JSON.stringify({ type: 'tool_result', callId: 'c2', status: 'completed', result: '{}' }),
      JSON.stringify({
        type: 'status',
        phase: 'step_end',
        turn: 1,
        step: 1,
        usage: { inputTokens: 800, outputTokens: 120, cacheReadTokens: 200 },
      }),
      JSON.stringify({ type: 'text', text: 'Intermediate text' }),
      JSON.stringify({
        type: 'status',
        phase: 'step_end',
        turn: 1,
        step: 2,
        usage: { inputTokens: 1000, outputTokens: 280, cacheReadTokens: 600 },
      }),
      JSON.stringify({
        type: 'final',
        sessionId: 'dsh-sess-42',
        reason: 'completed',
        text: 'Final untruncated DSH answer.',
      }),
    ].join('\n');

    const parsed = parseDshJsonStream(stdout);
    expect(parsed.sessionId).toBe('dsh-sess-42');
    expect(parsed.assistantAnswer).toBe('Final untruncated DSH answer.');
    expect(parsed.skillLoaded).toBe(true);
    expect(parsed.skillLoadEvidence).toEqual(['skill(lore-research)']);
    expect(parsed.nonMcpToolCalls.map((c) => c.tool_name)).toEqual(['skill']);
    expect(parsed.tokenUsage).toEqual({ input: 1800, output: 400, cache_read: 800 });
    expect(parsed.finalReason).toBe('completed');
  });
});

describe('Tier-1 contract sentinel Fail-Fast isolation drill', () => {
  it('blocks drifted Hermes & DSH slots with [CONTRACT DRIFT] while preserving healthy Tier-0 Claude Code slots', async () => {
    const dataDir = makeTempDir('sentinel-drill-');

    const healthyCC: HarnessAdapter = {
      id: 'claude-code',
      tier: 'tier0',
      async probeVersion(): Promise<HarnessVersionInfo> {
        return {
          adapter_id: 'claude-code',
          tier: 'tier0',
          binary_path: '/bin/claude',
          version_fingerprint: '2.1.358',
        };
      },
      async verifyContract(): Promise<ContractCheckResult> {
        return {
          ok: true,
          checked_at: new Date().toISOString(),
          version_fingerprint: '2.1.358',
          checks: [{ name: 'cli_help', ok: true, detail: 'ok' }],
        };
      },
      async prepare() {
        return { adapterState: {} };
      },
      async runTurn() {
        throw new Error('not called');
      },
      async cleanup() {},
    };

    const driftedDsh: HarnessAdapter = {
      id: 'dsh',
      tier: 'tier1',
      async probeVersion(): Promise<HarnessVersionInfo> {
        return {
          adapter_id: 'dsh',
          tier: 'tier1',
          binary_path: '/bin/dsh',
          version_fingerprint: 'shell:44.11.5/dsh:0.5.0',
          upstream_releases_url: 'https://github.com/deepseek-ai/deepseek-harness/releases',
        };
      },
      async verifyContract(): Promise<ContractCheckResult> {
        return {
          ok: false,
          checked_at: new Date().toISOString(),
          version_fingerprint: 'shell:44.11.5/dsh:0.5.0',
          checks: [
            {
              name: 'allowlist_final_tree:mcp_skill',
              ok: false,
              detail: 'Unexpected active capability plugin outside allowlist: id="tool-unknown" name="@deepseek-ai/dsh-tool-unknown"',
            },
          ],
          remediation_hint: 'Inspect --dump-default-config and update eval/adapters/dsh.ts',
        };
      },
      async prepare() {
        return { adapterState: {} };
      },
      async runTurn() {
        throw new Error('not called');
      },
      async cleanup() {},
    };

    const driftedHermes: HarnessAdapter = {
      id: 'hermes',
      tier: 'tier1',
      async probeVersion(): Promise<HarnessVersionInfo> {
        return {
          adapter_id: 'hermes',
          tier: 'tier1',
          binary_path: '/bin/hermes',
          version_fingerprint: '1.2.0@deadbeef1234',
          upstream_releases_url: 'https://github.com/NousResearch/hermes-agent/releases',
        };
      },
      async verifyContract(): Promise<ContractCheckResult> {
        return {
          ok: false,
          checked_at: new Date().toISOString(),
          version_fingerprint: '1.2.0@deadbeef1234',
          checks: [
            {
              name: 'flag:--ignore-rules',
              ok: false,
              detail: 'Missing required CLI flag --ignore-rules in hermes chat --help',
            },
          ],
          remediation_hint: 'Update eval/adapters/hermes.ts for Hermes 1.2.0 CLI flags',
        };
      },
      async prepare() {
        return { adapterState: {} };
      },
      async runTurn() {
        throw new Error('not called');
      },
      async cleanup() {},
    };

    const slots: EvalSlotConfig[] = [
      {
        slot_id: 'g1-cc-a',
        harness_adapter: 'claude-code',
        model_id: 'deepseek-v4.1-flash',
        api_key_env: 'KEY',
        provider_trust: 'direct_official',
        skill_mode: 'pure_mcp',
        cache_mode: 'cold-live',
      },
      {
        slot_id: 'g2-dsh-b',
        harness_adapter: 'dsh',
        provider_name: 'deepseek-official',
        model_id: 'deepseek-flash',
        api_key_env: 'KEY',
        provider_trust: 'direct_official',
        skill_mode: 'mcp_skill',
        cache_mode: 'warm-live',
      },
      {
        slot_id: 'g3-hermes-a',
        harness_adapter: 'hermes',
        provider_name: 'custom',
        model_id: 'deepseek-v4.1-flash',
        api_key_env: 'KEY',
        provider_trust: 'direct_official',
        skill_mode: 'pure_mcp',
        cache_mode: 'cold-live',
      },
    ];

    const res = await runContractSentinelForSlots({
      slots,
      adapters: new Map<HarnessAdapter['id'], HarnessAdapter>([
        ['claude-code', healthyCC],
        ['dsh', driftedDsh],
        ['hermes', driftedHermes],
      ]),
      dataDir,
    });

    expect(res.passedSlots.map((s) => s.slot_id)).toEqual(['g1-cc-a']);
    expect(res.blockedSlots.map((b) => b.slot.slot_id)).toEqual([
      'g2-dsh-b',
      'g3-hermes-a',
    ]);
    expect(res.blockedSlots[0]!.reason).toContain('[CONTRACT DRIFT] dsh');
    expect(res.blockedSlots[0]!.reason).toContain('tool-unknown');
    expect(res.blockedSlots[1]!.reason).toContain('[CONTRACT DRIFT] hermes');
    expect(res.blockedSlots[1]!.reason).toContain('--ignore-rules');
  });

  it('verifies multi-mode DSH baselines independently, preserves healthy versionByAdapter on partial probe fail, and covers prune_stress / anonymous plugins / ASAR / .env escaping / error skill results', async () => {
    // 1. P0-1 & P1-8: Multi-mode DSH sentinel baseline keys must not skip mcp_skill after pure_mcp
    const dataDir = makeTempDir('sentinel-multimode-');
    const verifiedModes: string[] = [];
    const multiModeDsh: HarnessAdapter = {
      id: 'dsh',
      tier: 'tier1',
      async probeVersion(slot): Promise<HarnessVersionInfo> {
        if (slot?.harness_options?.dsh_prune_stress) {
          throw new Error('simulated stress probe fail');
        }
        return {
          adapter_id: 'dsh',
          tier: 'tier1',
          binary_path: '/bin/dsh',
          version_fingerprint: 'shell:44.11.5/dsh:0.4.0-rc.1',
        };
      },
      async verifyContract(slot): Promise<ContractCheckResult> {
        verifiedModes.push(slot?.skill_mode ?? 'none');
        return {
          ok: slot?.skill_mode !== 'mcp_skill',
          checked_at: new Date().toISOString(),
          version_fingerprint: 'shell:44.11.5/dsh:0.4.0-rc.1',
          checks: [
            {
              name: `mode:${slot?.skill_mode}`,
              ok: slot?.skill_mode !== 'mcp_skill',
              detail: slot?.skill_mode === 'mcp_skill' ? 'mcp_skill drifted' : 'ok',
            },
          ],
        };
      },
      async prepare() {
        return { adapterState: {} };
      },
      async runTurn() {
        throw new Error('not called');
      },
      async cleanup() {},
    };

    const multiRes = await runContractSentinelForSlots({
      slots: [
        {
          slot_id: 'dsh-a',
          harness_adapter: 'dsh',
          model_id: 'deepseek-flash',
          api_key_env: 'K',
          provider_trust: 'direct_official',
          skill_mode: 'pure_mcp',
          cache_mode: 'cold-live',
        },
        {
          slot_id: 'dsh-b',
          harness_adapter: 'dsh',
          model_id: 'deepseek-flash',
          api_key_env: 'K',
          provider_trust: 'direct_official',
          skill_mode: 'mcp_skill',
          cache_mode: 'warm-live',
        },
        {
          slot_id: 'dsh-stress',
          harness_adapter: 'dsh',
          model_id: 'deepseek-flash',
          api_key_env: 'K',
          provider_trust: 'direct_official',
          skill_mode: 'pure_mcp',
          cache_mode: 'cold-live',
          harness_options: { dsh_prune_stress: true },
        },
      ],
      adapters: new Map([['dsh', multiModeDsh]]),
      dataDir,
    });
    expect(verifiedModes).toEqual(['pure_mcp', 'mcp_skill']);
    expect(multiRes.passedSlots.map((s) => s.slot_id)).toEqual(['dsh-a']);
    expect(multiRes.blockedSlots.map((b) => b.slot.slot_id)).toEqual([
      'dsh-b',
      'dsh-stress',
    ]);
    // Healthy version must not be overwritten by subsequent probe_failed
    expect(multiRes.versionByAdapter.get('dsh')?.version_fingerprint).toBe(
      'shell:44.11.5/dsh:0.4.0-rc.1',
    );

    // 2. P0-2: dsh_prune_stress keeps tool-fs active while still disabling tool-fs-search and passing allowlist
    const defaults = parseDshConfigYaml(SAMPLE_DSH_DEFAULT_YAML);
    const stressSlot: EvalSlotConfig = {
      slot_id: 'dsh-stress-ok',
      harness_adapter: 'dsh',
      provider_name: 'deepseek-official',
      model_id: 'deepseek-flash',
      api_key_env: 'DEEPSEEK_API_KEY',
      provider_trust: 'direct_official',
      skill_mode: 'pure_mcp',
      cache_mode: 'cold-live',
      harness_options: { dsh_prune_stress: true },
    };
    const stressPatches = generateDshPatchList({
      defaultEntries: defaults,
      slot: stressSlot,
      proxyScriptPath: '/repo/eval/mcp-trace-proxy.mjs',
      mcpServerEntryPath: '/repo/dist/mcp/cli.js',
      traceOutPath: '/tmp/trace.jsonl',
      cacheDir: '/tmp/cache',
      turnIndex: 1,
      seqOffset: 0,
      mcpServerEnv: {},
      unsetEnvKeys: [],
    });
    const stressFinal = applyMockPatches(defaults, stressPatches);
    expect(stressFinal.find((e) => e.id === 'tool-fs')?.disabled).not.toBe(true);
    expect(stressFinal.find((e) => e.id === 'tool-fs-search')?.disabled).toBe(true);
    const stressAssert = assertDshFinalTreeAllowlist({
      finalEntries: stressFinal,
      skillMode: 'pure_mcp',
      dshPruneStress: true,
      expectedProvider: 'deepseek-official',
      expectedModel: 'deepseek-flash',
    });
    expect(stressAssert.ok, stressAssert.details.join('; ')).toBe(true);

    // 3. P0-3 & P0-4: Anonymous entries and unanchored capability plugins must fail Allowlist
    const anonEntries = parseDshConfigYaml(
      `${SAMPLE_DSH_DEFAULT_YAML}\n- name: '@deepseek-ai/dsh-tool-browser'\n`,
    );
    expect(anonEntries.some((e) => e.malformed)).toBe(true);
    const anonAssert = assertDshFinalTreeAllowlist({
      finalEntries: [
        ...stressFinal,
        { id: '', name: '@deepseek-ai/dsh-tool-browser', malformed: true },
      ],
      skillMode: 'pure_mcp',
      dshPruneStress: true,
    });
    expect(anonAssert.ok).toBe(false);

    const unanchoredAssert = assertDshFinalTreeAllowlist({
      finalEntries: [
        ...stressFinal,
        { id: 'search-web', name: '@other-scope/search-web' },
      ],
      skillMode: 'pure_mcp',
      dshPruneStress: true,
    });
    expect(unanchoredAssert.ok).toBe(false);
    expect(unanchoredAssert.unexpectedActiveEntries.map((e) => e.id)).toContain('search-web');

    // 4. P0-5: ASAR archive path resolution for DSH_BIN + DSH_CLI_JS
    const fakeDshDir = makeTempDir('dsh-asar-');
    const fakeExe = path.join(fakeDshDir, 'DeepSeek Harness.exe');
    const fakeAsar = path.join(fakeDshDir, 'resources', 'app.asar');
    fs.mkdirSync(path.dirname(fakeAsar), { recursive: true });
    fs.writeFileSync(fakeExe, 'exe', 'utf8');
    fs.writeFileSync(fakeAsar, 'asar', 'utf8');
    const virtualCli = path.join(fakeAsar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
    expect(pathExistsOrInsideAsar(virtualCli)).toBe(true);
    const dshRt = discoverDshRuntime({ DSH_BIN: fakeExe, DSH_CLI_JS: virtualCli });
    expect(dshRt.usesElectronAsNode).toBe(true);
    expect(dshRt.baseArgs).toEqual(['--expose-internals', virtualCli]);

    // 5. P0-8: Hermes .env escaping rejects newlines and escapes $ to prevent python-dotenv expansion
    expect(() =>
      buildHermesDotEnvContent({ HERMES_EVAL_API_KEY: 'line1\nINJECTED=1' }),
    ).toThrow(/multiline/);
    const envContent = buildHermesDotEnvContent({
      HERMES_EVAL_API_KEY: 'tok$HOME"quote',
    });
    expect(envContent).toContain('HERMES_EVAL_API_KEY="tok\\$HOME\\"quote"');

    // 6. P1-5 & P1-6: Failed skill calls do not count as skill_loaded; stringified JSON input is parsed
    const failedHermesSkill = parseHermesStreamJson({
      stdout: [
        JSON.stringify({ type: 'tool_use', name: 'skill_view', tool_call_id: 'tc1', input: { name: 'lore-research' } }),
        JSON.stringify({ type: 'tool_result', name: 'skill_view', tool_call_id: 'tc1', output: 'not found', is_error: true }),
        JSON.stringify({ type: 'result', exit_code: 0, text: 'Answer' }),
      ].join('\n'),
      skillMode: 'mcp_skill',
      skillDelivery: 'discover',
      turnIndex: 1,
    });
    expect(failedHermesSkill.skillLoaded).toBe(false);

    const stringifiedDshSkill = parseDshJsonStream(
      [
        JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'skill', input: '{"skill_name":"lore-research"}' }),
        JSON.stringify({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' }),
        JSON.stringify({ type: 'tool_call', callId: 'c2', tool: 'skill', input: '{"name":"lore-research"}' }),
        JSON.stringify({ type: 'tool_result', callId: 'c2', status: 'error', result: 'boom' }),
        JSON.stringify({ type: 'final', sessionId: 's1', reason: 'completed', text: 'ok' }),
      ].join('\n'),
    );
    expect(stringifiedDshSkill.skillLoaded).toBe(true);

    const onlyFailedDshSkill = parseDshJsonStream(
      [
        JSON.stringify({ type: 'tool_call', callId: 'c2', tool: 'skill', input: { name: 'lore-research' } }),
        JSON.stringify({ type: 'tool_result', callId: 'c2', status: 'error', result: 'boom' }),
        JSON.stringify({ type: 'final', sessionId: 's1', reason: 'completed', text: 'ok' }),
      ].join('\n'),
    );
    expect(onlyFailedDshSkill.skillLoaded).toBe(false);

    // 7. P1-7: Anthropic host protocol detection
    expect(detectDshPiAiProtocol('https://api.anthropic.com/v1')).toBe('anthropic-messages');
    expect(detectDshPiAiProtocol('https://api.deepseek.com/anthropic')).toBe('anthropic-messages');
    expect(detectDshPiAiProtocol('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('openai-completions');
  });
});
