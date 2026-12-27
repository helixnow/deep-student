/**
 * 「今日学习」的可订阅快照：工作台 AI 仪表盘 / 桌面简报与首页共用 loadTodayLearning 口径。
 * 有订阅者才轮询（笔记复习需列出笔记，间隔放宽到 5 分钟），窗口回到前台或 FSRS / 冲刺写回事件到达时立即刷新。
 */
import { listen, type EventCallback, type UnlistenFn } from '@tauri-apps/api/event';
import type { DstuWatchEvent } from '@/dstu/types';
import { watchNoteFolderChanges } from '@/dstu/watchNoteFolderChanges';
import { addTypedEventListener } from '@/events';
import {
  FLASHCARDS_CHANGED_EVENT,
  FSRS_LIBRARY_REFRESH_EVENT,
  FSRS_STATS_REFRESH_EVENT,
  subscribeFlashcardsDueRefresh,
} from '@/events/flashcards';
import { loadTodayLearning, type LearningSource, type TodayLearning, type TodayLearningRefresh } from './todayLearning';

const POLL_INTERVAL_MS = 5 * 60_000;
export const FSRS_DUE_REFRESH_EVENT = 'fsrs:due-refresh';
export const TODAY_LEARNING_REFRESH_EVENT = 'learning-today:refresh';
const CARD_REFRESH_EVENTS = [
  FSRS_DUE_REFRESH_EVENT,
  FSRS_STATS_REFRESH_EVENT,
  FSRS_LIBRARY_REFRESH_EVENT,
  FLASHCARDS_CHANGED_EVENT,
] as const;

const EMPTY: TodayLearning = { cards: 0, mistakes: 0, notes: 0, dueNotes: [] };
type RefreshScope = 'all' | Set<LearningSource>;

let snapshot: TodayLearning = EMPTY;
let inflight: Promise<void> | null = null;
let planTimer: ReturnType<typeof setTimeout> | undefined;
let activeScope: RefreshScope | null = null;
let pending: RefreshScope | undefined;
let subscriptionGap = true;
let timer: ReturnType<typeof setInterval> | null = null;
let disposeVisible: (() => void) | null = null;
let disposeRefreshEvents: Array<() => void> = [];
let unsubDueRefresh: (() => void) | null = null;
let unlistenTauriEvents: Array<() => void> = [];
let watcherId = 0;
const listeners = new Set<() => void>();

export function getTodayLearningSnapshot(): TodayLearning {
  return snapshot;
}

/** Share a full read if it covers the latest subscription gap; pass true for full-count commands. */
export function ensureTodayLearning(forceFull = false): Promise<void> {
  if (inflight) {
    if (pending === 'all') return inflight;
    if (!subscriptionGap) {
      if (activeScope === 'all') return inflight;
      // Before a queued selective batch starts, a continuously watched snapshot only
      // needs this turn's invalidated sources unless a command requires all counts.
      if (!forceFull && activeScope === null && listeners.size > 0) return inflight;
    }
  }
  return refreshTodayLearning(false);
}

function scheduleDueRefresh(midnight: number, at?: number): void {
  clearTimeout(planTimer);
  if (listeners.size === 0) return;
  // A host alarm may be in another time zone, or absent with no plans.
  // Notes and the other daily counts must roll over on the local calendar.
  planTimer = setTimeout(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    void refreshTodayLearning(Date.now() >= midnight ? false : 'mistakes');
  }, Math.max(0, Math.min(midnight, at ?? midnight) - Date.now()));
}

export function refreshTodayLearning(request: TodayLearningRefresh = false): Promise<void> {
  if (request === false) {
    pending = 'all';
  } else if (pending !== 'all') {
    const sources = request === true ? snapshot.failed ?? [] : request === 'mistakes' ? ['mistakes'] as const : request;
    pending ??= new Set();
    for (const source of sources) pending.add(source);
  }
  return inflight ??= drainRefreshes();
}

async function drainRefreshes(): Promise<void> {
  // A sprint or library mutation can emit several signals in the same turn.
  // Start full reads immediately so a sync during startup still invalidates them.
  if (pending !== 'all') await Promise.resolve();
  try {
    while (pending) {
      activeScope = pending;
      pending = undefined;
      if (activeScope === 'all') subscriptionGap = false;
      const sources = activeScope === 'all' ? false : [...activeScope];
      try {
        const now = new Date();
        const midnight = new Date(now).setHours(24, 0, 0, 0);
        const next = await loadTodayLearning(now, snapshot, sources);
        // A read spanning midnight or a new subscription cannot seed the
        // next snapshot, even as a fallback if a source fails on retry.
        if (Date.now() >= midnight || (subscriptionGap && listeners.size > 0)) {
          pending = 'all';
          continue;
        }
        scheduleDueRefresh(midnight, next.planRefreshAt);
        if (
          next.cards === snapshot.cards && next.mistakes === snapshot.mistakes && next.notes === snapshot.notes
          && next.failed?.join() === snapshot.failed?.join()
          && (next.dueNotes === snapshot.dueNotes || (
            next.dueNotes.length === snapshot.dueNotes.length
            && next.dueNotes.every((note, index) => {
              const old = snapshot.dueNotes[index];
              return note.id === old.id && note.name === old.name && note.reviewDate === old.reviewDate;
            })
          ))
          && next.planRefreshAt === snapshot.planRefreshAt
          && next.notesTotal === snapshot.notesTotal
          && next.cardsTotal === snapshot.cardsTotal && next.plansTotal === snapshot.plansTotal
        ) continue;
        snapshot = next;
        for (const fn of Array.from(listeners)) fn();
      } catch {
        /* 保持上次快照 */
      }
    }
  } finally {
    activeScope = null;
    inflight = null;
  }
}

function start(): void {
  if (timer != null) return;
  const id = ++watcherId;
  timer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void refreshTodayLearning();
  }, POLL_INTERVAL_MS);
  disposeVisible = addTypedEventListener(
    'visibilitychange',
    () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refreshTodayLearning();
      }
    },
    undefined,
    'document',
  );
  const refreshCards = () => { void refreshTodayLearning(['cards']); };
  const refreshNotes = () => { void refreshTodayLearning(['notes']); };
  unsubDueRefresh = subscribeFlashcardsDueRefresh(refreshCards);
  disposeRefreshEvents = [
    ...CARD_REFRESH_EVENTS.map(eventName => addTypedEventListener(eventName, refreshCards)),
    watchNoteFolderChanges(refreshNotes),
    addTypedEventListener<{ sources?: LearningSource[] }>(TODAY_LEARNING_REFRESH_EVENT, detail => {
      void refreshTodayLearning(detail?.sources);
    }),
  ];
  unlistenTauriEvents = [];
  function subscribeHost<T>(
    register: (receive: EventCallback<T>) => Promise<UnlistenFn>,
    refresh: (payload: T) => void,
  ) {
    try {
      void register(event => {
        if (watcherId === id) refresh(event?.payload);
      })
        .then((unlisten) => {
          if (watcherId !== id) unlisten();
          else unlistenTauriEvents.push(unlisten);
        })
        .catch(() => { /* 非 Tauri / 测试环境无事件桥 */ });
    } catch {
      /* 非 Tauri / 测试环境 */
    }
  }
  subscribeHost(receive => listen('fsrs://changed', receive), refreshCards);
  subscribeHost(receive => listen('review://changed', receive), () => {
    void refreshTodayLearning(['mistakes']);
  });
  subscribeHost<DstuWatchEvent | null | undefined>(receive => listen('dstu:change', receive), change => {
    // Metadata changes arrive as updates. Deletions can omit the node.
    const type = change?.node?.type;
    if (!type || type === 'note' || type === 'folder') refreshNotes();
  });
  void ensureTodayLearning();
}

function stop(): void {
  watcherId++;
  clearTimeout(planTimer);
  if (timer != null) clearInterval(timer);
  timer = null;
  disposeVisible?.();
  disposeVisible = null;
  for (const dispose of disposeRefreshEvents) dispose();
  disposeRefreshEvents = [];
  unsubDueRefresh?.();
  unsubDueRefresh = null;
  for (const unlisten of unlistenTauriEvents) unlisten();
  unlistenTauriEvents = [];
}

export function subscribeTodayLearning(listener: () => void): () => void {
  // A read begun without watchers can miss changes up to this mount.
  if (listeners.size === 0) subscriptionGap = true;
  listeners.add(listener);
  start();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      subscriptionGap = true;
      stop();
    }
  };
}
