/**
 * 制卡任务投射源（P9）
 *
 * 数据源与 `AnkiTasksApp` 一致：`list_document_sessions` invoke。
 * 后端没有前端 store，采用「自适应轮询 + 事件触发即时刷新」：
 * - 有活跃任务时约 5s 对账一次；无任务时约 60s（事件仍即时刷新）；
 * - 通过 eventHub 订阅 `anki_generation_event`（单一 Tauri listener，
 *   与全局完成通知器共享同名事件互不冲突），事件到达即刷新；
 *   计数变化经 badgeBus 推送 Dock 角标即时更新（Dock 侧另有 30s 兜底轮询）；
 * - 投射源为 badge-only（projectWindows=false）：制卡任务进行中不强行
 *   弹出 taskDashboard 窗口，只亮角标（设计文档 §4.4「可选窗口投射」）。
 */
import { invoke } from '@tauri-apps/api/core';
import { notifyAppBadgeChanged } from '../../core/badgeBus';
import { hubListen } from '../../core/eventHub';
import type { ProjectionInstance, ProjectionSource } from '../../core/projection';
import type { AppBadge } from '../../core/types';

interface DocumentSessionLite {
  activeTasks: number;
  pausedTasks?: number;
}

/** 有活跃任务时的轮询间隔（事件已覆盖即时刷新，轮询作对账） */
const POLL_INTERVAL_ACTIVE_MS = 5_000;
/** 无任务时拉长间隔，避免空转 IPC */
const POLL_INTERVAL_IDLE_MS = 60_000;
const SESSION_LIMIT = 500;
export const ANKI_TASKS_INSTANCE_KEY = 'anki-tasks';

let activeTaskCount = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let disposeEventListener: (() => void) | null = null;
let visibilityHandler: (() => void) | null = null;
let inflight: Promise<void> | null = null;
let refreshAgain = false;
let watcherRunning = false;
const listeners = new Set<(count: number) => void>();

// A new snapshot can invalidate or restore the same count without changing
// the last successful Dock badge. Undefined means the first read is pending.
let snapshot: number | null | undefined;
export function getAnkiTaskSnapshot() {
  return snapshot;
}

function setCount(count: number | null): void {
  if (count === snapshot) return;
  snapshot = count;
  const badgeChanged = count != null && count !== activeTaskCount;
  if (count != null) activeTaskCount = count;
  for (const fn of Array.from(listeners)) fn(activeTaskCount);
  if (!badgeChanged) return;
  // 推送 Dock 角标即时重读 badgeSource（typeId 见 register.tsx taskDashboard）
  notifyAppBadgeChanged('taskDashboard');
}

function pollDelayMs(): number {
  return activeTaskCount > 0 ? POLL_INTERVAL_ACTIVE_MS : POLL_INTERVAL_IDLE_MS;
}

function clearPollTimer(): void {
  if (pollTimer != null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function scheduleNextPoll(): void {
  if (!watcherRunning) return;
  clearPollTimer();
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!watcherRunning) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      scheduleNextPoll();
      return;
    }
    void refreshAnkiTaskCount().finally(() => scheduleNextPoll());
  }, pollDelayMs());
}

/** 立即从后端刷新活跃制卡任务数（并发调用合流到同一次请求；测试可直接调用） */
export function refreshAnkiTaskCount(): Promise<void> {
  if (inflight) {
    refreshAgain = true;
    return inflight;
  }
  inflight = (async () => {
    do {
      refreshAgain = false;
      try {
        const sessions = await invoke<DocumentSessionLite[]>('list_document_sessions', {
          limit: SESSION_LIMIT,
        });
        const count = Array.isArray(sessions)
          && sessions.every(s => Number.isSafeInteger(s?.activeTasks) && s.activeTasks >= 0)
          ? sessions.reduce((sum, s) => sum + s.activeTasks, 0)
          : null;
        setCount(count);
      } catch {
        setCount(null);
      }
    } while (refreshAgain);
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** 启动 watcher（幂等）。由投射源 subscribe 时自动调用。 */
export function startAnkiTaskWatcher(): void {
  if (watcherRunning) return;
  watcherRunning = true;
  disposeEventListener = hubListen('anki_generation_event', () => {
    void refreshAnkiTaskCount().finally(() => {
      // 事件后按当前计数重排下一轮对账间隔
      if (watcherRunning) scheduleNextPoll();
    });
  });
  // SSR / 测试环境无 document：不装监听器，仅保留轮询
  if (typeof document !== 'undefined' && visibilityHandler == null) {
    visibilityHandler = () => {
      if (document.visibilityState === 'visible') {
        void refreshAnkiTaskCount().finally(() => scheduleNextPoll());
      }
    };
    document.addEventListener('visibilitychange', visibilityHandler);
  }
  void refreshAnkiTaskCount().finally(() => scheduleNextPoll());
}

export function stopAnkiTaskWatcher(): void {
  watcherRunning = false;
  clearPollTimer();
  disposeEventListener?.();
  disposeEventListener = null;
  if (visibilityHandler != null && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', visibilityHandler);
  }
  visibilityHandler = null;
}

export function getActiveAnkiTaskCount(): number {
  return activeTaskCount;
}

/**
 * 订阅活跃制卡任务数变化（O18：TaskDashboard 窗口标题/活动条消费）。
 * 与投射源共用同一 listeners 集合与 watcher 生命周期：
 * 有任意订阅者即保证 watcher 运行，全部退订后自动停止。
 * 可直接作为 useSyncExternalStore 的 subscribe 使用。
 */
export function subscribeAnkiTaskCount(listener: (count: number) => void): () => void {
  listeners.add(listener);
  startAnkiTaskWatcher();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopAnkiTaskWatcher();
  };
}

function currentInstances(): ProjectionInstance[] {
  if (activeTaskCount <= 0) return [];
  return [{ instanceKey: ANKI_TASKS_INSTANCE_KEY, title: '' }];
}

/**
 * badge-only 投射源：subscribe 即启动 watcher，注销即停止。
 * 实例集合（0/1 个）反映「是否有制卡任务进行中」，供诊断与未来可选投窗使用。
 */
export const ankiTaskProjectionSource: ProjectionSource = {
  projectWindows: false,
  subscribe(notify) {
    const emit = () => notify(currentInstances());
    listeners.add(emit);
    startAnkiTaskWatcher();
    emit();
    return () => {
      listeners.delete(emit);
      if (listeners.size === 0) stopAnkiTaskWatcher();
    };
  },
};

/**
 * 活跃任务数 → 角标的纯换算。Dock 角标与窗口标题后缀共用此函数，
 * 保证两处口径永远一致（角标亮则标题带数、数值相同）。
 */
export function ankiTaskBadgeForCount(count: number): AppBadge | null {
  return count > 0 ? { kind: 'count', value: count } : null;
}

/**
 * 窗口标题：进行中任务数以「基础名 · N」后缀呈现（O18）。
 * 后缀数与 Dock 角标同源自 ankiTaskBadgeForCount：角标无值时标题不带后缀。
 */
export function formatAnkiTaskWindowTitle(base: string, count: number): string {
  const badge = ankiTaskBadgeForCount(count);
  return badge ? `${base} · ${badge.value}` : base;
}

/** Dock 角标源：活跃制卡任务数量（0 = 无角标） */
export function ankiTaskBadgeSource(): AppBadge | null {
  return ankiTaskBadgeForCount(activeTaskCount);
}
