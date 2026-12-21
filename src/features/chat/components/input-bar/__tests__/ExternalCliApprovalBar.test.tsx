import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyAgentMeshBackendEvent,
  registerAgentMeshHostBridge,
  resetAgentMeshStore,
  useAgentMeshStore,
  type MeshThreadState,
} from '@/features/agent-mesh';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ExternalCliApprovalBar } from '../ExternalCliApprovalBar';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const threadId = 'mock-reader';
const thread: MeshThreadState = {
  threadId, chatSessionId: 'sample', agentId: 'example', agentName: 'Demo Reader',
  rootPath: '/example', status: 'running', assistantText: '', toolCalls: [], childSubagents: [],
  activeBgTaskCount: 0, pendingApproval: null, diffSummary: null, humanControlled: false,
  createdAt: 1, updatedAt: 1,
};

function request(id: string) {
  applyAgentMeshBackendEvent({
    type: 'approval_requested', threadId, requestId: id, toolName: 'Preview',
    command: 'demoPreview  ' + id, targetPath: 'samples/练习-' + id + '.md', reason: '检查 ' + id,
  });
}

function Composer() {
  const current = useAgentMeshStore(state => state.threads[threadId]);
  return <ExternalCliApprovalBar thread={current} approval={current.pendingApproval} />;
}

function mount() {
  applyAgentMeshBackendEvent({ type: 'turn_started', thread });
  request('A');
  return render(<Composer />);
}

const once = () => screen.getByTestId('external-cli-approval-allow-once');
const deny = () => screen.getByTestId('external-cli-approval-deny');

afterEach(() => {
  cleanup();
  registerAgentMeshHostBridge(null);
  resetAgentMeshStore();
  vi.clearAllMocks();
});

describe('external approval in the composer', () => {
  it('detaches the previous button and displays the complete next target and command', async () => {
    const reply = vi.fn(async () => ({ delivered: true }));
    registerAgentMeshHostBridge({ respondApproval: reply });
    mount();
    const previous = once();
    act(() => request('B'));
    expect(screen.getByTestId('external-cli-approval-target').textContent).toContain('demoPreview  B');
    expect(screen.getByTestId('external-cli-approval-target')).toHaveTextContent('samples/练习-B.md');
    expect(screen.getByTestId('external-cli-approval-reason')).toHaveTextContent('检查 B');
    fireEvent.click(previous);
    fireEvent.click(once(), { detail: 2 });
    expect(reply).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(deny()); });
    expect(reply).toHaveBeenCalledExactlyOnceWith({ threadId, requestId: 'B', decision: 'deny' });
    expect(screen.queryByTestId('external-cli-approval-bar')).toBeNull();
  });

  it('does not deliver twice if the host acknowledges before the parent projection updates', async () => {
    const reply = vi.fn(async () => ({ delivered: true }));
    registerAgentMeshHostBridge({ respondApproval: reply });
    const approval = { requestId: 'A', threadId, toolName: 'Preview', requestedAt: 1 };
    const view = render(<ExternalCliApprovalBar thread={thread} approval={approval} />);
    const oldButton = once();
    await act(async () => { fireEvent.click(oldButton, { detail: 1 }); });
    view.rerender(<ExternalCliApprovalBar thread={thread} approval={approval} />);
    fireEvent.click(oldButton);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('external-cli-approval-bar')).toBeNull();
  });

  it('keeps the next decision independent of a late failure and ignores double submission', async () => {
    let finish!: (value: { delivered: boolean }) => void;
    const reply = vi.fn(async () => ({ delivered: true }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    registerAgentMeshHostBridge({ respondApproval: reply });
    mount();
    fireEvent.click(once());
    fireEvent.click(deny());
    expect(reply).toHaveBeenCalledTimes(1);
    act(() => request('B'));
    expect(deny()).toBeEnabled();
    await act(async () => finish({ delivered: false }));
    expect(showGlobalNotification).not.toHaveBeenCalled();
    fireEvent.keyDown(deny(), { key: 'Escape', isComposing: true });
    expect(reply).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.keyDown(deny(), { key: 'Escape' }); });
    expect(reply).toHaveBeenLastCalledWith({ threadId, requestId: 'B', decision: 'deny' });
  });

  it('retains a pending submission across a return to the same thread, then allows retry', async () => {
    let finish!: (value: { delivered: boolean }) => void;
    const reply = vi.fn(async () => ({ delivered: true }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    registerAgentMeshHostBridge({ respondApproval: reply });
    const view = mount();
    fireEvent.click(once());
    view.unmount();
    render(<Composer />);
    expect(once()).toBeDisabled();
    await act(async () => finish({ delivered: false }));
    await waitFor(() => expect(once()).toBeEnabled());
    await act(async () => { fireEvent.click(once()); });
    expect(reply).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('external-cli-approval-bar')).toBeNull();
  });

  it('keeps the next request when a prior acknowledgement succeeds late', async () => {
    let finish!: (value: { delivered: boolean }) => void;
    const reply = vi.fn(async () => ({ delivered: true }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    registerAgentMeshHostBridge({ respondApproval: reply });
    mount();
    fireEvent.click(once());
    act(() => request('B'));
    await act(async () => finish({ delivered: true }));
    expect(screen.getByTestId('external-cli-approval-target')).toHaveTextContent('samples/练习-B.md');
    expect(deny()).toBeEnabled();
    await act(async () => { fireEvent.click(deny()); });
    expect(reply).toHaveBeenLastCalledWith({ threadId, requestId: 'B', decision: 'deny' });
    expect(screen.queryByTestId('external-cli-approval-bar')).toBeNull();
  });

  it('keeps an undelivered decision actionable and settles exactly once on retry', async () => {
    const reply = vi.fn(async () => ({ delivered: true }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ delivered: false });
    registerAgentMeshHostBridge({ respondApproval: reply });
    mount();
    for (let i = 0; i < 2; ++i) {
      await act(async () => { fireEvent.click(deny()); });
      expect(showGlobalNotification).toHaveBeenCalledTimes(i + 1);
      expect(deny()).toBeEnabled();
    }
    await act(async () => { fireEvent.click(deny()); });
    expect(reply).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId('external-cli-approval-bar')).toBeNull();
  });

  it.each(['turn_interrupted', 'turn_settled', 'turn_error'] as const)('retires the action on %s', type => {
    const reply = vi.fn(async () => ({ delivered: true }));
    registerAgentMeshHostBridge({ respondApproval: reply });
    mount();
    const old = once();
    act(() => applyAgentMeshBackendEvent({ type, threadId }));
    fireEvent.click(old);
    expect(reply).not.toHaveBeenCalled();
    expect(screen.queryByTestId('external-cli-approval-bar')).toBeNull();
  });

  it('never pairs a stale approval prop with another thread', () => {
    const approval = { requestId: 'A', threadId: 'other', toolName: 'Preview', requestedAt: 1 };
    render(<ExternalCliApprovalBar thread={thread} approval={approval} />);
    expect(screen.queryByTestId('external-cli-approval-bar')).toBeNull();
  });
});
