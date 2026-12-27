/**
 * workbenchMode — 学习桌面（Workbench）总开关的轻量读写助手
 *
 * 供设置页以外的轻量入口（如 legacy 侧边栏快捷开关）复用同一事件契约
 * （与 WorkbenchSettingsSection 总开关一致）：
 *
 * - 读：resolveWorkbenchModeEnabled()（缺失键 → 默认 true + 迁移哨兵）
 * - 写：save_setting →（关闭时联动 browser_close）→ workbenchBus.setEnabled(v) →
 *   CustomEvent 'workbench:mode-changed' { enabled }
 *
 * 读取偏好不需要窗口状态。只有切换模式时才加载工作台事务。
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { getSetting, saveSetting } from '@/utils/settingsApi';
import i18n from '@/i18n';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { ensureWorkbenchHost, getWorkbenchHostBridge } from '@/shared/workbenchHost';
import { provideWorkbenchModeService } from '@/ui-plugins/official/settings/api';

export const WORKBENCH_MODE_SETTING_KEY = 'desktop.workbenchMode';
/** 一次性默认值迁移哨兵：避免对缺失键重复写入 / 重复提示 */
export const WORKBENCH_MODE_MIGRATED_KEY = 'desktop.workbenchMode.migrated.v1';

export interface WorkbenchModeResolveResult {
  enabled: boolean;
  /** 本次调用刚完成「缺失 → true」迁移（含一次性提示） */
  migratedNow: boolean;
}

// 宿主加载可以被反向请求取代。开始读写后，迁移、保存、交接和广播按顺序完成。
let modeTail = Promise.resolve();
interface ModeChange {
  enabled: boolean;
  result: Promise<boolean>;
  observers: Array<() => void> | null; // 保存完成后置空，晚到的同向请求直接通知。
}
let pending: ModeChange | undefined;

function inModeOrder<T>(operation: () => Promise<T>): Promise<T> {
  const result = modeTail.then(operation);
  modeTail = result.then(() => undefined, () => undefined);
  return result;
}

/** 进程内最近一次权威解析/持久化结果；供同步场景读取（无缓存时返回 null） */
let cachedWorkbenchModeEnabled: boolean | null = null;

/**
 * 纯解析：仅接受显式 `"true"` / `"false"`（trim）；缺失/非法 → null。
 * 调用方若要对缺失键应用产品默认，请用 `interpretWorkbenchModeEnabled` 或
 * 权威异步路径 `resolveWorkbenchModeEnabled`（含哨兵迁移）。
 */
export function parseWorkbenchModeRaw(raw: unknown): boolean | null {
  const trimmed = String(raw ?? '').trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return null;
}

/**
 * 同步解释：显式 true/false 原样；缺失/非法 → 默认 true。
 * 不写库、不发迁移提示——仅用于已有 raw / localStorage 等同步场景。
 */
export function interpretWorkbenchModeEnabled(raw: unknown): boolean {
  return parseWorkbenchModeRaw(raw) ?? true;
}

/** 读取进程内缓存（resolve / persist 成功后更新）；无缓存返回 null */
export function getCachedWorkbenchModeEnabled(): boolean | null {
  return cachedWorkbenchModeEnabled;
}

export function setCachedWorkbenchModeEnabled(enabled: boolean): void {
  cachedWorkbenchModeEnabled = enabled;
}

/**
 * 解析学习桌面总开关：显式 true/false 原样返回；键缺失时默认 true，
 * 并写入哨兵（及 mode=true），避免重复迁移。
 */
export function resolveWorkbenchModeEnabled(): Promise<WorkbenchModeResolveResult> {
  return inModeOrder(readOrMigrateMode);
}

async function readOrMigrateMode(): Promise<WorkbenchModeResolveResult> {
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
      // 哨兵已在、mode 键意外缺失：静默回填，不再提示
      try {
        await saveSetting(WORKBENCH_MODE_SETTING_KEY, 'true');
      } catch {
        /* 回填失败仍按默认启用 */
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
    // 读失败时按产品默认启用；不声称完成迁移
    setCachedWorkbenchModeEnabled(true);
    return { enabled: true, migratedNow: false };
  }
}

export async function readWorkbenchModeEnabled(): Promise<boolean> {
  const { enabled } = await resolveWorkbenchModeEnabled();
  return enabled;
}

async function closeBrowserForDisabledGate(): Promise<void> {
  try {
    await tauriInvoke('browser_close', {});
  } catch (error) {
    // 浏览器可能不可用或已关闭；持久化的闸值仍是准绳
    console.warn('[workbenchMode] browser gate cleanup failed:', getErrorMessage(error));
  }
}

// 先准备事务和总线，再写入偏好。加载失败时保留当前模式和未保存窗口。
async function loadModeChangeRuntime(enabled: boolean) {
  if (enabled && !(await ensureWorkbenchHost().catch(() => false))) {
    throw new Error(i18n.t('common:messages.error.load_failed'));
  }
  const [{ workbenchBus }, { runWorkbenchDeactivationTransaction }, { handoffWorkbenchToLegacyShell }] =
    await Promise.all([
      import('@/features/workbench/core/workbenchBus'),
      import('@/features/workbench/core/deactivationTransaction'),
      import('@/features/workbench/core/legacyNavigationMap'),
    ]);
  return { workbenchBus, runWorkbenchDeactivationTransaction, handoffWorkbenchToLegacyShell };
}

function notifySaved(onSaved: () => void): void {
  try {
    onSaved();
  } catch (error) {
    // 观察者异常不能中断已保存的切换。
    console.warn('[workbenchMode] saved observer failed:', getErrorMessage(error));
  }
}

/** 同向请求共享预检和结果；反向请求只能撤销尚未开始保存的切换。 */
export function persistWorkbenchModeEnabled(enabled: boolean, onSaved?: () => void): Promise<boolean> {
  if (pending?.enabled === enabled) {
    const existing = pending;
    if (onSaved) {
      if (existing.observers) existing.observers.push(onSaved);
      else notifySaved(onSaved);
    }
    return existing.result;
  }
  const result = Promise.resolve().then(async () => {
    if (pending !== change) return false;
    const runtime = await loadModeChangeRuntime(enabled).catch(error => {
      if (pending === change) showGlobalNotification('error', getErrorMessage(error));
      return null;
    });
    if (!runtime || pending !== change) return false;
    return inModeOrder(() => commitModeChange(change, runtime));
  }).finally(() => {
    if (pending === change) pending = undefined;
  });
  const change: ModeChange = { enabled, result, observers: onSaved ? [onSaved] : [] };
  pending = change;
  return result;
}

async function commitModeChange(
  change: ModeChange,
  runtime: Awaited<ReturnType<typeof loadModeChangeRuntime>>,
): Promise<boolean> {
  const { enabled } = change;
  if (pending !== change || (enabled && !getWorkbenchHostBridge())) return false;
  if (!enabled) {
    // 停用前先走共享停用事务（逐窗 canClose 预检，可取消；single-flight）。
    // 事务 ok 之前不产生任何副作用：不 persist、不动 bus、不派发事件——
    // 取消即返回 false，调用方按「未保存」回滚乐观 UI（事务内部已向用户提示）。
    let precheckOk = false;
    try {
      precheckOk = (await runtime.runWorkbenchDeactivationTransaction('mode-off')).ok;
    } catch {
      // 事务内部的取消 toast 只在「窗口拒绝关闭」分支发出；promise 意外
      // reject（canClose 回调抛错等）时内部无任何提示，这里兜底通知一次。
      showGlobalNotification(
        'info',
        i18n.t('workbench:deactivation.cancelled', {
          defaultValue: '已取消停用，学习桌面保持开启。',
        }),
      );
    }
    if (!precheckOk || pending !== change) return false;
  }
  try {
    await saveSetting(WORKBENCH_MODE_SETTING_KEY, String(enabled));
  } catch (error) {
    showGlobalNotification('error', getErrorMessage(error));
    return false;
  }
  setCachedWorkbenchModeEnabled(enabled);
  const observers = change.observers;
  change.observers = null;
  observers?.forEach(notifySaved);
  if (!enabled) {
    // 焦点上下文交接：持久化成功后、setEnabled(false)/mode-changed 之前——
    // 窗口尚未卸载，采集完整（legacyNavigationMap 头注的调用点契约）。
    // 交接是尽力而为的增强，失败绝不阻塞停用本身。
    try {
      runtime.handoffWorkbenchToLegacyShell();
    } catch (error) {
      console.warn('[workbenchMode] focus handoff failed:', getErrorMessage(error));
    }
    await closeBrowserForDisabledGate();
  }
  runtime.workbenchBus.setEnabled(enabled);
  try {
    dispatchAppEvent(APP_EVENTS.WORKBENCH_MODE_CHANGED, { enabled });
  } catch {
    // noop
  }
  return true;
}

// UI 插件（如菜单栏「退出学习桌面」）经 ui-plugins/official/settings/api.ts 的 workbenchMode 走同一写通道
provideWorkbenchModeService({ setEnabled: persistWorkbenchModeEnabled });

/** 测试辅助：清空进程内缓存 */
export function __resetWorkbenchModeCacheForTest(): void {
  cachedWorkbenchModeEnabled = null;
}
