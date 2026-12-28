import type fs from 'node:fs';
import type {
  BenchmarkCase,
  BenchmarkTurn,
  ContractCheckResult,
  EvalSlotConfig,
  HarnessAdapterId,
  HarnessTier,
  HarnessVersionInfo,
  TurnRecord,
} from '../types.js';

export interface AdapterPrepareContext {
  runId: string;
  slot: EvalSlotConfig;
  benchmarkCase: BenchmarkCase;
  sandboxDir: string;
  cacheDir: string;
  cwd: string;
  traceOutPath: string;
  repoRoot: string;
  proxyScriptPath: string;
  mcpServerEntryPath: string;
  mcpServerEnv: Record<string, string>;
  unsetEnvKeys: string[];
  resolvedApiKey: string;
  resolvedApiKeyEnv?: string;
  resolvedBaseUrl?: string;
  endpointProtocol?: 'openai' | 'anthropic';
  useProxy?: boolean;
  resolvedProxyUrl?: string;
  secrets: readonly string[];
  evalEnv: Record<string, string>;
}

export interface PreparedSession {
  adapterState: Record<string, unknown>;
}

export interface HarnessAdapter {
  readonly id: HarnessAdapterId;
  readonly tier: HarnessTier;
  probeVersion(
    slot?: EvalSlotConfig,
    evalEnv?: Record<string, string>,
  ): Promise<HarnessVersionInfo>;
  verifyContract(
    slot?: EvalSlotConfig,
    evalEnv?: Record<string, string>,
  ): Promise<ContractCheckResult>;
  prepare(ctx: AdapterPrepareContext): Promise<PreparedSession>;
  runTurn(params: {
    ctx: AdapterPrepareContext;
    session: PreparedSession;
    turnIndex: number;
    turn: BenchmarkTurn;
    previousSessionId: string | null;
    timeoutSec: number;
    rawLogStream: fs.WriteStream;
  }): Promise<TurnRecord>;
  cleanup(ctx: AdapterPrepareContext, session: PreparedSession): Promise<void>;
}
