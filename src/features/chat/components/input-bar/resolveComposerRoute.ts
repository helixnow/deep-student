import type { StoreApi } from 'zustand';
import {
  selectActiveExternalThreadForSession,
  useAgentMeshStore,
  type DetectedMeshAgent,
  type MeshThreadState,
} from '@/features/agent-mesh';
import type { ChatStore } from '../../core/types/store';
import type { ModelInfo } from '../../utils/parseModelMentions';
import type { AgentMentionItem } from './useModelMentionAutocomplete';

/** One routing decision for the draft preview, send preflight and actual submit. */
export function resolveComposerRoute(
  agents: readonly AgentMentionItem[],
  models: readonly ModelInfo[] | undefined,
  sessionCli: DetectedMeshAgent | null,
) {
  const single = agents.length === 1 ? agents[0] : null;
  const explicitExternalAgent = single?.isExternalCli && !models?.length ? single : null;
  const isSessionCliEngineTurn = !agents.length && !models?.length && Boolean(sessionCli);
  return {
    explicitExternalAgent,
    isSessionCliEngineTurn,
    isSingleExternalFastPath: Boolean(explicitExternalAgent) || isSessionCliEngineTurn,
    isMultiAgentCoordinatorRoute: agents.length >= 2 || Boolean(single?.isExternalCli && models?.length),
    isSwarmBroadcastFastPath: single?.driverKind === 'swarm_broadcast' && !models?.length,
  };
}

// A host can still report a finished turn as running, even after a local
// retry with the same reply ID. Keep its lifetime across composer remounts.
type ThreadBinding = { messageIds: Set<string>; signal: AbortSignal };
const externalTurns = new WeakMap<StoreApi<ChatStore>, Map<string, ThreadBinding>>();

export function bindComposerThread(
  store: StoreApi<ChatStore>,
  { threadId, userMessageId, assistantMessageId }: MeshThreadState,
  signal: AbortSignal,
) {
  const turns = externalTurns.get(store) ?? new Map<string, ThreadBinding>();
  // A late snapshot can also arrive after a subsequent turn has finished.
  // Keep both message IDs for this store's lifetime, without retaining their contents.
  const messageIds = turns.get(threadId)?.messageIds ?? new Set<string>();
  if (userMessageId) messageIds.add(userMessageId);
  if (assistantMessageId) messageIds.add(assistantMessageId);
  turns.set(threadId, { messageIds, signal });
  externalTurns.set(store, turns);
}

export function selectComposerThread(store: StoreApi<ChatStore>, mesh = useAgentMeshStore.getState()) {
  const { sessionId } = store.getState();
  const selected = selectActiveExternalThreadForSession(mesh, sessionId);
  const turns = externalTurns.get(store);
  if (!selected || !turns || !sessionId) return selected;
  const retired = (thread: MeshThreadState) => {
    const turn = turns.get(thread.threadId);
    return turn?.signal.aborted && (!thread.assistantMessageId || turn.messageIds.has(thread.assistantMessageId)) &&
      (!thread.userMessageId || turn.messageIds.has(thread.userMessageId));
  };
  if (!retired(selected)) return selected;

  // A retired approval can outrank a live thread. Preserve the host's
  // selection order for all other threads without mutating its snapshot.
  const order = mesh.sessionThreadOrder[sessionId];
  if (order.length === 1) return null;
  const remaining = order.filter(id => mesh.threads[id] && !retired(mesh.threads[id]));
  return selectActiveExternalThreadForSession({ ...mesh, sessionThreadOrder: { [sessionId]: remaining } }, sessionId);
}
