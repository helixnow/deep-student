import { create } from 'zustand';
import { nanoid } from 'nanoid';
import { createJSONStorage, persist } from 'zustand/middleware';
import { invoke } from '@tauri-apps/api/core';
import { dispatchTypedEvent } from '@/events';
import i18n from '@/i18n';
import type {
  PomodoroState,
  PomodoroMode,
  PomodoroSettings,
  PomodoroCompleteOptions,
} from '../types';
import { DEFAULT_POMODORO_SETTINGS } from '../types';
import { createPomodoroRecord } from '../api';
import type { CreatePomodoroInput } from '../api';
import { noiseEngine } from '../noiseEngine';
import { acknowledgeRecord, journalRecord, openRecordJournal } from './recordJournal';
import {
  formatLocalDateKey,
  normalizeLocalDateKey,
  shiftLocalDateKey,
} from '../utils/localDate';

/** 后端落库一条番茄记录后通知 UI 刷新今日统计（含跨午夜收尾的会话）。 */
export const POMODORO_RECORD_SAVED_EVENT = 'pomodoro:record-saved';
export const POMODORO_STORAGE_KEY = 'pomodoro-storage';

// 页面挂起时 storage 事件可能晚于第一次 tick 或用户操作。记住本窗口最后一次
// 读取/写回的原文，只有其他窗口实际写入时才重新解析，避免把已暂停的计时又写成运行中。
let lastSnapshot: string | null = null;
let unsavedSnapshot: string | null = null;
function saveTimerSnapshot(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
    lastSnapshot = value;
    unsavedSnapshot = null;
  } catch {
    if (!unsavedSnapshot) console.warn('[Pomodoro] Could not persist the timer locally');
    unsavedSnapshot = value;
  }
}

// 待写记录占满空间后，落库回执会释放容量。恢复时只补写最新状态，不覆盖别窗的新一轮。
function retryTimerSnapshot(): void {
  if (!unsavedSnapshot) return;
  try {
    if (window.localStorage.getItem(POMODORO_STORAGE_KEY) === lastSnapshot) {
      saveTimerSnapshot(POMODORO_STORAGE_KEY, unsavedSnapshot);
    } else {
      unsavedSnapshot = null;
    }
  } catch { /* 仍不可用时等待下一次 flush。 */ }
}

const timerStorage = createJSONStorage<Partial<PomodoroState>>(() => {
  const storage = window.localStorage;
  return {
    getItem(key) {
      lastSnapshot = storage.getItem(key);
      unsavedSnapshot = null;
      return lastSnapshot;
    },
    setItem: saveTimerSnapshot,
    removeItem(key) {
      storage.removeItem(key);
      lastSnapshot = null;
      unsavedSnapshot = null;
    },
  };
});

/** 返回 true 表示原操作针对的阶段已切换，应让用户先看到新状态。 */
export function syncSharedTimer(): boolean {
  if (!timerStorage) return false;
  try {
    const stored = window.localStorage.getItem(POMODORO_STORAGE_KEY);
    if (!stored || stored === lastSnapshot) return false;
  } catch {
    return false;
  }
  const before = usePomodoroStore.getState();
  // 此 store 固定使用同步 localStorage，rehydrate 不回写，不会在窗口间循环广播。
  void usePomodoroStore.persist.rehydrate();
  const after = usePomodoroStore.getState();
  if (settingsDiffer(before.settings, after.settings)) settingsRevision += 1;
  // 挂起期间另一窗口可在同一轮继续再暂停。不要把旧暂停点的恢复指令转给新暂停点。
  const pauseMoved = after.mode !== 'idle' && after.status === 'paused' &&
    (before.timeLeft !== after.timeLeft || before.pausedFractionMs !== after.pausedFractionMs);
  const changed = before.phaseId !== after.phaseId || before.mode !== after.mode ||
    before.status !== after.status || before.currentTaskId !== after.currentTaskId ||
    before.phaseEndsAt !== after.phaseEndsAt || before.phaseStartedAt !== after.phaseStartedAt || pauseMoved;
  if (changed && before.noiseEnabled && before.settings.noiseAutoWithFocus && after.mode !== 'work') {
    after.setNoiseEnabled(false);
  }
  return changed;
}

function emitPomodoroRecordSaved(todoItemId?: string | null): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(POMODORO_RECORD_SAVED_EVENT, { detail: { todoItemId } }));
  }
}

const STUDY_FOCUS_ACTIVE_EVENT = 'study-time:focus-active';
let lastSyncedStudyFocusActive = false;

function syncPomodoroStudyFocus(mode: PomodoroMode, status: PomodoroState['status']): void {
  const active = mode === 'work' && status === 'running';
  if (lastSyncedStudyFocusActive === active) return;
  lastSyncedStudyFocusActive = active;
  if (typeof globalThis !== 'undefined') {
    (globalThis as Record<string, unknown>).__dstuStudyFocusActive = active;
  }
  dispatchTypedEvent(STUDY_FOCUS_ACTIVE_EVENT, { active });
}

/** 番茄钟设置同步白名单键（见 host/plugins/sync/src/classification-data/settings.ts） */
export const POMODORO_SETTINGS_KEY = 'pomodoro.settings';

/** 规范化番茄钟设置（防呆与缺省字段回填，本地写入与后端拉取共用） */
export function sanitizePomodoroSettings(
  base: PomodoroSettings,
  patch: Partial<PomodoroSettings>,
): PomodoroSettings {
  const merged: PomodoroSettings = { ...base, ...patch };
  merged.workDuration = Math.max(60, Number.isFinite(merged.workDuration) ? merged.workDuration : DEFAULT_POMODORO_SETTINGS.workDuration);
  merged.shortBreak = Math.max(60, Number.isFinite(merged.shortBreak) ? merged.shortBreak : DEFAULT_POMODORO_SETTINGS.shortBreak);
  merged.longBreak = Math.max(60, Number.isFinite(merged.longBreak) ? merged.longBreak : DEFAULT_POMODORO_SETTINGS.longBreak);
  merged.longBreakInterval = Math.max(1, Math.round(Number.isFinite(merged.longBreakInterval) ? merged.longBreakInterval : DEFAULT_POMODORO_SETTINGS.longBreakInterval));
  merged.endReminderSeconds = Math.max(0, Math.round(Number.isFinite(merged.endReminderSeconds) ? merged.endReminderSeconds : DEFAULT_POMODORO_SETTINGS.endReminderSeconds));
  merged.noiseVolume = Math.max(0, Math.min(1, Number.isFinite(merged.noiseVolume) ? merged.noiseVolume : DEFAULT_POMODORO_SETTINGS.noiseVolume));
  merged.dailyGoal = Math.max(0, Math.min(99, Math.round(Number.isFinite(merged.dailyGoal) ? merged.dailyGoal : DEFAULT_POMODORO_SETTINGS.dailyGoal)));
  return merged;
}

// 恢复本地状态与挂载全局组件都会拉取设置。后发的拉取和本地修改均使旧响应失效。
let settingsRevision = 0;

function settingsDiffer(a: PomodoroSettings, b: PomodoroSettings): boolean {
  return JSON.stringify(a) !== JSON.stringify(b);
}

/** 异步镜像番茄钟设置到后端 settings 表（'pomodoro.settings' 同步白名单） */
async function mirrorPomodoroSettingsToBackend(settings: PomodoroSettings): Promise<void> {
  try {
    await invoke<void>('save_setting', {
      key: POMODORO_SETTINGS_KEY,
      value: JSON.stringify(settings),
    });
  } catch {
    // 非 Tauri 环境或测试环境无后端时静默降级，不影响本地 localStorage 持久化
  }
}

/**
 * 从后端 settings 表拉取 'pomodoro.settings' 并与本地镜像同步：
 * - 远端有值且本次拉取期间本地未发生新修改 → 应用远端设置（不回写）
 * - 远端为空且本地已自定义（不同于默认值） → 将本地设置镜像推送到后端
 */
export async function syncPomodoroSettingsFromBackend(): Promise<boolean> {
  const revisionAtStart = ++settingsRevision;
  let raw: string | null = null;
  try {
    raw = await invoke<string | null>('get_setting', { key: POMODORO_SETTINGS_KEY });
  } catch {
    return false;
  }

  if (settingsRevision !== revisionAtStart) {
    return false;
  }
  syncSharedTimer();
  if (settingsRevision !== revisionAtStart) return false;

  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as Partial<PomodoroSettings>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const state = usePomodoroStore.getState();
        const nextSettings = sanitizePomodoroSettings(DEFAULT_POMODORO_SETTINGS, parsed);
        const patch: Partial<PomodoroState> = { settings: nextSettings };
        if (state.mode === 'idle') {
          patch.timeLeft = nextSettings.countUp ? 0 : nextSettings.workDuration;
        }
        usePomodoroStore.setState(patch);
        if (state.noiseEnabled) {
          noiseEngine.setVolume(nextSettings.noiseVolume);
          noiseEngine.setType(nextSettings.noiseType);
        }
        return true;
      }
    } catch {
      return false;
    }
  } else {
    const currentSettings = usePomodoroStore.getState().settings;
    if (settingsDiffer(currentSettings, DEFAULT_POMODORO_SETTINGS)) {
      await mirrorPomodoroSettingsToBackend(currentSettings);
    }
  }

  return false;
}

// ★ I2 修复：阶段完成时发送系统通知（应用在后台时用户也能感知）
// ★ 8.1 统一通知策略：默认 background 档（前台时有声音+UI 反馈，无需系统通知）
// 通知失败静默吞掉：通知只是增强，绝不能让状态机流程抛未处理拒绝
const sendSystemNotification = async (
  title: string,
  body: string,
  options?: { pomodoroDeadline?: number; reminderDeadline?: number },
) => {
  try {
    const { sendSystemNotification: send } = await import('@/utils/systemNotification');
    const { pomodoroDeadline, reminderDeadline } = options ?? {};
    if (reminderDeadline != null && !isCurrentReminder(reminderDeadline)) return;
    await send(title, body, pomodoroDeadline ? { pomodoroDeadline } : undefined);
  } catch {
    /* ignore */
  }
};

function isCurrentReminder(deadline: number): boolean {
  const state = usePomodoroStore.getState();
  return state.status === 'running' && state.phaseEndsAt === deadline && Date.now() < deadline;
}

type ChimeKind = 'work-complete' | 'break-complete' | 'reminder';

/**
 * 提示音共享 AudioContext：懒创建、跨提示音复用。
 * 每次 new AudioContext 在部分平台（Safari/WebKit）有实例数上限，
 * 高频提示（结束前提醒 + 完成音）反复建销上下文既浪费也有失败风险。
 */
let chimeCtx: AudioContext | null = null;
const getChimeContext = (): AudioContext => {
  if (!chimeCtx || chimeCtx.state === 'closed') {
    chimeCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
  }
  return chimeCtx;
};

/**
 * 提示音（WebAudio 合成，无资源文件）：
 * - work-complete：三角波上行三连音（C5-E5-G5 大三和弦琶音），庆祝感
 * - break-complete：正弦波上行双音（D5-A5），轻快提醒回到专注
 * - reminder：单个短促柔和正弦音，结束前轻提示
 */
let chimeRevision = 0;
const playChime = async (kind: ChimeKind, volume = 1, reminderDeadline?: number) => {
  try {
    const revision = ++chimeRevision;
    const ctx = getChimeContext();
    if (ctx.state === 'suspended') {
      // 挂起的音频时钟不会前进。先等待恢复，过了下一次秒跳或被新音取代就不补播。
      const requestedAt = Date.now();
      await ctx.resume();
      if (revision !== chimeRevision || Math.abs(Date.now() - requestedAt) >= 1000) return;
      if (reminderDeadline != null && !isCurrentReminder(reminderDeadline)) return;
    }
    const spec: { type: OscillatorType; notes: Array<[number, number]>; decay: number } =
      kind === 'work-complete'
        ? { type: 'triangle', notes: [[523.25, 0], [659.25, 0.16], [783.99, 0.32]], decay: 0.9 }
        : kind === 'break-complete'
          ? { type: 'sine', notes: [[587.33, 0], [880, 0.18]], decay: 0.7 }
          : { type: 'sine', notes: [[660, 0]], decay: 0.45 };

    for (const [freq, at] of spec.notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = spec.type;
      osc.frequency.value = freq;
      osc.connect(gain);
      gain.connect(ctx.destination);
      const t0 = ctx.currentTime + at;
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(volume * 0.8, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + spec.decay);
      osc.start(t0);
      osc.stop(t0 + spec.decay + 0.05);
      // 播完自动断开，共享上下文常驻不积累节点
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
    }
  } catch (e) {
    console.error('Failed to play notification sound', e);
  }
};

/** 墙钟跳变超过该值视为「离开」（休眠/合盖）：完成阶段但温和提示、不自动连锁开下一阶段 */
const AWAY_JUMP_MS = 5 * 60 * 1000;

type RecordOutcome = { error?: unknown };
const pendingRecordRequests = new Set<Promise<RecordOutcome>>();
const pendingRecordRetries = new Set<Promise<unknown[]>>();

/**
 * N11（2026-09-07 审阅）：已失败、尚未重试成功的记录输入。
 * 此前失败 Promise 在 finally 中无条件移出 pending Set，之后的 flush 只看
 * 「当前在飞」，会把从未落库的记录漏掉——flush 成功返回但记录丢失。
 * flush 的契约应是「所有已接受记录均已提交」，而非「没有在飞请求」。
 * 失败输入在此登记，flush 边界重放；有上限防止持久故障下无界增长。
 */
const failedRecordInputs: CreatePomodoroInput[] = [];
const MAX_FAILED_RECORD_RETRIES_KEPT = 100;

/** Record a pomodoro session. UI calls remain fire-and-forget; ACR can flush the boundary. */
const recordSession = (
  todoItemId: string | null,
  startTime: string,
  duration: number,
  actualDuration: number,
  type: 'work' | 'short_break' | 'long_break',
  status: 'completed' | 'interrupted',
  endedAt = Date.now(),
) => {
  const endTime = new Date(endedAt).toISOString();
  const input: CreatePomodoroInput = {
    requestId: usePomodoroStore.getState().phaseId ?? nanoid(),
    todoItemId: todoItemId ?? undefined,
    startTime: Date.parse(startTime) > endedAt
      ? new Date(endedAt - actualDuration * 1000).toISOString() : startTime,
    endTime,
    duration,
    actualDuration: Math.max(0, actualDuration),
    type,
    status,
  };
  void openRecordJournal(failedRecordInputs);
  journalRecord(input);
  const request = createPomodoroRecord(input);
  const outcome = request
    .then(() => ({}) as RecordOutcome)
    .catch((error) => {
      console.error('[Pomodoro] Failed to record session:', error);
      // N11：失败不丢——登记到待重试集合，flush 时重放
      failedRecordInputs.push(input);
      if (failedRecordInputs.length > MAX_FAILED_RECORD_RETRIES_KEPT) {
        failedRecordInputs.splice(0, failedRecordInputs.length - MAX_FAILED_RECORD_RETRIES_KEPT);
        console.warn('[Pomodoro] Failed record retry backlog overflow; oldest entries dropped');
      }
      return { error };
    });
  pendingRecordRequests.add(outcome);
  void outcome.finally(() => pendingRecordRequests.delete(outcome));
  outcome.then((result) => {
    if (!('error' in result)) {
      acknowledgeRecord(input);
      retryTimerSnapshot();
      emitPomodoroRecordSaved(todoItemId);
      // 宿主事件或另一窗口可能已同步过同一条事实，不能再盲加一次。
      if (todoItemId && type === 'work' && status === 'completed') {
        void import('@/features/todo/stores/useTodoStore')
          .then(({ useTodoStore }) => useTodoStore.getState().reloadCurrentView({ background: true }))
          .catch(() => {});
      }
    }
  });
};

async function retryFailedRecords(retrying: CreatePomodoroInput[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  let retriedWorkCompleted = false;
  let retriedAny = false;
  for (const input of retrying) {
    try {
      // 首次写入时数据槽可能还不可用，重试前再登记一次。
      journalRecord(input);
      await createPomodoroRecord(input);
      acknowledgeRecord(input);
      retriedAny = true;
      if (input.todoItemId && input.type === 'work' && input.status === 'completed') {
        retriedWorkCompleted = true;
      }
    } catch (error) {
      console.error('[Pomodoro] Retry of failed session record failed:', error);
      failedRecordInputs.push(input);
      errors.push(error);
    }
  }
  if (retriedAny) emitPomodoroRecordSaved();
  if (retriedWorkCompleted) {
    void import('@/features/todo/stores/useTodoStore')
      .then(({ useTodoStore }) => useTodoStore.getState().reloadCurrentView({ background: true }))
      .catch(() => {});
  }
  return errors;
}

async function flushPendingRecords(): Promise<void> {
  // 失败输入一旦被其他 flush 取走，仍需等待该批重试并共享结果。
  const retries = new Set(pendingRecordRetries);
  const journal = openRecordJournal(failedRecordInputs);
  const outcomes = await Promise.all([...pendingRecordRequests]);
  if (journal) await journal;
  const errors: unknown[] = outcomes.flatMap((outcome) =>
    'error' in outcome ? [outcome.error] : [],
  );
  for (const pending of pendingRecordRetries) retries.add(pending);
  if (failedRecordInputs.length > 0) {
    const retry = retryFailedRecords(failedRecordInputs.splice(0));
    pendingRecordRetries.add(retry);
    retries.add(retry);
    void retry.finally(() => pendingRecordRetries.delete(retry));
  }
  for (const retry of retries) errors.push(...await retry);
  retryTimerSnapshot();

  if (errors.length > 0) {
    const first = errors[0];
    const detail = first instanceof Error ? first.message : String(first);
    throw new Error(
      errors.length > 1
        ? `${detail}${i18n.t('todo:pomodoro.errors.moreFailures', { count: errors.length - 1, defaultValue: '（另有 {{count}} 条失败）' })}`
        : detail,
    );
  }
}

const localToday = (now: Date = new Date()) => formatLocalDateKey(now);

const localYesterday = (now: Date = new Date()) => shiftLocalDateKey(formatLocalDateKey(now), -1);

/**
 * 本地日历日翻转补丁：
 * - `lastActiveDate` 非空且早于今天 → 今日完成计数归零、刷新为今天的 `YYYY-MM-DD`
 * - `lastGoalMetDate` 非空且既非今天也非昨天 → 连续达标已断档，`streakDays` 归零
 * - 旧版 `Date#toDateString()` 持久化日期自动归一化为 `YYYY-MM-DD`
 * 无变化时返回 null，避免无意义的 store 写入。
 */
function resolveCalendarDayRolloverPatch(
  state: Pick<PomodoroState, 'completedPomodorosToday' | 'lastActiveDate' | 'streakDays' | 'lastGoalMetDate'>,
  now: Date = new Date(),
): Partial<Pick<PomodoroState, 'completedPomodorosToday' | 'lastActiveDate' | 'streakDays' | 'lastGoalMetDate'>> | null {
  const today = localToday(now);
  const yesterday = shiftLocalDateKey(today, -1);
  const normalizedActive = normalizeLocalDateKey(state.lastActiveDate);
  const normalizedGoalMet = normalizeLocalDateKey(state.lastGoalMetDate);

  const patch: Partial<
    Pick<PomodoroState, 'completedPomodorosToday' | 'lastActiveDate' | 'streakDays' | 'lastGoalMetDate'>
  > = {};
  let changed = false;

  if (normalizedActive !== null) {
    if (normalizedActive !== today) {
      if (state.completedPomodorosToday !== 0) {
        patch.completedPomodorosToday = 0;
        changed = true;
      }
      if (state.lastActiveDate !== today) {
        patch.lastActiveDate = today;
        changed = true;
      }
    } else if (state.lastActiveDate !== today) {
      patch.lastActiveDate = today;
      changed = true;
    }
  }

  if (normalizedGoalMet !== null) {
    if (state.lastGoalMetDate !== normalizedGoalMet) {
      patch.lastGoalMetDate = normalizedGoalMet;
      changed = true;
    }
    if (normalizedGoalMet !== today && normalizedGoalMet !== yesterday && state.streakDays !== 0) {
      patch.streakDays = 0;
      changed = true;
    }
  }

  return changed ? patch : null;
}

/** 运行中阶段的真实剩余秒数（墙钟基准，不受定时器节流影响） */
const wallClockRemaining = (phaseEndsAt: number | null, fallback: number): number => {
  if (phaseEndsAt == null) return fallback;
  return Math.max(0, Math.ceil((phaseEndsAt - Date.now()) / 1000));
};

/** 唤醒后操作可能早于 tick。读正计时的所有入口均沿用离开前的秒数，不计休眠。 */
const countUpClock = (phaseStartedAt: number | null, fallback: number, now = Date.now()) => {
  const elapsedMs = phaseStartedAt == null ? fallback * 1000 : Math.max(0, now - phaseStartedAt);
  const seconds = Math.floor(elapsedMs / 1000);
  const away = (seconds - fallback) * 1000 > AWAY_JUMP_MS;
  return { seconds: away ? fallback : seconds, fractionMs: away ? 0 : elapsedMs % 1000, away };
};

/** 控制命令可能先于到点后的首次 tick。先结算旧阶段，避免误记中断或改动下一阶段。 */
function completeExpiredCountdown(state: PomodoroState, now = Date.now()): boolean {
  if (state.status !== 'running' || state.mode === 'idle' || state.phaseEndsAt == null) return false;
  const overdueMs = now - state.phaseEndsAt;
  if (overdueMs < 0) return false;
  state.completeCurrentSession(overdueMs > AWAY_JUMP_MS ? { awayMs: overdueMs } : undefined);
  return true;
}

/** 墙钟向后校准不能倒扣已看到的专注秒数。平移本轮基准，下一秒继续走；
 * 正常的前进、时区切换和休眠仍由原墙钟逻辑处理。 */
function prepareTimerAction(): boolean {
  const changed = syncSharedTimer();
  const state = usePomodoroStore.getState();
  if (state.mode === 'idle') return changed;
  const { phaseEndsAt, phaseStartedAt, timeLeft, sessionStartTime, endReminderFiredPhase } = state;
  const now = Date.now();
  if (state.status === 'paused') {
    // 暂停时没有运行基准。校时后起止区间至少应容得下已投入的时间，正常暂停不缩短。
    if (sessionStartTime) {
      const countUp = state.mode === 'work' && (state.sessionCountUp ?? state.settings.countUp);
      const elapsed = countUp ? timeLeft : Math.max(0, (state.sessionDuration ?? 0) + state.phaseExtraSeconds - timeLeft);
      const latestStart = now - elapsed * 1000 - (state.pausedFractionMs ?? 0);
      if (Date.parse(sessionStartTime) > latestStart) {
        usePomodoroStore.setState({ sessionStartTime: new Date(latestStart).toISOString() });
      }
    }
    return changed;
  }
  const rollback = phaseStartedAt != null
    ? phaseStartedAt + timeLeft * 1000 - now
    : phaseEndsAt != null ? phaseEndsAt - timeLeft * 1000 - now : 0;
  if (rollback > 0) {
    const started = sessionStartTime ? Date.parse(sessionStartTime) : NaN;
    usePomodoroStore.setState({
      phaseStartedAt: phaseStartedAt == null ? null : phaseStartedAt - rollback,
      phaseEndsAt: phaseEndsAt == null ? null : phaseEndsAt - rollback,
      sessionStartTime: Number.isFinite(started) ? new Date(started - rollback).toISOString() : sessionStartTime,
      endReminderFiredPhase: endReminderFiredPhase == null ? null : endReminderFiredPhase - rollback,
    });
  }
  return changed;
}

/** 停止、换任务或跳到休息都保留本轮实际投入时间，不计为已完成的番茄。 */
function recordInterruptedWork(state: PomodoroState): void {
  const {
    mode, status, currentTaskId, sessionStartTime, sessionCountUp, sessionDuration,
    settings, phaseStartedAt, phaseEndsAt, phaseExtraSeconds, timeLeft,
  } = state;
  if (mode !== 'work' || !sessionStartTime) return;

  // 优先用本轮锁定的模式与时长；旧持久化会话缺少锁定字段时再按运行状态推断。
  const countUp = sessionCountUp ??
    (phaseStartedAt != null || (status === 'paused' && phaseEndsAt == null && settings.countUp));
  const planned = (sessionDuration ?? settings.workDuration) + phaseExtraSeconds;
  const elapsed = countUp
    ? (status === 'running' ? countUpClock(phaseStartedAt, timeLeft).seconds : timeLeft)
    : planned - (status === 'running' ? wallClockRemaining(phaseEndsAt, timeLeft) : timeLeft);
  if (elapsed > 0) {
    recordSession(currentTaskId, sessionStartTime, countUp ? elapsed : planned, elapsed, 'work', 'interrupted');
  }
}

export const usePomodoroStore = create<PomodoroState>()(
  persist(
    (set, get) => ({
      mode: 'idle',
      status: 'paused',
      timeLeft: DEFAULT_POMODORO_SETTINGS.workDuration,
      phaseEndsAt: null,
      phaseStartedAt: null,
      pausedFractionMs: 0,
      currentTaskId: null,
      currentTaskTitle: null,
      sessionStartTime: null,
      phaseId: null,
      sessionCountUp: null,
      sessionDuration: null,
      phaseExtraSeconds: 0,
      settings: DEFAULT_POMODORO_SETTINGS,
      completedPomodorosToday: 0,
      lastActiveDate: null,
      isImmersive: false,
      noiseEnabled: false,
      streakDays: 0,
      lastGoalMetDate: null,
      endReminderFiredPhase: null,

      start: (taskId?: string, taskTitle?: string) => {
        if (prepareTimerAction()) return;
        void flushPendingRecords().catch(error => console.warn('[Pomodoro] Record retry failed:', error));
        if (completeExpiredCountdown(get()) && !taskId) return;
        const {
          mode,
          settings,
          currentTaskId,
          currentTaskTitle,
          lastActiveDate,
          completedPomodorosToday,
        } = get();

        const today = localToday();
        const normalizedActive = normalizeLocalDateKey(lastActiveDate);
        const shouldReset = normalizedActive !== today;
        const baseCount = shouldReset ? 0 : completedPomodorosToday;
        const rolloverPatch = resolveCalendarDayRolloverPatch(get());

        const beginWork = () => {
          // 会话开始时锁定计时模式与基础时长：中途改设置只影响下一个会话；
          // 无参 start() 保留已绑定的 currentTaskId / currentTaskTitle
          const isCountUp = settings.countUp;
          const preserveBoundTask = taskId === undefined && taskTitle === undefined;
          const nextTaskId = preserveBoundTask ? currentTaskId : taskId || null;
          const nextTaskTitle = preserveBoundTask ? currentTaskTitle : taskTitle || null;
          set({
            ...(rolloverPatch ?? {}),
            mode: 'work',
            status: 'running',
            timeLeft: isCountUp ? 0 : settings.workDuration,
            phaseEndsAt: isCountUp ? null : Date.now() + settings.workDuration * 1000,
            phaseStartedAt: isCountUp ? Date.now() : null,
            currentTaskId: nextTaskId,
            currentTaskTitle: nextTaskTitle,
            sessionStartTime: new Date().toISOString(),
            phaseId: nanoid(),
            sessionCountUp: isCountUp,
            sessionDuration: isCountUp ? null : settings.workDuration,
            phaseExtraSeconds: 0,
            pausedFractionMs: 0,
            completedPomodorosToday: baseCount,
            lastActiveDate: today,
            endReminderFiredPhase: null,
          });
          // 环境音跟随专注：专注开始自动播放
          if (settings.noiseAutoWithFocus) {
            get().setNoiseEnabled(true);
          }
        };

        if (mode === 'idle') {
          beginWork();
          return;
        }

        // 休息阶段带任务点「开始」：用户意图显然是「开始专注」而非恢复休息——
        // 直接跳过剩余休息开新番茄（跳过休息不是中断，不写记录）
        if ((mode === 'short_break' || mode === 'long_break') && taskId) {
          beginWork();
          return;
        }

        // 选择了另一个任务：结束当前工作（记录已专注的部分为 interrupted），
        // 立即为新任务开启新番茄——而不是静默忽略新任务
        const isSwitchingTask = !!taskId && taskId !== currentTaskId;
        if (isSwitchingTask) {
          recordInterruptedWork(get());
          beginWork();
          return;
        }

        // 同任务/无任务：恢复当前阶段
        get().resume();
      },

      bindTask: (taskId, taskTitle) => {
        if (prepareTimerAction()) return;
        completeExpiredCountdown(get());
        set({
          currentTaskId: taskId || null,
          currentTaskTitle: taskTitle || null,
        });
      },

      pause: () => {
        if (prepareTimerAction()) return;
        const now = Date.now();
        if (completeExpiredCountdown(get(), now)) return;
        const { status, mode, phaseEndsAt, phaseStartedAt, timeLeft, settings } = get();
        if (status !== 'running') return;
        // 严格模式：专注阶段不可暂停。
        if (settings.strictMode && mode === 'work') return;
        // 环境音在暂停时保持播放（短暂中断维持氛围，见 noiseAutoWithFocus 语义注释）
        if (phaseStartedAt != null) {
          // 正计时：冻结已专注秒数
          const clock = countUpClock(phaseStartedAt, timeLeft, now);
          set({
            status: 'paused',
            timeLeft: clock.seconds,
            pausedFractionMs: clock.fractionMs,
            phaseStartedAt: null,
          });
          return;
        }
        const remainingMs = phaseEndsAt == null ? timeLeft * 1000 : phaseEndsAt - now;
        const remaining = Math.ceil(remainingMs / 1000);
        set({
          status: 'paused',
          timeLeft: remaining,
          pausedFractionMs: remaining * 1000 - remainingMs,
          phaseEndsAt: null,
        });
      },

      resume: () => {
        if (prepareTimerAction()) return;
        const {
          sessionStartTime,
          pausedFractionMs = 0,
          endReminderFiredPhase,
          timeLeft,
          status,
          mode,
          settings,
          sessionCountUp,
          lastActiveDate,
          completedPomodorosToday,
        } = get();
        if (status === 'running') return;
        // 空闲态没有可恢复的阶段：直接 resume 会造出 mode='idle' 的幽灵计时，
        // tick 超时后还会走「休息完成」分支——入口一律 start()
        if (mode === 'idle') return;
        // 正计时工作阶段：以「已专注秒数」反推起算时刻。
        // 判断依据是会话锁定的 sessionCountUp（而非实时 settings.countUp），
        // 修复「暂停后切换 countUp 设置再恢复，把剩余秒当已专注秒」的错乱
        const isCountUpWork = mode === 'work' && (sessionCountUp ?? settings.countUp);
        // 跨午夜暂停后恢复：与 start() 的日期翻转一致，先按新的一天把今日计数归零，
        // 否则这里刷新 lastActiveDate 后 completeCurrentSession 会把昨天的计数当今天的底数
        const today = localToday();
        const rolloverPatch = resolveCalendarDayRolloverPatch(get());
        const now = Date.now();
        const phaseEndsAt = isCountUpWork ? null : now + Math.max(0, timeLeft * 1000 - pausedFractionMs);
        set({
          ...(rolloverPatch ?? {}),
          status: 'running',
          phaseEndsAt,
          phaseStartedAt: isCountUpWork ? now - Math.max(0, timeLeft * 1000 + pausedFractionMs) : null,
          pausedFractionMs: 0,
          endReminderFiredPhase: endReminderFiredPhase == null ? null : phaseEndsAt,
          sessionStartTime: sessionStartTime || new Date().toISOString(),
          completedPomodorosToday:
            normalizeLocalDateKey(lastActiveDate) === today ? completedPomodorosToday : 0,
          lastActiveDate: today,
        });
      },

      stop: (interrupted = true) => {
        if (prepareTimerAction()) return;
        const { settings } = get();
        if (interrupted && !completeExpiredCountdown(get())) recordInterruptedWork(get());

        const rolloverPatch = resolveCalendarDayRolloverPatch(get());
        set({
          ...(rolloverPatch ?? {}),
          mode: 'idle',
          status: 'paused',
          timeLeft: settings.countUp ? 0 : settings.workDuration,
          phaseEndsAt: null,
          phaseStartedAt: null,
          currentTaskId: null,
          currentTaskTitle: null,
          sessionStartTime: null,
          phaseId: null,
          sessionCountUp: null,
          sessionDuration: null,
          phaseExtraSeconds: 0,
          pausedFractionMs: 0,
          endReminderFiredPhase: null,
        });
        // 环境音跟随专注：停止（含 ACR undo 的 stop(false)）自动停播；手动模式不干预
        if (settings.noiseAutoWithFocus && get().noiseEnabled) {
          get().setNoiseEnabled(false);
        }
      },

      skipBreak: () => {
        if (prepareTimerAction()) return;
        const { mode, settings, lastActiveDate, completedPomodorosToday } = get();
        if (mode !== 'short_break' && mode !== 'long_break') return;
        if (completeExpiredCountdown(get())) return;
        const rolloverPatch = resolveCalendarDayRolloverPatch(get());
        // 跳过休息既不是「完成」也不是「中断」，不写任何记录
        if (settings.autoStartWork) {
          // 直接开始下一个番茄（沿用当前任务，与休息自然结束的 autoStartWork 路径一致）
          const isCountUp = settings.countUp;
          // 休息跨午夜后被跳过：与 start()/resume() 的日期翻转一致，先重置今日计数
          const today = localToday();
          set({
            ...(rolloverPatch ?? {}),
            mode: 'work',
            status: 'running',
            timeLeft: isCountUp ? 0 : settings.workDuration,
            phaseEndsAt: isCountUp ? null : Date.now() + settings.workDuration * 1000,
            phaseStartedAt: isCountUp ? Date.now() : null,
            sessionStartTime: new Date().toISOString(),
            phaseId: nanoid(),
            sessionCountUp: isCountUp,
            sessionDuration: isCountUp ? null : settings.workDuration,
            phaseExtraSeconds: 0,
            pausedFractionMs: 0,
            completedPomodorosToday:
              normalizeLocalDateKey(lastActiveDate) === today ? completedPomodorosToday : 0,
            lastActiveDate: today,
            endReminderFiredPhase: null,
          });
          if (settings.noiseAutoWithFocus) {
            get().setNoiseEnabled(true);
          }
        } else {
          set({
            ...(rolloverPatch ?? {}),
            mode: 'idle',
            status: 'paused',
            timeLeft: settings.countUp ? 0 : settings.workDuration,
            phaseEndsAt: null,
            phaseStartedAt: null,
            sessionStartTime: null,
            phaseId: null,
            sessionCountUp: null,
            sessionDuration: null,
            phaseExtraSeconds: 0,
            pausedFractionMs: 0,
            endReminderFiredPhase: null,
          });
          if (settings.noiseAutoWithFocus && get().noiseEnabled) {
            get().setNoiseEnabled(false);
          }
        }
      },

      skipPhase: () => {
        if (prepareTimerAction()) return;
        const { mode, settings } = get();
        if (mode === 'idle') return;
        if (mode === 'short_break' || mode === 'long_break') {
          get().skipBreak();
          return;
        }
        if (completeExpiredCountdown(get())) return;
        recordInterruptedWork(get());
        const autoStart = settings.autoStartBreaks;
        const rolloverPatch = resolveCalendarDayRolloverPatch(get());
        set({
          ...(rolloverPatch ?? {}),
          mode: 'short_break',
          status: autoStart ? 'running' : 'paused',
          timeLeft: settings.shortBreak,
          phaseEndsAt: autoStart ? Date.now() + settings.shortBreak * 1000 : null,
          phaseStartedAt: null,
          sessionStartTime: autoStart ? new Date().toISOString() : null,
          phaseId: nanoid(),
          sessionCountUp: null,
          sessionDuration: settings.shortBreak,
          phaseExtraSeconds: 0,
          pausedFractionMs: 0,
          endReminderFiredPhase: null,
        });
        if (settings.noiseAutoWithFocus && get().noiseEnabled) {
          get().setNoiseEnabled(false);
        }
      },

      finishWorkEarly: () => {
        if (prepareTimerAction()) return;
        const {
          mode,
          status,
          settings,
          completedPomodorosToday,
          lastActiveDate,
          currentTaskId,
          sessionStartTime,
          phaseEndsAt,
          phaseStartedAt,
          timeLeft,
          sessionCountUp,
          sessionDuration,
          phaseExtraSeconds,
          streakDays,
          lastGoalMetDate,
        } = get();
        if (mode !== 'work') return;
        if (completeExpiredCountdown(get())) return;
        const isCountUpPhase =
          sessionCountUp ??
          (phaseStartedAt != null || (settings.countUp && phaseEndsAt == null));
        const planned = isCountUpPhase
          ? 0
          : (sessionDuration ?? settings.workDuration) + phaseExtraSeconds;
        const elapsed = isCountUpPhase
          ? (status === 'running' ? countUpClock(phaseStartedAt, timeLeft).seconds : timeLeft)
          : Math.max(1, planned - (status === 'running' ? wallClockRemaining(phaseEndsAt, timeLeft) : timeLeft));
        const recordDuration = isCountUpPhase ? Math.max(1, elapsed) : planned;
        const today = localToday();
        const yesterday = localYesterday();
        const normalizedActive = normalizeLocalDateKey(lastActiveDate);
        const normalizedGoalMet = normalizeLocalDateKey(lastGoalMetDate);
        const base = normalizedActive === today ? completedPomodorosToday : 0;
        const newCompletedCount = base + 1;
        const isLongBreak =
          newCompletedCount > 0 && newCompletedCount % settings.longBreakInterval === 0;
        const nextMode: PomodoroMode = isLongBreak ? 'long_break' : 'short_break';
        const nextTimeLeft = isLongBreak ? settings.longBreak : settings.shortBreak;

        recordSession(
          currentTaskId,
          sessionStartTime || new Date(Date.now() - elapsed * 1000).toISOString(),
          recordDuration,
          Math.max(1, elapsed),
          'work',
          'completed',
        );

        const reachedDailyGoal =
          settings.dailyGoal > 0 && base < settings.dailyGoal && newCompletedCount >= settings.dailyGoal;
        let nextStreakDays =
          normalizedGoalMet !== null && normalizedGoalMet !== today && normalizedGoalMet !== yesterday
            ? 0
            : streakDays;
        let nextGoalMetDate = normalizedGoalMet;
        if (reachedDailyGoal && normalizedGoalMet !== today) {
          nextStreakDays = normalizedGoalMet === yesterday ? streakDays + 1 : 1;
          nextGoalMetDate = today;
        }
        void playChime('work-complete');
        const autoStart = settings.autoStartBreaks;
        set({
          completedPomodorosToday: newCompletedCount,
          lastActiveDate: today,
          mode: nextMode,
          status: autoStart ? 'running' : 'paused',
          timeLeft: nextTimeLeft,
          phaseEndsAt: autoStart ? Date.now() + nextTimeLeft * 1000 : null,
          phaseStartedAt: null,
          sessionStartTime: autoStart ? new Date().toISOString() : null,
          phaseId: nanoid(),
          sessionCountUp: null,
          sessionDuration: nextTimeLeft,
          phaseExtraSeconds: 0,
          pausedFractionMs: 0,
          endReminderFiredPhase: null,
          streakDays: nextStreakDays,
          lastGoalMetDate: nextGoalMetDate,
        });
        if (settings.noiseAutoWithFocus && get().noiseEnabled) {
          get().setNoiseEnabled(false);
        }
      },

      extendPhase: (seconds: number) => {
        if (prepareTimerAction()) return;
        if (completeExpiredCountdown(get())) return;
        const {
          mode,
          status,
          phaseEndsAt,
          phaseStartedAt,
          timeLeft,
          phaseExtraSeconds,
          sessionCountUp,
          settings,
        } = get();
        if (mode === 'idle') return;
        // 正计时工作阶段无目标时长，加时没有意义。
        // 运行中以 phaseStartedAt 识别；暂停中 phaseStartedAt 已被冻结置空，
        // 必须再查会话锁定的 sessionCountUp（旧持久化会话回退运行时特征推断）——
        // 否则会把加时秒数误加进 timeLeft（正计时语义下是「已专注秒数」）
        const isCountUpWork =
          mode === 'work' &&
          (sessionCountUp ??
            (phaseStartedAt != null ||
              (phaseEndsAt == null && status === 'paused' && settings.countUp)));
        if (isCountUpWork || phaseStartedAt != null) return;
        const extra = Math.max(0, Math.round(seconds));
        if (!Number.isFinite(extra) || extra <= 0) return;
        if (status === 'running' && phaseEndsAt != null) {
          set({
            phaseEndsAt: phaseEndsAt + extra * 1000,
            timeLeft: wallClockRemaining(phaseEndsAt + extra * 1000, timeLeft + extra),
            phaseExtraSeconds: phaseExtraSeconds + extra,
            // 结束时刻变化，本阶段的结束前提醒允许重新触发
            endReminderFiredPhase: null,
          });
        } else {
          set({
            timeLeft: timeLeft + extra,
            phaseExtraSeconds: phaseExtraSeconds + extra,
            endReminderFiredPhase: null,
          });
        }
      },

      flushPendingRecords,

      tick: () => {
        prepareTimerAction();
        const rolloverPatch = resolveCalendarDayRolloverPatch(get());
        if (rolloverPatch) {
          set(rolloverPatch);
        }
        const { status, phaseEndsAt, phaseStartedAt, timeLeft, settings, mode, endReminderFiredPhase } = get();
        if (status !== 'running') return;

        // 正计时：向上累加，无自动完成
        if (phaseStartedAt != null) {
          const { seconds: elapsed, away } = countUpClock(phaseStartedAt, timeLeft);
          if (away) {
            get().syncWallClock();
            return;
          }
          if (elapsed !== timeLeft) {
            set({ timeLeft: elapsed });
          }
          return;
        }

        const remaining = wallClockRemaining(phaseEndsAt, timeLeft);

        // 结束前提醒：剩余进入阈值窗口时轻提示一次（每阶段一次，以 phaseEndsAt 标识阶段）
        if (
          settings.endReminderSeconds > 0 &&
          phaseEndsAt != null &&
          remaining > 0 &&
          remaining <= settings.endReminderSeconds &&
          endReminderFiredPhase !== phaseEndsAt
        ) {
          set({ endReminderFiredPhase: phaseEndsAt });
          void playChime('reminder', 0.35, phaseEndsAt);
          // 精度修正：≥60s 用四舍五入的分钟数；<60s 改用秒数文案（不再把 30 秒说成 1 分钟）
          const body =
            remaining >= 60
              ? i18n.t(
                  mode === 'work'
                    ? 'todo:pomodoro.notifications.endReminderBodyWork'
                    : 'todo:pomodoro.notifications.endReminderBodyBreak',
                  { minutes: Math.max(1, Math.round(remaining / 60)) },
                )
              : i18n.t(
                  mode === 'work'
                    ? 'todo:pomodoro.notifications.endReminderBodyWorkSeconds'
                    : 'todo:pomodoro.notifications.endReminderBodyBreakSeconds',
                  {
                    seconds: remaining,
                    defaultValue:
                      mode === 'work'
                        ? '专注还剩约 {{seconds}} 秒，准备收尾'
                        : '休息还剩约 {{seconds}} 秒',
                  },
                );
          void sendSystemNotification(
            i18n.t('todo:pomodoro.notifications.endReminderTitle'),
            body,
            { reminderDeadline: phaseEndsAt },
          );
        }

        if (remaining <= 0) {
          if (phaseEndsAt == null) get().completeCurrentSession();
          else completeExpiredCountdown(get());
        } else if (remaining !== timeLeft) {
          set({ timeLeft: remaining });
        }
      },

      syncCalendarDay: (now: Date = new Date()) => {
        prepareTimerAction();
        const patch = resolveCalendarDayRolloverPatch(get(), now);
        if (patch) set(patch);
      },

      // 墙钟矫正：应用重启 rehydrate、窗口重新可见、系统休眠唤醒后调用。
      // 运行中已超时 → 按完成处理；超时幅度大（> AWAY_JUMP_MS，典型是长时间休眠）
      // 则走「离开期间完成」温和路径：静音、换文案、不自动连锁开下一阶段
      syncWallClock: () => {
        void flushPendingRecords().catch(error => console.warn('[Pomodoro] Record retry failed:', error));
        get().syncCalendarDay();
        const { status, phaseEndsAt, phaseStartedAt, timeLeft, mode } = get();
        if (status !== 'running' || mode === 'idle') return;

        if (phaseStartedAt != null) {
          const { seconds: elapsed, away } = countUpClock(phaseStartedAt, timeLeft);
          // 正计时 + 大幅跳变：休眠时间不该算进专注时长，自动暂停并冻结在离开前的秒数
          if (away) {
            set({ status: 'paused', phaseStartedAt: null, pausedFractionMs: 0 });
            void sendSystemNotification(
              i18n.t('todo:pomodoro.notifications.awayPausedTitle', {
                defaultValue: '专注已自动暂停',
              }),
              i18n.t('todo:pomodoro.notifications.awayPausedBody', {
                defaultValue: '检测到你离开了一段时间，正计时已在离开时暂停，回来后手动继续即可',
              }),
            );
            return;
          }
          if (elapsed !== timeLeft) {
            set({ timeLeft: elapsed });
          }
          return;
        }

        if (phaseEndsAt == null) return;
        const remaining = wallClockRemaining(phaseEndsAt, timeLeft);
        if (remaining <= 0) {
          completeExpiredCountdown(get());
        } else if (remaining !== timeLeft) {
          set({ timeLeft: remaining });
        }
      },

      completeCurrentSession: (options?: PomodoroCompleteOptions) => {
        if (prepareTimerAction()) return;
        const {
          mode,
          status,
          settings,
          completedPomodorosToday,
          lastActiveDate,
          currentTaskId,
          sessionStartTime,
          phaseEndsAt,
          phaseStartedAt,
          timeLeft,
          sessionCountUp,
          sessionDuration,
          phaseExtraSeconds,
          streakDays,
          lastGoalMetDate,
        } = get();

        // 空闲态无可完成的阶段（防御外部直调：小窗命令 / agent 控制）
        if (mode === 'idle') return;
        const now = Date.now();
        // 休息只能到点完成。重复的正计时完成命令不能替用户跳过或记满下一轮休息。
        if (mode !== 'work' && (status !== 'running' || wallClockRemaining(phaseEndsAt, timeLeft) > 0)) return;
        const notificationDeadline = settings.androidBackgroundCompletion ? phaseEndsAt ?? undefined : undefined;
        const endedAt = Math.min(phaseEndsAt ?? now, now);

        // 离开期间完成（休眠唤醒后补记）：不放提示音，避免唤醒瞬间惊吓
        const away = (options?.awayMs ?? 0) > 0;
        if (!away) {
          void playChime(mode === 'work' ? 'work-complete' : 'break-complete');
        }

        if (mode === 'work') {
          // 正计时手动完成：实际时长 = 已专注秒数；倒计时 = 会话锁定工作时长 + 加时
          // 以会话锁定的计时模式为准，旧持久化状态回退运行时特征推断
          const isCountUpPhase =
            sessionCountUp ??
            (phaseStartedAt != null || (settings.countUp && get().phaseEndsAt == null));
          const workSeconds = isCountUpPhase
            ? (status === 'running' ? countUpClock(phaseStartedAt, timeLeft).seconds : timeLeft)
            : (sessionDuration ?? settings.workDuration) + phaseExtraSeconds;

          // 跨午夜完成：当天计数从 1 重新开始。正计时不足 1 分钟不计数（防误触）
          const today = localToday();
          const yesterday = localYesterday();
          const normalizedActive = normalizeLocalDateKey(lastActiveDate);
          const normalizedGoalMet = normalizeLocalDateKey(lastGoalMetDate);
          const countsAsPomodoro = !isCountUpPhase || workSeconds >= 60;
          const base = normalizedActive === today ? completedPomodorosToday : 0;
          const newCompletedCount = countsAsPomodoro ? base + 1 : base;

          const isLongBreak =
            newCompletedCount > 0 && newCompletedCount % settings.longBreakInterval === 0;
          const nextMode: PomodoroMode = isLongBreak ? 'long_break' : 'short_break';
          const nextTimeLeft = isLongBreak ? settings.longBreak : settings.shortBreak;

          // 统计口径一致：不计番茄的（正计时 <60s）也不算 completed，记为 interrupted，
          // 与「今日番茄数」及后端 completed_pomodoros 递增口径对齐
          if (sessionStartTime && workSeconds > 0) {
            recordSession(
              currentTaskId,
              sessionStartTime,
              workSeconds,
              workSeconds,
              'work',
              countsAsPomodoro ? 'completed' : 'interrupted',
              endedAt,
            );
          }

          // ★ I2 修复：系统通知（达成每日目标时换庆祝文案）。
          // 用"跨越阈值"判断而非严格相等：目标在当日中途被调高/调低后，
          // 计数可能跳过 === 的精确命中点；base < goal <= new 保证当日只庆祝一次
          const reachedDailyGoal =
            settings.dailyGoal > 0 &&
            countsAsPomodoro &&
            base < settings.dailyGoal &&
            newCompletedCount >= settings.dailyGoal;

          // streak：达成每日目标时更新连续天数（昨天也达成 → +1，否则重置为 1）
          let nextStreakDays =
            normalizedGoalMet !== null && normalizedGoalMet !== today && normalizedGoalMet !== yesterday
              ? 0
              : streakDays;
          let nextGoalMetDate = normalizedGoalMet;
          if (reachedDailyGoal && normalizedGoalMet !== today) {
            nextStreakDays = normalizedGoalMet === yesterday ? streakDays + 1 : 1;
            nextGoalMetDate = today;
          }

          void sendSystemNotification(
            away
              ? i18n.t('todo:pomodoro.notifications.awayWorkCompleteTitle', {
                  defaultValue: '番茄已完成',
                })
              : i18n.t(
                  reachedDailyGoal
                    ? 'todo:pomodoro.notifications.dailyGoalTitle'
                    : 'todo:pomodoro.notifications.workCompleteTitle',
                ),
            away
              ? i18n.t('todo:pomodoro.notifications.awayWorkCompleteBody', {
                  value: newCompletedCount,
                  defaultValue:
                    '这个番茄在你离开期间完成了（今日 {{value}} 个）。休息计时未自动开始',
                })
              : i18n.t(
                  reachedDailyGoal
                    ? 'todo:pomodoro.notifications.dailyGoalBody'
                    : 'todo:pomodoro.notifications.workCompleteBody',
                  { value: newCompletedCount },
                ),
            { pomodoroDeadline: notificationDeadline },
          );

          // 离开期间完成：不自动开始休息，避免唤醒后发现休息也早已「跑完」的连锁错乱
          const autoStart = !away && settings.autoStartBreaks;
          set({
            completedPomodorosToday: newCompletedCount,
            lastActiveDate: today,
            mode: nextMode,
            status: autoStart ? 'running' : 'paused',
            timeLeft: nextTimeLeft,
            phaseEndsAt: autoStart ? Date.now() + nextTimeLeft * 1000 : null,
            phaseStartedAt: null,
            sessionStartTime: autoStart ? new Date().toISOString() : null,
            phaseId: nanoid(),
            sessionCountUp: null,
            sessionDuration: nextTimeLeft,
            phaseExtraSeconds: 0,
            pausedFractionMs: 0,
            endReminderFiredPhase: null,
            streakDays: nextStreakDays,
            lastGoalMetDate: nextGoalMetDate,
          });
          // 环境音跟随专注：进入休息自动停播
          if (settings.noiseAutoWithFocus && get().noiseEnabled) {
            get().setNoiseEnabled(false);
          }
        } else {
          // Break completed — record it too
          const breakType: 'short_break' | 'long_break' =
            mode === 'long_break' ? 'long_break' : 'short_break';
          const breakDuration =
            (sessionDuration ??
              (mode === 'long_break' ? settings.longBreak : settings.shortBreak)) +
            phaseExtraSeconds;
          if (sessionStartTime) {
            recordSession(null, sessionStartTime, breakDuration, breakDuration, breakType, 'completed', endedAt);
          }

          void sendSystemNotification(
            away
              ? i18n.t('todo:pomodoro.notifications.awayBreakCompleteTitle', {
                  defaultValue: '休息已结束',
                })
              : i18n.t('todo:pomodoro.notifications.breakCompleteTitle'),
            away
              ? i18n.t('todo:pomodoro.notifications.awayBreakCompleteBody', {
                  defaultValue: '休息在你离开期间结束了，准备好后手动开始下一个番茄',
                })
              : i18n.t('todo:pomodoro.notifications.breakCompleteBody'),
            { pomodoroDeadline: notificationDeadline },
          );

          const breakRolloverPatch = resolveCalendarDayRolloverPatch(get());
          // 离开期间结束：不自动开始下一个番茄（否则唤醒瞬间「已专注」一大段幽灵时间）
          if (!away && settings.autoStartWork) {
            // 自动开始下一个番茄（沿用当前任务）
            const isCountUp = settings.countUp;
            // 休息阶段跨午夜自然结束：与 start()/resume() 的日期翻转一致，先重置今日计数
            const nextToday = localToday();
            const { lastActiveDate: lad, completedPomodorosToday: cpt } = get();
            set({
              ...(breakRolloverPatch ?? {}),
              mode: 'work',
              status: 'running',
              timeLeft: isCountUp ? 0 : settings.workDuration,
              phaseEndsAt: isCountUp ? null : Date.now() + settings.workDuration * 1000,
              phaseStartedAt: isCountUp ? Date.now() : null,
              sessionStartTime: new Date().toISOString(),
              phaseId: nanoid(),
              sessionCountUp: isCountUp,
              sessionDuration: isCountUp ? null : settings.workDuration,
              phaseExtraSeconds: 0,
              pausedFractionMs: 0,
              completedPomodorosToday: normalizeLocalDateKey(lad) === nextToday ? cpt : 0,
              lastActiveDate: nextToday,
              endReminderFiredPhase: null,
            });
            if (settings.noiseAutoWithFocus) {
              get().setNoiseEnabled(true);
            }
          } else {
            set({
              ...(breakRolloverPatch ?? {}),
              mode: 'idle',
              status: 'paused',
              timeLeft: settings.countUp ? 0 : settings.workDuration,
              phaseEndsAt: null,
              phaseStartedAt: null,
              sessionStartTime: null,
              phaseId: null,
              sessionCountUp: null,
              sessionDuration: null,
              phaseExtraSeconds: 0,
              pausedFractionMs: 0,
              endReminderFiredPhase: null,
            });
          }
        }
      },

      updateSettings: (newSettings) => {
        syncSharedTimer();
        const state = get();
        settingsRevision += 1;
        const merged = sanitizePomodoroSettings(state.settings, newSettings);

        const next: Partial<PomodoroState> = { settings: merged };
        if (state.mode === 'idle') {
          // 空闲态同步显示新的工作时长（正计时模式空闲显示 0）；
          // 进行中的会话已锁定 sessionDuration，时长修改留待下一轮生效，不中途裁切。
          next.timeLeft = merged.countUp ? 0 : merged.workDuration;
        }
        set(next as PomodoroState);

        // 环境音播放中：音色/音量设置改动即时同步到引擎
        if (get().noiseEnabled) {
          noiseEngine.setVolume(merged.noiseVolume);
          noiseEngine.setType(merged.noiseType);
        }

        // 异步镜像到后端 settings 白名单 'pomodoro.settings'，保证跨端同步
        void mirrorPomodoroSettingsToBackend(merged);
      },

      setImmersive: (value: boolean) => {
        syncSharedTimer();
        set({ isImmersive: value });
      },

      setNoiseEnabled: (on: boolean) => {
        syncSharedTimer();
        const { settings } = get();
        if (on) {
          noiseEngine.start(settings.noiseType, settings.noiseVolume);
        } else {
          noiseEngine.stop();
        }
        set({ noiseEnabled: on });
      },
    }),
    {
      name: POMODORO_STORAGE_KEY,
      storage: timerStorage,
      // 持久化运行状态：应用重启后可恢复进行中的番茄
      //（计时基于 phaseEndsAt 墙钟，重启期间时间照常流逝）
      // noiseEnabled / endReminderFiredPhase 有意不持久化：
      // 重启后不自动恢复播放环境音；提醒标识随进程重置
      partialize: (state) => ({
        mode: state.mode,
        status: state.status,
        timeLeft: state.timeLeft,
        phaseEndsAt: state.phaseEndsAt,
        phaseStartedAt: state.phaseStartedAt,
        pausedFractionMs: state.pausedFractionMs,
        currentTaskId: state.currentTaskId,
        currentTaskTitle: state.currentTaskTitle,
        sessionStartTime: state.sessionStartTime,
        phaseId: state.phaseId,
        sessionCountUp: state.sessionCountUp,
        sessionDuration: state.sessionDuration,
        phaseExtraSeconds: state.phaseExtraSeconds,
        settings: state.settings,
        completedPomodorosToday: state.completedPomodorosToday,
        lastActiveDate: state.lastActiveDate,
        streakDays: state.streakDays,
        lastGoalMetDate: state.lastGoalMetDate,
      }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<PomodoroState>;
        const merged: PomodoroState = {
          ...current,
          ...p,
          // 旧版本 settings 缺少新增字段时回填默认值（含 noiseAutoWithFocus）
          settings: { ...DEFAULT_POMODORO_SETTINGS, ...(p.settings ?? {}) },
        };
        // 旧版本只保存显示秒数，无法推断关闭期间暂停了多久。从最后确认的秒数继续。
        if (merged.mode !== 'idle' && merged.status === 'running' &&
            merged.phaseEndsAt == null && merged.phaseStartedAt == null) {
          const elapsedOrRemaining = Math.max(0, merged.timeLeft) * 1000;
          if (merged.mode === 'work' && (merged.sessionCountUp ?? merged.settings.countUp)) {
            merged.phaseStartedAt = Date.now() - elapsedOrRemaining;
          } else {
            merged.phaseEndsAt = Date.now() + elapsedOrRemaining;
          }
        }
        const rolloverPatch = resolveCalendarDayRolloverPatch(merged);
        return rolloverPatch ? { ...merged, ...rolloverPatch } : merged;
      },
      onRehydrateStorage: () => (state) => {
        if (state) syncPomodoroStudyFocus(state.mode, state.status);
      },
    },
  ),
);

// 旧版正在计时的会话也只分配一次阶段 ID，后打开的窗口沿用同一个值。
if (usePomodoroStore.getState().mode !== 'idle' && !usePomodoroStore.getState().phaseId) {
  usePomodoroStore.setState({ phaseId: nanoid() });
}
if (typeof window !== 'undefined' && (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
  void syncPomodoroSettingsFromBackend();
}

usePomodoroStore.subscribe((state) => {
  syncPomodoroStudyFocus(state.mode, state.status);
});
