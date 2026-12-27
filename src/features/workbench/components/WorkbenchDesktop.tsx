/**
 * WorkbenchDesktop（P11）— 学习 OS 桌面总装
 *
 * 层序（O1 --wb-z-* 刻度 / COORDINATION 裁决）：
 *   壁纸(--wb-z-wallpaper) → 空桌面引导(--wb-z-desktop-ui) → expose backdrop(--wb-z-expose-backdrop)
 *   → 窗口层(--wb-z-window-layer, isolation:isolate，内部窗口 zIndex 10..N)
 *   → 中缝(--wb-z-tiling-divider) → SnapPreview(--wb-z-snap-preview)
 *   → Dock(--wb-z-dock) → 学习状态菜单栏(--wb-z-menubar) → Dock 飞出层
 *   → 桌面右键菜单(--wb-z-desktop-menu) → DevPanel(--wb-z-hud)
 *   → Expose 命中层(--wb-z-overlay) / WindowSwitcher(--wb-z-switcher)
 *
 * 启动链路：loadSnapshot → prune（已删资源 / 投射型壳）→ hydrate →
 *   setDockPinned（默认 chat/files/settings/todo）→ startScheduler（挂载即启）→
 *   registerSystemProjections → resyncProjections。
 * 持久化：订阅 store（windows/tilingRatios）与 Dock 固定区 → saveSnapshot（防抖 2s）；
 *   卸载时 flushSnapshot 立即落盘。
 * 卸载清理：stopScheduler / dispose projections / 注销 provider。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import '../styles/workbench.css';
import '../styles/workbench-drag-pause.css';
import '../styles/a11y-cursor.css';
import { registerDesktopAgentTarget } from '../apps/desktop/register';
import { DEFAULT_DOCK_PINNED } from '../apps/registerAll';
import {
  STUDY_SPACE_CHANGED_EVENT,
  type StudySpaceChangedEventDetail,
} from '@/shared/study-space/types';
import { setPendingRestoreDesktopSize, useWindowStore } from '../core/windowStore';
import { workbenchBus } from '../core/workbenchBus';
import { recomputeLifecycles } from '../core/scheduler';
import { useWorkbenchOverlay } from '../core/shortcuts';
import { getSortedWindows } from '../core/windowListCache';
import { startScheduler } from '../core/scheduler';
import {
  flushSnapshot,
  registerDockPinnedProvider,
  saveSnapshot,
} from '../core/snapshot';
import {
  bootInitialSpaceWorkbench,
  beginSessionRestore,
  handleStudySpaceChanged,
  installSpaceSnapshotMirror,
} from '../core/spaceSnapshots';
import { resyncProjections } from '../core/projection';
import { registerSystemProjections } from '../apps/system/projections';
import { setMaterialTier, useMaterialTier, type MaterialTierSetting } from '../core/materialTier';
import { getActiveTilingPair, getTiledPeerWindow } from '../core/tiling';
import { FLOATING_DOCK_CLEARANCE } from '../core/metrics';
import { useImmersiveWindowId } from '../core/immersiveMode';
import { RESOURCE_APP_TYPE_IDS } from '../apps/content/typeMap';
import { NOTES_APP_TYPE_ID } from '../apps/notes/register';
import { normalizeSingletonAppWindows } from '../core/snapshotWindowPolicy';
import type { DisplayMode, SnapZone, WorkbenchSnapshotV1, WorkbenchWindow } from '../core/types';
import { setActiveSnapZone } from '../core/snapZoneStore';
import { WallpaperLayer, DEFAULT_WALLPAPER, type WallpaperConfig } from './WallpaperLayer';
import { DesktopContextMenu, useDesktopGestures } from './DesktopContextMenu';
import { WallpaperManagerDialog, OPEN_WALLPAPER_MANAGER_EVENT } from './WallpaperManagerDialog';
import { useWallpaperCoveragePause } from '../hooks/useWallpaperCoveragePause';
import { EmptyDesktop } from './EmptyDesktop';
import { DesktopAgendaWidget } from './DesktopAgendaWidget';
import { DesktopAiBriefingWidget } from './DesktopAiBriefingWidget';
import { ImmersiveHint } from './ImmersiveHint';
import { DesktopShortcutsLayer } from './DesktopShortcuts';
import { WindowShell } from './WindowShell';
import { SnapPreview } from './SnapPreview';
import { CompactWindowStrip } from './CompactWindowStrip';
import { isWebUiShell } from '@/utils/platform';
import { WEBUI_MOBILE_BREAKPOINT_PX } from '@/shared/workbenchViewport';
import { enableInteractionTrace } from '../core/interactionTrace';
import { isWorkbenchDiagnosticsRequested } from '../core/workbenchDiagnosticsGate';
import {
  Dock,
  getDockPinned,
  setDockPinned,
  subscribeDockPinned,
  type DockMobileClearanceState,
} from './Dock';
import { StatusBar } from './StatusBar';
import { AppsPanel } from './AppsPanel';
import { ExposeOverlay } from './ExposeOverlay';
import { WindowSwitcher } from './WindowSwitcher';
import { ShortcutCheatsheet } from './ShortcutCheatsheet';
import { WorkbenchDevPanel } from './WorkbenchDevPanel';
import { WorkbenchEventBridge } from './WorkbenchEventBridge';
import { useWorkbenchShortcuts } from '../hooks/useWorkbenchShortcuts';
import { useCompositorNudge } from '../hooks/useCompositorNudge';
import { useDesktopDrop } from '../hooks/useDesktopDrop';
import { handleDesktopResourceDrop } from '../apps/files/desktopDragBridge';
import { setWorkbenchDesktopOffsetProvider } from './window-shell/workbenchPointerAdapter';
import { TilingDivider } from './TilingDivider';
export { TilingDivider };
import { installImeScrollContainment } from '../core/imeScrollContainment';
import { ContentCloseConfirmationHost } from '../apps/content/ContentCloseConfirmation';
import { QuickLookHost } from '../apps/preview/quickLook';
import {
  parsePersistedTileMargins,
  parsePersistedWallpaper,
  type PersistedTileMargins,
} from '../core/persistedSettings';
import { logWallpaperDiag } from '../core/wallpaperDiagnostics';
import { useOptionalSlot, useOptionalUiKernel } from '@/ui-kernel/react';
import { SlotOutlet } from '@/ui-kernel/outlet';
import type { DesktopWidgetSize } from '@/ui-kernel/contracts/surfaces';
import { SafeModeExitDialog, usePluginUiHostStatus } from '@/features/plugin-manager';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { resetPersistedWorkbenchSnapshots, resetUiLayoutCache } from '@/utils/uiLayoutReset';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { useSetMobileHeaderActiveView } from '@/components/layout/MobileHeaderContext';
import { asResourceType } from '@/shared/resource-types/lookup';
import { VfsErrorCode } from '@/shared/result';

const WORKBENCH_MOBILE_HEADER_VIEW_BY_TYPE_ID: Readonly<Record<string, string>> = {
  chat: 'chat-v2',
  flashcards: 'flashcards',
  files: 'learning-hub',
  notes: 'learning-hub',
  settings: 'settings',
  todo: 'todo',
  skills: 'skills-management',
  templates: 'template-management',
  taskDashboard: 'task-dashboard',
  sandbox: 'sandbox-workbench',
  media: 'media',
  'file-preview': 'learning-hub',
};

/** 将工作台焦点窗口 typeId 映射到 MobileHeaderContext 的视图 ID（供 360px 窄视口顶栏同步） */
export function workbenchTypeIdToMobileHeaderViewId(typeId: string | null | undefined): string | null {
  if (!typeId) return null;
  if (asResourceType(typeId) !== null) return 'learning-hub';
  return WORKBENCH_MOBILE_HEADER_VIEW_BY_TYPE_ID[typeId] ?? null;
}

const SESSION_ACTIVE_STORAGE_KEY = 'ds.workbench.activeSession';
const SESSION_HYDRATING_STORAGE_KEY = 'ds.workbench.hydrating';
const HYDRATION_SETTLE_GUARD_MS = 1_500;
const HEAVY_PREVIEW_WINDOW_TYPES = new Set(['file-preview', 'textbook']);
const VERTICAL_PREVIEW_PEERS: Partial<Record<DisplayMode, DisplayMode>> = {
  'tiled-tl': 'tiled-bl',
  'tiled-bl': 'tiled-tl',
  'tiled-tr': 'tiled-br',
  'tiled-br': 'tiled-tr',
  'tiled-top': 'tiled-bottom',
  'tiled-bottom': 'tiled-top',
};

/**
 * 刷新恢复保护：避免同一时刻并发挂载多个重型 PDF/文件预览窗把主线程与 pdf.js worker 拖死。
 * 保留最顶层预览及与它左右或上下平铺的阅读窗。堆叠的其余重型预览窗折叠为 minimized，
 * 仍在 Dock 中可随时点击唤醒，不丢失任何窗口状态。
 */
export function sanitizeHydratedWindowsForReload(windows: WorkbenchWindow[]): WorkbenchWindow[] {
  const open = windows.filter(win => !win.minimized)
    .sort((a, b) => b.zIndex - a.zIndex || b.lastFocusedAt - a.lastFocusedAt);
  const [keeper, next] = open.filter(win => HEAVY_PREVIEW_WINDOW_TYPES.has(win.typeId));
  if (!keeper || !next) return windows;
  // dual_reader 的两份文档位于同一列。每个位置只保留最上层的窗口。
  const verticalPeer = VERTICAL_PREVIEW_PEERS[keeper.displayMode];
  const companion = verticalPeer
    ? open.find(win => win.displayMode === verticalPeer)
    : getTiledPeerWindow(windows, keeper.id);
  return windows.map((win) =>
    HEAVY_PREVIEW_WINDOW_TYPES.has(win.typeId) && !win.minimized && win.id !== keeper.id && win.id !== companion?.id
      ? { ...win, minimized: true }
      : win,
  );
}

// 仅诊断参数启动时开启交互时间线采集（普通 dev 默认关）
if (isWorkbenchDiagnosticsRequested()) {
  enableInteractionTrace();
}

// ---------------------------------------------------------------------------
// 设置读取（key 契约见 P10 WorkbenchSettingsSection；热更新走 workbench:settings-changed）
// ---------------------------------------------------------------------------

const SETTING_KEYS = {
  materialTier: 'desktop.workbenchMaterialTier',
  wallpaper: 'desktop.workbenchWallpaper',
  tileMargins: 'desktop.workbenchTileMargins',
  dockSize: 'desktop.workbenchDockSize',
  dockAutohide: 'desktop.workbenchDockAutohide',
  restoreSession: 'desktop.workbenchRestoreSession',
  /** 桌面组件（日程小组件）显隐；缺省显示，桌面右键菜单与设置页共用该 key */
  desktopWidgets: 'desktop.workbenchDesktopWidgets',
  /** 总开关打开时，日程 / AI 学习简报各自的显隐（缺省显示，设置页分项切换） */
  widgetAgenda: 'desktop.workbenchWidgetAgenda',
  widgetBriefing: 'desktop.workbenchWidgetBriefing',
  devPanel: 'desktop.workbenchDevPanel',
} as const;

const DEFAULT_TILE_MARGINS: PersistedTileMargins = { enabled: true, px: 8 };
const DOCK_SIZE_MIN = 75;
const DOCK_SIZE_MAX = 125;
const DOCK_SIZE_DEFAULT = 100;

function parseDockSize(raw: unknown): number {
  const value = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(value)) return DOCK_SIZE_DEFAULT;
  return Math.max(DOCK_SIZE_MIN, Math.min(DOCK_SIZE_MAX, value));
}

function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    (Boolean((window as unknown as Record<string, unknown>).__TAURI_INTERNALS__) ||
      Boolean((window as unknown as Record<string, unknown>).__TAURI_IPC__))
  );
}

async function readSetting(key: string): Promise<string | null> {
  try {
    if (!isTauriRuntime()) {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    }
    return await invoke<string | null>('get_setting', { key });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 快照恢复的业务侧过滤
// ---------------------------------------------------------------------------

/** 投射型应用的壳不随快照自动恢复（设计 §7：只有宿主重新投射时才恢复） */
const PROJECTION_ONLY_TYPE_IDS = new Set(['pomodoro']);
const LEGACY_NOTES_WINDOW_TYPE_IDS = new Set(['note', 'mindmap']);

/** 将升级前的独立 note/mindmap 窗口折叠为一个统一 Notes 应用壳。 */
export function migrateLegacyNotesSnapshotWindows(
  windows: WorkbenchWindow[],
): WorkbenchWindow[] {
  const legacy = windows.filter((win) => LEGACY_NOTES_WINDOW_TYPE_IDS.has(win.typeId));
  if (legacy.length === 0) return windows;
  if (windows.some((win) => win.typeId === NOTES_APP_TYPE_ID)) {
    return windows.filter((win) => !LEGACY_NOTES_WINDOW_TYPE_IDS.has(win.typeId));
  }
  const keeper = legacy.reduce((latest, candidate) =>
    candidate.lastFocusedAt > latest.lastFocusedAt ? candidate : latest,
  );
  return windows.flatMap((win) => {
    if (!LEGACY_NOTES_WINDOW_TYPE_IDS.has(win.typeId)) return [win];
    return win.id === keeper.id
      ? [{ ...win, typeId: NOTES_APP_TYPE_ID, instanceKey: null, title: '' }]
      : [];
  });
}

/**
 * 丢弃 instanceKey 指向已删除资源的窗口壳（设计 §7）。
 * 存在性检查失败（后端不可用等）时宁可保留，交给 resourceSync 运行时兜底。
 */
async function pruneSnapshotWindows(windows: WorkbenchWindow[]): Promise<WorkbenchWindow[]> {
  const migratedWindows = migrateLegacyNotesSnapshotWindows(windows);
  const survivors = await Promise.all(
    migratedWindows.map(async (win) => {
      if (PROJECTION_ONLY_TYPE_IDS.has(win.typeId)) {
        console.info('[workbench] snapshot window skipped (projection-only):', win.typeId);
        return null;
      }
      if (!win.instanceKey || !RESOURCE_APP_TYPE_IDS.has(win.typeId)) return win;
      try {
        const { dstu } = await import('@/dstu');
        const result = await dstu.get(`/${win.instanceKey}`);
        // dstu.get 也将超时、断网等失败包装为 Result，不能将这些窗口从下一次快照抹掉。
        if (result.ok || result.error.code !== VfsErrorCode.NOT_FOUND) return win;
        console.info(
          '[workbench] snapshot window dropped (resource missing):',
          win.typeId,
          win.instanceKey,
        );
        return null;
      } catch {
        return win;
      }
    }),
  );
  return normalizeSingletonAppWindows(
    survivors.filter((win): win is WorkbenchWindow => win !== null),
  );
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 桌面组件
// ---------------------------------------------------------------------------

export const WorkbenchDesktop: React.FC = () => {
  const { t } = useTranslation('workbench');
  // LazyWorkbenchDesktop 可能早于 LazyAgentBridge 挂载完成：挂起桌面交互前同步确保
  // workbenchBus 已启用，避免首屏点击 Dock / 桌面图标被静默吞掉。
  useLayoutEffect(() => {
    if (!workbenchBus.isEnabled()) {
      workbenchBus.setEnabled(true);
    }
    return registerDesktopAgentTarget();
  }, []);
  /** 全桌面根：Windows 合成器自愈需要覆盖完整客户区。 */
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** 应用窗口的可用工作区：从顶栏下缘开始。 */
  const workAreaRef = useRef<HTMLDivElement | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [desktopOffset, setDesktopOffset] = useState({ x: 0, y: 0 });
  /** 吸附引擎读取 ref 快照；拖拽热路径绝不能重新测量 DOMRect。 */
  const desktopOffsetRef = useRef({ x: 0, y: 0 });
  /** 工作区未扣除窄屏程序坞让位前的原始物理尺寸 */
  const workAreaRectRef = useRef({ w: 0, h: 0 });
  /** 窄屏（<= 767px）程序坞展开时的底部让位高度（px） */
  const mobileDockClearanceRef = useRef(0);
  const [mobileDockClearance, setMobileDockClearance] = useState<DockMobileClearanceState>({
    revealed: false,
    clearancePx: 0,
  });

  // ---- 设置状态（启动回放 + workbench:settings-changed 热更新）----
  const [wallpaper, setWallpaper] = useState<WallpaperConfig>(DEFAULT_WALLPAPER);
  const [tileMargins, setTileMargins] = useState<PersistedTileMargins>(DEFAULT_TILE_MARGINS);
  const [dockSize, setDockSize] = useState(DOCK_SIZE_DEFAULT);
  const [dockAutohide, setDockAutohide] = useState(false);
  const immersiveWindowId = useImmersiveWindowId();
  const hasManagedActiveWindow = useWindowStore((s) => {
    for (let i = s.focusStack.length - 1; i >= 0; i -= 1) {
      const win = s.windows[s.focusStack[i]];
      if (win && !win.minimized) {
        return win.displayMode !== 'floating';
      }
    }
    return Object.values(s.windows).some((w) => !w.minimized && w.displayMode !== 'floating');
  });
  const effectiveDockAutohide = dockAutohide || hasManagedActiveWindow;
  /** 桌面端常驻 Dock（未自动隐藏且非最大化/平铺/沉浸态）时底部预留高度 */
  const desktopDockClearancePx = useMemo(() => {
    if (effectiveDockAutohide || Boolean(immersiveWindowId)) return 0;
    return Math.ceil(FLOATING_DOCK_CLEARANCE * (dockSize / DOCK_SIZE_DEFAULT));
  }, [effectiveDockAutohide, dockSize, immersiveWindowId]);
  const desktopDockClearanceRef = useRef(desktopDockClearancePx);
  desktopDockClearanceRef.current = desktopDockClearancePx;

  const syncEffectiveDesktopSize = useCallback((rawW: number, rawH: number) => {
    if (rawW <= 0 || rawH <= 0) return;
    const clearance = rawW <= 767 ? mobileDockClearanceRef.current : desktopDockClearanceRef.current;
    const nextH = clearance > 0 ? Math.max(200, rawH - clearance) : rawH;
    const prev = useWindowStore.getState().desktopSize;
    if (prev.w !== rawW || prev.h !== nextH) {
      useWindowStore.getState().setDesktopSize({ w: rawW, h: nextH });
    }
  }, []);

  useEffect(() => {
    const raw = workAreaRectRef.current;
    syncEffectiveDesktopSize(raw.w, raw.h);
  }, [desktopDockClearancePx, syncEffectiveDesktopSize]);

  const handleMobileDockClearanceChange = useCallback((next: DockMobileClearanceState) => {
    const clearancePx = next.revealed && next.clearancePx > 0 ? Math.ceil(next.clearancePx) : 0;
    const revealed = clearancePx > 0;
    mobileDockClearanceRef.current = clearancePx;
    setMobileDockClearance((prev) =>
      prev.revealed === revealed && prev.clearancePx === clearancePx
        ? prev
        : { revealed, clearancePx },
    );
    const raw = workAreaRectRef.current;
    syncEffectiveDesktopSize(raw.w, raw.h);
  }, [syncEffectiveDesktopSize]);
  const [desktopWidgets, setDesktopWidgets] = useState(true);
  const [widgetAgenda, setWidgetAgenda] = useState(true);
  const [widgetBriefing, setWidgetBriefing] = useState(true);
  const [devPanel, setDevPanel] = useState(false);
  const contributedWidgets = useOptionalSlot('desktop.widgets');
  const uiKernel = useOptionalUiKernel();
  const hostStatus = usePluginUiHostStatus(uiKernel?.hostStatus);
  const [exitSafeModeOpen, setExitSafeModeOpen] = useState(false);
  /**
   * 「恢复上次桌面」次级 CTA 的可用性：仅在关闭自动恢复、且启动时确有快照的
   * 冷启动首屏提供。不翻转 restoreSession 默认值（老用户不会突然被恢复一屏窗口）。
   */
  const [restorableSnapshot, setRestorableSnapshot] = useState<WorkbenchSnapshotV1 | null>(null);
  // 壁纸管理面板：入口方（桌面右键菜单 / 设置页）派发事件，这里统一打开
  const [wallpaperManagerOpen, setWallpaperManagerOpen] = useState(false);

  useEffect(() => {
    const onOpenWallpaperManager = () => setWallpaperManagerOpen(true);
    window.addEventListener(OPEN_WALLPAPER_MANAGER_EVENT, onOpenWallpaperManager);
    return () => {
      window.removeEventListener(OPEN_WALLPAPER_MANAGER_EVENT, onOpenWallpaperManager);
    };
  }, []);

  useEffect(() => {
    const onWindowCommand = (event: Event) => {
      const action = (event as CustomEvent<{ action?: string }>).detail?.action;
      if (action === 'expose') {
        useWorkbenchOverlay.getState().toggleExpose();
        return;
      }
      const store = useWindowStore.getState();
      if (action === 'restoreFloating') {
        for (const win of Object.values(store.windows)) {
          if (!win.minimized && win.displayMode !== 'floating') {
            store.setDisplayMode(win.id, 'floating');
          }
        }
        recomputeLifecycles();
        return;
      }
      if (action === 'tileLeft' || action === 'tileRight') {
        const targetId = [...store.focusStack]
          .reverse()
          .find((id) => {
            const win = store.windows[id];
            return Boolean(win && !win.minimized);
          });
        if (!targetId) return;
        store.setDisplayMode(targetId, action === 'tileLeft' ? 'tiled-left' : 'tiled-right');
        store.focusWindow(targetId);
        recomputeLifecycles();
      }
    };
    window.addEventListener('workbench:window-command', onWindowCommand);
    return () => window.removeEventListener('workbench:window-command', onWindowCommand);
  }, []);

  const tileMargin = tileMargins.enabled ? tileMargins.px : 0;

  useEffect(() => {
    const root = workAreaRef.current;
    if (!root) return;
    return installImeScrollContainment(root);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [
        tierVal,
        wallpaperVal,
        marginsVal,
        dockSizeVal,
        autohideVal,
        desktopWidgetsVal,
        widgetAgendaVal,
        widgetBriefingVal,
        devPanelVal,
      ] = await Promise.all([
        readSetting(SETTING_KEYS.materialTier),
        readSetting(SETTING_KEYS.wallpaper),
        readSetting(SETTING_KEYS.tileMargins),
        readSetting(SETTING_KEYS.dockSize),
        readSetting(SETTING_KEYS.dockAutohide),
        readSetting(SETTING_KEYS.desktopWidgets),
        readSetting(SETTING_KEYS.widgetAgenda),
        readSetting(SETTING_KEYS.widgetBriefing),
        readSetting(SETTING_KEYS.devPanel),
      ]);
      if (cancelled) return;
      const tier = String(tierVal ?? '');
      setMaterialTier(
        tier === 'full' || tier === 'reduced' || tier === 'minimal'
          ? (tier as MaterialTierSetting)
          : 'auto',
      );
      const parsedWallpaper = parsePersistedWallpaper(wallpaperVal, DEFAULT_WALLPAPER);
      logWallpaperDiag('desktop:init', { raw: wallpaperVal, parsed: parsedWallpaper });
      setWallpaper(parsedWallpaper);
      setTileMargins(parsePersistedTileMargins(marginsVal, DEFAULT_TILE_MARGINS));
      setDockSize(parseDockSize(dockSizeVal));
      setDockAutohide(String(autohideVal ?? '') === 'true');
      // 桌面组件缺省显示（保持现状），只有显式 'false' 才隐藏
      setDesktopWidgets(String(desktopWidgetsVal ?? '') !== 'false');
      setWidgetAgenda(String(widgetAgendaVal ?? '') !== 'false');
      setWidgetBriefing(String(widgetBriefingVal ?? '') !== 'false');
      // 无启动参数时强制关闭 HUD；带参时默认开（可用设置关掉）
      if (isWorkbenchDiagnosticsRequested()) {
        setDevPanel(devPanelVal == null || String(devPanelVal) === '' || String(devPanelVal) === 'true');
      } else {
        setDevPanel(false);
      }
    })();

    const onSettingsChanged = (e: Event) => {
      const { key, value } = (e as CustomEvent<{ key?: string; value?: unknown }>).detail ?? {};
      switch (key) {
        case SETTING_KEYS.wallpaper: {
          const parsedWallpaper = parsePersistedWallpaper(value, DEFAULT_WALLPAPER);
          logWallpaperDiag('desktop:settings-changed', {
            raw: value,
            parsed: parsedWallpaper,
          });
          setWallpaper(parsedWallpaper);
          break;
        }
        case SETTING_KEYS.tileMargins:
          setTileMargins(parsePersistedTileMargins(value, DEFAULT_TILE_MARGINS));
          break;
        case SETTING_KEYS.dockAutohide:
          setDockAutohide(value === true || value === 'true');
          break;
        case SETTING_KEYS.dockSize:
          setDockSize(parseDockSize(value));
          break;
        case SETTING_KEYS.desktopWidgets:
          setDesktopWidgets(value !== false);
          break;
        case SETTING_KEYS.widgetAgenda:
          setWidgetAgenda(value !== false);
          break;
        case SETTING_KEYS.widgetBriefing:
          setWidgetBriefing(value !== false);
          break;
        case SETTING_KEYS.devPanel:
          setDevPanel(isWorkbenchDiagnosticsRequested() && value === true);
          break;
        default:
          // materialTier 由设置页直接调 setMaterialTier，无需处理
          break;
      }
    };
    window.addEventListener('workbench:settings-changed', onSettingsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener('workbench:settings-changed', onSettingsChanged);
    };
  }, []);

  // ---- 桌面尺寸 / 偏移（ResizeObserver → rAF 合帧 + 尾随防抖 → store.setDesktopSize）----
  // O13：连续 resize 时每帧至多写一次 store（tiled 窗口逐帧跟随不滞后），
  // 布局稳定后 160ms 再校一次最终 rect；等值短路避免无效重渲染。
  // floating 窗口的钳回可视区自适应发生在 store.setDesktopSize 内（O11 职责）。
  useEffect(() => {
    const el = workAreaRef.current;
    if (!el) return undefined;
    let raf = 0;
    let settleTimer = 0;
    const measure = () => {
      raf = 0;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        workAreaRectRef.current = { w: rect.width, h: rect.height };
        syncEffectiveDesktopSize(rect.width, rect.height);
      }
      const nextOffset = { x: rect.left, y: rect.top };
      desktopOffsetRef.current = nextOffset;
      setDesktopOffset((prev) =>
        prev.x === nextOffset.x && prev.y === nextOffset.y ? prev : nextOffset,
      );
    };
    const schedule = () => {
      if (typeof requestAnimationFrame === 'function') {
        if (!raf) raf = requestAnimationFrame(measure);
      } else {
        measure();
      }
      if (settleTimer) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(measure, 160);
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    observer?.observe(el);
    if (rootRef.current && rootRef.current !== el) {
      observer?.observe(rootRef.current);
    }
    // provider 只返回 ResizeObserver 已测得的快照。禁止在这里恢复
    // getBoundingClientRect()：PointerEngine 会在起拖时调用 provider，布局读取会
    // 与 focus/cursor/drag class 的样式写入相撞，造成跨平台首帧强制 layout。
    setWorkbenchDesktopOffsetProvider(() => desktopOffsetRef.current);
    return () => {
      observer?.disconnect();
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      if (settleTimer) window.clearTimeout(settleTimer);
      setWorkbenchDesktopOffsetProvider(null);
    };
  }, [syncEffectiveDesktopSize]);

  // ---- 启动链路 + 持久化订阅 + 空间隔离协调 + 卸载清理 ----
  useEffect(() => {
    let disposed = false;
    let bootReady = false;
    const stopScheduler = startScheduler();
    const disposeProjections = registerSystemProjections();
    const disposeSpaceMirror = installSpaceSnapshotMirror();
    registerDockPinnedProvider(getDockPinned);
    const unsubscribePinned = subscribeDockPinned(() => { if (bootReady) saveSnapshot(); });
    const unsubscribeStore = useWindowStore.subscribe((state, prev) => {
      if (!bootReady) return;
      // 退场时先登记待保存，确保动画尚未结束就退出也会触发 quit flush。
      const exiting = state.transientPhases !== prev.transientPhases &&
        Object.values(state.transientPhases ?? {}).some((phase) => phase === 'closing' || phase === 'minimizing');
      if (state.windows !== prev.windows || state.tilingRatios !== prev.tilingRatios || exiting) {
        saveSnapshot();
      }
    });
    const onStudySpaceChanged = (event: Event) => {
      const detail = (event as CustomEvent<StudySpaceChangedEventDetail>).detail;
      if (!detail) return;
      void handleStudySpaceChanged(detail, {
        captureOutgoing: bootReady,
        pruneWindows: pruneSnapshotWindows,
        setDockPinned,
        isDisposed: () => disposed,
        onApplied: () => {
          bootReady = true;
          setHydrated(true);
          setRestorableSnapshot(null);
          resyncProjections();
        },
      });
    };
    window.addEventListener(STUDY_SPACE_CHANGED_EVENT, onStudySpaceChanged);

    void (async () => {
      // 默认冷启动不恢复旧布局；但同一浏览器标签页内刷新（sessionStorage 仍存活）时保留用户当前桌面窗口。
      // 若上一次刷新在窗口恢复期间发生卡死/中断（SESSION_HYDRATING_STORAGE_KEY 仍残留），
      // 跳过自动恢复并降级为「恢复上次桌面」CTA，避免刷新陷入重型 PDF 死循环。
      const [bootResult, restoreSessionVal] = await Promise.all([
        bootInitialSpaceWorkbench(), readSetting(SETTING_KEYS.restoreSession),
      ]);
      const bootCancelled = () => disposed || !bootResult.isCurrent();
      if (bootCancelled()) return;
      const isSameTabReload = (() => {
        try {
          return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(SESSION_ACTIVE_STORAGE_KEY) === '1';
        } catch {
          return false;
        }
      })();
      const wasUncleanReload = (() => {
        try {
          if (typeof sessionStorage === 'undefined') return false;
          const pending = sessionStorage.getItem(SESSION_HYDRATING_STORAGE_KEY);
          if (pending !== null) {
            sessionStorage.removeItem(SESSION_HYDRATING_STORAGE_KEY);
            return true;
          }
          return false;
        } catch {
          return false;
        }
      })();
      const shouldRestoreSession =
        !wasUncleanReload
        && (
          String(restoreSessionVal ?? '') === 'true'
          || (String(restoreSessionVal ?? '') !== 'false' && isSameTabReload)
        );
      let clearHydratingGuardTimer: number | null = null;
      if (shouldRestoreSession) {
        const snapshot = bootResult.snapshot;
        if (snapshot) {
          const prunedWindows = await pruneSnapshotWindows(snapshot.windows);
          if (bootCancelled()) return;
          const windows = sanitizeHydratedWindowsForReload(prunedWindows);
          try {
            if (typeof sessionStorage !== 'undefined' && windows.length > 0) {
              sessionStorage.setItem(SESSION_HYDRATING_STORAGE_KEY, String(Date.now()));
              clearHydratingGuardTimer = window.setTimeout(() => {
                try {
                  sessionStorage.removeItem(SESSION_HYDRATING_STORAGE_KEY);
                } catch {
                  // Ignore restricted storage contexts.
                }
              }, HYDRATION_SETTLE_GUARD_MS);
            }
          } catch {
            // Ignore restricted storage contexts.
          }
          setPendingRestoreDesktopSize(snapshot.desktopSize ?? null);
          useWindowStore.getState().hydrate(windows, snapshot.tilingRatios, {
            preserveExisting: true,
          });
          if (bootCancelled()) return;
          setDockPinned(
            snapshot.dockPinned.length > 0 ? snapshot.dockPinned : [...DEFAULT_DOCK_PINNED],
          );
        }
      }
      if ((!shouldRestoreSession || !bootResult.snapshot) && (bootResult.replacing || getDockPinned().length === 0)) {
        setDockPinned([...DEFAULT_DOCK_PINNED]);
      }
      if (bootCancelled() || !bootResult.complete()) return;
      bootReady = true;
      setHydrated(true);
      // 快照恢复完成后补投运行中的长活实例（番茄钟等）
      resyncProjections();

      // 未开启自动恢复（或异常刷新降级）时探测一次当前空间的快照：有内容就在空桌面上给一个显式的
      // 「恢复上次桌面」入口（首屏之后再读，不拖慢冷启动）
      if (!shouldRestoreSession) {
        if (bootResult.snapshot && bootResult.snapshot.windows.length > 0) {
          setRestorableSnapshot(bootResult.snapshot);
        }
      }
      if (clearHydratingGuardTimer !== null && disposed) {
        window.clearTimeout(clearHydratingGuardTimer);
      }
    })();

    return () => {
      disposed = true;
      window.removeEventListener(STUDY_SPACE_CHANGED_EVENT, onStudySpaceChanged);
      unsubscribeStore();
      unsubscribePinned();
      // 先落盘（buildSnapshot 同步采集，provider 与空间镜像钩子仍在）再注销
      void (bootReady ? flushSnapshot() : Promise.resolve()).finally(() => {
        disposeSpaceMirror();
      });
      registerDockPinnedProvider(null);
      disposeProjections();
      stopScheduler();
    };
  }, []);

  /** 空桌面 CTA：把探测到的快照按与自动恢复完全相同的链路 hydrate 一次 */
  const restoreLastSession = useCallback(() => {
    const snapshot = restorableSnapshot;
    if (!snapshot) return;
    const restore = beginSessionRestore();
    if (!restore) return;
    setRestorableSnapshot(null);
    void (async () => {
      const prunedWindows = await pruneSnapshotWindows(snapshot.windows);
      if (!rootRef.current || !restore.isCurrent()) return;
      const windows = sanitizeHydratedWindowsForReload(prunedWindows);
      setPendingRestoreDesktopSize(snapshot.desktopSize ?? null);
      useWindowStore.getState().hydrate(windows, snapshot.tilingRatios, {
        preserveExisting: true,
      });
      if (!rootRef.current || !restore.isCurrent()) return;
      if (snapshot.dockPinned.length > 0) setDockPinned(snapshot.dockPinned);
      if (!rootRef.current || !restore.complete()) return;
      saveSnapshot('layout');
      resyncProjections();
    })();
  }, [restorableSnapshot]);

  // ---- 快捷键（俯瞰 / 切换器 / 平铺全集 / 速查表）----
  useWorkbenchShortcuts({ enabled: true });

  // ---- Windows WebView2 呈现自愈（2026-07-10 整层错位事故；详见 hook 头注释）----
  useCompositorNudge(rootRef);

  // ---- O17/O19：桌面资源拖放落点（files → 桌面开窗）----
  useDesktopDrop({
    target: workAreaRef,
    accept: (info) => info.hasResource,
    onDrop: (payload, point) => {
      if (payload.kind !== 'resource') return;
      void handleDesktopResourceDrop({ resource: payload.resource, point });
    },
  });

  // ---- O13：桌面手势（空白区右键菜单 / 双击 show desktop）----
  const gestures = useDesktopGestures(workAreaRef);
  useMaterialTier();
  useWallpaperCoveragePause();

  // ---- 窗口集合 ----
  // selector 只返回渲染相关字段的指纹字符串：moveWindow / setTitle 等不改变
  // id/displayMode/minimized 的 set 不再触发 Desktop 整树重渲染。
  // zIndex 只对左右平铺窗进指纹（tilingPair 取同侧 zIndex 最高者）；
  // 浮动窗焦点切换的 zIndex bump 与 Desktop 的全部派生（tilingPair /
  // dockForceAutohide / WindowShell 只取 id）无关，不再刷整棵 Desktop
  const windowsFingerprint = useWindowStore((s) =>
    getSortedWindows(s.windows)
      .map((w) => {
        const zPart =
          w.displayMode === 'tiled-left' || w.displayMode === 'tiled-right'
            ? `:${w.zIndex}`
            : '';
        return `${w.id}:${w.displayMode}:${w.minimized ? 1 : 0}${zPart}`;
      })
      .join('|'),
  );
  const orderedWindows = useMemo(() => {
    void windowsFingerprint;
    return getSortedWindows(useWindowStore.getState().windows);
  }, [windowsFingerprint]);

  // 窄视口工作台模式：窗口切换不经过经典壳 currentView，需将焦点窗口 typeId 同步给 MobileHeaderContext，
  // 防止闪卡等应用在 360px 下读到残留的 chat-v2 顶栏标题与按钮。
  const focusedWindowTypeId = useWindowStore((s) => {
    for (let i = s.focusStack.length - 1; i >= 0; i -= 1) {
      const win = s.windows[s.focusStack[i]];
      if (win && !win.minimized) return win.typeId;
    }
    return null;
  });
  const setMobileHeaderActiveView = useSetMobileHeaderActiveView();
  useLayoutEffect(() => {
    const mappedView = workbenchTypeIdToMobileHeaderViewId(focusedWindowTypeId);
    if (mappedView) {
      setMobileHeaderActiveView(mappedView);
    }
  }, [focusedWindowTypeId, setMobileHeaderActiveView]);

  useEffect(() => {
    if (!hydrated || typeof sessionStorage === 'undefined') return;
    try {
      if (orderedWindows.length > 0) sessionStorage.setItem(SESSION_ACTIVE_STORAGE_KEY, '1');
      else sessionStorage.removeItem(SESSION_ACTIVE_STORAGE_KEY);
    } catch {
      // Ignore restricted storage contexts.
    }
  }, [hydrated, orderedWindows.length]);

  const handleSnapZoneChange = useCallback((_windowId: string, zone: SnapZone) => {
    // 写入独立 store，勿 setState 刷整棵 Desktop（拖拽卡顿主因之一）
    setActiveSnapZone(zone);
  }, []);

  // 左右平铺对（各取 zIndex 最高者）→ 中缝
  const tilingPair = useMemo(() => {
    const pair = getActiveTilingPair(orderedWindows);
    return pair ? { leftId: pair.left.id, rightId: pair.right.id } : null;
  }, [orderedWindows]);
  const isNarrowDesktop = useWindowStore((s) => s.desktopSize.w > 0 && s.desktopSize.w < WEBUI_MOBILE_BREAKPOINT_PX);
  // Only retained Web sessions reach the compact desktop. Native mobile and a
  // narrow Web cold start stay in the standard mobile shell.
  const compact = isNarrowDesktop && isWebUiShell();
  const windowLayerBottomStyle = isNarrowDesktop
    ? 'var(--wb-mobile-dock-clearance, 0px)'
    : `${desktopDockClearancePx}px`;
  const widgetsVisible =
    hydrated &&
    desktopWidgets &&
    (widgetAgenda || widgetBriefing || (contributedWidgets?.length ?? 0) > 0);

  return (
    <div
      ref={rootRef}
      data-wb-workbench-root
      data-wb-dock-revealed={mobileDockClearance.revealed ? 'true' : undefined}
      // absolute inset-0：不依赖百分比高度链，避免父级 flex/contain 抖动时桌面只占半屏
      // overflow-clip（非 hidden）：结构容器不可成为滚动容器，否则 WebKit 的
      // reveal-selection/caret 会在拖选文本时把整个桌面（窗口+Dock）滚出去
      className="absolute inset-0 overflow-clip"
      // isolation:isolate：桌面内部的 --wb-z-* 刻度（Dock 9000 / 菜单栏 9050 /
      // overlay 9500+）全部关进本根节点的 stacking context，不再与应用全局的
      // Dialog / Toast（body 层 portal）比大小——层序表本身不动。
      style={{
        isolation: 'isolate',
        ['--wb-mobile-dock-clearance' as string]: `${mobileDockClearance.clearancePx}px`,
      }}
    >
      {/* 壁纸挂在根节点（延伸到菜单栏背后），玻璃顶条才有真实背景可采样 */}
      <div className="wb-wallpaper-frame" aria-hidden="true">
        <WallpaperLayer wallpaper={wallpaper} />
      </div>

      <StatusBar />

      <div
        ref={workAreaRef}
        data-wb-desktop
        data-wb-workarea
        data-wb-widgets-visible={widgetsVisible ? 'true' : 'false'}
        data-wb-dock-revealed={mobileDockClearance.revealed ? 'true' : undefined}
        className="absolute inset-x-0 bottom-0 overflow-clip"
        style={{
          top: 'var(--wb-workarea-top)',
          ['--wb-mobile-dock-clearance' as string]: `${mobileDockClearance.clearancePx}px`,
          ['--wb-desktop-dock-clearance' as string]: `${isNarrowDesktop ? 0 : desktopDockClearancePx}px`,
        }}
        tabIndex={0}
        aria-label={t('a11y.desktop')}
        {...gestures.desktopPress}
        onContextMenu={gestures.onDesktopContextMenu}
        onKeyDown={gestures.onDesktopKeyDown}
        onDoubleClick={gestures.onDesktopDoubleClick}
      >
        {/* 桌面组件可关：关掉后窄工作区不再被日程与 AI 简报组件挤占。
            两组件收进右上角纵列（.wb-desktop-widget-column），简报不再与桌面图标重叠 */}
        {widgetsVisible && (
          <div className="wb-desktop-widget-column">
            {widgetAgenda && <DesktopAgendaWidget />}
            {widgetBriefing && <DesktopAiBriefingWidget />}
            <SlotOutlet
              name="desktop.widgets"
              render={(entry) => {
                const size: DesktopWidgetSize = entry.value.size ?? 'md';
                const maxHeight = size === 'sm' ? 160 : size === 'lg' ? 420 : 280;
                const Component = entry.value.component;
                return (
                  <section
                    role="region"
                    aria-label={entry.value.title}
                    data-testid="wb-desktop-plugin-widget"
                    className="pointer-events-auto wb-glass wb-glass-highlight overflow-auto rounded-[var(--wb-radius-lg,18px)] p-3"
                    style={{ maxHeight }}
                  >
                    <Component size={size} />
                  </section>
                );
              }}
            />
          </div>
        )}
        {/* 桌面快捷方式图标层：与资源库「桌面」视图共用 desktopStore，双向同步 */}
        {hydrated && <DesktopShortcutsLayer desktopRef={workAreaRef} />}
        {hostStatus?.safeMode ? (
          <div
            role="status"
            data-testid="global-safe-mode-banner"
            style={{ zIndex: 'var(--wb-z-menubar)' }}
            className="pointer-events-none absolute inset-x-3 top-2 flex justify-center"
          >
            <div className="pointer-events-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning/15 px-3.5 py-2 text-xs text-foreground shadow-sm backdrop-blur-md">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-semibold text-warning">{t('safeModeBanner.title')}</span>
                <span className="text-muted-foreground">{t('safeModeBanner.description')}</span>
                <span data-testid="global-safe-mode-mcp-note" className="text-muted-foreground">
                  {t('plugin_manager:safeMode.mcpPausedNote', {
                    defaultValue: '外部自定义 MCP 自动连接也已暂停（你仍可在设置中手动查看和测试）。',
                  })}
                </span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="global-safe-mode-reset-layout"
                  onClick={() => {
                    resetUiLayoutCache();
                    if (
                      typeof window !== 'undefined' &&
                      typeof (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke === 'function'
                    ) {
                      void resetPersistedWorkbenchSnapshots().finally(() => {
                        window.location.reload();
                      });
                      return;
                    }
                    if (typeof window !== 'undefined') window.location.reload();
                  }}
                  className="shrink-0 rounded-md border border-warning/40 bg-background/85 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-background"
                >
                  {t('plugin_manager:safeMode.resetLayoutButton', {
                    defaultValue: '重置界面布局缓存（不删除学习数据）',
                  })}
                </button>
                <button
                  type="button"
                  data-testid="global-safe-mode-open-plugins"
                  onClick={() => {
                    setPendingSettingsRoute({ tab: 'plugins' });
                    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'plugins' });
                  }}
                  className="shrink-0 rounded-md border border-warning/40 bg-background/85 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-background"
                >
                  {t('safeModeBanner.openManager')}
                </button>
                <button
                  type="button"
                  data-testid="global-safe-mode-exit"
                  onClick={() => setExitSafeModeOpen(true)}
                  className="shrink-0 rounded-md border border-warning/40 bg-background/85 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-background"
                >
                  {t('plugin_manager:safeMode.exitButton', { defaultValue: '退出安全模式并恢复正常启动' })}
                </button>
              </div>
            </div>
          </div>
        ) : null}
        {hostStatus?.safeMode ? (
          <SafeModeExitDialog
            open={exitSafeModeOpen}
            onOpenChange={setExitSafeModeOpen}
            uiStatus={uiKernel?.hostStatus}
            errorBudget={uiKernel?.errors}
          />
        ) : null}
        {hydrated && orderedWindows.length === 0 && (
          <EmptyDesktop
            restoreAvailable={restorableSnapshot !== null}
            restoreWindowCount={restorableSnapshot?.windows.length ?? 0}
            onRestoreSession={restoreLastSession}
          />
        )}

        {compact && !immersiveWindowId && <CompactWindowStrip />}

        {/* 窗口层：自成 stacking context（COORDINATION 裁决），内部 zIndex 与 overlay 定值互不干扰。
            层本身指针穿透（空桌面引导可点），窗口壳 / 中缝各自恢复 pointer-events */}
        <div
          data-wb-window-layer
          className="absolute inset-0"
          style={{
            isolation: 'isolate',
            zIndex: 'var(--wb-z-window-layer)',
            pointerEvents: 'none',
            bottom: windowLayerBottomStyle,
          }}
        >
          {orderedWindows.map((win) => (
            <WindowShell
              key={win.id}
              windowId={win.id}
              compact={compact}
              tileMargin={tileMargin}
              onSnapZoneChange={handleSnapZoneChange}
            />
          ))}
          {tilingPair && !compact && (
            <TilingDivider
              leftId={tilingPair.leftId}
              rightId={tilingPair.rightId}
              margin={tileMargin}
            />
          )}
        </div>

        <ExposeOverlay />
        <WindowSwitcher />
        <ShortcutCheatsheet />

        <Dock
          autohide={effectiveDockAutohide}
          size={dockSize}
          onMobileClearanceChange={handleMobileDockClearanceChange}
        />

        {/* 全部应用是工作台内的启动器，不覆盖常驻顶栏。 */}
        <AppsPanel />

        {/* O13：桌面空白区右键菜单（z 见 DesktopContextMenu.css，介于 snap 与 DevPanel 之间） */}
        <DesktopContextMenu
          anchor={gestures.menuAnchor}
          wallpaper={wallpaper}
          onClose={gestures.closeMenu}
          onShowDesktop={gestures.toggleShowDesktop}
        />

        {/* 壁纸管理面板（入口事件见 OPEN_WALLPAPER_MANAGER_EVENT，改壁纸走 settings-changed 热更新） */}
        <WallpaperManagerDialog
          open={wallpaperManagerOpen}
          wallpaper={wallpaper}
          onClose={() => setWallpaperManagerOpen(false)}
        />

        <WorkbenchEventBridge />
      </div>

      {/* 菜单栏与 Dock 收起后仍可见、可触控的沉浸退出路径。 */}
      <ImmersiveHint />

      {/* SnapPreview 使用工作区测得的物理偏移，固定层也不会碰到顶栏。 */}
      <SnapPreview
        margin={tileMargin}
        desktopOffset={desktopOffset}
        releasedDockHeight={isNarrowDesktop ? 0 : desktopDockClearancePx}
      />

      {devPanel && <WorkbenchDevPanel />}
      <ContentCloseConfirmationHost />
      {/* Quick Look 浮层宿主：requestQuickLook(resourceId) 即开即用（O 系空格速览的复用基座） */}
      <QuickLookHost />
    </div>
  );
};

export default WorkbenchDesktop;
