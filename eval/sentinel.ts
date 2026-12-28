import fs from 'node:fs';
import path from 'node:path';
import type { HarnessAdapter } from './adapters/types.js';
import type {
  ContractCheckResult,
  EvalSlotConfig,
  HarnessAdapterId,
  HarnessBaselineStore,
  HarnessVersionInfo,
} from './types.js';

export type SentinelOutcomeStatus =
  | 'unchanged'
  | 'initial_verified'
  | 'drift_verified'
  | 'drift_failed';

export interface SentinelAdapterReport {
  adapter_id: HarnessAdapterId;
  status: SentinelOutcomeStatus;
  version_info: HarnessVersionInfo;
  previous_version: string | null;
  contract_result?: ContractCheckResult;
  drift_message?: string;
}

export function getBaselinesPath(dataDir: string): string {
  return path.join(dataDir, 'harness-baselines.json');
}

export function loadHarnessBaselines(dataDir: string): HarnessBaselineStore {
  const filePath = getBaselinesPath(dataDir);
  if (!fs.existsSync(filePath)) {
    return { schema_version: '1.0', records: {} };
  }
  let raw: Partial<HarnessBaselineStore>;
  try {
    raw = JSON.parse(
      fs.readFileSync(filePath, 'utf8'),
    ) as Partial<HarnessBaselineStore>;
  } catch {
    return { schema_version: '1.0', records: {} };
  }
  if (
    raw.schema_version !== '1.0' ||
    !raw.records ||
    typeof raw.records !== 'object'
  ) {
    return { schema_version: '1.0', records: {} };
  }
  return {
    schema_version: '1.0',
    records: { ...raw.records },
  };
}

export function saveHarnessBaselines(
  dataDir: string,
  store: HarnessBaselineStore,
): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = getBaselinesPath(dataDir);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function formatDriftFailureMessage(params: {
  adapterId: HarnessAdapterId;
  previousVersion: string | null;
  versionInfo: HarnessVersionInfo;
  contractResult: ContractCheckResult;
}): string {
  const { adapterId, previousVersion, versionInfo, contractResult } = params;
  const failedChecks = contractResult.checks
    .filter((c) => !c.ok)
    .map((c) => `  - ${c.name}: ${c.detail}`);
  const lines = [
    `[CONTRACT DRIFT] ${adapterId}: ${previousVersion ?? 'unverified'} -> ${versionInfo.version_fingerprint}`,
    `  Binary: ${versionInfo.binary_path}`,
    ...(versionInfo.upstream_releases_url
      ? [`  Upstream Releases: ${versionInfo.upstream_releases_url}`]
      : []),
    ...(failedChecks.length > 0 ? ['  Failed checks:', ...failedChecks] : []),
    ...(contractResult.remediation_hint
      ? [`  Remediation: ${contractResult.remediation_hint}`]
      : []),
  ];
  return lines.join('\n');
}

export async function checkAdapterWithSentinel(params: {
  adapter: HarnessAdapter;
  slot?: EvalSlotConfig;
  evalEnv?: Record<string, string>;
  dataDir: string;
  forceVerify?: boolean;
}): Promise<SentinelAdapterReport> {
  const { adapter, slot, evalEnv, dataDir, forceVerify = false } = params;
  const store = loadHarnessBaselines(dataDir);
  const existing = store.records[adapter.id];
  const previousVersion = existing?.version_fingerprint ?? null;

  const versionInfo = await adapter.probeVersion(slot, evalEnv);
  const versionChanged =
    previousVersion === null ||
    previousVersion !== versionInfo.version_fingerprint;

  if (!forceVerify && !versionChanged) {
    return {
      adapter_id: adapter.id,
      status: 'unchanged',
      version_info: versionInfo,
      previous_version: previousVersion,
    };
  }

  const contractResult = await adapter.verifyContract(slot, evalEnv);
  if (contractResult.ok) {
    store.records[adapter.id] = {
      version_fingerprint: versionInfo.version_fingerprint,
      verified_at: contractResult.checked_at,
      binary_path: versionInfo.binary_path,
    };
    saveHarnessBaselines(dataDir, store);
    return {
      adapter_id: adapter.id,
      status: previousVersion === null ? 'initial_verified' : 'drift_verified',
      version_info: versionInfo,
      previous_version: previousVersion,
      contract_result: contractResult,
    };
  }

  const driftMessage = formatDriftFailureMessage({
    adapterId: adapter.id,
    previousVersion,
    versionInfo,
    contractResult,
  });

  return {
    adapter_id: adapter.id,
    status: 'drift_failed',
    version_info: versionInfo,
    previous_version: previousVersion,
    contract_result: contractResult,
    drift_message: driftMessage,
  };
}

export async function runContractSentinelForSlots(params: {
  slots: EvalSlotConfig[];
  adapters: Map<HarnessAdapterId, HarnessAdapter>;
  dataDir: string;
  evalEnv?: Record<string, string>;
  forceVerify?: boolean;
}): Promise<{
  reports: SentinelAdapterReport[];
  passedSlots: EvalSlotConfig[];
  blockedSlots: Array<{ slot: EvalSlotConfig; reason: string }>;
  versionByAdapter: Map<HarnessAdapterId, HarnessVersionInfo>;
}> {
  const { slots, adapters, dataDir, evalEnv, forceVerify = false } = params;
  const reports: SentinelAdapterReport[] = [];
  const reportByKey = new Map<string, SentinelAdapterReport>();
  const versionByAdapter = new Map<HarnessAdapterId, HarnessVersionInfo>();

  const sentinelKeyForSlot = (slot: EvalSlotConfig): string =>
    `${slot.harness_adapter}::${slot.harness_options?.claude_bin_env ?? ''}`;

  for (const slot of slots) {
    const key = sentinelKeyForSlot(slot);
    if (reportByKey.has(key)) {
      continue;
    }
    const adapter = adapters.get(slot.harness_adapter);
    if (!adapter) {
      continue;
    }
    const report = await checkAdapterWithSentinel({
      adapter,
      slot,
      evalEnv,
      dataDir,
      forceVerify,
    });
    reports.push(report);
    reportByKey.set(key, report);
    versionByAdapter.set(slot.harness_adapter, report.version_info);
  }

  const passedSlots: EvalSlotConfig[] = [];
  const blockedSlots: Array<{ slot: EvalSlotConfig; reason: string }> = [];

  for (const slot of slots) {
    const adapter = adapters.get(slot.harness_adapter);
    if (!adapter) {
      blockedSlots.push({
        slot,
        reason: `No adapter registered for harness "${slot.harness_adapter}".`,
      });
      continue;
    }
    const rep = reportByKey.get(sentinelKeyForSlot(slot));
    if (!rep || rep.status === 'drift_failed') {
      blockedSlots.push({
        slot,
        reason:
          rep?.drift_message ??
          `Contract sentinel failed for "${slot.harness_adapter}".`,
      });
      continue;
    }
    passedSlots.push(slot);
  }

  return { reports, passedSlots, blockedSlots, versionByAdapter };
}
