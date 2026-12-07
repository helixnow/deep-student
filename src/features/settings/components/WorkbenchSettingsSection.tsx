/**
 * WorkbenchSettingsSection — 学习桌面（Workbench）实验设置区（P10）
 *
 * 设计文档：docs/dev/learning-os-workbench-design.md §3.3 / §6.5
 * 全部设置走现有 get_setting / save_setting invoke 模式。
 *
 * 事件契约（P11 / P4 消费）：
 * - 总开关变化：workbenchBus.setEnabled(v) + CustomEvent 'workbench:mode-changed' { enabled }
 * - 其余设置变化：CustomEvent 'workbench:settings-changed' { key, value }
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { deleteSetting, getSetting, saveSetting } from '@/utils/settingsApi';
import { CircleNotch, Image as ImageIcon } from '@phosphor-icons/react';

import { SettingRow, SettingsGroup, SettingsSlider, SwitchRow } from './settingsTabPrimitives';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { AppSelect } from '@/components/ui/app-menu';
import { Input } from '@/components/ui/shad/Input';
import { inputShellClass } from '@/components/ui/shad/inputShell';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';
import { DsButton } from '@/components/ui/DsButton';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { isImeComposing } from '@/utils/keyboard';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
// 刻意深路径导入：workbench 公共出口（index.ts）聚合了 chat/系统应用等重量级
// re-export，settings 页只需要 bus / 材质 / 壁纸预设三个轻量模块，
// 走 index 会把整条 chat store 链拖进 settings bundle（见 P10 进度文件遗留项）。
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { setMaterialTier, type MaterialTierSetting } from '@/features/workbench/core/materialTier';
import { listWorkbenchShortcuts } from '@/features/workbench/core/shortcuts';
import {
  parsePersistedTileMargins,
  parsePersistedWallpaper,
  type PersistedTileMargins,
} from '@/features/workbench/core/persistedSettings';
import { WALLPAPER_PRESETS, DEFAULT_WALLPAPER, type WallpaperConfig } from '@/features/workbench/components/WallpaperLayer';
import {
  parseTitleBarDoubleClickAction,
  type TitleBarDoubleClickAction,
} from '@/features/workbench/components/titleBarBehaviorStore';
import { AgentCapabilitySummary } from '@/features/workbench/components/AgentControlCenter';
import {
  persistBrowserNetworkModeSelection,
  type BrowserNetworkMode,
} from './browserNetworkModePersistence';
import { OPEN_WALLPAPER_MANAGER_EVENT } from '@/features/workbench/components/WallpaperManagerDialog';
import { importWallpaperToLibrary } from './wallpaperLibrary';
import { logWallpaperDiag } from '@/features/workbench/core/wallpaperDiagnostics';
import { resolveWorkbenchModeEnabled } from './workbenchMode';
import {
  BROWSER_AGENT_FEATURE_FLAG,
  deriveEffectiveBrowserCapability,
  interpretBrowserChildGateEnabled,
  isLoopbackHost,
  WORKBENCH_BROWSER_FEATURE_FLAG,
} from '@/features/browser';
import { isMobilePlatform, isWebUiShell, isWindows } from '@/utils/platform';
import { useRegisterSettingsDirtyCheck } from '@/stores/settingsShellStore';
import { runWorkbenchDeactivationTransaction } from '@/features/workbench/core/deactivationTransaction';
// 接缝三 handoff（r5 边界审阅接线）：与 workbenchMode.persistWorkbenchModeEnabled
// 同一调用点契约——持久化成功后、setEnabled(false)/mode-changed 之前交接焦点窗。
import { handoffWorkbenchToLegacyShell } from '@/features/workbench/core/legacyNavigationMap';
import { isWorkbenchDiagnosticsRequested } from '@/features/workbench/core/workbenchDiagnosticsGate';

export type PerformanceProfile = 'quality' | 'balanced' | 'performance' | 'custom';

export const WORKBENCH_SETTING_KEYS = {
  mode: 'desktop.workbenchMode',
  performanceProfile: 'desktop.workbenchPerformanceProfile',
  materialTier: 'desktop.workbenchMaterialTier',
  wallpaper: 'desktop.workbenchWallpaper',
  tileMargins: 'desktop.workbenchTileMargins',
  dockSize: 'desktop.workbenchDockSize',
  dockAutohide: 'desktop.workbenchDockAutohide',
  /**
   * 下次启动是否恢复上次桌面窗口布局（默认关：冷启动更快）。
   * 快照仍会后台保存；关闭时仅跳过启动 hydrate。
   */
  restoreSession: 'desktop.workbenchRestoreSession',
  /** 桌面组件（日程小组件等）显隐；缺省显示，与桌面右键菜单同一 key */
  desktopWidgets: 'desktop.workbenchDesktopWidgets',
  widgetAgenda: 'desktop.workbenchWidgetAgenda',
  widgetBriefing: 'desktop.workbenchWidgetBriefing',
  /** 菜单栏自动隐藏（StatusBar 自读；见 menuBarAutohideStore） */
  menuBarAutohide: 'desktop.workbenchMenuBarAutohide',
  /** 双击标题栏行为（WindowTitleBar 自读；见 titleBarBehaviorStore） */
  titleBarDoubleClick: 'desktop.workbenchTitleBarDoubleClick',
  devPanel: 'desktop.workbenchDevPanel',
  /** 内置浏览器子闸（受 workbenchMode 父闸约束） */
  browserEnabled: 'desktop.workbenchBrowserEnabled',
  browserNetworkMode: 'desktop.workbenchBrowserNetworkMode',
  browserAgentControl: 'desktop.workbenchBrowserAgentControl',
  browserCdpWindows: 'desktop.workbenchBrowserCdpWindows',
  browserCdpUrl: 'desktop.workbenchBrowserCdpUrl',
  /** ACR 双闸设置面（R1-17）：off | background | follow */
  agentControl: 'desktop.workbenchAgentControl',
  /** ACR 演出节奏（R1-17）：fast | normal | demo */
  agentPacing: 'desktop.workbenchAgentPacing',
} as const;

export type { BrowserNetworkMode } from './browserNetworkModePersistence';

/** ACR 桌面操控档（DESIGN §6） */
export type WorkbenchAgentControl = 'off' | 'background' | 'follow';

/** ACR 演出节奏档（DESIGN §4.3） */
export type WorkbenchAgentPacing = 'fast' | 'normal' | 'demo';

/** 性能预设 → 材质 */
export const PERFORMANCE_PROFILE_PRESETS: Record<
  Exclude<PerformanceProfile, 'custom'>,
  { materialTier: MaterialTierSetting }
> = {
  quality: { materialTier: 'full' },
  balanced: { materialTier: 'reduced' },
  performance: { materialTier: 'minimal' },
};

export type WallpaperSetting = WallpaperConfig;

export type TileMarginsSetting = PersistedTileMargins;

const DEFAULT_TILE_MARGINS: TileMarginsSetting = { enabled: true, px: 8 };
const TILE_MARGIN_MIN = 0;
const TILE_MARGIN_MAX = 32;
export const DOCK_SIZE_MIN = 75;
export const DOCK_SIZE_MAX = 125;
export const DOCK_SIZE_DEFAULT = 100;
const PRESET_IDS = WALLPAPER_PRESETS.map((preset) => preset.id);

function dispatchSettingsChanged(key: string, value: unknown): void {
  try {
    window.dispatchEvent(new CustomEvent('workbench:settings-changed', { detail: { key, value } }));
  } catch {
    // noop
  }
}

async function closeBrowserForDisabledGate(): Promise<void> {
  try {
    await tauriInvoke('browser_close', {});
  } catch (error) {
    // Browser may be unavailable or already closed; the persisted gate remains authoritative.
    console.warn('[WorkbenchSettings] browser gate cleanup failed:', getErrorMessage(error));
  }
}

function parseProfile(raw: unknown): PerformanceProfile {
  const v = String(raw ?? '');
  if (v === 'quality' || v === 'balanced' || v === 'performance' || v === 'custom') return v;
  return 'custom';
}

function parseMaterialTier(raw: unknown): MaterialTierSetting {
  const tier = String(raw ?? '');
  return tier === 'full' || tier === 'reduced' || tier === 'minimal' ? tier : 'auto';
}

function parseBrowserNetworkMode(raw: unknown): BrowserNetworkMode {
  return String(raw ?? '') === 'full' ? 'full' : 'local_whitelist';
}

const CDP_URL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

function isValidBrowserCdpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:https?|wss?):\/\//i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return CDP_URL_SCHEMES.has(parsed.protocol.toLowerCase()) && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function parseAgentControl(raw: unknown): WorkbenchAgentControl {
  const v = String(raw ?? '').trim();
  if (!v) return 'follow'; // 未设置 = 开箱默认跟随
  if (v === 'off' || v === 'background' || v === 'follow') return v;
  return 'off';
}

function parseAgentPacing(raw: unknown): WorkbenchAgentPacing {
  const v = String(raw ?? '');
  if (v === 'fast' || v === 'normal' || v === 'demo') return v;
  return 'normal';
}

export function parseDockSize(raw: unknown): number {
  const value = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(value)) return DOCK_SIZE_DEFAULT;
  return Math.max(DOCK_SIZE_MIN, Math.min(DOCK_SIZE_MAX, value));
}

export interface WorkbenchSettingsSectionProps {
  className?: string;
}

export const WorkbenchSettingsSection: React.FC<WorkbenchSettingsSectionProps> = ({ className }) => {
  const { t } = useTranslation(['workbench', 'settings']);

  const [loaded, setLoaded] = useState(false);
  const [mode, setMode] = useState(true);
  const [performanceProfile, setPerformanceProfile] = useState<PerformanceProfile>('custom');
  const [materialTier, setMaterialTierState] = useState<MaterialTierSetting>('auto');
  const [wallpaper, setWallpaper] = useState<WallpaperSetting>(DEFAULT_WALLPAPER);
  const [wallpaperImportPending, setWallpaperImportPending] = useState(false);
  const wallpaperImportPendingRef = useRef(false);
  const [tileMargins, setTileMargins] = useState<TileMarginsSetting>(DEFAULT_TILE_MARGINS);
  const [dockSize, setDockSize] = useState(DOCK_SIZE_DEFAULT);
  const [dockAutohide, setDockAutohide] = useState(false);
  const [restoreSession, setRestoreSession] = useState(false);
  const [desktopWidgets, setDesktopWidgets] = useState(true);
  const [widgetAgenda, setWidgetAgenda] = useState(true);
  const [widgetBriefing, setWidgetBriefing] = useState(true);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [menuBarAutohide, setMenuBarAutohide] = useState(false);
  const [titleBarDoubleClick, setTitleBarDoubleClick] = useState<TitleBarDoubleClickAction>('zoom');
  const [devPanel, setDevPanel] = useState(false);
  const [browserEnabled, setBrowserEnabled] = useState(false);
  const [browserFeatureFlagEnabled, setBrowserFeatureFlagEnabled] = useState(() => !isWebUiShell());
  const [browserAgentFlagEnabled, setBrowserAgentFlagEnabled] = useState(false);
  const [browserHostMode, setBrowserHostMode] = useState(() => (isWebUiShell() ? 'remote' : 'embedded'));
  const [browserNetworkMode, setBrowserNetworkMode] = useState<BrowserNetworkMode>('local_whitelist');
  const [browserNetworkModeSaving, setBrowserNetworkModeSaving] = useState(false);
  const [browserAgentControl, setBrowserAgentControl] = useState(false);
  const [browserGateSaving, setBrowserGateSaving] = useState(false);
  const [browserCdpWindows, setBrowserCdpWindows] = useState(false);
  const [browserCdpUrl, setBrowserCdpUrl] = useState('');
  const [browserCdpUrlDraft, setBrowserCdpUrlDraft] = useState('');
  const [browserCdpUrlError, setBrowserCdpUrlError] = useState<string | null>(null);
  const [browserCdpUrlSaving, setBrowserCdpUrlSaving] = useState(false);
  const [browserAdvancedOpen, setBrowserAdvancedOpen] = useState(false);
  const [browserFullNetworkConfirmOpen, setBrowserFullNetworkConfirmOpen] = useState(false);
  const [agentControl, setAgentControl] = useState<WorkbenchAgentControl>('follow');
  const [agentPacing, setAgentPacing] = useState<WorkbenchAgentPacing>('normal');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const read = (key: string) =>
        getSetting(key);
      const [
        modeResult,
        profileVal,
        tierVal,
        wallpaperVal,
        marginsVal,
        dockSizeVal,
        autohideVal,
        restoreSessionVal,
        desktopWidgetsVal,
        widgetAgendaVal,
        widgetBriefingVal,
        menuBarAutohideVal,
        titleBarDoubleClickVal,
        devPanelVal,
        browserEnabledVal,
        browserNetworkModeVal,
        browserAgentControlVal,
        browserCdpWindowsVal,
        browserCdpUrlVal,
        agentControlVal,
        agentPacingVal,
        browserFeatureFlagVal,
        browserAgentFlagVal,
        hostModeVal,
      ] = await Promise.all([
        resolveWorkbenchModeEnabled(),
        read(WORKBENCH_SETTING_KEYS.performanceProfile),
        read(WORKBENCH_SETTING_KEYS.materialTier),
        read(WORKBENCH_SETTING_KEYS.wallpaper),
        read(WORKBENCH_SETTING_KEYS.tileMargins),
        read(WORKBENCH_SETTING_KEYS.dockSize),
        read(WORKBENCH_SETTING_KEYS.dockAutohide),
        read(WORKBENCH_SETTING_KEYS.restoreSession),
        read(WORKBENCH_SETTING_KEYS.desktopWidgets),
        read(WORKBENCH_SETTING_KEYS.widgetAgenda),
        read(WORKBENCH_SETTING_KEYS.widgetBriefing),
        read(WORKBENCH_SETTING_KEYS.menuBarAutohide),
        read(WORKBENCH_SETTING_KEYS.titleBarDoubleClick),
        read(WORKBENCH_SETTING_KEYS.devPanel),
        read(WORKBENCH_SETTING_KEYS.browserEnabled),
        read(WORKBENCH_SETTING_KEYS.browserNetworkMode),
        read(WORKBENCH_SETTING_KEYS.browserAgentControl),
        read(WORKBENCH_SETTING_KEYS.browserCdpWindows),
        read(WORKBENCH_SETTING_KEYS.browserCdpUrl),
        read(WORKBENCH_SETTING_KEYS.agentControl),
        read(WORKBENCH_SETTING_KEYS.agentPacing),
        tauriInvoke<boolean>('is_feature_enabled', {
          featureName: WORKBENCH_BROWSER_FEATURE_FLAG,
          userId: null,
        })
          .then((enabled) => (typeof enabled === 'boolean' ? enabled : !isWebUiShell()))
          .catch(() => false),
        tauriInvoke<boolean>('is_feature_enabled', {
          featureName: BROWSER_AGENT_FEATURE_FLAG,
          userId: null,
        })
          .then((enabled) => (typeof enabled === 'boolean' ? enabled : null))
          .catch(() => false),
        tauriInvoke<string>('browser_get_surface_host_mode')
          .then((raw) => (typeof raw === 'string' && raw.trim() !== '' ? raw.trim().toLowerCase() : null))
          .catch(() => null),
      ]);
      if (cancelled) return;
      setMode(modeResult.enabled);
      setPerformanceProfile(parseProfile(profileVal));
      setMaterialTierState(parseMaterialTier(tierVal));
      const wp = parsePersistedWallpaper(wallpaperVal, DEFAULT_WALLPAPER);
      setWallpaper(wp);
      setTileMargins(parsePersistedTileMargins(marginsVal, DEFAULT_TILE_MARGINS));
      setDockSize(parseDockSize(dockSizeVal));
      setDockAutohide(String(autohideVal ?? '') === 'true');
      setRestoreSession(String(restoreSessionVal ?? '') === 'true');
      // 缺省（从未设置）= 显示，只有显式 'false' 才隐藏
      setDesktopWidgets(String(desktopWidgetsVal ?? '') !== 'false');
      setWidgetAgenda(String(widgetAgendaVal ?? '') !== 'false');
      setWidgetBriefing(String(widgetBriefingVal ?? '') !== 'false');
      setMenuBarAutohide(String(menuBarAutohideVal ?? '') === 'true');
      setTitleBarDoubleClick(parseTitleBarDoubleClickAction(titleBarDoubleClickVal));
      setDevPanel(String(devPanelVal ?? '') === 'true');
      setBrowserFeatureFlagEnabled(browserFeatureFlagVal);
      const normalizedCdpUrl = typeof browserCdpUrlVal === 'string' ? browserCdpUrlVal.trim() : '';
      const hasValidPersistedCdp = (() => {
        if (!normalizedCdpUrl || !isValidBrowserCdpUrl(normalizedCdpUrl)) return false;
        try {
          return isLoopbackHost(new URL(normalizedCdpUrl).hostname);
        } catch {
          return false;
        }
      })();
      const resolvedInitialHostMode =
        isMobilePlatform() && !isWebUiShell()
          ? 'unsupported'
          : hostModeVal !== null
            ? hostModeVal
            : isWebUiShell()
              ? hasValidPersistedCdp
                ? 'remote'
                : 'unsupported'
              : 'embedded';
      setBrowserHostMode(resolvedInitialHostMode);
      setBrowserEnabled(interpretBrowserChildGateEnabled(browserEnabledVal));
      setBrowserNetworkMode(parseBrowserNetworkMode(browserNetworkModeVal));
      const agentSettingOn = interpretBrowserChildGateEnabled(browserAgentControlVal);
      const effectiveAgentFlag = browserAgentFlagVal === null ? agentSettingOn : browserAgentFlagVal;
      setBrowserAgentFlagEnabled(effectiveAgentFlag);
      setBrowserAgentControl(agentSettingOn && effectiveAgentFlag);
      setBrowserCdpWindows(String(browserCdpWindowsVal ?? '') === 'true');
      setBrowserCdpUrl(normalizedCdpUrl);
      setBrowserCdpUrlDraft(normalizedCdpUrl);
      setAgentControl(parseAgentControl(agentControlVal));
      setAgentPacing(parseAgentPacing(agentPacingVal));
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const persist = useCallback(
    async (key: string, rawValue: string, parsedValue: unknown): Promise<boolean> => {
      try {
        await saveSetting(key, rawValue);
        dispatchSettingsChanged(key, parsedValue);
        return true;
      } catch (error: unknown) {
        showGlobalNotification('error', getErrorMessage(error));
        return false;
      }
    },
    [],
  );

  const markCustomIfNeeded = useCallback(() => {
    setPerformanceProfile((prev) => {
      if (prev === 'custom') return prev;
      void persist(WORKBENCH_SETTING_KEYS.performanceProfile, 'custom', 'custom');
      return 'custom';
    });
  }, [persist]);

  const handleModeChange = useCallback(
    async (enabled: boolean) => {
      if (!enabled) {
        // 停用必须先走共享停用事务（脏窗口确认等）；在事务 ok 之前
        // 不做任何副作用：不 setMode(false)、不 persist、不动 bus、不派发事件。
        // 取消路径的用户提示由事务内部统一发出（避免双 toast）；这里只在
        // 事务 promise 意外 reject（事务内部无提示）时兜底通知。
        let precheckOk = false;
        try {
          precheckOk = (await runWorkbenchDeactivationTransaction('mode-off')).ok;
        } catch {
          showGlobalNotification('info', t('workbench:deactivation.cancelled'));
        }
        // UI 从未离开 true，无需回滚。
        if (!precheckOk) return;
      }
      setMode(enabled);
      const ok = await persist(WORKBENCH_SETTING_KEYS.mode, String(enabled), enabled);
      if (!ok) {
        setMode(!enabled);
        return;
      }
      if (!enabled) {
        // 焦点上下文交接：窗口尚未卸载（卸壳由下方 mode-changed 触发），
        // 采集完整；交接失败绝不阻塞停用本身。
        try {
          handoffWorkbenchToLegacyShell();
        } catch (error) {
          console.warn('[workbench-settings] focus handoff failed:', getErrorMessage(error));
        }
        await closeBrowserForDisabledGate();
      }
      workbenchBus.setEnabled(enabled);
      try {
        dispatchAppEvent(APP_EVENTS.WORKBENCH_MODE_CHANGED, { enabled });
      } catch {
        // noop
      }
    },
    [persist, t],
  );

  const applyMaterialTier = useCallback(
    (next: MaterialTierSetting) => {
      setMaterialTierState(next);
      setMaterialTier(next);
      void persist(WORKBENCH_SETTING_KEYS.materialTier, next, next);
    },
    [persist],
  );

  const handleProfileChange = useCallback(
    (next: PerformanceProfile) => {
      setPerformanceProfile(next);
      void persist(WORKBENCH_SETTING_KEYS.performanceProfile, next, next);
      if (next === 'custom') return;
      const preset = PERFORMANCE_PROFILE_PRESETS[next];
      applyMaterialTier(preset.materialTier);
    },
    [applyMaterialTier, persist],
  );

  const handleTierChange = useCallback(
    (next: MaterialTierSetting) => {
      markCustomIfNeeded();
      applyMaterialTier(next);
    },
    [applyMaterialTier, markCustomIfNeeded],
  );

  const saveWallpaper = useCallback(
    (next: WallpaperSetting) => {
      logWallpaperDiag('persist', {
        source: 'settings',
        key: WORKBENCH_SETTING_KEYS.wallpaper,
        value: next,
      });
      setWallpaper(next);
      void persist(WORKBENCH_SETTING_KEYS.wallpaper, JSON.stringify(next), next);
    },
    [persist],
  );

  const chooseCustomWallpaper = useCallback(async () => {
    if (!loaded || wallpaperImportPendingRef.current) return;
    wallpaperImportPendingRef.current = true;
    setWallpaperImportPending(true);
    try {
      const result = await importWallpaperToLibrary({
        pickerTitle: t('workbench:settings.wallpaper.selectTitle', '选择壁纸图片'),
      });

      if (result.status === 'success') {
        const next: WallpaperSetting = { kind: 'image', value: result.entry.path };
        setWallpaper(next);
        await persist(WORKBENCH_SETTING_KEYS.wallpaper, JSON.stringify(next), next);
      } else if (result.status === 'limit-exceeded') {
        showGlobalNotification(
          'warning',
          t('workbench:wallpaperManager.limitReached', {
            limit: result.limit,
            defaultValue: 'Wallpaper library is full ({{limit}} images). Remove some before importing.',
          }),
        );
      } else if (result.status === 'error') {
        showGlobalNotification('error', getErrorMessage(result.error));
      }
    } finally {
      wallpaperImportPendingRef.current = false;
      setWallpaperImportPending(false);
    }
  }, [loaded, persist, t]);

  const saveTileMargins = useCallback(
    (next: TileMarginsSetting) => {
      setTileMargins(next);
      void persist(WORKBENCH_SETTING_KEYS.tileMargins, JSON.stringify(next), next);
    },
    [persist],
  );

  // 键位展示随平台（macOS 为 ⌘ 基底符号），列表本身是静态定义
  const workbenchShortcuts = React.useMemo(() => listWorkbenchShortcuts(), []);

  const presetOptions = WALLPAPER_PRESETS.map((preset) => ({
    value: preset.id,
    label: t(preset.nameKey, preset.id),
  }));

  const workbenchControlsDisabled = !mode;
  const isNativeMobile = isMobilePlatform() && !isWebUiShell();
  const showWindowsBrowserCdpToggle = isWindows() && !isWebUiShell() && !isNativeMobile;
  const browserAutomationSupported =
    !isNativeMobile &&
    (browserHostMode === 'embedded' ||
      browserHostMode === 'remote' ||
      browserHostMode === 'headless');
  const effectiveBrowserCapability = deriveEffectiveBrowserCapability({
    workbenchModeEnabled: mode,
    browserEnabled,
    browserFeatureFlagEnabled,
    agentControlEnabled: browserAgentControl,
    agentFeatureFlagEnabled: browserAgentFlagEnabled,
    hostMode: browserHostMode,
    agentAutomationSupported: browserAutomationSupported,
  });
  const browserUnavailableInWebUi = isWebUiShell() && !browserFeatureFlagEnabled;
  const browserPolicyDisabled = !browserFeatureFlagEnabled;
  const browserSurfaceUnsupported = isNativeMobile || browserHostMode === 'unsupported';
  const browserControlsDisabled =
    workbenchControlsDisabled || browserPolicyDisabled || browserSurfaceUnsupported;
  const browserCdpConfigDisabled =
    workbenchControlsDisabled || browserPolicyDisabled || isNativeMobile;
  const browserDisabledReason = browserUnavailableInWebUi
    ? t('workbench:settings.browserEnabled.webUiUnavailable')
    : browserSurfaceUnsupported
      ? isWebUiShell()
        ? t('workbench:settings.browserEnabled.webUiNeedCdp')
        : t('settings:browserRuntime.unsupported')
      : browserPolicyDisabled
        ? t('settings:browserRuntime.flagDisabled')
        : t('workbench:settings.browserEnabled.needWorkbench');
  const browserEnabledDescription = browserControlsDisabled
    ? browserDisabledReason
    : t('workbench:settings.browserEnabled.desc');
  const browserAgentControlsDisabled =
    browserControlsDisabled || effectiveBrowserCapability.status === 'unsupported';
  const browserAgentDisabledReason = browserControlsDisabled
    ? browserDisabledReason
    : t('settings:browserRuntime.unsupported');

  const handleBrowserEnabledChange = useCallback(
    async (next: boolean) => {
      if (!loaded || browserControlsDisabled || browserGateSaving) return;
      setBrowserGateSaving(true);
      try {
        const ok = await persist(WORKBENCH_SETTING_KEYS.browserEnabled, String(next), next);
        if (!ok) return;
        if (!next) {
          setBrowserEnabled(false);
          await closeBrowserForDisabledGate();
          return;
        }
        // Reread effective host gates before reporting activation success; never alter network mode.
        const [rereadSetting, rereadFlag] = await Promise.all([
          getSetting(WORKBENCH_SETTING_KEYS.browserEnabled),
          tauriInvoke<boolean>('is_feature_enabled', {
            featureName: WORKBENCH_BROWSER_FEATURE_FLAG,
            userId: null,
          })
            .then((enabled) => (typeof enabled === 'boolean' ? enabled : !isWebUiShell()))
            .catch(() => false),
        ]);
        const effectiveEnabled = interpretBrowserChildGateEnabled(rereadSetting) && rereadFlag;
        setBrowserFeatureFlagEnabled(rereadFlag);
        setBrowserEnabled(effectiveEnabled);
        if (!effectiveEnabled) {
          showGlobalNotification('error', t('settings:browserRuntime.flagDisabled'));
        }
      } finally {
        setBrowserGateSaving(false);
      }
    },
    [browserControlsDisabled, browserGateSaving, loaded, persist, t],
  );

  const handleBrowserAgentControlChange = useCallback(
    async (next: boolean) => {
      if (!loaded || browserAgentControlsDisabled || browserGateSaving) return;
      setBrowserGateSaving(true);
      try {
        const ok = await persist(WORKBENCH_SETTING_KEYS.browserAgentControl, String(next), next);
        if (!ok) return;
        if (!next) {
          setBrowserAgentControl(false);
          return;
        }
        try {
          await tauriInvoke('update_feature_flag', {
            featureName: BROWSER_AGENT_FEATURE_FLAG,
            action: 'enable',
          });
        } catch (error: unknown) {
          await saveSetting(WORKBENCH_SETTING_KEYS.browserAgentControl, 'false').catch(
            () => undefined,
          );
          setBrowserAgentControl(false);
          showGlobalNotification('error', getErrorMessage(error));
          return;
        }
        // Reread effective host gates; never auto-enable full-network mode during activation.
        const [rereadAgentSetting, rereadAgentFlag, rereadBrowserFlag] = await Promise.all([
          getSetting(WORKBENCH_SETTING_KEYS.browserAgentControl),
          tauriInvoke<boolean>('is_feature_enabled', {
            featureName: BROWSER_AGENT_FEATURE_FLAG,
            userId: null,
          })
            .then((enabled) => (typeof enabled === 'boolean' ? enabled : null))
            .catch(() => false),
          tauriInvoke<boolean>('is_feature_enabled', {
            featureName: WORKBENCH_BROWSER_FEATURE_FLAG,
            userId: null,
          })
            .then((enabled) => (typeof enabled === 'boolean' ? enabled : !isWebUiShell()))
            .catch(() => false),
        ]);
        const settingOn = interpretBrowserChildGateEnabled(rereadAgentSetting);
        const flagOn = rereadAgentFlag === null ? settingOn : rereadAgentFlag;
        const effectiveOn = settingOn && flagOn && rereadBrowserFlag;
        setBrowserFeatureFlagEnabled(rereadBrowserFlag);
        setBrowserAgentFlagEnabled(flagOn);
        setBrowserAgentControl(effectiveOn);
        if (!effectiveOn) {
          await saveSetting(WORKBENCH_SETTING_KEYS.browserAgentControl, 'false').catch(
            () => undefined,
          );
          showGlobalNotification('error', t('settings:browserRuntime.flagDisabled'));
        }
      } finally {
        setBrowserGateSaving(false);
      }
    },
    [browserAgentControlsDisabled, browserGateSaving, loaded, persist, t],
  );

  useRegisterSettingsDirtyCheck(
    'workbench-browser-cdp-url',
    loaded && !browserControlsDisabled && browserCdpUrlDraft.trim() !== browserCdpUrl,
  );

  const saveBrowserNetworkMode = useCallback(
    async (next: BrowserNetworkMode) => {
      if (browserNetworkModeSaving || next === browserNetworkMode) return;
      const previous = browserNetworkMode;
      setBrowserNetworkModeSaving(true);
      try {
        await persistBrowserNetworkModeSelection({
          previous,
          next,
          apply: setBrowserNetworkMode,
          persist: (mode) => persist(WORKBENCH_SETTING_KEYS.browserNetworkMode, mode, mode),
        });
      } finally {
        setBrowserNetworkModeSaving(false);
      }
    },
    [browserNetworkMode, browserNetworkModeSaving, persist],
  );

  const handleBrowserNetworkModeChange = useCallback(
    (next: BrowserNetworkMode) => {
      if (!loaded || browserControlsDisabled || browserNetworkModeSaving) return;
      if (next === 'full' && browserNetworkMode !== 'full') {
        setBrowserFullNetworkConfirmOpen(true);
        return;
      }
      setBrowserFullNetworkConfirmOpen(false);
      void saveBrowserNetworkMode(next);
    },
    [
      browserControlsDisabled,
      browserNetworkMode,
      browserNetworkModeSaving,
      loaded,
      saveBrowserNetworkMode,
    ],
  );

  const confirmBrowserFullNetworkMode = useCallback(() => {
    setBrowserFullNetworkConfirmOpen(false);
    void saveBrowserNetworkMode('full');
  }, [saveBrowserNetworkMode]);

  const refreshBrowserHostModeAfterCdpChange = useCallback(async (nextCdpUrl: string) => {
    try {
      const raw = await tauriInvoke<string>('browser_get_surface_host_mode');
      if (typeof raw === 'string' && raw.trim() !== '') {
        setBrowserHostMode(raw.trim().toLowerCase());
        return;
      }
    } catch {
      // Fall back to local setting check when the IPC call is unavailable.
    }
    if (!isWebUiShell()) return;
    if (!nextCdpUrl || !isValidBrowserCdpUrl(nextCdpUrl)) {
      setBrowserHostMode('unsupported');
      return;
    }
    try {
      setBrowserHostMode(isLoopbackHost(new URL(nextCdpUrl).hostname) ? 'remote' : 'unsupported');
    } catch {
      setBrowserHostMode('unsupported');
    }
  }, []);

  const handleClearBrowserCdpUrl = useCallback(async () => {
    if (!loaded || browserCdpConfigDisabled || browserCdpUrlSaving) return;
    setBrowserCdpUrlError(null);
    if (browserCdpUrl === '') {
      setBrowserCdpUrlDraft('');
      return;
    }
    setBrowserCdpUrlSaving(true);
    try {
      await deleteSetting(WORKBENCH_SETTING_KEYS.browserCdpUrl);
      dispatchSettingsChanged(WORKBENCH_SETTING_KEYS.browserCdpUrl, '');
      setBrowserCdpUrl('');
      setBrowserCdpUrlDraft('');
      await refreshBrowserHostModeAfterCdpChange('');
      showGlobalNotification('success', t('settings:workbenchBrowserCdpUrl.cleared'));
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      setBrowserCdpUrlSaving(false);
    }
  }, [
    browserCdpConfigDisabled,
    browserCdpUrl,
    browserCdpUrlSaving,
    loaded,
    refreshBrowserHostModeAfterCdpChange,
    t,
  ]);

  const handleSaveBrowserCdpUrl = useCallback(async () => {
    if (!loaded || browserCdpConfigDisabled || browserCdpUrlSaving) return;
    const trimmed = browserCdpUrlDraft.trim();
    if (trimmed === '') {
      await handleClearBrowserCdpUrl();
      return;
    }
    if (!isValidBrowserCdpUrl(trimmed)) {
      setBrowserCdpUrlError(t('settings:workbenchBrowserCdpUrl.invalidUrl'));
      return;
    }
    setBrowserCdpUrlError(null);
    setBrowserCdpUrlSaving(true);
    try {
      const ok = await persist(WORKBENCH_SETTING_KEYS.browserCdpUrl, trimmed, trimmed);
      if (ok) {
        setBrowserCdpUrl(trimmed);
        setBrowserCdpUrlDraft(trimmed);
        await refreshBrowserHostModeAfterCdpChange(trimmed);
        showGlobalNotification('success', t('settings:workbenchBrowserCdpUrl.saved'));
      }
    } finally {
      setBrowserCdpUrlSaving(false);
    }
  }, [
    browserCdpConfigDisabled,
    browserCdpUrlDraft,
    browserCdpUrlSaving,
    handleClearBrowserCdpUrl,
    loaded,
    persist,
    refreshBrowserHostModeAfterCdpChange,
    t,
  ]);

  return (
    <SettingsGroup
      title={t('workbench:settings.sectionTitle')}
      description={t('workbench:settings.sectionDesc')}
      className={className}
    >
      <SwitchRow
        title={t('workbench:settings.mode.title')}
        description={t('workbench:settings.mode.desc')}
        checked={mode}
        loading={!loaded}
        onCheckedChange={(next) => {
          if (!loaded) return;
          void handleModeChange(next);
        }}
      />

      <SettingRow
        title={t('workbench:settings.performanceProfile.title')}
        description={t('workbench:settings.performanceProfile.desc')}
        className="items-center"
      >
        <SegmentedControl
          ariaLabel={t('workbench:settings.performanceProfile.title')}
          value={performanceProfile}
          onValueChange={(next) => {
            if (!loaded) return;
            handleProfileChange(next as PerformanceProfile);
          }}
          itemClassName="[@media(pointer:coarse)]:!min-h-11"
          options={[
            {
              value: 'quality',
              label: t('workbench:settings.performanceProfile.quality'),
            },
            {
              value: 'balanced',
              label: t('workbench:settings.performanceProfile.balanced'),
            },
            {
              value: 'performance',
              label: t('workbench:settings.performanceProfile.performance'),
            },
            {
              value: 'custom',
              label: t('workbench:settings.performanceProfile.custom'),
            },
          ]}
        />
      </SettingRow>

      <SettingRow
        title={t('workbench:settings.materialTier.title')}
        description={t('workbench:settings.materialTier.desc')}
        className="items-center"
      >
        <SegmentedControl
          ariaLabel={t('workbench:settings.materialTier.title')}
          value={materialTier}
          onValueChange={(next) => {
            if (!loaded) return;
            handleTierChange(next as MaterialTierSetting);
          }}
          itemClassName="[@media(pointer:coarse)]:!min-h-11"
          options={[
            { value: 'auto', label: t('workbench:settings.materialTier.auto') },
            { value: 'full', label: t('workbench:settings.materialTier.full') },
            { value: 'reduced', label: t('workbench:settings.materialTier.reduced') },
            { value: 'minimal', label: t('workbench:settings.materialTier.minimal') },
          ]}
        />
      </SettingRow>

      <SettingRow
        title={t('workbench:settings.wallpaper.title')}
        description={t('workbench:settings.wallpaper.desc')}
        className="items-center"
      >
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SegmentedControl
            ariaLabel={t('workbench:settings.wallpaper.title')}
            value={wallpaper.kind}
            onValueChange={(kind) => {
              if (!loaded || wallpaperImportPending) return;
              if (kind === 'theme') {
                const value = PRESET_IDS.includes(wallpaper.value)
                  ? wallpaper.value
                  : DEFAULT_WALLPAPER.value;
                saveWallpaper({ kind: 'theme', value });
              } else {
                void chooseCustomWallpaper();
              }
            }}
            itemClassName="[@media(pointer:coarse)]:!min-h-11"
            options={[
              { value: 'theme', label: t('workbench:settings.wallpaper.kindTheme') },
              { value: 'image', label: t('workbench:settings.wallpaper.kindImage') },
            ]}
          />
          {wallpaper.kind === 'theme' && !wallpaperImportPending ? (
            <AppSelect
              value={PRESET_IDS.includes(wallpaper.value) ? wallpaper.value : DEFAULT_WALLPAPER.value}
              onValueChange={(value) => {
                if (!loaded) return;
                saveWallpaper({ kind: 'theme', value });
              }}
              options={presetOptions}
              variant="outline"
              className="[@media(pointer:coarse)]:!h-11 bg-transparent hover:bg-[var(--interactive-hover)] transition-colors"
              width={100}
            />
          ) : (
            <DsButton
              type="button"
              variant="outline"
              size="sm"
              disabled={!loaded || wallpaperImportPending}
              aria-busy={wallpaperImportPending}
              onClick={() => void chooseCustomWallpaper()}
              className="h-8 [@media(pointer:coarse)]:!h-11 gap-1.5 text-xs"
            >
              {wallpaperImportPending ? (
                <CircleNotch size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <ImageIcon size={14} aria-hidden="true" />
              )}
              {wallpaperImportPending
                ? t('workbench:settings.wallpaper.importing', '正在导入…')
                : t('workbench:settings.wallpaper.changeImage', '更换图片')}
            </DsButton>
          )}
          <DsButton
            type="button"
            variant="outline"
            size="sm"
            disabled={!loaded || !mode}
            onClick={() => {
              try {
                window.dispatchEvent(new CustomEvent(OPEN_WALLPAPER_MANAGER_EVENT));
              } catch {
                // noop
              }
            }}
            className="[@media(pointer:coarse)]:!h-11"
          >
            {t('workbench:settings.wallpaper.manage', '管理壁纸')}
          </DsButton>
        </div>
      </SettingRow>

      <SwitchRow
        title={t('workbench:settings.tileMargins.title')}
        description={t('workbench:settings.tileMargins.desc')}
        checked={tileMargins.enabled}
        loading={!loaded}
        onCheckedChange={(enabled) => {
          if (!loaded) return;
          saveTileMargins({ ...tileMargins, enabled });
        }}
      />

      {loaded && tileMargins.enabled && (
        <SettingRow
          title={t('workbench:settings.tileMargins.px')}
          className="items-center"
        >
          <div className="flex items-center gap-2">
            <Input
              type="number"
              value={String(tileMargins.px)}
              min={TILE_MARGIN_MIN}
              max={TILE_MARGIN_MAX}
              onChange={(e) => {
                const parsed = parseInt(e.target.value, 10);
                if (Number.isNaN(parsed)) return;
                const px = Math.max(TILE_MARGIN_MIN, Math.min(TILE_MARGIN_MAX, parsed));
                saveTileMargins({ ...tileMargins, px });
              }}
              className="!w-20 h-8 [@media(pointer:coarse)]:h-11 text-xs [@media(pointer:coarse)]:text-[16px] bg-transparent"
            />
            <span className="text-xs text-muted-foreground/70">px</span>
          </div>
        </SettingRow>
      )}

      <SettingRow
        title={t('workbench:settings.dockSize.title')}
        description={t('workbench:settings.dockSize.desc')}
        className="items-center"
      >
        <div className="w-52 max-w-full">
          <SettingsSlider
            ariaLabel={t('workbench:settings.dockSize.title')}
            value={dockSize}
            min={DOCK_SIZE_MIN}
            max={DOCK_SIZE_MAX}
            step={5}
            suffix="%"
            disabled={!loaded}
            onChange={(raw) => {
              const next = parseDockSize(raw);
              setDockSize(next);
              void persist(WORKBENCH_SETTING_KEYS.dockSize, String(next), next);
            }}
          />
        </div>
      </SettingRow>

      <SwitchRow
        title={t('workbench:settings.dockAutohide.title')}
        description={t('workbench:settings.dockAutohide.desc')}
        checked={dockAutohide}
        loading={!loaded}
        onCheckedChange={(next) => {
          if (!loaded) return;
          setDockAutohide(next);
          void persist(WORKBENCH_SETTING_KEYS.dockAutohide, String(next), next);
        }}
      />

      <SwitchRow
        title={t('workbench:settings.restoreSession.title')}
        description={t('workbench:settings.restoreSession.desc')}
        checked={restoreSession}
        loading={!loaded}
        onCheckedChange={(next) => {
          if (!loaded) return;
          setRestoreSession(next);
          void persist(WORKBENCH_SETTING_KEYS.restoreSession, String(next), next);
        }}
      />

      <SwitchRow
        title={t('workbench:settings.desktopWidgets.title')}
        description={t('workbench:settings.desktopWidgets.desc')}
        checked={desktopWidgets}
        loading={!loaded}
        onCheckedChange={(next) => {
          if (!loaded) return;
          setDesktopWidgets(next);
          void persist(WORKBENCH_SETTING_KEYS.desktopWidgets, String(next), next);
        }}
      />

      <SwitchRow
        title={t('workbench:settings.desktopWidgets.agenda.title')}
        description={t('workbench:settings.desktopWidgets.agenda.desc')}
        checked={widgetAgenda}
        loading={!loaded}
        disabled={!desktopWidgets}
        onCheckedChange={(next) => {
          if (!loaded) return;
          setWidgetAgenda(next);
          void persist(WORKBENCH_SETTING_KEYS.widgetAgenda, String(next), next);
        }}
      />

      <SwitchRow
        title={t('workbench:settings.desktopWidgets.briefing.title')}
        description={t('workbench:settings.desktopWidgets.briefing.desc')}
        checked={widgetBriefing}
        loading={!loaded}
        disabled={!desktopWidgets}
        onCheckedChange={(next) => {
          if (!loaded) return;
          setWidgetBriefing(next);
          void persist(WORKBENCH_SETTING_KEYS.widgetBriefing, String(next), next);
        }}
      />

      <SwitchRow
        title={t('workbench:settings.menubarAutohide.title')}
        description={t('workbench:settings.menubarAutohide.desc')}
        checked={menuBarAutohide}
        loading={!loaded}
        onCheckedChange={(next) => {
          if (!loaded) return;
          setMenuBarAutohide(next);
          void persist(WORKBENCH_SETTING_KEYS.menuBarAutohide, String(next), next);
        }}
      />

      <SettingRow
        title={t('workbench:settings.titleBarDoubleClick.title')}
        description={t('workbench:settings.titleBarDoubleClick.desc')}
        className="items-center"
      >
        <SegmentedControl
          ariaLabel={t('workbench:settings.titleBarDoubleClick.title')}
          value={titleBarDoubleClick}
          onValueChange={(next) => {
            if (!loaded) return;
            const value = parseTitleBarDoubleClickAction(next);
            setTitleBarDoubleClick(value);
            void persist(WORKBENCH_SETTING_KEYS.titleBarDoubleClick, value, value);
          }}
          itemClassName="[@media(pointer:coarse)]:!min-h-11"
          options={[
            { value: 'zoom', label: t('workbench:settings.titleBarDoubleClick.zoom') },
            { value: 'minimize', label: t('workbench:settings.titleBarDoubleClick.minimize') },
            { value: 'none', label: t('workbench:settings.titleBarDoubleClick.none') },
          ]}
        />
      </SettingRow>

      {/* 快捷键清单：速查表（`?` / 桌面右键菜单 / 品牌菜单）之外的第三条可发现路径 */}
      <SettingRow
        title={t('workbench:settings.shortcuts.title')}
        description={t('workbench:settings.shortcuts.desc')}
        className="[@container_(min-width:600px)]:items-start"
      >
        <div className="w-full min-w-0 lg:max-w-[560px]">
          <DsButton
            variant="ghost"
            size="sm"
            aria-expanded={shortcutsOpen}
            aria-controls="workbench-shortcuts-list"
            onClick={() => setShortcutsOpen((prev) => !prev)}
            className="justify-start gap-1.5 px-1 font-normal"
          >
            <span
              aria-hidden="true"
              className={`inline-block transition-transform ${shortcutsOpen ? 'rotate-90' : ''}`}
            >
              ▸
            </span>
            {shortcutsOpen
              ? t('workbench:settings.shortcuts.hide')
              : t('workbench:settings.shortcuts.show', { count: workbenchShortcuts.length })}
          </DsButton>
          {shortcutsOpen && (
            <ul
              id="workbench-shortcuts-list"
              data-testid="workbench-shortcuts-list"
              className="mt-1 divide-y divide-border/40 rounded-md border border-border/40"
            >
              {workbenchShortcuts.map((shortcut) => (
                <li
                  key={shortcut.id}
                  data-shortcut-id={shortcut.id}
                  className="flex items-center justify-between gap-3 px-2.5 py-1.5"
                >
                  <span className="min-w-0 break-words text-xs text-foreground/85">
                    {t(shortcut.descriptionKey, shortcut.defaultDescription)}
                  </span>
                  <kbd className="shrink-0 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                    {shortcut.keys}
                  </kbd>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingRow>

      <SwitchRow
        title={t('workbench:settings.devPanel.title')}
        description={t('workbench:settings.devPanel.desc')}
        checked={devPanel && isWorkbenchDiagnosticsRequested()}
        loading={!loaded}
        disabled={!isWorkbenchDiagnosticsRequested()}
        onCheckedChange={(next) => {
          if (!loaded || !isWorkbenchDiagnosticsRequested()) return;
          setDevPanel(next);
          void persist(WORKBENCH_SETTING_KEYS.devPanel, String(next), next);
        }}
      />

      {!isNativeMobile && (
        <>
          <SwitchRow
            title={t('workbench:settings.browserEnabled.title')}
            description={browserEnabledDescription}
            checked={browserControlsDisabled ? false : browserEnabled}
            loading={!loaded}
            disabled={browserControlsDisabled || browserGateSaving}
            onCheckedChange={(next) => {
              void handleBrowserEnabledChange(next);
            }}
          />

          <SettingRow
            title={t('workbench:settings.browserNetworkMode.title')}
            description={
              browserControlsDisabled
                ? browserDisabledReason
                : t('workbench:settings.browserNetworkMode.desc')
            }
            className="items-center"
          >
            <SegmentedControl
              ariaLabel={t('workbench:settings.browserNetworkMode.title')}
              value={browserNetworkMode}
              onValueChange={(next) => {
                handleBrowserNetworkModeChange(next as BrowserNetworkMode);
              }}
              itemClassName="[@media(pointer:coarse)]:!min-h-11"
              options={[
                {
                  value: 'local_whitelist',
                  label: t('workbench:settings.browserNetworkMode.local_whitelist'),
                  disabled: browserControlsDisabled || browserNetworkModeSaving,
                },
                {
                  value: 'full',
                  label: t('workbench:settings.browserNetworkMode.full'),
                  disabled: browserControlsDisabled || browserNetworkModeSaving,
                },
              ]}
            />
          </SettingRow>

          <SwitchRow
            title={t('workbench:settings.browserAgentControl.title')}
            description={
              browserAgentControlsDisabled
                ? browserAgentDisabledReason
                : t('workbench:settings.browserAgentControl.desc')
            }
            checked={browserAgentControlsDisabled ? false : browserAgentControl}
            loading={!loaded}
            disabled={browserAgentControlsDisabled || browserGateSaving}
            onCheckedChange={(next) => {
              void handleBrowserAgentControlChange(next);
            }}
          />
        </>
      )}

      <SettingRow
        title={t('workbench:settings.agentControl.title')}
        description={
          workbenchControlsDisabled
            ? t('workbench:settings.browserEnabled.needWorkbench')
            : t('workbench:settings.agentControl.desc')
        }
        className="items-stretch [@container_(min-width:600px)]:!items-center"
      >
        <div className="flex flex-col items-end gap-1.5">
          <SegmentedControl
            ariaLabel={t('workbench:settings.agentControl.title')}
            value={agentControl}
            onValueChange={(next) => {
              if (!loaded || workbenchControlsDisabled) return;
              const value = next as WorkbenchAgentControl;
              setAgentControl(value);
              void persist(WORKBENCH_SETTING_KEYS.agentControl, value, value);
            }}
            itemClassName="[@media(pointer:coarse)]:!min-h-11"
            options={[
              {
                value: 'off',
                label: t('workbench:settings.agentControl.off'),
                disabled: workbenchControlsDisabled,
              },
              {
                value: 'background',
                label: t('workbench:settings.agentControl.background'),
                disabled: workbenchControlsDisabled,
              },
              {
                value: 'follow',
                label: t('workbench:settings.agentControl.follow'),
                disabled: workbenchControlsDisabled,
              },
            ]}
          />
          {!workbenchControlsDisabled && (
            <p className="max-w-[22rem] text-right text-xs leading-snug text-muted-foreground/80">
              {agentControl === 'off'
                ? t('workbench:settings.agentControl.offDesc')
                : agentControl === 'follow'
                  ? t('workbench:settings.agentControl.followDesc')
                  : t('workbench:settings.agentControl.backgroundDesc')}
            </p>
          )}
        </div>
      </SettingRow>

      <div className="min-w-0 px-1 py-2.5">
        <div className="mb-3">
          <h3 className="text-sm leading-tight text-foreground/90">
            {t('workbench:agentControlCenter.settingsTitle')}
          </h3>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground/70">
            {t('workbench:agentControlCenter.settingsDescription')}
          </p>
        </div>
        <AgentCapabilitySummary variant="settings" className="w-full max-w-full" />
      </div>

      <SettingRow
        title={t('workbench:settings.agentPacing.title')}
        description={
          workbenchControlsDisabled
            ? t('workbench:settings.browserEnabled.needWorkbench')
            : t('workbench:settings.agentPacing.desc')
        }
        className="items-stretch [@container_(min-width:600px)]:!items-center"
      >
        <SegmentedControl
          ariaLabel={t('workbench:settings.agentPacing.title')}
          value={agentPacing}
          onValueChange={(next) => {
            if (!loaded || workbenchControlsDisabled) return;
            const value = next as WorkbenchAgentPacing;
            setAgentPacing(value);
            void persist(WORKBENCH_SETTING_KEYS.agentPacing, value, value);
          }}
          itemClassName="[@media(pointer:coarse)]:!min-h-11"
          options={[
            {
              value: 'fast',
              label: t('workbench:settings.agentPacing.fast'),
              disabled: workbenchControlsDisabled,
            },
            {
              value: 'normal',
              label: t('workbench:settings.agentPacing.normal'),
              disabled: workbenchControlsDisabled,
            },
            {
              value: 'demo',
              label: t('workbench:settings.agentPacing.demo'),
              disabled: workbenchControlsDisabled,
            },
          ]}
        />
      </SettingRow>

      {!isNativeMobile && (
        <div className="px-1">
          <DsButton
            variant="ghost"
            size="sm"
            aria-expanded={browserAdvancedOpen}
            disabled={browserCdpConfigDisabled}
            onClick={() => {
              if (browserCdpConfigDisabled) return;
              setBrowserAdvancedOpen((prev) => !prev);
            }}
            className="justify-start gap-1.5 px-1 font-normal"
          >
            <span
              aria-hidden="true"
              className={`inline-block transition-transform ${browserAdvancedOpen ? 'rotate-90' : ''}`}
            >
              ▸
            </span>
            {t('workbench:settings.browserAdvanced')}
          </DsButton>
          {browserAdvancedOpen && !browserCdpConfigDisabled && (
            <div className="space-y-1">
              {showWindowsBrowserCdpToggle && (
                <SwitchRow
                  title={t('workbench:settings.browserCdpWindows.title')}
                  description={t('workbench:settings.browserCdpWindows.desc')}
                  checked={browserCdpWindows}
                  loading={!loaded}
                  disabled={browserControlsDisabled}
                  onCheckedChange={(next) => {
                    if (!loaded || browserControlsDisabled) return;
                    setBrowserCdpWindows(next);
                    void persist(WORKBENCH_SETTING_KEYS.browserCdpWindows, String(next), next);
                  }}
                />
              )}
              <SettingRow
                title={t('settings:workbenchBrowserCdpUrl.title')}
                description={t('settings:workbenchBrowserCdpUrl.desc')}
                controlClassName="min-w-0 [@container_(min-width:600px)]:w-[380px] [@container_(min-width:600px)]:shrink"
              >
                <div className="w-full min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                    <input
                      type="url"
                      aria-label={t('settings:workbenchBrowserCdpUrl.title')}
                      aria-invalid={browserCdpUrlError !== null}
                      aria-describedby={browserCdpUrlError ? 'workbench-browser-cdp-url-error' : undefined}
                      {...TECHNICAL_INPUT_PROPS}
                      value={browserCdpUrlDraft}
                      placeholder={t('settings:workbenchBrowserCdpUrl.placeholder')}
                      disabled={!loaded || browserCdpConfigDisabled || browserCdpUrlSaving}
                      onChange={(event) => {
                        setBrowserCdpUrlDraft(event.target.value);
                        if (browserCdpUrlError !== null) setBrowserCdpUrlError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          if (isImeComposing(event)) return;
                          event.preventDefault();
                          void handleSaveBrowserCdpUrl();
                        }
                      }}
                      className={cn(
                        inputShellClass,
                        'h-11 min-w-0 flex-1 sm:h-9',
                        browserCdpUrlError && 'border-destructive focus:border-destructive focus-visible:border-destructive',
                      )}
                    />
                    <DsButton
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={
                        !loaded ||
                        browserCdpConfigDisabled ||
                        browserCdpUrlSaving ||
                        browserCdpUrlDraft.trim() === browserCdpUrl
                      }
                      onClick={() => void handleSaveBrowserCdpUrl()}
                    >
                      {t('settings:workbenchBrowserCdpUrl.save')}
                    </DsButton>
                    {(browserCdpUrl !== '' || browserCdpUrlDraft !== '') && (
                      <DsButton
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={!loaded || browserCdpConfigDisabled || browserCdpUrlSaving}
                        onClick={() => void handleClearBrowserCdpUrl()}
                      >
                        {t('settings:workbenchBrowserCdpUrl.clear')}
                      </DsButton>
                    )}
                  </div>
                  {browserCdpUrlError && (
                    <p
                      id="workbench-browser-cdp-url-error"
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {browserCdpUrlError}
                    </p>
                  )}
                </div>
              </SettingRow>
            </div>
          )}
        </div>
      )}

      <DsAlertDialog
        open={browserFullNetworkConfirmOpen}
        onOpenChange={setBrowserFullNetworkConfirmOpen}
        title={t('workbench:settings.browserNetworkMode.fullConfirmTitle')}
        description={t('workbench:settings.browserNetworkMode.fullConfirm')}
        confirmText={t('common:actions.confirm')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="warning"
        onConfirm={confirmBrowserFullNetworkMode}
      />
    </SettingsGroup>
  );
};

export default WorkbenchSettingsSection;
