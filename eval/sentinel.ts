import fs from 'node:fs';
import path from 'node:path';
import type { HarnessAdapter } from './adapters/types.js';
import { resolveSlotProviderPolicy } from './provider-policy.js';
import type {
  ContractCheckResult,
  EvalProviderConfig,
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
  baselineKey?: string;
}): Promise<SentinelAdapterReport> {
  const {
    adapter,
    slot,
    evalEnv,
    dataDir,
    forceVerify = false,
    baselineKey = adapter.id,
  } = params;
  const store = loadHarnessBaselines(dataDir);
  const existing = store.records[baselineKey];
  const previousVersion = existing?.version_fingerprint ?? null;

  let versionInfo: HarnessVersionInfo;
  try {
    versionInfo = await adapter.probeVersion(slot, evalEnv);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const fallbackVersion: HarnessVersionInfo = {
      adapter_id: adapter.id,
      tier: adapter.tier,
      binary_path: existing?.binary_path ?? 'unresolved',
      version_fingerprint: 'probe_failed',
    };
    const contractResult: ContractCheckResult = {
      ok: false,
      checked_at: new Date().toISOString(),
      version_fingerprint: fallbackVersion.version_fingerprint,
      checks: [
        {
          name: 'probe_version',
          ok: false,
          detail,
        },
      ],
      remediation_hint: `Ensure "${adapter.id}" is installed and accessible, or inspect its binary path override env var.`,
    };
    return {
      adapter_id: adapter.id,
      status: 'drift_failed',
      version_info: fallbackVersion,
      previous_version: previousVersion,
      contract_result: contractResult,
      drift_message: formatDriftFailureMessage({
        adapterId: adapter.id,
        previousVersion,
        versionInfo: fallbackVersion,
        contractResult,
      }),
    };
  }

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

  let contractResult: ContractCheckResult;
  try {
    contractResult = await adapter.verifyContract(slot, evalEnv);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    contractResult = {
      ok: false,
      checked_at: new Date().toISOString(),
      version_fingerprint: versionInfo.version_fingerprint,
      checks: [
        {
          name: 'verify_contract_exception',
          ok: false,
          detail,
        },
      ],
      remediation_hint: `Inspect "${versionInfo.binary_path}" and adapter implementation for "${adapter.id}".`,
    };
  }
  if (contractResult.ok) {
    store.records[baselineKey] = {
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
  providers?: Record<string, EvalProviderConfig>;
  evalEnv?: Record<string, string>;
  forceVerify?: boolean;
}): Promise<{
  reports: SentinelAdapterReport[];
  passedSlots: EvalSlotConfig[];
  blockedSlots: Array<{ slot: EvalSlotConfig; reason: string }>;
  versionByAdapter: Map<HarnessAdapterId, HarnessVersionInfo>;
}> {
  const {
    slots,
    adapters,
    dataDir,
    providers,
    evalEnv = {},
    forceVerify = false,
  } = params;
  const reports: SentinelAdapterReport[] = [];
  const reportByKey = new Map<string, SentinelAdapterReport>();
  const versionByAdapter = new Map<HarnessAdapterId, HarnessVersionInfo>();

  const resolveSlotForContract = (slot: EvalSlotConfig): EvalSlotConfig => {
    if (!slot.provider || !providers?.[slot.provider]) {
      return slot;
    }
    try {
      const policy = resolveSlotProviderPolicy(slot, { providers }, evalEnv);
      return {
        ...slot,
        api_key_env: policy.apiKeyEnv,
        provider_trust: policy.providerTrust,
        endpoint_protocol: policy.endpointProtocol,
        ...(policy.baseUrl && !slot.base_url ? { base_url: policy.baseUrl } : {}),
      };
    } catch {
      return slot;
    }
  };

  const sentinelKeyForSlot = (slot: EvalSlotConfig): string => {
    if (slot.harness_adapter === 'dsh') {
      const provTag = slot.provider_name ?? slot.provider ?? 'deepseek-official';
      return `${slot.harness_adapter}::${slot.skill_mode}::${slot.harness_options?.dsh_prune_stress === true ? 'stress' : 'normal'}::${provTag}`;
    }
    return `${slot.harness_adapter}::${slot.harness_options?.claude_bin_env ?? ''}`;
  };

  for (const slot of slots) {
    const key = sentinelKeyForSlot(slot);
    if (reportByKey.has(key)) {
      continue;
    }
    const adapter = adapters.get(slot.harness_adapter);
    if (!adapter) {
      continue;
    }
    const resolvedSlot = resolveSlotForContract(slot);
    const report = await checkAdapterWithSentinel({
      adapter,
      slot: resolvedSlot,
      evalEnv,
      dataDir,
      forceVerify,
      baselineKey: key,
    });
    reports.push(report);
    reportByKey.set(key, report);
    if (
      report.version_info.version_fingerprint !== 'probe_failed' ||
      !versionByAdapter.has(slot.harness_adapter)
    ) {
      versionByAdapter.set(slot.harness_adapter, report.version_info);
    }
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
