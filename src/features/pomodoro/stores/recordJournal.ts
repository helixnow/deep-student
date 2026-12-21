import { invoke } from '@tauri-apps/api/core';
import type { CreatePomodoroInput } from '../api';

/**
 * 先登记再发送，收到落库回执才移除。每轮单独占一个键，迟到的回执不能清掉
 * 另一窗口或下一轮的记录。只读本机当前活动数据槽，无法确认时沿用进程内重试。
 */
let prefix: string | undefined;
let opening: Promise<void> | undefined;
const waitingForSlot = new Map<string, CreatePomodoroInput>();

function validRecord(value: CreatePomodoroInput, id: string): boolean {
  return /^[a-zA-Z0-9_-]{21}$/.test(id) && value?.requestId === id &&
    (value.todoItemId === undefined || typeof value.todoItemId === 'string') &&
    typeof value.startTime === 'string' && Number.isFinite(Date.parse(value.startTime)) &&
    typeof value.endTime === 'string' && Number.isFinite(Date.parse(value.endTime)) &&
    Number.isSafeInteger(value.duration) && value.duration >= 0 &&
    Number.isSafeInteger(value.actualDuration) && value.actualDuration >= 0 &&
    (value.type === 'work' || value.type === 'short_break' || value.type === 'long_break') &&
    (value.status === 'completed' || value.status === 'interrupted');
}

export function openRecordJournal(retry: CreatePomodoroInput[]): Promise<void> | undefined {
  if (prefix || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  if (opening) return opening;
  opening = invoke<{ active_slot: string }>('get_data_space_info')
    .then((info) => {
      if (!info?.active_slot) return;
      const slotPrefix = `pomodoro-pending:${info.active_slot}:`;
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith(slotPrefix)) continue;
        const id = key.slice(slotPrefix.length);
        if (waitingForSlot.has(id)) continue;
        try {
          const record = JSON.parse(localStorage.getItem(key) ?? 'null') as CreatePomodoroInput;
          if (validRecord(record, id)) retry.push(record);
        } catch {
          // 一条损坏的本地记录不影响其他记录的恢复。
        }
      }
      prefix = slotPrefix;
      for (const input of waitingForSlot.values()) journalRecord(input);
    })
    .catch(() => { /* 本地存储或宿主暂时不可用；内存中仍保留失败记录。 */ })
    .finally(() => {
      waitingForSlot.clear();
      opening = undefined;
    });
  return opening;
}

export function journalRecord(input: CreatePomodoroInput): void {
  if (!input.requestId) return;
  if (!prefix) {
    if (opening) waitingForSlot.set(input.requestId, input);
    return;
  }
  try {
    localStorage.setItem(prefix + input.requestId, JSON.stringify(input));
  } catch {
    console.warn('[Pomodoro] Could not persist the pending session locally');
  }
}

export function acknowledgeRecord(input: CreatePomodoroInput): void {
  if (!input.requestId) return;
  waitingForSlot.delete(input.requestId);
  if (!prefix) return;
  try {
    localStorage.removeItem(prefix + input.requestId);
  } catch {
    // 已落库，下一次启动将按相同 requestId 安全重试。
  }
}

export function isRecordAcknowledgement(event: StorageEvent): boolean {
  return Boolean(prefix && event.newValue === null && event.key?.startsWith(prefix));
}
