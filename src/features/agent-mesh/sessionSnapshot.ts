import { useAgentMeshStore } from './store/useAgentMeshStore';
import type { AgentMeshSessionSnapshot } from './types';

type RawSnapshot = Record<string, unknown>;
type ProjectSnapshot = (raw: RawSnapshot) => AgentMeshSessionSnapshot | null;
type SnapshotResult = Promise<AgentMeshSessionSnapshot | null>;
type SessionView = { count: number };
type SwarmVersion = { headSeq: number; updatedAt: number; status: string };

// A new swarm may start in a completed chat. The host preserves headSeq on
// restart, so use its timestamp as a tiebreaker instead of making completion sticky.
export function isObsoleteSwarm(previous: SwarmVersion | undefined, next: SwarmVersion) {
  return previous?.status === 'completed' && next.status !== 'completed' &&
    (next.headSeq < previous.headSeq || (next.headSeq === previous.headSeq && next.updatedAt < previous.updatedAt));
}

// The host lists all threads. Keep only local rows that changed since the read
// began, including new approvals and streaming text received in the meantime.
export function mergeSnapshotThreads<T extends { threadId: string }>(
  rows: T[], before: readonly T[], current: readonly T[],
): T[] {
  if (before === current) return rows;
  const baseline = new Map(before.map((thread) => [thread.threadId, thread]));
  const next = new Map(rows.map((thread) => [thread.threadId, thread]));
  for (const thread of current) {
    if (thread !== baseline.get(thread.threadId)) next.set(thread.threadId, thread);
  }
  return Array.from(next.values());
}

function checkedSnapshot(raw: unknown, sessionId: string): RawSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid agent mesh session snapshot');
  }
  const record = raw as RawSnapshot;
  const swarm = record.swarm as RawSnapshot | null | undefined;
  const session = (swarm?.session ?? swarm) as RawSnapshot | null | undefined;
  if (record.ok === false || Array.isArray(session) || (session != null && typeof session !== 'object')) {
    throw new Error('Invalid agent mesh session snapshot');
  }
  const binding = record.workspaceBinding as RawSnapshot | null | undefined;
  if ((record.chatSessionId ?? record.sessionId ?? sessionId) !== sessionId ||
      (session?.chatSessionId ?? sessionId) !== sessionId ||
      (binding?.chatSessionId ?? sessionId) !== sessionId) {
    throw new Error('Agent mesh snapshot belongs to a different session');
  }
  if (Array.isArray(record.threads) && record.threads.some((row) =>
    !(row?.threadId ?? row?.thread_id) || (row.chatSessionId ?? row.chat_session_id ?? sessionId) !== sessionId,
  )) {
    throw new Error('Invalid thread in agent mesh session snapshot');
  }
  return record;
}

// A read can have several owners (two panes, the input bar, a read-only panel).
// Keep it through React's synchronous effect replay, not through a trip to another chat.
const views = new Map<string, SessionView>();

export function observeSessionSnapshots(sessionId: string) {
  const view = views.get(sessionId) ?? { count: 0 };
  view.count++;
  views.set(sessionId, view);
  return () => {
    view.count--;
    if (!view.count) {
      queueMicrotask(() => {
        if (view.count) return;
        views.delete(sessionId);
        setSnapshotIssue(sessionId, undefined);
      });
    }
  };
}

export function setSnapshotIssue(sessionId: string, issue: 'failed' | 'retrying' | undefined) {
  useAgentMeshStore.setState((state) => {
    if (state.snapshotIssues[sessionId] === issue) return state;
    const snapshotIssues = { ...state.snapshotIssues };
    if (issue) snapshotIssues[sessionId] = issue;
    else delete snapshotIssues[sessionId];
    return { snapshotIssues };
  });
}

// Both official projections share a reader for the lifetime of one host connection.
export function createSnapshotReader(
  load: (sessionId: string) => Promise<unknown>,
  prepare: (sessionId: string) => ProjectSnapshot,
) {
  const pending = new Map<string, { view?: SessionView; promise: SnapshotResult }>();
  const read = (sessionId: string): SnapshotResult => {
    const view = views.get(sessionId);
    const existing = pending.get(sessionId);
    if (existing && existing.view === view) return existing.promise;

    const project = prepare(sessionId);
    if (useAgentMeshStore.getState().snapshotIssues[sessionId]) {
      setSnapshotIssue(sessionId, 'retrying');
    }
    const current = () => pending.get(sessionId)?.promise === promise &&
      (!view || (view.count > 0 && view === views.get(sessionId)));
    const promise: SnapshotResult = (async () => {
      // Also catch synchronous adapter failures after the read has been registered.
      const raw = await load(sessionId);
      if (!current()) return null;
      const result = project(checkedSnapshot(raw, sessionId));
      setSnapshotIssue(sessionId, undefined);
      return result;
    })().catch((error: unknown) => {
      if (current()) {
        console.warn('[agent-mesh] Could not refresh session snapshot', error);
        if (view) setSnapshotIssue(sessionId, 'failed');
      }
      return null;
    }).finally(() => {
      if (pending.get(sessionId)?.promise === promise) pending.delete(sessionId);
    });
    pending.set(sessionId, { view, promise });
    return promise;
  };
  return { read, invalidate: (id: string) => pending.delete(id), dispose: () => pending.clear() };
}
