import { registerEventEntries } from '@/hooks/useEventRegistry';
import type {
  SprintCompletedItemRecord,
  SprintCompoundPlan,
  SprintCompoundQueueItem,
} from './sprintContracts';

export const SPRINT_CHECKPOINT_STORAGE_PREFIX = 'ds.dailySprint.checkpoint.v1:';

export interface PersistedSprintQueueEntry {
  entryKey: string;
  item: SprintCompoundQueueItem;
  requeuedOnce: boolean;
}

export interface PersistedSprintCheckpoint {
  version: 1;
  savedAtMs: number;
  dateKey: string;
  planSessionId: string;
  plan: SprintCompoundPlan;
  queue: PersistedSprintQueueEntry[];
  cursor: number;
  completedRecords: SprintCompletedItemRecord[];
  aiHelpItemIds?: string[];
  /** An early exit may already have settled these ratings on the host. */
  settlementPending?: boolean;
  elapsedSeconds: number;
}

export type SprintCheckpointResult =
  | { ok: true }
  | { ok: false; reason: 'quota' | 'storage-unavailable'; mayHaveEditableCopy: boolean };

function storageFailure(error: unknown, mayHaveEditableCopy = true): SprintCheckpointResult {
  return {
    ok: false,
    reason: isRecord(error) && error.name === 'QuotaExceededError' ? 'quota' : 'storage-unavailable',
    mayHaveEditableCopy,
  };
}

// The host may commit even when the reply is lost. If storage refuses the
// pending marker, a remount must replay exactly those answers, never resume
// the older editable queue. Release the copy on successful persistence/cleanup.
const pendingInMemory = new Map<string, string>();

// Storage events only reach other documents. Notify launchers in this window as well.
const subscribers = new Set<() => void>();
let stopListening: (() => void) | undefined;

function notifyCheckpoints() {
  for (const listener of subscribers) listener();
}

function onStorage(event: Event) {
  if (!(event instanceof StorageEvent)) return;
  if (!event.key || event.key.startsWith(SPRINT_CHECKPOINT_STORAGE_PREFIX)) notifyCheckpoints();
}

export function subscribeSprintCheckpoints(listener: () => void) {
  subscribers.add(listener);
  if (subscribers.size === 1) {
    stopListening = registerEventEntries([{ target: 'window', type: 'storage', listener: onStorage }]);
  }
  return () => {
    subscribers.delete(listener);
    if (!subscribers.size) {
      stopListening?.();
      stopListening = undefined;
    }
  };
}

export function getLocalSprintDateKey(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getSprintCheckpointStorageKey(scopeId: string | null | undefined): string {
  const normalized = typeof scopeId === 'string' && scopeId.trim().length > 0
    ? scopeId.trim()
    : '__global__';
  return `${SPRINT_CHECKPOINT_STORAGE_PREFIX}${normalized}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadSprintCheckpoint(
  scopeId: string | null | undefined,
): PersistedSprintCheckpoint | null {
  return parseSprintCheckpoint(readSprintCheckpoint(scopeId));
}

export function isSprintCheckpointVolatile(scopeId: string | null | undefined): boolean {
  return pendingInMemory.has(getSprintCheckpointStorageKey(scopeId));
}

export function discardVolatileCheckpoint(scopeId: string | null | undefined, planId: string) {
  const key = getSprintCheckpointStorageKey(scopeId);
  if (parseSprintCheckpoint(pendingInMemory.get(key) ?? null)?.planSessionId === planId) {
    pendingInMemory.delete(key);
    notifyCheckpoints();
  }
}

export function readSprintCheckpoint(scopeId: string | null | undefined): string | null {
  const key = getSprintCheckpointStorageKey(scopeId);
  const pending = pendingInMemory.get(key);
  if (pending) return pending;
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function parseSprintCheckpoint(raw: string | null): PersistedSprintCheckpoint | null {
  try {
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1) return null;
    if (typeof parsed.planSessionId !== 'string' || !parsed.planSessionId.trim()) return null;
    if (typeof parsed.dateKey !== 'string' || !parsed.dateKey.trim()) return null;
    if (!isRecord(parsed.plan) || !Array.isArray(parsed.plan.items)) return null;
    if (parsed.plan.planSessionId != null && parsed.plan.planSessionId !== parsed.planSessionId) return null;
    if (!Array.isArray(parsed.queue) || !Array.isArray(parsed.completedRecords)) return null;
    const aiHelpItemIds = Array.isArray(parsed.aiHelpItemIds)
      ? parsed.aiHelpItemIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : undefined;
    if (parsed.completedRecords.length === 0 && (!aiHelpItemIds?.length || !parsed.queue.length)) return null;
    const cursor = typeof parsed.cursor === 'number' && Number.isFinite(parsed.cursor)
      ? Math.max(0, Math.trunc(parsed.cursor))
      : 0;
    const elapsedSeconds = typeof parsed.elapsedSeconds === 'number' && Number.isFinite(parsed.elapsedSeconds)
      ? Math.max(0, Math.trunc(parsed.elapsedSeconds))
      : 0;
    const savedAtMs = typeof parsed.savedAtMs === 'number' && Number.isFinite(parsed.savedAtMs)
      ? parsed.savedAtMs
      : Date.now();
    return {
      version: 1,
      savedAtMs,
      dateKey: parsed.dateKey,
      planSessionId: parsed.planSessionId,
      plan: parsed.plan as unknown as SprintCompoundPlan,
      queue: parsed.queue as PersistedSprintQueueEntry[],
      cursor,
      completedRecords: parsed.completedRecords as SprintCompletedItemRecord[],
      aiHelpItemIds,
      settlementPending: parsed.settlementPending === true,
      elapsedSeconds,
    };
  } catch {
    return null;
  }
}

export type SprintCheckpointInput = Omit<PersistedSprintCheckpoint, 'version' | 'savedAtMs' | 'dateKey' | 'planSessionId'> & {
  dateKey?: string;
  savedAtMs?: number;
};

export function saveSprintCheckpoint(
  scopeId: string | null | undefined,
  checkpoint: SprintCheckpointInput,
): SprintCheckpointResult {
  const key = getSprintCheckpointStorageKey(scopeId);
  if (checkpoint.completedRecords.length === 0 && !checkpoint.aiHelpItemIds?.length) {
    return clearSprintCheckpoint(scopeId, checkpoint.plan.planSessionId);
  }
  const payload: PersistedSprintCheckpoint = {
    version: 1,
    savedAtMs: checkpoint.savedAtMs ?? Date.now(),
    dateKey: checkpoint.dateKey ?? getLocalSprintDateKey(),
    planSessionId: checkpoint.plan.planSessionId,
    plan: checkpoint.plan,
    queue: checkpoint.queue,
    cursor: Math.max(0, Math.trunc(checkpoint.cursor)),
    completedRecords: checkpoint.completedRecords,
    aiHelpItemIds: checkpoint.aiHelpItemIds,
    settlementPending: checkpoint.settlementPending,
    elapsedSeconds: Math.max(0, Math.trunc(checkpoint.elapsedSeconds)),
  };
  let raw: string | undefined;
  try {
    raw = JSON.stringify(payload);
    globalThis.localStorage.setItem(key, raw);
  } catch (error) {
    // Inspect durable storage directly. A volatile marker says nothing about
    // what a fresh window can restore. Unknown storage state blocks dispatch.
    let mayHaveEditableCopy = true;
    try {
      const storage = globalThis.localStorage;
      const old = parseSprintCheckpoint(storage.getItem(key));
      mayHaveEditableCopy = old?.planSessionId === payload.planSessionId && !old.settlementPending;
      if (payload.settlementPending && mayHaveEditableCopy) {
        storage.removeItem(key);
        mayHaveEditableCopy = false;
      }
    } catch {
      mayHaveEditableCopy = true;
    }
    if (payload.settlementPending && raw && !mayHaveEditableCopy) {
      pendingInMemory.set(key, raw);
      notifyCheckpoints();
    }
    return storageFailure(error, mayHaveEditableCopy);
  }
  pendingInMemory.delete(key);
  notifyCheckpoints();
  return { ok: true };
}

export function clearSprintCheckpoint(
  scopeId: string | null | undefined,
  expectedPlanSessionId?: string | null,
): SprintCheckpointResult {
  const key = getSprintCheckpointStorageKey(scopeId);
  try {
    const existing = parseSprintCheckpoint(globalThis.localStorage.getItem(key));
    if (!expectedPlanSessionId || !existing || existing.planSessionId === expectedPlanSessionId) {
      globalThis.localStorage.removeItem(key);
    }
  } catch (error) {
    return storageFailure(error);
  }
  const pending = parseSprintCheckpoint(pendingInMemory.get(key) ?? null);
  if (!expectedPlanSessionId || pending?.planSessionId === expectedPlanSessionId) pendingInMemory.delete(key);
  notifyCheckpoints();
  return { ok: true };
}
