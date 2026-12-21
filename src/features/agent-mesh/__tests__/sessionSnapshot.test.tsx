import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { UiKernel } from '@/ui-kernel/kernel';
import agentMeshPlugin from '@/ui-plugins/official/agent-mesh';
import { AgentTaskPanel } from '@/features/chat/components/AgentTaskPanel';
import type { AgentTaskStoreState } from '@/features/chat/components/agent-task/types';
import { StreamPreferencesProvider } from '@/features/chat/components/renderers/StreamPreferencesContext';
import {
  getSessionSnapshot,
  resetAgentMeshStore,
  useAgentMeshStore,
  useAgentMeshWorkbenchStore,
} from '@/features/agent-mesh';

const inline = useAgentMeshStore.getState;
const workbench = useAgentMeshWorkbenchStore.getState;

function taskStore(sessionId: string) {
  return createStore<AgentTaskStoreState>(() => ({ sessionId, blocks: new Map(), activeBlockIds: new Set() }));
}

function pendingSnapshot() {
  let resolve!: (result: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function snapshot(chatSessionId: string, status: 'active' | 'completed' = 'active', headSeq = 1) {
  return {
    chatSessionId,
    workspaceBinding: { chatSessionId, rootPath: '/demo/' + chatSessionId },
    agents: [{ id: 'codex', installed: true, name: 'Codex' }],
    customTemplates: [{ id: 'custom', command: 'demo' }],
    swarm: {
      session: { chatSessionId, status, headSeq, updatedAt: headSeq * 1000 },
      members: [{ chatSessionId, agentId: 'codex', rosterName: 'worker', status: 'working' }],
      board: [{ chatSessionId, seq: headSeq, sender: 'worker', text: 'message-' + headSeq }],
    },
  };
}

let kernel: UiKernel;
let push: (payload: unknown) => void;

async function connect(read?: (sid: string) => Promise<unknown>) {
  kernel = new UiKernel({
    invoke: read && ((_command, payload) => {
      const { args, method } = payload as { args: Array<string | { chatSessionId: string }>; method: string };
      if (method !== 'getSessionSnapshot') throw new Error('Unexpected method ' + method);
      const [input] = args;
      return read(typeof input === 'string' ? input : input.chatSessionId);
    }),
    events: {
      listen: async (_event, handler) => {
        push = handler;
        return () => {};
      },
    },
  });
  await kernel.install(agentMeshPlugin, { origin: 'builtin' });
}

afterEach(async () => {
  cleanup();
  await kernel?.dispose();
  resetAgentMeshStore();
  workbench().resetStoreForTests();
  vi.restoreAllMocks();
});

describe('Agent Task Panel session snapshots', () => {
  it('stays quiet without invoke, including the composer’s fire-and-forget read', async () => {
    await connect();
    expect(inline().hostBridgeConnected).toBe(true);
    const { container } = render(<AgentTaskPanel store={taskStore('a')} />);
    await act(async () => { void getSessionSnapshot('a'); });
    expect(container).toBeEmptyDOMElement();
    expect(inline().agents).toEqual([]);
  });

  it('shares one host read across the composer and panels, retaining both projections', async () => {
    const deferred = pendingSnapshot();
    const read = vi.fn(() => deferred.promise);
    await connect(read);
    const store = taskStore('a');
    const first = render(<React.StrictMode><AgentTaskPanel store={store} /></React.StrictMode>);
    const other = render(<AgentTaskPanel store={store} />);
    const composer = getSessionSnapshot('a');
    first.unmount();
    await act(async () => {
      deferred.resolve(snapshot('a'));
      await composer;
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(await within(other.container).findByTestId('swarm-capsule-bar')).toBeVisible();
    expect(inline().workspaceBindings.a.rootPath).toBe('/demo/a');
    expect(inline().swarmBySession.a.board[0].text).toBe('message-1');
    expect(workbench().workspaceBindings.a).toBe('/demo/a');
    expect(workbench().membersBySession.a[0].rosterName).toBe('worker');
    expect(workbench().customTemplates[0]?.id).toBe('custom');
  });

  it('retains the last good data, reports a failed refresh locally and retries once', async () => {
    const retry = pendingSnapshot();
    let result: () => Promise<unknown> = async () => snapshot('a');
    const read = vi.fn(() => result());
    await connect(read);
    const store = taskStore('a');
    const first = render(<AgentTaskPanel store={store} />);
    await screen.findByTestId('swarm-capsule-bar');
    first.unmount();
    result = () => Promise.reject(new Error('private host diagnostics'));
    const second = render(<AgentTaskPanel store={store} />);
    const button = await screen.findByRole('button', { name: /重试/ });
    expect(screen.getByRole('status')).toHaveTextContent('加载失败');
    expect(second.container).not.toHaveTextContent('private host diagnostics');
    expect(screen.getByTestId('swarm-capsule-bar')).toBeVisible();
    expect(inline().swarmBySession.a.status).toBe('active');
    expect(workbench().boardBySession.a[0].text).toBe('message-1');
    result = () => retry.promise;
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => { retry.resolve(snapshot('a', 'completed', 2)); });
    expect(inline().swarmBySession.a.status).toBe('completed');
    expect(workbench().swarmBySession.a.status).toBe('completed');
    expect(second.container).toBeEmptyDOMElement();
  });

  it('keeps completion and device events that arrived during a slower read', async () => {
    const deferred = pendingSnapshot();
    await connect(() => deferred.promise);
    const { container } = render(<AgentTaskPanel store={taskStore('a')} />);
    await act(async () => {
      push({ type: 'swarm_updated', chatSessionId: 'a', swarm: snapshot('a', 'completed', 3).swarm });
      push({ type: 'agents_probed', agents: [] });
      deferred.resolve(snapshot('a'));
    });
    expect(inline().swarmBySession.a.status).toBe('completed');
    expect(workbench().swarmBySession.a.status).toBe('completed');
    expect(workbench().boardBySession.a[0].seq).toBe(3);
    expect(inline().agents).toEqual([]);
    expect(workbench().agents.some((agent) => agent.id === 'codex' && agent.available)).toBe(false);
    expect(container).toBeEmptyDOMElement();
  });

  it('routes nested snapshot pushes by their own session, even with a different visible chat', async () => {
    await connect(async (chatSessionId) => ({ chatSessionId, swarm: null, agents: [] }));
    const { container } = render(<AgentTaskPanel store={taskStore('b')} />);
    await act(async () => {});
    act(() => push({ type: 'session_snapshot', snapshot: snapshot('a') }));
    expect(workbench().activeSessionId).toBe('b');
    expect(workbench().swarmBySession.b).toBeUndefined();
    expect(workbench().swarmBySession.a.chatSessionId).toBe('a');
    expect(inline().swarmBySession.a.chatSessionId).toBe('a');
    expect(container).toBeEmptyDOMElement();
  });

  it('does not let a background pane, a switch or the final unmount retarget a result', async () => {
    const a = pendingSnapshot();
    const b = pendingSnapshot();
    await connect((id) => id === 'a' ? a.promise : b.promise);
    const store = taskStore('a');
    const visible = render(<AgentTaskPanel store={store} />);
    const hidden = render(
      <StreamPreferencesProvider suspended><AgentTaskPanel store={taskStore('c')} /></StreamPreferencesProvider>,
    );
    expect(workbench().activeSessionId).toBe('a');
    hidden.unmount();
    act(() => store.setState({ sessionId: 'b' }));
    expect(workbench().activeSessionId).toBe('b');
    await act(async () => { a.resolve(snapshot('a')); });
    expect(inline().agents).toEqual([]);
    expect(visible.container).toBeEmptyDOMElement();
    visible.unmount();
    await act(async () => { b.resolve(snapshot('b')); });
    expect(workbench().activeSessionId).toBeNull();
    expect(inline().swarmBySession.b).toBeUndefined();
    expect(workbench().swarmBySession.b).toBeUndefined();
  });

  it('distinguishes explicit empty results from omitted fields in both stores', async () => {
    await connect(async (id) => snapshot(id));
    const { container } = render(<AgentTaskPanel store={taskStore('a')} />);
    await screen.findByTestId('swarm-capsule-bar');
    act(() => push({ type: 'session_snapshot', snapshot: { chatSessionId: 'a', checkpoints: [] } }));
    expect(inline().swarmBySession.a.status).toBe('active');
    expect(workbench().membersBySession.a).toHaveLength(1);
    act(() => push({ type: 'session_snapshot', snapshot: {
      chatSessionId: 'a', agents: [], workspaceBinding: null, swarm: null,
    } }));
    expect(inline().agents).toEqual([]);
    expect(inline().swarmBySession.a).toBeUndefined();
    expect(workbench().swarmBySession.a).toBeUndefined();
    expect(workbench().boardBySession.a).toBeUndefined();
    expect(workbench().membersBySession.a).toBeUndefined();
    expect(workbench().workspaceBindings.a).toBeUndefined();
    expect(container).toBeEmptyDOMElement();
  });

  it('ignores a late swarm event after completion but accepts the next real start', async () => {
    await connect(async (id) => snapshot(id, 'completed', 3));
    const { container } = render(<AgentTaskPanel store={taskStore('a')} />);
    await act(async () => {});
    const send = (seq: number) => act(() => push({
      type: 'swarm_updated', chatSessionId: 'a', swarm: snapshot('a', 'active', seq).swarm,
    }));
    send(2);
    expect(inline().swarmBySession.a.status).toBe('completed');
    expect(workbench().swarmBySession.a.status).toBe('completed');
    expect(container).toBeEmptyDOMElement();
    send(4);
    expect(await screen.findByTestId('swarm-capsule-bar')).toBeVisible();
    expect(inline().swarmBySession.a.status).toBe('active');
  });

  it('keeps a successful snapshot push ahead of a late transport rejection', async () => {
    const request = pendingSnapshot();
    await connect(() => request.promise);
    render(<AgentTaskPanel store={taskStore('a')} />);
    await act(async () => {
      push({ type: 'session_snapshot', snapshot: snapshot('a') });
      request.reject(new Error('late failure'));
    });
    expect(await screen.findByTestId('swarm-capsule-bar')).toBeVisible();
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();
  });

  it('keeps thread details and applies a host delta exactly once during a refresh', async () => {
    const thread = {
      threadId: 't', agentId: 'codex', chatSessionId: 'a', status: 'running',
      assistantText: 'a', activeBgTasks: ['job'], currentActivity: 'Reading',
    };
    const old = { ...snapshot('a'), threads: [thread] };
    const request = pendingSnapshot();
    const read = vi.fn().mockResolvedValueOnce(old).mockReturnValue(request.promise);
    await connect(read);
    render(<AgentTaskPanel store={taskStore('a')} />);
    await screen.findByTestId('swarm-capsule-bar');
    expect(workbench().threadsBySession.a[0].currentActivity).toBe('Reading');
    const pending = getSessionSnapshot('a');
    await act(async () => {
      push({ type: 'thread_delta', chatSessionId: 'a', threadId: 't', text: 'b', deltaKind: 'assistant' });
      request.resolve(old);
      await pending;
    });
    expect(inline().threads.t.assistantText).toBe('ab');
    expect(workbench().threadsBySession.a[0]).toMatchObject({
      streamingText: 'ab', activeBgTasks: ['job'], currentActivity: 'Reading',
    });
  });

  it('replaces a disconnected reader even when both registrations are batched', async () => {
    const old = pendingSnapshot();
    await connect(() => old.promise);
    const { container } = render(<AgentTaskPanel store={taskStore('a')} />);
    const next = vi.fn(async (id: string) => snapshot(id, 'completed', 2));
    await act(async () => {
      await kernel.dispose();
      await connect(next);
    });
    await act(async () => { old.resolve(snapshot('a')); });
    expect(next).toHaveBeenCalledTimes(1);
    expect(inline().swarmBySession.a.status).toBe('completed');
    expect(workbench().swarmBySession.a.status).toBe('completed');
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps different views independent and does not accept a foreign response', async () => {
    const fromA = pendingSnapshot();
    await connect((id) => id === 'a' ? fromA.promise : Promise.resolve(snapshot(id, 'completed', 3)));
    const a = render(<AgentTaskPanel store={taskStore('a')} />);
    const b = render(<AgentTaskPanel store={taskStore('b')} />);
    await act(async () => { fromA.resolve(snapshot('b')); });
    expect(workbench().swarmBySession.b.status).toBe('completed');
    expect(inline().swarmBySession.b.status).toBe('completed');
    expect(workbench().swarmBySession.a).toBeUndefined();
    expect(inline().swarmBySession.a).toBeUndefined();
    expect(a.container).toBeEmptyDOMElement();
    expect(b.container).toBeEmptyDOMElement();
    b.unmount();
    expect(workbench().activeSessionId).toBe('a');
  });

  it('keeps workspace leases scoped to bound panes while another pane is active', async () => {
    await connect(async (id) => ({ ...snapshot(id), fileLeases: [] }));
    render(<AgentTaskPanel store={taskStore('a')} />);
    const store = taskStore('b');
    const other = render(<AgentTaskPanel store={store} />);
    await act(async () => {});
    other.rerender(<StreamPreferencesProvider suspended><AgentTaskPanel store={store} /></StreamPreferencesProvider>);
    expect(workbench().activeSessionId).toBe('a');
    act(() => push({
      type: 'file_leases_updated', rootPath: '/demo/b',
      leases: [{ rootPath: '/demo/b', holderAgentId: 'codex', patterns: ['src/*'] }],
    }));
    expect(workbench().leasesBySession.b).toHaveLength(1);
    expect(workbench().leasesBySession.a).toEqual([]);
  });

  it('drops obsolete approvals on an authoritative empty list, retaining new events and other chats', async () => {
    const stale = {
      threadId: 'obsolete', agentId: 'codex', chatSessionId: 'a', status: 'waiting_approval',
      pendingApproval: { requestId: 'old', toolName: 'Read' },
    };
    const request = pendingSnapshot();
    const read = vi.fn().mockResolvedValueOnce({ ...snapshot('a'), threads: [stale] })
      .mockReturnValue(request.promise);
    await connect(read);
    render(<AgentTaskPanel store={taskStore('a')} />);
    await screen.findByTestId('swarm-capsule-bar');
    expect(inline().threads.obsolete.pendingApproval?.requestId).toBe('old');
    const refresh = getSessionSnapshot('a');
    await act(async () => {
      for (const sid of ['a', 'b']) {
        push({ type: 'thread_updated', chatSessionId: sid, thread: {
          ...stale, chatSessionId: sid, threadId: 'new-' + sid,
        } });
      }
      request.resolve({ chatSessionId: 'a', threads: [] });
      await refresh;
    });
    expect(inline().sessionThreadOrder.a).toEqual(['new-a']);
    expect(inline().sessionThreadOrder.b).toEqual(['new-b']);
    expect(inline().threads.obsolete).toBeUndefined();
    expect(workbench().threadsBySession.a.map((t) => t.threadId)).toEqual(['new-a']);
    expect(workbench().threadsBySession.b.map((t) => t.threadId)).toEqual(['new-b']);
  });

  it('recovers from synchronous adapter failures and invalid replies without clearing old data', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(snapshot('a'))
      .mockImplementationOnce(() => { throw new Error('adapter lost'); })
      .mockResolvedValueOnce({ ok: false, error: 'unavailable' })
      .mockResolvedValueOnce({ ...snapshot('a'), swarm: snapshot('b').swarm })
      .mockResolvedValueOnce({ ...snapshot('a'), workspaceBinding: snapshot('b').workspaceBinding })
      .mockResolvedValueOnce({ ...snapshot('a'), threads: [{ chatSessionId: 'b', threadId: 'wrong' }] })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(snapshot('a', 'completed', 2));
    await connect(read);
    const { container } = render(<AgentTaskPanel store={taskStore('a')} />);
    await screen.findByTestId('swarm-capsule-bar');
    for (let i = 0; i < 6; i++) {
      await act(async () => { expect(await getSessionSnapshot('a')).toBeNull(); });
      expect(screen.getByRole('status')).toHaveTextContent('加载失败');
      expect(inline().swarmBySession.a.status).toBe('active');
      expect(workbench().swarmBySession.a.status).toBe('active');
    }
    await act(async () => { await workbench().refreshSessionSnapshot('a'); });
    expect(container).toBeEmptyDOMElement();
    expect(read).toHaveBeenCalledTimes(8);
  });
});
