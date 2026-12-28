import { systemEvalClock, type EvalClock } from './process-utils.js';
import type {
  ApiBillingMode,
  EvalJudgeConfig,
  EvalJudgeProtocol,
  EvalMatrixConfig,
  EvalOffpeakWindow,
  EvalProviderConfig,
  EvalProviderPacingConfig,
  EvalSlotConfig,
  HarnessAdapterId,
  HeadlessJudgeHarnessId,
  ProviderTrust,
} from './types.js';

export const DEFAULT_DECISION2_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/decisions';
export const DEFAULT_DECISION2_API_KEY_ENV = 'GEMINI_API_KEY';
export const DEFAULT_DECISION2_TPM_CAP = 45_000;
export const DEFAULT_SUBSCRIPTION_BACKOFF_SEC: readonly number[] = [30, 60];

export class JudgeComplianceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JudgeComplianceError';
  }
}

const SUBSCRIPTION_HOST_PATTERN =
  /(?:^|\.)token-plan(?:\.[^.]+)*\.aliyuncs\.com$|(?:^|\.)coding\.dashscope\.aliyuncs\.com$/i;

export interface ResolvedSlotProviderPolicy {
  providerId: string;
  billingMode: ApiBillingMode | undefined;
  providerTrust: ProviderTrust;
  apiKeyEnv: string;
  baseUrl: string | undefined;
  baseUrlEnv: string | undefined;
  useProxy: boolean;
  proxyUrl: string | undefined;
  pacing: EvalProviderPacingConfig | undefined;
  offpeakWindow: EvalOffpeakWindow | undefined;
  allowedHarnesses: HarnessAdapterId[] | undefined;
  endpointProtocol: 'openai' | 'anthropic';
}

export interface ResolvedJudgeTargetPolicy {
  role: string;
  providerId: string;
  billingMode: ApiBillingMode | undefined;
  protocol: EvalJudgeProtocol;
  baseUrl: string;
  apiKeyEnv: string;
  apiKey: string;
  useProxy: boolean;
  proxyUrl: string | undefined;
  pacing: EvalProviderPacingConfig | undefined;
  offpeakWindow: EvalOffpeakWindow | undefined;
  headlessJudgeHarness: HeadlessJudgeHarnessId;
}

export interface ResolvedDecision2Policy {
  providerId: string;
  billingMode: ApiBillingMode | undefined;
  endpoint: string;
  model: string;
  apiKeyEnv: string;
  apiKey: string;
  useProxy: boolean;
  proxyUrl: string | undefined;
  zeroRetentionPaidTier: boolean;
  maxInputTokensPerMin: number;
  escalationProbThreshold: number;
  minScoreThreshold: number;
  offpeakWindow: EvalOffpeakWindow | undefined;
}

function getProviderOrThrow(
  providerRef: string | undefined,
  providers: Record<string, EvalProviderConfig> | undefined,
  contextLabel: string,
): { id: string; config: EvalProviderConfig } | null {
  if (!providerRef) return null;
  const cfg = providers?.[providerRef];
  if (!cfg) {
    throw new Error(
      `${contextLabel} references unknown provider "${providerRef}" (not found in top-level providers).`,
    );
  }
  return { id: providerRef, config: cfg };
}

function inferSlotEndpointProtocol(
  slot: Pick<EvalSlotConfig, 'harness_adapter' | 'endpoint_protocol'>,
): 'openai' | 'anthropic' {
  if (slot.endpoint_protocol) {
    return slot.endpoint_protocol;
  }
  return slot.harness_adapter === 'claude-code' ? 'anthropic' : 'openai';
}

function resolveEndpointForProtocol(
  provider: EvalProviderConfig | undefined,
  protocol: 'openai' | 'anthropic',
  evalEnv: Record<string, string>,
): { url?: string; envName?: string } {
  const eps = provider?.endpoints;
  if (!eps) return {};
  if (protocol === 'anthropic') {
    if (eps.anthropic) return { url: eps.anthropic };
    if (eps.anthropic_env) {
      return { url: evalEnv[eps.anthropic_env], envName: eps.anthropic_env };
    }
    return {};
  }
  if (eps.openai) return { url: eps.openai };
  if (eps.openai_env) {
    return { url: evalEnv[eps.openai_env], envName: eps.openai_env };
  }
  return {};
}

function resolveProxyUrlFromEnv(params: {
  useProxy: boolean;
  provider?: EvalProviderConfig;
  judgeConfig?: EvalJudgeConfig;
  evalEnv: Record<string, string>;
}): string | undefined {
  if (!params.useProxy) {
    return undefined;
  }
  if (params.provider?.proxy_env && params.evalEnv[params.provider.proxy_env]) {
    return params.evalEnv[params.provider.proxy_env];
  }
  const httpsEnv = params.judgeConfig?.judge_env?.https_proxy_env;
  if (httpsEnv && params.evalEnv[httpsEnv]) {
    return params.evalEnv[httpsEnv];
  }
  const httpEnv = params.judgeConfig?.judge_env?.http_proxy_env;
  if (httpEnv && params.evalEnv[httpEnv]) {
    return params.evalEnv[httpEnv];
  }
  return undefined;
}

export function resolveSlotProviderPolicy(
  slot: EvalSlotConfig,
  matrix: Pick<EvalMatrixConfig, 'providers'>,
  evalEnv: Record<string, string>,
): ResolvedSlotProviderPolicy {
  const bound = getProviderOrThrow(
    slot.provider,
    matrix.providers,
    `Slot "${slot.slot_id}"`,
  );
  const endpointProtocol = inferSlotEndpointProtocol(slot);
  const providerEndpoint = resolveEndpointForProtocol(
    bound?.config,
    endpointProtocol,
    evalEnv,
  );

  const apiKeyEnv = slot.api_key_env ?? bound?.config.api_key_env;
  if (!apiKeyEnv) {
    throw new Error(
      `Slot "${slot.slot_id}" is missing api_key_env (neither inline nor inherited from provider).`,
    );
  }

  const providerTrust = slot.provider_trust ?? bound?.config.provider_trust;
  if (!providerTrust) {
    throw new Error(
      `Slot "${slot.slot_id}" is missing provider_trust (neither inline nor inherited from provider).`,
    );
  }

  const baseUrlEnv = slot.base_url_env ?? providerEndpoint.envName;
  const baseUrl =
    slot.base_url ??
    (slot.base_url_env ? evalEnv[slot.base_url_env] : undefined) ??
    providerEndpoint.url;

  if (
    bound?.config.endpoints &&
    !baseUrl &&
    !baseUrlEnv
  ) {
    throw new Error(
      `Slot "${slot.slot_id}" expects "${endpointProtocol}" endpoint from provider "${bound.id}", but none is configured.`,
    );
  }

  const useProxy = bound?.config.use_proxy ?? false;
  const proxyUrl = resolveProxyUrlFromEnv({
    useProxy,
    provider: bound?.config,
    evalEnv,
  });

  return {
    providerId: bound?.id ?? `inline:${slot.slot_id}`,
    billingMode: bound?.config.billing_mode,
    providerTrust,
    apiKeyEnv,
    baseUrl,
    baseUrlEnv,
    useProxy,
    proxyUrl,
    pacing: bound?.config.pacing,
    offpeakWindow: bound?.config.offpeak_window,
    allowedHarnesses: bound?.config.allowed_harnesses,
    endpointProtocol,
  };
}

export function assertSlotHarnessAllowed(
  slot: EvalSlotConfig,
  policy: ResolvedSlotProviderPolicy,
): void {
  if (slot.harness_adapter === 'manual-import') {
    return;
  }
  if (
    policy.allowedHarnesses &&
    policy.allowedHarnesses.length > 0 &&
    !policy.allowedHarnesses.includes(slot.harness_adapter)
  ) {
    throw new Error(
      `Slot "${slot.slot_id}" uses harness "${slot.harness_adapter}", which is not allowed by provider "${policy.providerId}" (allowed: ${policy.allowedHarnesses.join(', ')}).`,
    );
  }
}

export function assertDirectHttpJudgeAllowed(params: {
  role: string;
  protocol: EvalJudgeProtocol;
  billingMode?: ApiBillingMode;
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
}): void {
  const { role, protocol, billingMode, providerId, baseUrl, apiKey } = params;
  if (protocol === 'dsh-cli') {
    return;
  }

  // Defense line 1: declarative subscription billing mode guard
  if (billingMode === 'subscription') {
    throw new JudgeComplianceError(
      `Judge "${role}" uses subscription provider "${providerId ?? 'unknown'}" and cannot use direct HTTP protocol "${protocol}". Use headless harness "dsh-cli" or switch to a pay_as_you_go provider.`,
    );
  }

  // Defense line 2: heuristic safeguard for mislabeled or legacy inline configs
  if (baseUrl) {
    try {
      const hostname = new URL(baseUrl).hostname
        .toLowerCase()
        .replace(/\.+$/, '');
      if (SUBSCRIPTION_HOST_PATTERN.test(hostname)) {
        throw new JudgeComplianceError(
          `Judge "${role}" targets subscription endpoint host "${hostname}" with direct HTTP protocol "${protocol}". Route via headless harness "dsh-cli" or switch to a pay_as_you_go endpoint.`,
        );
      }
    } catch (err) {
      if (err instanceof JudgeComplianceError) {
        throw err;
      }
    }
  }

  if (apiKey && apiKey.trim().toLowerCase().startsWith('sk-sp-')) {
    throw new JudgeComplianceError(
      `Judge "${role}" appears to use a subscription credential prefix with direct HTTP protocol "${protocol}". Route via headless harness "dsh-cli" or switch to a pay_as_you_go credential.`,
    );
  }
}

export function resolveDecision2Policy(params: {
  judgeConfig: EvalJudgeConfig;
  providers?: Record<string, EvalProviderConfig>;
  evalEnv: Record<string, string>;
}): ResolvedDecision2Policy {
  const { judgeConfig, providers, evalEnv } = params;
  const d2 = judgeConfig.l2_decision2;
  const bound = getProviderOrThrow(
    d2.provider,
    providers,
    'judge.l2_decision2',
  );

  const endpoint =
    d2.endpoint ??
    bound?.config.endpoints?.gemini_decisions ??
    DEFAULT_DECISION2_ENDPOINT;
  const apiKeyEnv =
    d2.api_key_env ?? bound?.config.api_key_env ?? DEFAULT_DECISION2_API_KEY_ENV;
  const apiKey = evalEnv[apiKeyEnv] ?? '';

  assertDirectHttpJudgeAllowed({
    role: 'l2_decision2',
    protocol: 'openai',
    billingMode: bound?.config.billing_mode,
    providerId: bound?.id ?? 'inline:l2_decision2',
    baseUrl: endpoint,
    apiKey,
  });

  // Legacy compatibility: without top-level `providers` registry and explicit `use_proxy`,
  // retain previous behavior of reading judge_env proxy when configured.
  const hasProvidersRegistry = Boolean(
    providers && Object.keys(providers).length > 0,
  );
  const useProxy =
    d2.use_proxy ??
    bound?.config.use_proxy ??
    (!hasProvidersRegistry && Boolean(judgeConfig.judge_env));

  const proxyUrl = resolveProxyUrlFromEnv({
    useProxy,
    provider: bound?.config,
    judgeConfig,
    evalEnv,
  });

  return {
    providerId: bound?.id ?? 'inline:l2_decision2',
    billingMode: bound?.config.billing_mode,
    endpoint,
    model: d2.model,
    apiKeyEnv,
    apiKey,
    useProxy,
    proxyUrl,
    zeroRetentionPaidTier:
      d2.zero_retention_paid_tier ??
      bound?.config.zero_retention_paid_tier ??
      false,
    maxInputTokensPerMin:
      d2.max_input_tokens_per_min ??
      bound?.config.max_input_tokens_per_min ??
      DEFAULT_DECISION2_TPM_CAP,
    escalationProbThreshold: d2.escalation_prob_threshold,
    minScoreThreshold: d2.min_score_threshold,
    offpeakWindow: bound?.config.offpeak_window,
  };
}

export function resolveJudgeTargetPolicy(params: {
  role: string;
  providerRef?: string;
  protocol?: EvalJudgeProtocol;
  baseUrl?: string;
  apiKeyEnv?: string;
  useProxy?: boolean;
  judgeConfig: EvalJudgeConfig;
  providers?: Record<string, EvalProviderConfig>;
  evalEnv: Record<string, string>;
}): ResolvedJudgeTargetPolicy {
  const {
    role,
    providerRef,
    protocol: explicitProtocol,
    baseUrl: explicitBaseUrl,
    apiKeyEnv: explicitApiKeyEnv,
    useProxy: explicitUseProxy,
    judgeConfig,
    providers,
    evalEnv,
  } = params;

  const bound = getProviderOrThrow(providerRef, providers, `Judge "${role}"`);
  const billingMode = bound?.config.billing_mode;
  const headlessJudgeHarness: HeadlessJudgeHarnessId =
    bound?.config.headless_judge_harness ?? 'dsh-cli';

  let protocol: EvalJudgeProtocol;
  if (billingMode === 'subscription') {
    if (explicitProtocol === 'openai' || explicitProtocol === 'anthropic') {
      throw new JudgeComplianceError(
        `Judge "${role}" uses subscription provider "${bound!.id}" and cannot use direct HTTP protocol "${explicitProtocol}". Use headless harness "${headlessJudgeHarness}" or switch to a pay_as_you_go provider.`,
      );
    }
    protocol = explicitProtocol ?? headlessJudgeHarness;
  } else if (explicitProtocol) {
    protocol = explicitProtocol;
  } else {
    const hasOpenAi = Boolean(
      bound?.config.endpoints?.openai || bound?.config.endpoints?.openai_env,
    );
    const hasAnthropic = Boolean(
      bound?.config.endpoints?.anthropic ||
        bound?.config.endpoints?.anthropic_env,
    );
    protocol = !hasOpenAi && hasAnthropic ? 'anthropic' : 'openai';
  }

  const endpointKind: 'openai' | 'anthropic' =
    protocol === 'anthropic' ? 'anthropic' : 'openai';
  const providerEndpoint = resolveEndpointForProtocol(
    bound?.config,
    endpointKind,
    evalEnv,
  );
  const altEndpoint =
    !explicitBaseUrl && !providerEndpoint.url && protocol === 'dsh-cli'
      ? resolveEndpointForProtocol(bound?.config, 'anthropic', evalEnv)
      : {};

  const baseUrl =
    explicitBaseUrl ?? providerEndpoint.url ?? altEndpoint.url ?? '';
  if (!baseUrl) {
    throw new Error(
      `Judge "${role}" could not resolve base_url (provider="${bound?.id ?? 'inline'}", protocol="${protocol}").`,
    );
  }

  const apiKeyEnv = explicitApiKeyEnv ?? bound?.config.api_key_env ?? '';
  if (!apiKeyEnv) {
    throw new Error(
      `Judge "${role}" is missing api_key_env (provider="${bound?.id ?? 'inline'}").`,
    );
  }
  const apiKey = evalEnv[apiKeyEnv] ?? '';

  // Always enforce compliance guard inside the single target-resolution chokepoint
  assertDirectHttpJudgeAllowed({
    role,
    protocol,
    billingMode,
    providerId: bound?.id ?? `inline:${role}`,
    baseUrl,
    apiKey,
  });

  const hasProvidersRegistry = Boolean(
    providers && Object.keys(providers).length > 0,
  );
  const useProxy =
    explicitUseProxy ??
    bound?.config.use_proxy ??
    (!hasProvidersRegistry && Boolean(judgeConfig.judge_env));

  const proxyUrl = resolveProxyUrlFromEnv({
    useProxy,
    provider: bound?.config,
    judgeConfig,
    evalEnv,
  });

  return {
    role,
    providerId: bound?.id ?? `inline:${role}`,
    billingMode,
    protocol,
    baseUrl,
    apiKeyEnv,
    apiKey,
    useProxy,
    proxyUrl,
    pacing: bound?.config.pacing,
    offpeakWindow: bound?.config.offpeak_window,
    headlessJudgeHarness,
  };
}

export function judgeMatrixUsesDshCli(params: {
  judgeConfig: EvalJudgeConfig;
  providers?: Record<string, EvalProviderConfig>;
  evalEnv: Record<string, string>;
}): boolean {
  const { judgeConfig, providers, evalEnv } = params;
  const targets: Array<{
    role: string;
    providerRef?: string;
    protocol?: EvalJudgeProtocol;
    baseUrl?: string;
    apiKeyEnv?: string;
    useProxy?: boolean;
  }> = [
    {
      role: 'l3_primary',
      providerRef: judgeConfig.l3_generative.provider,
      protocol: judgeConfig.l3_generative.protocol,
      baseUrl: judgeConfig.l3_generative.base_url,
      apiKeyEnv: judgeConfig.l3_generative.api_key_env,
      useProxy: judgeConfig.l3_generative.use_proxy,
    },
  ];
  if (
    judgeConfig.l3_generative.secondary_model &&
    (judgeConfig.l3_generative.secondary_provider ||
      judgeConfig.l3_generative.secondary_base_url)
  ) {
    targets.push({
      role: 'l3_secondary',
      providerRef: judgeConfig.l3_generative.secondary_provider,
      protocol: judgeConfig.l3_generative.secondary_protocol,
      baseUrl: judgeConfig.l3_generative.secondary_base_url,
      apiKeyEnv: judgeConfig.l3_generative.secondary_api_key_env,
      useProxy: judgeConfig.l3_generative.secondary_use_proxy,
    });
  }
  if (judgeConfig.l2_fallback) {
    targets.push({
      role: 'l2_fallback',
      providerRef: judgeConfig.l2_fallback.provider,
      protocol: judgeConfig.l2_fallback.protocol,
      baseUrl: judgeConfig.l2_fallback.base_url,
      apiKeyEnv: judgeConfig.l2_fallback.api_key_env,
      useProxy: judgeConfig.l2_fallback.use_proxy,
    });
  }

  for (const t of targets) {
    if (t.protocol === 'dsh-cli') {
      return true;
    }
    if (t.providerRef && providers?.[t.providerRef]?.billing_mode === 'subscription') {
      return true;
    }
    try {
      const resolved = resolveJudgeTargetPolicy({
        ...t,
        judgeConfig,
        providers,
        evalEnv,
      });
      if (resolved.protocol === 'dsh-cli') {
        return true;
      }
    } catch {
      // Ignore misconfigured targets here; pre-flight / audit reports the exact error.
    }
  }
  return false;
}

export interface OffpeakCheckResult {
  allowed: boolean;
  msUntilNextWindow: number;
  reason: string;
}

export function parseHhMmToMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  return Number.parseInt(hStr!, 10) * 60 + Number.parseInt(mStr!, 10);
}

export function evaluateOffpeakWindow(
  window: EvalOffpeakWindow | undefined,
  nowDate: Date,
): OffpeakCheckResult {
  if (!window) {
    return { allowed: true, msUntilNextWindow: 0, reason: 'no_window_configured' };
  }

  const day = nowDate.getDay(); // 0=Sun, 6=Sat
  const isWeekend = day === 0 || day === 6;
  if (window.weekend_all_day && isWeekend) {
    return { allowed: true, msUntilNextWindow: 0, reason: 'weekend_all_day' };
  }

  const startMin = parseHhMmToMinutes(window.start);
  const endMin = parseHhMmToMinutes(window.end);
  const curMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  const curSecMs = nowDate.getSeconds() * 1000 + nowDate.getMilliseconds();

  let inWindow: boolean;
  if (startMin === endMin) {
    inWindow = true;
  } else if (startMin < endMin) {
    inWindow = curMin >= startMin && curMin < endMin;
  } else {
    inWindow = curMin >= startMin || curMin < endMin;
  }

  if (inWindow) {
    return { allowed: true, msUntilNextWindow: 0, reason: 'inside_offpeak_window' };
  }

  let deltaMinutes = startMin - curMin;
  if (deltaMinutes <= 0) {
    deltaMinutes += 24 * 60;
  }
  if (window.weekend_all_day && day === 5) {
    const minutesUntilSaturday = 24 * 60 - curMin;
    deltaMinutes = Math.min(deltaMinutes, minutesUntilSaturday);
  }
  const msUntilNextWindow = Math.max(1_000, deltaMinutes * 60_000 - curSecMs);
  return {
    allowed: false,
    msUntilNextWindow,
    reason: `outside_offpeak_window (${window.start}-${window.end})`,
  };
}

export async function waitForActiveOffpeakWindows(params: {
  windows: Array<{ source: string; window: EvalOffpeakWindow }>;
  clock: EvalClock;
  waitForWindow?: boolean;
  ignoreOffpeak?: boolean;
  log?: (msg: string) => void;
  maxIterations?: number;
}): Promise<void> {
  const {
    windows,
    clock,
    waitForWindow = false,
    ignoreOffpeak = false,
    log = () => {},
    maxIterations = 16,
  } = params;
  if (ignoreOffpeak || windows.length === 0) {
    return;
  }
  for (let iter = 0; iter < maxIterations; iter++) {
    const nowDate = new Date(clock.now());
    let longestWaitMs = 0;
    const blockedReasons: string[] = [];
    for (const entry of windows) {
      const check = evaluateOffpeakWindow(entry.window, nowDate);
      if (!check.allowed) {
        blockedReasons.push(`${entry.source}: ${check.reason}`);
        if (check.msUntilNextWindow > longestWaitMs) {
          longestWaitMs = check.msUntilNextWindow;
        }
      }
    }
    if (blockedReasons.length === 0) {
      return;
    }
    if (!waitForWindow) {
      throw new Error(
        `Blocked by offpeak_window policy (${blockedReasons.join('; ')}). Re-run during off-peak hours, pass --wait-for-window, or pass --ignore-offpeak.`,
      );
    }
    log(
      `[schedule] Outside offpeak window (${blockedReasons.join('; ')}); sleeping ${Math.ceil(longestWaitMs / 1000)}s until window opens.`,
    );
    await clock.sleep(longestWaitMs);
  }
  throw new Error(
    `Unable to find an overlapping offpeak_window after ${maxIterations} waits (windows may be disjoint).`,
  );
}

export class ProviderPacer {
  private readonly clock: EvalClock;
  private readonly rng: () => number;
  private readonly lastCompletedAtByProvider = new Map<string, number>();

  constructor(options?: { clock?: EvalClock; rng?: () => number }) {
    this.clock = options?.clock ?? systemEvalClock;
    this.rng = options?.rng ?? Math.random;
  }

  public computeRemainingWaitMs(
    providerId: string,
    pacing: EvalProviderPacingConfig | undefined,
  ): number {
    if (!pacing || pacing.min_interval_sec <= 0) {
      return 0;
    }
    const lastTs = this.lastCompletedAtByProvider.get(providerId);
    if (lastTs === undefined) {
      return 0;
    }
    const jitterSec = Math.max(0, pacing.jitter_sec ?? 0);
    const sample = Math.min(1, Math.max(0, this.rng()));
    const requiredMs = (pacing.min_interval_sec + sample * jitterSec) * 1000;
    const elapsedMs = Math.max(0, this.clock.now() - lastTs);
    return Math.max(0, Math.ceil(requiredMs - elapsedMs));
  }

  public async waitBeforeCall(
    providerId: string,
    pacing: EvalProviderPacingConfig | undefined,
  ): Promise<number> {
    const waitMs = this.computeRemainingWaitMs(providerId, pacing);
    if (waitMs > 0) {
      await this.clock.sleep(waitMs);
    }
    return waitMs;
  }

  public markCallFinished(providerId: string): void {
    this.lastCompletedAtByProvider.set(providerId, this.clock.now());
  }
}
