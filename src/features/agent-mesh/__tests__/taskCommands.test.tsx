import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UiKernel } from '@/ui-kernel/kernel';
import agentMeshPlugin from '@/ui-plugins/official/agent-mesh';
import { ExternalCliApprovalBar } from '@/features/chat/components/input-bar/ExternalCliApprovalBar';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  agentMeshHost,
  getSessionSnapshot,
  resetAgentMeshStore,
  selectActiveExternalThreadForSession,
  selectActiveExternalThreadCount,
  selectPendingApprovalCount,
  SwarmCapsuleBar,
  useAgentMeshStore,
  useAgentMeshWorkbenchStore,
} from '@/features/agent-mesh';
import { SessionMeshStreamSection } from '../components/SessionMeshStreamSection';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const inline = useAgentMeshStore.getState;
const panel = useAgentMeshWorkbenchStore.getState;
const chatSessionId = 'session-a';
const threadId = 'latest';
const member = { chatSessionId, agentId: 'codex', rosterName: 'worker', threadId, status: 'waiting_approval' };
const approval = { threadId, requestId: 'A', requestedAt: 2, toolName: 'Preview', targetPath: '示例/a.txt' };
const thread = {
  ...member, pendingApproval: approval, rootPath: '/example', createdAt: 1, updatedAt: 2,
  childSubagents: [], activeBgTasks: [], timelineMode: 'headless',
};
const swarm = {
  session: { chatSessionId, status: 'active', headSeq: 1 }, members: [member], board: [],
};
const snapshot = { chatSessionId, threads: [thread], swarm };

let kernel: UiKernel;
let push: (event: unknown) => void;

function pending() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function connect(command: (method: string, input: Record<string, unknown>) => Promise<unknown>) {
  kernel = new UiKernel({
    invoke: (_name, payload) => {
      const { method, args } = payload as { method: string; args: [Record<string, unknown>] };
      return method === 'getSessionSnapshot' ? Promise.resolve(snapshot) : command(method, args[0]);
    },
    events: { listen: async (_name, handler) => { push = handler; return () => {}; } },
  });
  await kernel.install(agentMeshPlugin, { origin: 'builtin' });
  await getSessionSnapshot(chatSessionId);
}

function Composer() {
  const active = useAgentMeshStore((s) => selectActiveExternalThreadForSession(s, chatSessionId));
  return active && <ExternalCliApprovalBar thread={active} />;
}

function currentMember() {
  return panel().membersBySession[chatSessionId][0];
}

afterEach(async () => {
  cleanup();
  await kernel.dispose();
  resetAgentMeshStore();
  panel().resetStoreForTests();
  vi.clearAllMocks();
});

describe('external task controls through the registered UI port', () => {
  it('keeps native approvals accessible when a later headless thread is running', async () => {
    await connect(vi.fn());
    push({ type: 'session_snapshot', snapshot: { ...snapshot, threads: [
      { ...thread, timelineMode: 'native_chat' },
      { ...thread, threadId: 'second', status: 'running', pendingApproval: null },
    ] } });
    render(<Composer />);
    expect(screen.queryByTestId('external-cli-approval-bar')).toHaveTextContent(approval.toolName);
    expect(selectPendingApprovalCount(panel())).toBe(1);
  });

  it('shares a pending decision across the card, composer, duplicate event, snapshot and remount', async () => {
    const answer = pending();
    const command = vi.fn(() => answer.promise);
    await connect(command);
    const first = render(<><SessionMeshStreamSection sessionId={chatSessionId} /><Composer /></>);
    fireEvent.click(await screen.findByTestId('external-approval-allow-once'));
    fireEvent.click(screen.getByTestId('external-cli-approval-deny'));
    first.unmount();
    push({ type: 'approval_requested', chatSessionId, threadId, approval });
    await getSessionSnapshot(chatSessionId);
    render(<><SessionMeshStreamSection sessionId={chatSessionId} /><Composer /></>);
    const deny = await screen.findByTestId('external-approval-deny');
    expect(deny).toBeDisabled();
    expect(screen.getByTestId('external-cli-approval-deny')).toBeDisabled();
    expect(command).toHaveBeenCalledExactlyOnceWith('respondApproval', { threadId, requestId: 'A', decision: 'allow_once' });
    await act(async () => answer.resolve({ threadId, delivered: false }));
    expect(deny).toBeEnabled();
    expect(inline().threads[threadId].pendingApproval).toMatchObject(approval);
  });

  it('isolates a replaced request even if its ID was reused while a decision was in flight', async () => {
    const answer = pending();
    const command = vi.fn(() => answer.promise);
    await connect(command);
    render(<SessionMeshStreamSection sessionId={chatSessionId} />);
    const old = await screen.findByTestId('external-approval-allow-once');
    fireEvent.click(old);
    const replacement = { ...approval, requestedAt: 3, targetPath: '示例/b.txt' };
    act(() => push({ type: 'approval_requested', chatSessionId, threadId, approval: replacement }));
    expect(old.isConnected).toBe(false);
    const deny = screen.getByTestId('external-approval-deny');
    expect(deny).toBeEnabled();
    fireEvent.click(deny, { detail: 2 });
    fireEvent.keyDown(deny, { key: 'Escape', isComposing: true });
    expect(command).toHaveBeenCalledTimes(1);
    await act(async () => answer.resolve({ threadId, delivered: true }));
    expect(inline().threads[threadId].pendingApproval).toMatchObject(replacement);
    expect(showGlobalNotification).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(deny, { key: 'Escape' }); });
    expect(command).toHaveBeenLastCalledWith('respondApproval', { threadId, requestId: 'A', decision: 'deny' });
    expect(currentMember().status).toBe('working');
    expect(selectPendingApprovalCount(panel())).toBe(0);
  });

  it('stops only the assigned thread, never the first historical row for that roster', async () => {
    const command = vi.fn(async () => ({ interruptedThreadIds: [threadId] }));
    await connect(command);
    const old = { ...thread, threadId: 'old', status: 'idle', pendingApproval: null };
    push({ type: 'session_snapshot', snapshot: { ...snapshot, threads: [old, thread] } });
    await panel().interruptMember(member);
    expect(command).toHaveBeenCalledExactlyOnceWith('interruptTurn', {
      chatSessionId, threadId, reason: 'user_interrupt',
    });
    expect(panel().threadsBySession[chatSessionId].map(t => t.status)).toEqual(['idle', 'stopped']);
    expect(currentMember().status).toBe('stopped');
    expect(inline().threads[threadId]).toMatchObject({ status: 'stopped', pendingApproval: null });
    expect(selectPendingApprovalCount(panel())).toBe(0);
  });

  it('does not silently discard a pending request for an empty or disconnected stop receipt', async () => {
    await connect(async () => ({ interruptedThreadIds: [] }));
    render(<SessionMeshStreamSection sessionId={chatSessionId} />);
    const stop = await screen.findByTestId('external-turn-interrupt-btn');
    await act(async () => { fireEvent.click(stop); });
    expect(inline().threads[threadId].status).toBe('waiting_approval');
    expect(screen.getByRole('alert')).toBeVisible();
    await act(async () => { await kernel.dispose(); fireEvent.click(stop); });
    expect(inline().threads[threadId].pendingApproval).toMatchObject(approval);
    expect(selectPendingApprovalCount(panel())).toBe(1);
  });

  it('leaves a newer turn intact after a slow stop, including a fresh approval', async () => {
    const answer = pending();
    await connect(() => answer.promise);
    const stop = agentMeshHost.interruptTurn({ chatSessionId, threadId });
    const replacement = { ...approval, requestId: 'B', requestedAt: 4 };
    push({ type: 'thread_updated', chatSessionId, thread: { ...thread, pendingApproval: replacement, updatedAt: 4 } });
    answer.resolve({ interruptedThreadIds: [threadId] });
    await stop;
    expect(inline().threads[threadId].pendingApproval).toMatchObject(replacement);
    expect(selectPendingApprovalCount(panel())).toBe(1);
  });

  it('keeps a failed pause local, preserving completion and the other session', async () => {
    const answer = pending();
    const command = vi.fn(() => answer.promise);
    await connect(command);
    const other = 'session-b';
    const first = render(<SwarmCapsuleBar sessionId={chatSessionId} />);
    const second = render(<SwarmCapsuleBar sessionId={chatSessionId} />);
    const pause = (view: typeof first) => within(view.container).getByTestId('swarm-capsule-toggle-pause');
    fireEvent.click(pause(first));
    fireEvent.click(pause(second));
    act(() => {
      push({ type: 'swarm_updated', chatSessionId: other, swarm: { session: { chatSessionId: other, status: 'paused' } } });
      push({ type: 'swarm_updated', chatSessionId, swarm: { session: { chatSessionId, status: 'completed', headSeq: 9 } } });
    });
    await act(async () => answer.reject(new Error('private host diagnostics')));
    expect(command).toHaveBeenCalledExactlyOnceWith('swarmControl', { chatSessionId, action: 'pause' });
    expect(panel().swarmBySession[other].status).toBe('paused');
    expect(panel().swarmBySession[chatSessionId].status).toBe('completed');
    expect(first.container).toBeEmptyDOMElement();
  });

  it('does not overwrite an authoritative takeover or an unrelated session when an RPC fails', async () => {
    const answer = pending();
    await connect(() => answer.promise);
    const result = panel().toggleHumanTakeover({ ...member, humanControlled: true });
    push({ type: 'thread_updated', chatSessionId, thread: { ...thread, humanControlled: true } });
    push({ type: 'thread_updated', chatSessionId: 'other', thread: { ...thread, chatSessionId: 'other', threadId: 't2', status: 'running', pendingApproval: null } });
    answer.reject(new Error('offline'));
    await expect(result).rejects.toThrow();
    expect(panel().threadsBySession[chatSessionId][0].humanControlled).toBe(true);
    expect(panel().threadsBySession.other[0].status).toBe('running');
  });

  it('keeps the original owner on a refused inline takeover and exposes a retry', async () => {
    await connect(async () => ({ ok: false }));
    render(<SessionMeshStreamSection sessionId={chatSessionId} />);
    const button = await screen.findByTestId('external-turn-takeover-btn');
    await act(async () => fireEvent.click(button));
    expect(inline().threads[threadId].humanControlled).toBeFalsy();
    expect(showGlobalNotification).toHaveBeenCalledWith('error', expect.any(String));
    expect(button).toBeEnabled();
  });

  it('retains an authoritative takeover on a late transport error', async () => {
    const answer = pending();
    await connect(() => answer.promise);
    const operation = agentMeshHost.setHumanControlled({ chatSessionId, threadId, humanControlled: true });
    push({ type: 'thread_updated', chatSessionId, thread: { ...thread, humanControlled: true } });
    answer.reject(new Error('offline'));
    await expect(operation).rejects.toThrow();
    expect(inline().threads[threadId].humanControlled).toBe(true);
  });

  it('never applies a takeover to every assignment using an old host roster event', async () => {
    await connect(vi.fn());
    const old = { ...thread, threadId: 'old', status: 'idle', pendingApproval: null, humanControlled: false };
    push({ type: 'session_snapshot', snapshot: { ...snapshot, threads: [old, thread] } });
    push({ type: 'human_controlled_changed', chatSessionId, target: '@worker', humanControlled: true });
    expect(inline().threads.old.humanControlled).toBe(false);
    expect(inline().threads[threadId].humanControlled).toBe(true);
  });

  it('stops an independent task even if another swarm fails, without inventing success', async () => {
    const command = vi.fn(async (method: string) => {
      if (method === 'swarmControl') throw new Error('offline');
      return { interruptedThreadIds: ['second'] };
    });
    await connect(command);
    const other = { ...thread, chatSessionId: 'other', threadId: 'second', status: 'running', pendingApproval: null };
    push({ type: 'thread_updated', chatSessionId: 'other', thread: other });
    await expect(panel().emergencyStopAllExternal()).rejects.toThrow();
    expect(command).toHaveBeenCalledTimes(2);
    expect(panel().swarmBySession[chatSessionId].status).toBe('active');
    expect(panel().threadsBySession[chatSessionId][0].pendingApproval).toMatchObject(approval);
    expect(panel().threadsBySession.other[0].status).toBe('stopped');
  });

  it('uses a single swarm stop and ignores responses superseded by a new turn', async () => {
    const response = pending();
    const command = vi.fn(() => response.promise);
    await connect(command);
    const stopped = panel().emergencyStopAllExternal();
    expect(panel().threadsBySession[chatSessionId][0].status).toBe('waiting_approval');
    push({ type: 'thread_updated', chatSessionId, thread: { ...thread, status: 'running', pendingApproval: null } });
    response.resolve({ session: { ...swarm.session, status: 'paused' }, interruptedThreadIds: [threadId] });
    await expect(stopped).resolves.toBe(1);
    expect(command).toHaveBeenCalledExactlyOnceWith('swarmControl', { action: 'emergency_stop_all', chatSessionId });
    expect(panel().threadsBySession[chatSessionId][0].status).toBe('running');
  });

  it('does not resume a tripped circuit on a missing receipt or roll back concurrent events', async () => {
    const answer = pending();
    await connect(() => answer.promise);
    panel().applySessionSnapshot(chatSessionId, {
      session: { ...swarm.session, status: 'paused', circuitBreakerTripped: true, headSeq: 2 },
    });
    const reset = panel().resumeCircuitBreaker(chatSessionId);
    panel().applySessionSnapshot('other', { session: { chatSessionId: 'other', status: 'paused' } });
    answer.resolve(undefined);
    await expect(reset).rejects.toThrow();
    expect(panel().swarmBySession[chatSessionId].circuitBreakerTripped).toBe(true);
    expect(panel().swarmBySession.other.status).toBe('paused');
  });

  it('drops terminal approvals and never duplicates a thread into the foreground session', async () => {
    await connect(vi.fn());
    panel().setActiveSessionId('other');
    push({ type: 'thread_updated', thread: { ...thread, status: 'stopped' } });
    expect(selectPendingApprovalCount(panel())).toBe(0);
    expect(selectActiveExternalThreadCount(panel())).toBe(0);
    expect(panel().threadsBySession.other).toBeUndefined();
    expect(inline().threads[threadId].pendingApproval).toBeNull();
    expect(currentMember().status).toBe('stopped');
  });
});
