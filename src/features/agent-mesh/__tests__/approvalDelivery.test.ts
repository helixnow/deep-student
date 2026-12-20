import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyAgentMeshBackendEvent, registerAgentMeshHostBridge, respondApproval } from '../hostBridge';
import { resetAgentMeshStore, useAgentMeshStore } from '../store/useAgentMeshStore';
import { setMeshWorkbenchHostAdapter, useAgentMeshWorkbenchStore } from '../workbenchBridge';

const threadId = 'cli-thread';
const chatSessionId = 'approval-session';
const input = { chatSessionId, threadId, requestId: 'A', decision: 'deny' as const };
const thread = {
  threadId, chatSessionId, agentId: 'codex', agentName: 'Codex', rootPath: '/workspace',
  status: 'waiting_approval' as const, prompt: 'Read a note', assistantText: '', toolCalls: [],
  childSubagents: [], activeBgTaskCount: 0, diffSummary: null, humanControlled: false,
  createdAt: 1, updatedAt: 1,
};

type Reply = () => Promise<{ delivered: boolean }>;
function inline(reply?: Reply) {
  registerAgentMeshHostBridge(reply ? { respondApproval: reply } : null);
  return {
    request(requestId: string) {
      applyAgentMeshBackendEvent({ type: 'turn_started', thread: {
        ...thread, pendingApproval: { requestId, threadId, toolName: 'Read', requestedAt: 2 },
      } });
    },
    current: () => useAgentMeshStore.getState().threads[threadId],
    submit: () => respondApproval(input),
  };
}

function workbench(reply?: Reply) {
  setMeshWorkbenchHostAdapter(reply ? { respondApproval: reply } : null);
  const get = useAgentMeshWorkbenchStore.getState;
  return {
    request(requestId: string) {
      get().applySessionSnapshot(chatSessionId, {
        threads: [{ ...thread, pendingApproval: { requestId, threadId, toolName: 'Read' } }],
      });
    },
    current: () => get().threadsBySession[chatSessionId][0],
    submit: () => get().respondThreadApproval(input),
  };
}

afterEach(() => {
  registerAgentMeshHostBridge(null);
  setMeshWorkbenchHostAdapter(null);
  resetAgentMeshStore();
  useAgentMeshWorkbenchStore.setState(useAgentMeshWorkbenchStore.getInitialState(), true);
});

describe.each([{ connect: inline }, { connect: workbench }])('approval delivery via $connect.name', ({ connect }) => {
  it('keeps the approval available when disconnected or rejected by the adapter', async () => {
    for (const reply of [undefined, async () => ({ delivered: false })]) {
      const view = connect(reply);
      view.request('A');
      expect(await view.submit()).toBe(false);
      expect(view.current()).toMatchObject({ status: 'waiting_approval', pendingApproval: { requestId: 'A' } });
    }
  });

  it('does not send an obsolete action for the same thread', async () => {
    const reply = vi.fn(async () => ({ delivered: true }));
    const view = connect(reply);
    view.request('B');
    expect(await view.submit()).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });

  it('resumes the thread after a delivered denial, keeping it pending until the receipt', async () => {
    const view = connect(async () => ({ delivered: true }));
    view.request('A');
    const result = view.submit();
    expect(view.current().pendingApproval?.requestId).toBe('A');
    expect(await result).toBe(true);
    expect(view.current()).toMatchObject({ status: 'running', pendingApproval: null });
  });

  it.each([true, false])('preserves a newer request after late completion (success=%s)', async (success) => {
    const view = connect(async () => {
      if (!success) throw new Error('offline');
      return { delivered: true };
    });
    view.request('A');
    const result = view.submit();
    view.request('B');
    if (success) expect(await result).toBe(true);
    else await expect(result).rejects.toThrow('offline');
    expect(view.current().pendingApproval?.requestId).toBe('B');
  });
});
