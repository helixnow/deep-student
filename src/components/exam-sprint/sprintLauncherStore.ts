import { useSyncExternalStore } from 'react';
import { listen } from '@tauri-apps/api/event';
import { addTypedEventListener } from '@/events';
import {
  fetchExamHorizonConfig,
  fetchExamReadiness,
  saveExamHorizonConfig,
} from './sprintBridge';
import type {
  ExamHorizonConfig,
  ExamHorizonConfigPatch,
  ExamReadinessSnapshot,
  OpenDailySprintOptions,
  SprintLauncherSnapshot,
} from './sprintContracts';

const ACTIVE_STUDY_SPACE_STORAGE_KEY = 'ds.studySpace.activeId.v1';
const STUDY_SPACE_CHANGED_EVENT = 'study-space:changed';
const FSRS_CHANGED_EVENT = 'fsrs://changed';

interface StudySpaceChangedPayload {
  spaceId?: string | null;
  rootFolderId?: string | null;
  defaultDeckId?: string | null;
}

function normalizeSpaceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '__inbox__' || trimmed === '__all__' || trimmed === 'null') {
    return null;
  }
  return trimmed;
}

export function readStoredActiveStudySpaceId(): string | null {
  try {
    const raw = globalThis.localStorage.getItem(ACTIVE_STUDY_SPACE_STORAGE_KEY);
    if (raw == null) return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'null') return null;
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith('{') && trimmed.endsWith('}'))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === 'string' || parsed === null) {
          return normalizeSpaceId(parsed);
        }
        if (parsed && typeof parsed === 'object' && 'spaceId' in parsed) {
          return normalizeSpaceId((parsed as { spaceId?: unknown }).spaceId);
        }
      } catch {
        // Fall back to direct string normalization.
      }
    }
    return normalizeSpaceId(trimmed);
  } catch {
    return null;
  }
}

type LauncherState = SprintLauncherSnapshot & { readinessError: boolean };

let state: LauncherState = {
  isOpen: false,
  launchSeq: 0,
  launchOptions: null,
  spaceId: readStoredActiveStudySpaceId(),
  rootFolderId: null,
  defaultDeckId: null,
  config: null,
  readiness: null,
  readinessError: false,
  loadingReadiness: false,
};

const listeners = new Set<() => void>();
// The app shell always mounts the player, including when no readiness UI is visible.
const playerListeners = new Set<() => void>();
let requestCounter = 0;
let inflightRefresh: { reqId: number; promise: Promise<ExamReadinessSnapshot | null> } | null = null;

export function getInflightSprintRefresh() {
  return inflightRefresh?.reqId === requestCounter ? inflightRefresh.promise : null;
}

let runtimeCleanup: (() => void) | null = null;
let initialFetchTriggered = false;

function emitChange(): void {
  for (const listener of listeners) listener();
  for (const listener of playerListeners) listener();
}

function setState(patch: Partial<LauncherState>): void {
  state = { ...state, ...patch };
  emitChange();
}

export function refreshSprintReadiness(override?: {
  spaceId?: string | null;
  rootFolderId?: string | null;
  defaultDeckId?: string | null;
}): Promise<ExamReadinessSnapshot | null> {
  const reqId = ++requestCounter;
  const targetSpaceId =
    override && 'spaceId' in override ? normalizeSpaceId(override.spaceId) : state.spaceId;
  const targetRootFolderId =
    override && 'rootFolderId' in override ? (override.rootFolderId ?? null) : state.rootFolderId;
  const targetDeckId =
    override && 'defaultDeckId' in override ? (override.defaultDeckId ?? null) : state.defaultDeckId;

  async function refresh() {
    try {
      const [readiness, config] = await Promise.all([
        fetchExamReadiness({
          spaceId: targetSpaceId,
          rootFolderId: targetRootFolderId,
          defaultDeckIdOverride: targetDeckId,
        }),
        fetchExamHorizonConfig(targetSpaceId, true).catch(() => null),
      ]);
      if (reqId !== requestCounter) return readiness;
      setState({
        readiness,
        readinessError: !readiness,
        config,
        configUnavailable: !config,
        loadingReadiness: false,
      });
      return readiness;
    } catch {
      if (reqId === requestCounter) {
        setState({ readiness: null, readinessError: true, loadingReadiness: false });
      }
      return null;
    }
  }

  const promise = refresh().finally(() => {
    if (inflightRefresh?.reqId === reqId) inflightRefresh = null;
  });
  inflightRefresh = { reqId, promise };
  setState({
    spaceId: targetSpaceId,
    rootFolderId: targetRootFolderId,
    defaultDeckId: targetDeckId,
    loadingReadiness: true,
    ...(targetSpaceId !== state.spaceId || targetRootFolderId !== state.rootFolderId || targetDeckId !== state.defaultDeckId
      ? { readiness: null, readinessError: false, config: null } : {}),
  });
  return promise;
}

export async function updateSprintHorizonSettings(
  patch: ExamHorizonConfigPatch,
): Promise<ExamHorizonConfig> {
  const effectivePatch: ExamHorizonConfigPatch = {
    spaceId: patch.spaceId !== undefined ? patch.spaceId : state.spaceId,
    rootFolderId: patch.rootFolderId !== undefined ? patch.rootFolderId : state.rootFolderId,
    ...patch,
  };
  const updated = await saveExamHorizonConfig(effectivePatch);
  // Saving settings for a space must not switch back to it after the user navigates away.
  if (normalizeSpaceId(effectivePatch.spaceId) !== state.spaceId
    || (effectivePatch.rootFolderId ?? null) !== state.rootFolderId) return updated;
  setState({ config: updated });
  await refreshSprintReadiness({
    spaceId: updated.spaceId,
    rootFolderId: updated.rootFolderId,
    defaultDeckId: updated.defaultDeckId,
  });
  return updated;
}

export function openDailySprint(options: OpenDailySprintOptions = {}): void {
  const planConfig = options.preloadedPlan?.config ?? null;
  const spaceId =
    options.spaceId !== undefined
      ? normalizeSpaceId(options.spaceId)
      : planConfig !== null
        ? normalizeSpaceId(planConfig.spaceId)
        : state.spaceId;
  const explicitRootFolderId =
    options.rootFolderId !== undefined
      ? options.rootFolderId
      : planConfig !== null
        ? planConfig.rootFolderId
        : state.rootFolderId;
  const explicitDefaultDeckId =
    options.defaultDeckIdOverride !== undefined
      ? options.defaultDeckIdOverride
      : planConfig !== null
        ? planConfig.defaultDeckId
        : state.defaultDeckId;
  setState({
    isOpen: true,
    launchSeq: state.launchSeq + 1,
    launchOptions: {
      source: options.source ?? 'programmatic',
      spaceId,
      rootFolderId: explicitRootFolderId,
      examDateOverride: options.examDateOverride ?? null,
      sprintBudgetMinutesOverride: options.sprintBudgetMinutesOverride ?? null,
      defaultDeckIdOverride: explicitDefaultDeckId,
      preloadedPlan: options.preloadedPlan ?? null,
    },
  });
}

export function closeDailySprint(options?: { skipRefresh?: boolean }): void {
  if (!state.isOpen) return;
  setState({
    isOpen: false,
    launchOptions: null,
  });
  if (!options?.skipRefresh && listeners.size > 0) {
    void refreshSprintReadiness();
  }
}

function attachRuntimeSubscriptions(): () => void {
  if (typeof window === 'undefined') return () => {};

  const handleSpaceChanged = (detail: StudySpaceChangedPayload | undefined) => {
    const nextSpaceId =
      detail && 'spaceId' in detail
        ? normalizeSpaceId(detail.spaceId)
        : readStoredActiveStudySpaceId();
    const nextRootFolderId =
      detail && typeof detail.rootFolderId === 'string' && detail.rootFolderId.trim().length > 0
        ? detail.rootFolderId.trim()
        : null;
    const nextDeckId =
      detail && typeof detail.defaultDeckId === 'string' && detail.defaultDeckId.trim().length > 0
        ? detail.defaultDeckId.trim()
        : null;
    const scope = { spaceId: nextSpaceId, rootFolderId: nextRootFolderId, defaultDeckId: nextDeckId };
    if (listeners.size > 0) {
      void refreshSprintReadiness(scope);
    } else {
      requestCounter += 1;
      setState({ ...scope, readiness: null, readinessError: false, config: null, loadingReadiness: false });
    }
  };

  let debounceTimer: number | null = null;
  const scheduleRevalidate = () => {
    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    // The open player renders its own settlement. Revalidate the HUD once on close.
    if (state.isOpen || listeners.size === 0) return;
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      if (!state.isOpen && listeners.size > 0) void refreshSprintReadiness();
    }, 180);
  };

  const handleVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      scheduleRevalidate();
    }
  };

  const unlistenSpaceChanged = addTypedEventListener<StudySpaceChangedPayload | undefined>(
    STUDY_SPACE_CHANGED_EVENT,
    handleSpaceChanged,
    undefined,
    'window',
  );
  const unlistenFocus = addTypedEventListener('focus', () => scheduleRevalidate(), undefined, 'window');
  const unlistenVisibility = addTypedEventListener(
    'visibilitychange',
    () => handleVisibility(),
    undefined,
    'document',
  );

  let unlistenFsrs: (() => void) | null = null;
  let disposed = false;
  try {
    void listen(FSRS_CHANGED_EVENT, () => {
      if (!disposed) scheduleRevalidate();
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenFsrs = unlisten;
        }
      })
      .catch(() => {
        // Non-Tauri / JSDOM environment without event bridge.
      });
  } catch {
    // Non-Tauri / JSDOM environment.
  }

  return () => {
    disposed = true;
    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    unlistenSpaceChanged();
    unlistenFocus();
    unlistenVisibility();
    unlistenFsrs?.();
  };
}

export function getSprintLauncherSnapshot(): LauncherState {
  return state;
}

function subscribe(listener: () => void, group: Set<() => void>): () => void {
  group.add(listener);
  if (runtimeCleanup === null) {
    runtimeCleanup = attachRuntimeSubscriptions();
  }
  if (group === listeners && !initialFetchTriggered && state.readiness === null && !state.loadingReadiness) {
    initialFetchTriggered = true;
    void refreshSprintReadiness();
  }
  return () => {
    group.delete(listener);
    if (group === listeners && listeners.size === 0) {
      requestCounter += 1;
      initialFetchTriggered = false;
      setState({ loadingReadiness: false, readiness: null, readinessError: false });
    }
    if (listeners.size === 0 && playerListeners.size === 0 && runtimeCleanup !== null) {
      runtimeCleanup();
      runtimeCleanup = null;
    }
  };
}

export function subscribeSprintLauncher(listener: () => void): () => void {
  return subscribe(listener, listeners);
}

function subscribeSprintPlayer(listener: () => void): () => void {
  return subscribe(listener, playerListeners);
}

export function useSprintLauncherSnapshot(options?: { readiness?: boolean }): LauncherState {
  return useSyncExternalStore(
    options?.readiness === false ? subscribeSprintPlayer : subscribeSprintLauncher,
    getSprintLauncherSnapshot,
    getSprintLauncherSnapshot,
  );
}

export function setSprintReadinessForTest(
  readiness: ExamReadinessSnapshot | null,
  config: ExamHorizonConfig | null = null,
): void {
  initialFetchTriggered = true;
  requestCounter += 1;
  setState({
    readiness,
    config,
    configUnavailable: false,
    readinessError: !readiness,
    spaceId: readiness?.spaceId ?? config?.spaceId ?? state.spaceId,
    loadingReadiness: false,
  });
}

export function resetSprintLauncherStoreForTest(): void {
  requestCounter += 1;
  initialFetchTriggered = false;
  state = {
    isOpen: false,
    launchSeq: 0,
    launchOptions: null,
    spaceId: readStoredActiveStudySpaceId(),
    rootFolderId: null,
    defaultDeckId: null,
    config: null,
    readiness: null,
    readinessError: false,
    loadingReadiness: false,
  };
  emitChange();
}
