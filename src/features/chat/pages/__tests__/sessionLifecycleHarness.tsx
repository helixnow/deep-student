import React from 'react';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import type { TFunction } from 'i18next';
import { LAST_ACTIVE_SESSION_KEY } from '@/shared/chat/sessionStorage';
import { sessionManager } from '../../core/session/sessionManager';
import type { ChatSession } from '../../types/session';
import { buildHiddenDraftSessionMetadata, getDraftSessionScope } from '../draftSession';
import { persistLastActiveSessionId } from '../lastActiveSession';
import { useSessionLifecycle, type UseSessionLifecycleDeps } from '../useSessionLifecycle';

export function makeSession(overrides: Partial<ChatSession> = {}): ChatSession {
  const id = overrides.id ?? 'sess_1';
  return {
    id,
    mode: 'chat',
    title: `Session ${id}`,
    persistStatus: 'active',
    createdAt: '2026-11-24T08:00:00.000Z',
    updatedAt: '2026-11-24T08:10:00.000Z',
    ...overrides,
  };
}

export function makeDraftSession(id = 'sess_draft_1', groupId: string | null = null): ChatSession {
  const scope = getDraftSessionScope('chat', groupId);
  return makeSession({
    id,
    title: undefined,
    groupId: groupId ?? undefined,
    metadata: buildHiddenDraftSessionMetadata(null, scope),
  });
}

export interface HarnessApi {
  lifecycle: ReturnType<typeof useSessionLifecycle>;
  currentSessionIdRef: React.MutableRefObject<string | null>;
  selectionEpochRef: React.MutableRefObject<number>;
  earlyNewSessionIntentRef: React.MutableRefObject<boolean>;
  sessionsRef: React.MutableRefObject<ChatSession[]>;
  setCurrentSessionId: ReturnType<typeof vi.fn>;
  setIsInitialLoading: ReturnType<typeof vi.fn>;
  setUngroupedSessionCount: ReturnType<typeof vi.fn>;
}

export function renderLifecycle(options?: {
  initialSessions?: ChatSession[];
}): HarnessApi {
  const currentSessionIdRef: React.MutableRefObject<string | null> = { current: null };
  const selectionEpochRef: React.MutableRefObject<number> = { current: 0 };
  const earlyNewSessionIntentRef: React.MutableRefObject<boolean> = { current: false };
  const sessionsRef: React.MutableRefObject<ChatSession[]> = {
    current: options?.initialSessions ?? [],
  };
  const setIsInitialLoading = vi.fn();

  const setCurrentSessionId = vi.fn(
    (idOrUpdater: string | null | ((prev: string | null) => string | null)) => {
      selectionEpochRef.current += 1;
      const nextId =
        typeof idOrUpdater === 'function'
          ? idOrUpdater(currentSessionIdRef.current)
          : idOrUpdater;
      currentSessionIdRef.current = nextId;
      sessionManager.setCurrentSessionId(nextId);
      if (nextId) {
        const listed = sessionsRef.current.find((s) => s.id === nextId);
        persistLastActiveSessionId(nextId, LAST_ACTIVE_SESSION_KEY, {
          mode: listed?.mode ?? null,
          metadata: listed?.metadata ?? null,
        });
      }
    },
  );

  const api: Partial<HarnessApi> = {
    currentSessionIdRef,
    selectionEpochRef,
    earlyNewSessionIntentRef,
    sessionsRef,
    setCurrentSessionId,
    setIsInitialLoading,
    setUngroupedSessionCount: vi.fn(),
  };

  function Harness() {
    const deps: UseSessionLifecycleDeps = {
      currentSessionId: currentSessionIdRef.current,
      currentSessionIdRef,
      selectionEpochRef,
      earlyNewSessionIntentRef,
      setSessions: vi.fn((updater) => {
        sessionsRef.current =
          typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      }),
      setCurrentSessionId,
      setIsLoading: vi.fn(),
      setTotalSessionCount: vi.fn(),
      setUngroupedSessionCount: api.setUngroupedSessionCount!,
      setIsInitialLoading,
      sessionsRef,
      t: ((key: string) => key) as unknown as TFunction,
      LAST_SESSION_KEY: LAST_ACTIVE_SESSION_KEY,
    };
    api.lifecycle = useSessionLifecycle(deps);
    return null;
  }

  render(<Harness />);
  return api as HarnessApi;
}
