import type { Context } from '@deepseek-ai/cordis';
import {
  applyAgentMeshBackendEvent,
  interruptTurn,
  prepareInlineSnapshot,
  registerAgentMeshHostBridge,
  type GenericAgentMeshHostCaller,
} from './hostBridge';
import { useAgentMeshStore } from './store/useAgentMeshStore';
import { createSnapshotReader, observeSessionSnapshots } from './sessionSnapshot';
import type { AgentMeshBackendEvent } from './types';
import {
  DEFAULT_HETEROGENEOUS_AGENTS,
  getMeshWorkbenchHostAdapter,
  prepareWorkbenchSnapshot,
  pushMeshWorkbenchEvent,
  selectActiveExternalThreadCount,
  selectPendingApprovalCount,
  setMeshWorkbenchHostAdapter,
  useAgentMeshWorkbenchStore,
  type AgentMeshWorkbenchState,
} from './workbenchBridge';
import type {
  MeshAdapterCapabilities,
  MeshAgentInfo,
  MeshApprovalDecision as WorkbenchApprovalDecision,
  MeshBoardMessage,
  MeshCenterViewMode,
  MeshCheckpointRecord as WorkbenchCheckpointRecord,
  MeshCliBinaryOverrideInput,
  MeshCustomCliTemplate,
  MeshDiffSummary as WorkbenchDiffSummary,
  MeshDriverKind,
  MeshExternalThread,
  MeshFileDiffEntry,
  MeshFileLease as WorkbenchFileLease,
  MeshMemberStatus,
  MeshMessagePriority,
  MeshPeerExchange,
  MeshPendingApproval as WorkbenchPendingApproval,
  MeshRevertResult,
  MeshSafetyPreferences,
  MeshSenderKind,
  MeshSubagentNode,
  MeshSwarmControlAction,
  MeshSwarmControlInput,
  MeshSwarmMember,
  MeshSwarmSession,
  MeshThreadStatus as WorkbenchThreadStatus,
  MeshToolCallItem as WorkbenchToolCallItem,
  MeshWorkbenchHostAdapter,
  MeshWorkbenchOpenState,
} from './workbench-types';
import type { MeshSettingsSectionProps } from './components/MeshSettingsSection';

export type {
  MeshAdapterCapabilities,
  MeshAgentInfo,
  WorkbenchApprovalDecision,
  MeshBoardMessage,
  MeshCenterViewMode,
  WorkbenchCheckpointRecord,
  MeshCliBinaryOverrideInput,
  MeshCustomCliTemplate,
  WorkbenchDiffSummary,
  MeshDriverKind,
  MeshExternalThread,
  MeshFileDiffEntry,
  WorkbenchFileLease,
  MeshMemberStatus,
  MeshMessagePriority,
  MeshPeerExchange,
  WorkbenchPendingApproval,
  MeshRevertResult,
  MeshSafetyPreferences,
  MeshSenderKind,
  MeshSubagentNode,
  MeshSwarmControlAction,
  MeshSwarmControlInput,
  MeshSwarmMember,
  MeshSwarmSession,
  WorkbenchThreadStatus,
  WorkbenchToolCallItem,
  MeshWorkbenchHostAdapter,
  MeshWorkbenchOpenState,
  MeshSettingsSectionProps,
};

export {
  DEFAULT_HETEROGENEOUS_AGENTS,
  getMeshWorkbenchHostAdapter,
  pushMeshWorkbenchEvent,
  selectActiveExternalThreadCount,
  selectPendingApprovalCount,
  setMeshWorkbenchHostAdapter,
  useAgentMeshWorkbenchStore,
  type AgentMeshWorkbenchState,
};
export { SwarmCapsuleBar, type SwarmCapsuleBarProps } from './components/SwarmCapsuleBar';

export const AGENT_MESH_UI_EVENT_CHANNEL = 'dstu/agent-mesh:event';

let storeOpenSyncInstalled = false;
let syncingOpenFlag = false;
let projectingBoth = false;

// Full host data (including workbench-only fields) already goes to both stores.
// The thread mirror is only needed for changes made on the inline side alone.
function projectBoth<T>(project: () => T): T {
  const previous = projectingBoth;
  projectingBoth = true;
  try {
    return project();
  } finally {
    projectingBoth = previous;
  }
}

const visiblePanels = new Set<{ sessionId: string }>();

/** The workbench's fallback target must be a mounted, non-suspended chat. */
export function observeMeshSession(sessionId: string, suspended: boolean) {
  const release = observeSessionSnapshots(sessionId);
  if (suspended) return release;
  const panel = { sessionId };
  visiblePanels.add(panel);
  useAgentMeshWorkbenchStore.getState().setActiveSessionId(sessionId);
  return () => {
    release();
    visiblePanels.delete(panel);
    const state = useAgentMeshWorkbenchStore.getState();
    if (state.activeSessionId === sessionId) {
      state.setActiveSessionId(Array.from(visiblePanels).at(-1)?.sessionId ?? null);
    }
  };
}

/**
 * Installs bidirectional `workbenchOpen` & external-thread synchronization between
 * `useAgentMeshStore` (used by `InputBarV2` / `InlineExternalTurnCard`) and
 * `useAgentMeshWorkbenchStore` (used by `SwarmCapsuleBar` / `AgentControlCenter` / `/agents` / `/swarm` / `AgentMeshWorkbench`).
 */
export function ensureAgentMeshStoresSynced(): void {
  if (storeOpenSyncInstalled) return;
  storeOpenSyncInstalled = true;

  let prevInlineOpen = useAgentMeshStore.getState().workbenchOpen;
  useAgentMeshStore.subscribe((state, previous) => {
    if (!projectingBoth && state.threads !== previous.threads) {
      for (const thread of Object.values(state.threads)) {
        if (thread === previous.threads[thread.threadId]) continue;
        pushMeshWorkbenchEvent({
          type: 'thread_updated',
          chatSessionId: thread.chatSessionId,
          thread,
        });
      }
    }

    if (state.workbenchOpen === prevInlineOpen || syncingOpenFlag) return;
    prevInlineOpen = state.workbenchOpen;
    syncingOpenFlag = true;
    try {
      const wb = useAgentMeshWorkbenchStore.getState();
      if (state.workbenchOpen.open) {
        wb.openWorkbench({
          sessionId: state.workbenchOpen.sessionId,
          selectedThreadId: state.workbenchOpen.focusThreadId ?? undefined,
          centerView: state.workbenchOpen.focusThreadId ? 'stream' : undefined,
        });
      } else if (wb.workbench.open) {
        wb.closeWorkbench();
      }
    } finally {
      syncingOpenFlag = false;
    }
  });

  let prevWbOpen = useAgentMeshWorkbenchStore.getState().workbench;
  useAgentMeshWorkbenchStore.subscribe((state) => {
    if (state.workbench === prevWbOpen || syncingOpenFlag) return;
    prevWbOpen = state.workbench;
    syncingOpenFlag = true;
    try {
      useAgentMeshStore.getState().setWorkbenchOpen({
        open: state.workbench.open,
        sessionId: state.workbench.sessionId,
        focusThreadId: state.workbench.selectedThreadId,
      });
    } finally {
      syncingOpenFlag = false;
    }
  });
}

/**
 * Dispatches a single Host push event to BOTH `useAgentMeshStore` and `useAgentMeshWorkbenchStore`.
 */
export function dispatchAgentMeshBackendEvent(payload: unknown): void {
  const event = payload as AgentMeshBackendEvent;
  if (event?.type === 'thread_delta') {
    const threads = useAgentMeshWorkbenchStore.getState().threadsBySession[event.chatSessionId];
    if (!threads?.some((thread) => thread.threadId === event.threadId)) {
      // The first delta can create a thread. Mirror that initial text just once.
      applyAgentMeshBackendEvent(event);
      return;
    }
  }
  if (event?.type === 'session_snapshot' || event?.type === 'thread_delta') {
    projectBoth(() => applyAgentMeshBackendEvent(event));
  } else {
    applyAgentMeshBackendEvent(event);
  }
  pushMeshWorkbenchEvent(payload);
}

/**
 * Connects a UI plugin's `ctx.ui.host` handle to BOTH the composer/inline store (`hostBridge.ts`)
 * AND the 3-pane Workbench store (`workbenchBridge.ts`), plus subscribes to `dstu/agent-mesh:event`.
 * Automatically revokes both Host adapters and the push-event listener on plugin unload.
 */
export function connectMeshWorkbenchPlugin(ctx: Context): () => void {
  ensureAgentMeshStoresSynced();

  const hostMap = ctx.ui.host as Record<
    string,
    Record<string, (...args: unknown[]) => Promise<unknown>> | undefined
  >;
  const callRemote = (method: string, ...args: unknown[]): Promise<unknown> => {
    const remote = hostMap.agentMesh ?? hostMap.dstuAgentMesh;
    const fn = remote?.[method];
    if (typeof fn !== 'function') return Promise.resolve(null);
    return args.length === 0 ? fn() : fn(...args);
  };

  const workbenchAdapter: MeshWorkbenchHostAdapter = {
    probeAgents: (opts) => callRemote('probeAgents', opts),
    getWorkspaceBinding: (input) => callRemote('getWorkspaceBinding', input),
    setWorkspaceBinding: (input) => callRemote('setWorkspaceBinding', input),
    startTurn: (input) => callRemote('startTurn', input),
    steerTurn: (input) => callRemote('steerTurn', input),
    interruptTurn: async (input) => ({ ok: await interruptTurn(input) }),
    respondApproval: (input) => callRemote('respondApproval', input),
    setHumanControlled: (input) => callRemote('setHumanControlled', input),
    getSessionSnapshot: (input) => callRemote('getSessionSnapshot', input),
    getCheckpointDiff: (input) => callRemote('getCheckpointDiff', input),
    revertCheckpoint: (input) => callRemote('revertCheckpoint', input),
    swarmControl: (input) => callRemote('swarmControl', input),
    saveCustomCliTemplate: (tpl) => callRemote('saveCustomCliTemplate', tpl),
    deleteCustomCliTemplate: (input) => callRemote('deleteCustomCliTemplate', input),
    saveCliOverride: (input) => callRemote('saveCliOverride', input),
    deleteCliOverride: (input) => callRemote('deleteCliOverride', input),
  };

  const genericCaller: GenericAgentMeshHostCaller = (method, ...args) =>
    callRemote(method, ...args);

  const reader = createSnapshotReader(
    (chatSessionId) => callRemote('getSessionSnapshot', chatSessionId),
    (sessionId) => {
      const inline = prepareInlineSnapshot(sessionId);
      const workbench = prepareWorkbenchSnapshot(sessionId);
      return (raw) => projectBoth(() => {
        const snapshot = inline(raw);
        workbench(raw);
        return snapshot;
      });
    },
  );
  const detachWorkbenchAdapter = setMeshWorkbenchHostAdapter(workbenchAdapter, reader);
  const detachHostBridge = registerAgentMeshHostBridge(genericCaller, reader);

  let detachEvents: (() => void) | undefined;
  try {
    detachEvents = ctx.ui.host.on('event', (payload: unknown) => {
      dispatchAgentMeshBackendEvent(payload);
    });
  } catch {
    // Headless test kernels without an `events` transport skip push subscription cleanly.
  }

  return () => {
    detachEvents?.();
    detachHostBridge();
    detachWorkbenchAdapter();
  };
}
