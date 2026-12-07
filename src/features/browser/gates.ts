/**
 * Browser 双闸前端预检（镜像 Rust `assert_gates_open` 的设置层语义）
 *
 * - 父闸 `desktop.workbenchMode`：必须走权威 `resolveWorkbenchModeEnabled`
 *   （键缺失 → 默认 true + 哨兵迁移），禁止裸 `get_setting(...) === 'true'`。
 * - 子闸 `desktop.workbenchBrowserEnabled`：仍为显式 opt-in（缺失 → 关闭）；
 *   truthy 解析对齐 Rust `is_truthy`（`1|true|yes|on`，大小写不敏感）。
 *
 * 真源仍在 Rust；本层在 open/navigate 前预检并触发父闸迁移，避免语义分叉。
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import i18n from '@/i18n';
import { isMobilePlatform, isWebUiShell } from '@/utils/platform';
import { getSetting, saveSetting } from '@/utils/settingsApi';

import { browserMessages } from './browserMessages';
import { BROWSER_SETTING_KEYS, isLoopbackHost, isValidBrowserCdpUrl } from './navigationPolicy';

export const WORKBENCH_MODE_SETTING_KEY = 'desktop.workbenchMode';
export const WORKBENCH_MODE_MIGRATED_KEY = 'desktop.workbenchMode.migrated.v1';

export interface WorkbenchModeResolveResult {
  enabled: boolean;
  migratedNow: boolean;
}

let cachedWorkbenchModeEnabled: boolean | null = null;

export function parseWorkbenchModeRaw(raw: unknown): boolean | null {
  const trimmed = String(raw ?? '').trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return null;
}

export function interpretWorkbenchModeEnabled(raw: unknown): boolean {
  return parseWorkbenchModeRaw(raw) ?? true;
}

export function getCachedWorkbenchModeEnabled(): boolean | null {
  return cachedWorkbenchModeEnabled;
}

export function setCachedWorkbenchModeEnabled(enabled: boolean): void {
  cachedWorkbenchModeEnabled = enabled;
}

export function __resetWorkbenchModeCacheForTest(): void {
  cachedWorkbenchModeEnabled = null;
}

export async function resolveWorkbenchModeEnabled(): Promise<WorkbenchModeResolveResult> {
  try {
    const raw = await getSetting(WORKBENCH_MODE_SETTING_KEY);
    const explicit = parseWorkbenchModeRaw(raw);
    if (explicit !== null) {
      setCachedWorkbenchModeEnabled(explicit);
      return { enabled: explicit, migratedNow: false };
    }

    const migratedRaw = await getSetting(WORKBENCH_MODE_MIGRATED_KEY);
    const alreadyMigrated = String(migratedRaw ?? '').trim() === 'true';

    if (alreadyMigrated) {
      try {
        await saveSetting(WORKBENCH_MODE_SETTING_KEY, 'true');
      } catch {
        // Ignore backfill failure; default remains enabled.
      }
      setCachedWorkbenchModeEnabled(true);
      return { enabled: true, migratedNow: false };
    }

    await saveSetting(WORKBENCH_MODE_SETTING_KEY, 'true');
    await saveSetting(WORKBENCH_MODE_MIGRATED_KEY, 'true');

    showGlobalNotification(
      'info',
      i18n.t('workbench:settings.mode.migratedNotice', {
        defaultValue: '已启用学习桌面，可在设置切回经典模式',
      }),
    );

    setCachedWorkbenchModeEnabled(true);
    return { enabled: true, migratedNow: true };
  } catch {
    setCachedWorkbenchModeEnabled(true);
    return { enabled: true, migratedNow: false };
  }
}

function isValidLoopbackCdpSetting(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || !isValidBrowserCdpUrl(trimmed)) return false;
  try {
    return isLoopbackHost(new URL(trimmed).hostname);
  } catch {
    return false;
  }
}

async function resolveSurfaceHostModeWithFallback(): Promise<string> {
  try {
    const rawMode = await tauriInvoke<unknown>('browser_get_surface_host_mode');
    if (typeof rawMode === 'string' && rawMode.trim() !== '') {
      return rawMode.trim().toLowerCase();
    }
  } catch {
    // Fall back to shell/setting heuristics when the host command is unavailable.
  }
  if (!isWebUiShell()) {
    return 'embedded';
  }
  try {
    const cdpSetting = await getSetting(BROWSER_SETTING_KEYS.cdpUrl);
    return isValidLoopbackCdpSetting(cdpSetting) ? 'remote' : 'unsupported';
  } catch {
    return 'unsupported';
  }
}

export interface BrowserGatesSnapshot {
  /** 父闸：学习桌面总开关（缺失默认 true） */
  workbenchModeEnabled: boolean;
  /** 子闸：内置浏览器（缺失默认 false） */
  browserEnabled: boolean;
  /** 两闸均开 */
  open: boolean;
}

/** 闸门关闭错误（避免与 browserApi 循环依赖；由 API 层映射为 BrowserApiError） */
export class BrowserGateClosedError extends Error {
  readonly code = 'BROWSER_GATE_CLOSED';

  constructor(message: string) {
    super(message);
    this.name = 'BrowserGateClosedError';
  }
}

/**
 * 子闸 opt-in：对齐 Rust `is_browser_child_gate_enabled` / `is_truthy`。
 * 缺失 / 空 / 非 truthy → false（不得把父闸默认开误用到子闸）。
 */
export function interpretBrowserChildGateEnabled(raw: unknown): boolean {
  if (raw == null) return false;
  const v = String(raw).trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * 纯函数设置半边，对齐 Rust `assert_settings_gates_open`（无 DB 迁移副作用）。
 * 父闸用 `interpretWorkbenchModeEnabled`（缺失/非法 → true；仅显式 `"false"` 关）。
 */
export function evaluateBrowserSettingsGates(
  workbenchRaw: unknown,
  browserRaw: unknown,
): BrowserGatesSnapshot & { closeMessage: string | null } {
  const workbenchModeEnabled = interpretWorkbenchModeEnabled(workbenchRaw);
  const browserEnabled = interpretBrowserChildGateEnabled(browserRaw);
  const open = workbenchModeEnabled && browserEnabled;
  let closeMessage: string | null = null;
  if (!workbenchModeEnabled) {
    closeMessage = browserMessages.needWorkbench();
  } else if (!browserEnabled) {
    closeMessage = browserMessages.needBrowserEnabled();
  }
  return { workbenchModeEnabled, browserEnabled, open, closeMessage };
}

/**
 * 解析双闸状态。父闸始终 await resolveWorkbenchModeEnabled（含迁移语义）。
 */
export async function resolveBrowserGates(): Promise<BrowserGatesSnapshot> {
  const { enabled: workbenchModeEnabled } = await resolveWorkbenchModeEnabled();

  let browserEnabled = false;
  try {
    const raw = await tauriInvoke<string | null>('get_setting', {
      key: BROWSER_SETTING_KEYS.enabled,
    });
    browserEnabled = interpretBrowserChildGateEnabled(raw);
  } catch {
    browserEnabled = false;
  }

  return {
    workbenchModeEnabled,
    browserEnabled,
    open: workbenchModeEnabled && browserEnabled,
  };
}

/**
 * 同步快照：仅当父闸已有进程内缓存时可用；否则返回 null（调用方应 await resolve）。
 */
export function peekBrowserParentGateFromCache(): boolean | null {
  return getCachedWorkbenchModeEnabled();
}

/** open / navigate 前调用；任一闸关闭则抛出 BrowserGateClosedError */
export async function assertBrowserGatesOpen(): Promise<BrowserGatesSnapshot> {
  const gates = await resolveBrowserGates();
  if (!gates.workbenchModeEnabled) {
    throw new BrowserGateClosedError(browserMessages.needWorkbench());
  }
  if (!gates.browserEnabled) {
    throw new BrowserGateClosedError(browserMessages.needBrowserEnabled());
  }
  return gates;
}

/** Feature-flag key mirrored from Rust `FLAG_UI_WORKBENCH_BROWSER`. */
export const WORKBENCH_BROWSER_FEATURE_FLAG = 'ui.workbench_browser';
/** Dependent feature-flag key for Agent browser co-vision & automation. */
export const BROWSER_AGENT_FEATURE_FLAG = 'tools.browser_agent';

export type BrowserCapabilityStatus =
  | 'available'
  | 'needs_activation'
  | 'disabled_by_policy'
  | 'unsupported';

export interface BrowserEffectiveCapabilitySnapshot {
  status: BrowserCapabilityStatus;
  workbenchModeEnabled: boolean;
  browserEnabled: boolean;
  browserFeatureFlagEnabled: boolean;
  agentControlEnabled: boolean;
  agentFeatureFlagEnabled: boolean;
  hostMode: string;
  agentAutomationSupported: boolean;
  closeMessage: string | null;
}

export function deriveEffectiveBrowserCapability(input: {
  workbenchModeEnabled: boolean;
  browserEnabled: boolean;
  browserFeatureFlagEnabled: boolean;
  featureFlagUnavailable?: boolean;
  agentControlEnabled: boolean;
  agentFeatureFlagEnabled: boolean;
  agentFlagBlockedByPolicy?: boolean;
  hostMode: string;
  agentAutomationSupported: boolean;
}): BrowserEffectiveCapabilitySnapshot {
  if (input.hostMode === 'unsupported' || !input.agentAutomationSupported) {
    return {
      status: 'unsupported',
      workbenchModeEnabled: input.workbenchModeEnabled,
      browserEnabled: input.browserEnabled,
      browserFeatureFlagEnabled: input.browserFeatureFlagEnabled,
      agentControlEnabled: input.agentControlEnabled,
      agentFeatureFlagEnabled: input.agentFeatureFlagEnabled,
      hostMode: input.hostMode,
      agentAutomationSupported: input.agentAutomationSupported,
      closeMessage: browserMessages.unsupported(),
    };
  }
  if (!input.browserFeatureFlagEnabled || input.agentFlagBlockedByPolicy === true) {
    return {
      status: 'disabled_by_policy',
      workbenchModeEnabled: input.workbenchModeEnabled,
      browserEnabled: input.browserEnabled,
      browserFeatureFlagEnabled: input.browserFeatureFlagEnabled,
      agentControlEnabled: input.agentControlEnabled,
      agentFeatureFlagEnabled: input.agentFeatureFlagEnabled,
      hostMode: input.hostMode,
      agentAutomationSupported: input.agentAutomationSupported,
      closeMessage: input.featureFlagUnavailable
        ? browserMessages.flagUnreadable()
        : browserMessages.flagDisabled(),
    };
  }
  if (!input.workbenchModeEnabled) {
    return {
      status: 'needs_activation',
      workbenchModeEnabled: input.workbenchModeEnabled,
      browserEnabled: input.browserEnabled,
      browserFeatureFlagEnabled: input.browserFeatureFlagEnabled,
      agentControlEnabled: input.agentControlEnabled,
      agentFeatureFlagEnabled: input.agentFeatureFlagEnabled,
      hostMode: input.hostMode,
      agentAutomationSupported: input.agentAutomationSupported,
      closeMessage: browserMessages.needWorkbench(),
    };
  }
  if (!input.browserEnabled) {
    return {
      status: 'needs_activation',
      workbenchModeEnabled: input.workbenchModeEnabled,
      browserEnabled: input.browserEnabled,
      browserFeatureFlagEnabled: input.browserFeatureFlagEnabled,
      agentControlEnabled: input.agentControlEnabled,
      agentFeatureFlagEnabled: input.agentFeatureFlagEnabled,
      hostMode: input.hostMode,
      agentAutomationSupported: input.agentAutomationSupported,
      closeMessage: browserMessages.needBrowserEnabled(),
    };
  }
  if (!input.agentControlEnabled || !input.agentFeatureFlagEnabled) {
    return {
      status: 'needs_activation',
      workbenchModeEnabled: input.workbenchModeEnabled,
      browserEnabled: input.browserEnabled,
      browserFeatureFlagEnabled: input.browserFeatureFlagEnabled,
      agentControlEnabled: input.agentControlEnabled,
      agentFeatureFlagEnabled: input.agentFeatureFlagEnabled,
      hostMode: input.hostMode,
      agentAutomationSupported: input.agentAutomationSupported,
      closeMessage: browserMessages.disabled(),
    };
  }
  return {
    status: 'available',
    workbenchModeEnabled: input.workbenchModeEnabled,
    browserEnabled: input.browserEnabled,
    browserFeatureFlagEnabled: input.browserFeatureFlagEnabled,
    agentControlEnabled: input.agentControlEnabled,
    agentFeatureFlagEnabled: input.agentFeatureFlagEnabled,
    hostMode: input.hostMode,
    agentAutomationSupported: input.agentAutomationSupported,
    closeMessage: null,
  };
}

/**
 * Full launchability: settings dual-gate AND ui.workbench_browser feature flag.
 * Production builds ship the flag enabled on supported surfaces, while explicit
 * policy overrides remain authoritative; calling Tauri browser_* while closed
 * runs reject_closed_gate and hides the native content window — never invoke
 * when this returns closed.
 */
export async function resolveBrowserLaunchability(): Promise<
  BrowserGatesSnapshot & { featureFlagEnabled: boolean; closeMessage: string | null }
> {
  if (isMobilePlatform() && !isWebUiShell()) {
    return {
      workbenchModeEnabled: false,
      browserEnabled: false,
      open: false,
      featureFlagEnabled: false,
      closeMessage: browserMessages.unsupported(),
    };
  }
  const [gates, hostMode] = await Promise.all([
    resolveBrowserGates(),
    resolveSurfaceHostModeWithFallback(),
  ]);
  if (hostMode === 'unsupported') {
    return {
      ...gates,
      open: false,
      featureFlagEnabled: false,
      closeMessage: browserMessages.unsupported(),
    };
  }

  let featureFlagEnabled = false;
  let featureFlagUnavailable = false;
  try {
    featureFlagEnabled = (await tauriInvoke<boolean>('is_feature_enabled', {
      featureName: WORKBENCH_BROWSER_FEATURE_FLAG,
      userId: null,
    })) === true;
  } catch {
    featureFlagUnavailable = true;
  }

  let closeMessage: string | null = null;
  if (!gates.workbenchModeEnabled) {
    closeMessage = browserMessages.needWorkbench();
  } else if (!gates.browserEnabled) {
    closeMessage = browserMessages.needBrowserEnabled();
  } else if (!featureFlagEnabled) {
    closeMessage = featureFlagUnavailable
      ? browserMessages.flagUnreadable()
      : browserMessages.flagDisabled();
  }

  return {
    ...gates,
    open: gates.open && featureFlagEnabled,
    featureFlagEnabled,
    closeMessage,
  };
}

export async function assertBrowserLaunchable(): Promise<BrowserGatesSnapshot> {
  const snap = await resolveBrowserLaunchability();
  if (!snap.open) {
    throw new BrowserGateClosedError(snap.closeMessage ?? browserMessages.disabled());
  }
  return snap;
}

/**
 * Reread all effective host gates (`desktop.workbenchMode`, `desktop.workbenchBrowserEnabled`,
 * `desktop.workbenchBrowserAgentControl`, `ui.workbench_browser`, `tools.browser_agent`, and
 * surface host mode) and derive a single honest capability verdict.
 */
export async function resolveEffectiveBrowserCapability(): Promise<BrowserEffectiveCapabilitySnapshot> {
  if (isMobilePlatform() && !isWebUiShell()) {
    return deriveEffectiveBrowserCapability({
      workbenchModeEnabled: false,
      browserEnabled: false,
      browserFeatureFlagEnabled: false,
      agentControlEnabled: false,
      agentFeatureFlagEnabled: false,
      hostMode: 'unsupported',
      agentAutomationSupported: false,
    });
  }

  const gates = await resolveBrowserGates();
  let agentControlEnabled = false;
  try {
    const rawAgent = await getSetting(BROWSER_SETTING_KEYS.agentControl);
    agentControlEnabled = interpretBrowserChildGateEnabled(rawAgent);
  } catch {
    agentControlEnabled = false;
  }

  let browserFeatureFlagEnabled = false;
  let featureFlagUnavailable = false;
  try {
    browserFeatureFlagEnabled = (await tauriInvoke<boolean>('is_feature_enabled', {
      featureName: WORKBENCH_BROWSER_FEATURE_FLAG,
      userId: null,
    })) === true;
  } catch {
    featureFlagUnavailable = true;
  }

  let agentFeatureFlagEnabled = false;
  try {
    agentFeatureFlagEnabled = (await tauriInvoke<boolean>('is_feature_enabled', {
      featureName: BROWSER_AGENT_FEATURE_FLAG,
      userId: null,
    })) === true;
  } catch {
    agentFeatureFlagEnabled = false;
  }

  const hostMode = await resolveSurfaceHostModeWithFallback();

  const agentAutomationSupported =
    hostMode === 'embedded' || hostMode === 'remote' || hostMode === 'headless';

  return deriveEffectiveBrowserCapability({
    workbenchModeEnabled: gates.workbenchModeEnabled,
    browserEnabled: gates.browserEnabled,
    browserFeatureFlagEnabled,
    featureFlagUnavailable,
    agentControlEnabled,
    agentFeatureFlagEnabled,
    hostMode,
    agentAutomationSupported,
  });
}

/**
 * User-initiated activation for Browser co-vision.
 * - Keeps parent `desktop.workbenchMode` opt-outs and administrative flag overrides authoritative.
 * - NEVER modifies `desktop.workbenchBrowserNetworkMode` (full-network mode stays explicit opt-in).
 * - Reports `ok: true` ONLY after rereading effective host gates confirms activation succeeded.
 */
export async function activateBrowserCoVision(options?: {
  enableBrowser?: boolean;
  enableAgentControl?: boolean;
}): Promise<{ ok: boolean; capability: BrowserEffectiveCapabilitySnapshot }> {
  const enableBrowser = options?.enableBrowser !== false;
  const enableAgentControl = options?.enableAgentControl !== false;

  const initial = await resolveEffectiveBrowserCapability();
  if (
    initial.status === 'unsupported' ||
    initial.status === 'disabled_by_policy' ||
    !initial.workbenchModeEnabled
  ) {
    return { ok: false, capability: initial };
  }

  if (enableBrowser && !initial.browserEnabled) {
    await saveSetting(BROWSER_SETTING_KEYS.enabled, 'true');
  }
  if (enableAgentControl) {
    if (!initial.agentControlEnabled) {
      await saveSetting(BROWSER_SETTING_KEYS.agentControl, 'true');
    }
    if (!initial.agentFeatureFlagEnabled) {
      await tauriInvoke('update_feature_flag', {
        featureName: BROWSER_AGENT_FEATURE_FLAG,
        action: 'enable',
      });
    }
  }

  const reread = await resolveEffectiveBrowserCapability();
  if (enableAgentControl && reread.agentControlEnabled && !reread.agentFeatureFlagEnabled) {
    // Administrative policy (version range / user rollout / parent lock) kept tools.browser_agent off.
    await saveSetting(BROWSER_SETTING_KEYS.agentControl, 'false').catch(() => undefined);
    const locked = deriveEffectiveBrowserCapability({
      ...reread,
      agentControlEnabled: false,
      agentFlagBlockedByPolicy: true,
    });
    return { ok: false, capability: locked };
  }

  const ok = enableAgentControl
    ? reread.status === 'available'
    : reread.workbenchModeEnabled && reread.browserEnabled && reread.browserFeatureFlagEnabled;
  return { ok, capability: reread };
}
