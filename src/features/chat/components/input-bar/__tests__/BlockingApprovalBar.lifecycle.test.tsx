import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { applyAgentMeshBackendEvent, registerAgentMeshHostBridge, resetAgentMeshStore } from '@/features/agent-mesh';
import { createChatStore } from '../../../core/store/createChatStore';
import { sessionManager } from '../../../core/session/sessionManager';
import { approvalEventHandler } from '../../../plugins/events/approval';
import { InputBarV2 } from '../InputBarV2';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/chat/readiness/readinessGate', () => ({
  resolveChatReadiness: vi.fn(async () => ({ ok: false, code: 'NO_MODEL' })),
  keepsTurnsWithoutChatModel: () => false,
  triggerOpenSettingsModels: vi.fn(),
}));
vi.mock('../../../utils/modelConfigSnapshot', () => ({
  loadModelConfigSnapshot: vi.fn(async () => ({ configs: [], vendorConfigs: [], assignments: {} })),
  invalidateModelConfigSnapshot: vi.fn(),
}));
vi.mock('@/hooks/usePdfProcessingProgress', () => ({ usePdfProcessingProgress: vi.fn() }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false, dropZoneProps: {} }),
}));
vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({ isMobile: false, isFullscreenContent: false }),
}));
vi.mock('@/contexts/DialogControlContext', () => ({
  useDialogControl: () => ({ availableMcpServers: [], selectedMcpServers: [], setSelectedMcpServers: vi.fn() }),
}));
vi.mock('../../../skills/hooks/useLoadedSkills', () => ({
  useLoadedSkills: () => ({ loadedSkillIds: new Set<string>() }),
}));

type Store = ReturnType<typeof createChatStore>;
const stores = new Map<string, Store>();
const command = 'chat_v2_tool_approval_respond';
const decisions = () => vi.mocked(invoke).mock.calls.filter(([name]) => name === command).map(([, data]) => data);
function createSession(id: string) {
  const store = createChatStore(id);
  stores.set(id, store);
  store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: 'message', inputValue: 'Alpha 123 β' });
  return store;
}
function begin(store: Store, id: string, source = 'reader-A') {
  act(() => {
    approvalEventHandler.onStart(store.getState(), 'message', {
      toolCallId: id, toolName: 'mcp_preview', sensitivity: 'medium', permissionPreset: 'cautious',
      arguments: { _serverId: source, path: 'examples/' + id + '.md' },
      description: '', timeoutSeconds: 60, expiresAt: Date.now() + 60000,
    });
  });
}
function end(store: Store, id: string, approved: boolean) {
  act(() => {
    approvalEventHandler.onEnd(store.getState(), 'approval_' + id, { toolCallId: id, approved });
  });
}
const composer = (store: Store) => <InputBarV2 store={store} availableModels={[]} />;
const approve = () => screen.findByRole('button', { name: '本次允许' });
const reject = () => screen.findByRole('button', { name: '本次拒绝' });

beforeEach(() => {
  const lookup = vi.spyOn(sessionManager, 'get').mockImplementation(key => stores.get(key));
  return () => lookup.mockRestore();
});

afterEach(() => {
  cleanup();
  registerAgentMeshHostBridge(null);
  resetAgentMeshStore();
  for (const store of stores.values()) store.getState().disposeRuntimeTimers();
  stores.clear();
  vi.mocked(invoke).mockReset().mockResolvedValue([]);
  vi.clearAllMocks();
});

describe('tool approval through the real composer and queue', () => {
  it('routes two simultaneously mounted prompts with the same name and ID to their respective adapters', async () => {
    const store = createSession('dual');
    const reply = vi.fn(async () => ({ delivered: true }));
    registerAgentMeshHostBridge({ respondApproval: reply });
    applyAgentMeshBackendEvent({ type: 'turn_started', thread: {
      threadId: 'mock-thread', chatSessionId: 'dual', agentId: 'demo', agentName: 'Demo',
      rootPath: '/example', status: 'waiting_approval', assistantText: '', toolCalls: [],
      childSubagents: [], activeBgTaskCount: 0, diffSummary: null, humanControlled: false,
      createdAt: 1, updatedAt: 1,
      pendingApproval: {
        requestId: 'shared', threadId: 'mock-thread', toolName: 'mcp_preview',
        targetPath: 'other/notes.md', command: 'demoPreview  A', requestedAt: 1,
      },
    } });
    render(composer(store));
    const external = await screen.findByTestId('external-cli-approval-deny');
    external.focus();
    begin(store, 'shared');
    expect(await approve()).toBeEnabled();
    expect(external).toHaveFocus();
    await userEvent.setup().keyboard('{Escape}');
    expect(reply).toHaveBeenCalledExactlyOnceWith({ threadId: 'mock-thread', requestId: 'shared', decision: 'deny' });
    expect(decisions()).toHaveLength(0);
    await act(async () => { fireEvent.click(await approve()); });
    expect(decisions()).toEqual([expect.objectContaining({
      sessionId: 'dual', toolCallId: 'shared', approved: true, arguments: { _serverId: 'reader-A', path: 'examples/shared.md' },
    })]);
  });

  it('restores the original draft selection after a keyboard decision', async () => {
    const user = userEvent.setup();
    const store = createSession('draft');
    render(composer(store));
    const editor = screen.getByTestId('input-bar-v2-textarea') as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(10, 11);
    begin(store, 'A');
    (await approve()).focus();
    await user.keyboard('{Enter}');
    expect(decisions()).toEqual([expect.objectContaining({
      approved: true, toolCallId: 'A', sessionId: 'draft', remember: false, rememberSession: false,
    })]);
    end(store, 'A', true);
    await waitFor(() => expect(editor).toHaveFocus());
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([10, 11]);
    await user.keyboard('C');
    expect(editor.value).toBe('Alpha 123 C');
  });

  it('does not approve with the IME confirmation Enter that follows a draft losing focus', async () => {
    const store = createSession('composing');
    render(composer(store));
    const editor = screen.getByTestId('input-bar-v2-textarea');
    editor.focus();
    fireEvent.compositionStart(editor);
    // Chromium ends the draft composition as focus moves to the approval.
    editor.addEventListener('blur', () => fireEvent.compositionEnd(editor), { once: true });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      begin(store, 'ime');
      expect(await approve()).toHaveFocus();
      const user = userEvent.setup();
      await user.keyboard('{Enter}');
      expect(decisions()).toHaveLength(0);
      clock.mockReturnValue(now + 200);
      await user.keyboard('{Enter}');
      expect(decisions()).toEqual([expect.objectContaining({ toolCallId: 'ime', approved: true })]);
    } finally {
      clock.mockRestore();
    }
  });

  it('holds one response across a session switch and separates the next queued request', async () => {
    let finish!: () => void;
    vi.mocked(invoke).mockImplementation(name => name === command
      ? new Promise<void>(resolve => { finish = resolve; }) : Promise.resolve([]));
    const a = createSession('left');
    const b = createSession('right');
    const view = render(composer(a));
    begin(a, 'A');
    begin(a, 'B', 'reader-B');
    const old = await approve();
    fireEvent.click(old);
    fireEvent.click(old);
    expect(decisions()).toHaveLength(1);
    view.rerender(composer(b));
    begin(b, 'A', 'reader-C');
    expect(await approve()).toBeEnabled();
    view.rerender(composer(a));
    expect(await approve()).toBeDisabled();
    end(a, 'A', true);
    await screen.findByText('reader-B · Preview');
    fireEvent.click(old);
    // The OS can retarget the second click of a double-click to the new DOM.
    fireEvent.click(await approve(), { detail: 2 });
    expect(decisions()).toHaveLength(1);
    await act(async () => finish());
    expect(await reject()).toBeEnabled();
    fireEvent.keyDown(await reject(), { key: 'Escape' });
    expect(decisions()).toHaveLength(2);
    expect(decisions()[1]).toMatchObject({
      toolCallId: 'B', sessionId: 'left', approved: false, reason: 'user_rejected',
      arguments: { _serverId: 'reader-B', path: 'examples/B.md' },
    });
    await act(async () => finish());
    end(a, 'B', false);
    await waitFor(() => expect(a.getState().pendingBlockingInteraction).toBeNull());
    expect(b.getState().pendingBlockingInteraction).toMatchObject({ toolCallId: 'A' });
  });

  it('leaves an independently focused control and a changed draft alone', async () => {
    const store = createSession('other-focus');
    render(<><button type="button">Outside</button>{composer(store)}</>);
    const editor = screen.getByTestId('input-bar-v2-textarea') as HTMLTextAreaElement;
    editor.focus();
    begin(store, 'first');
    await approve();
    const outside = screen.getByRole('button', { name: 'Outside' });
    outside.focus();
    end(store, 'first', false);
    await waitFor(() => expect(store.getState().pendingBlockingInteraction).toBeNull());
    expect(outside).toHaveFocus();
    editor.focus();
    begin(store, 'second');
    await approve();
    act(() => store.setState({ inputValue: 'Later draft' }));
    end(store, 'second', false);
    await waitFor(() => expect(store.getState().pendingBlockingInteraction).toBeNull());
    expect(editor).toHaveValue('Later draft');
    expect(editor).not.toHaveFocus();
  });

  it('does not restore the old editor focus into another session with identical text', async () => {
    const a = createSession('a');
    const b = createSession('b');
    const view = render(composer(a));
    const editor = screen.getByTestId('input-bar-v2-textarea');
    editor.focus();
    begin(a, 'pending');
    expect(await approve()).toHaveFocus();
    await act(async () => view.rerender(composer(b)));
    expect(screen.getByTestId('input-bar-v2-textarea')).not.toHaveFocus();
    expect(a.getState().pendingBlockingInteraction).toMatchObject({ toolCallId: 'pending' });
  });

  it.each(['success', 'cancelled', 'error'] as const)('closes on %s and isolates a reused call ID from late expiry', async reason => {
    let fail!: (error: Error) => void;
    vi.mocked(invoke).mockImplementation(name => name === command
      ? new Promise<never>((_, rejectReply) => { fail = rejectReply; }) : Promise.resolve([]));
    const store = createSession('same-session');
    render(composer(store));
    begin(store, 'same');
    const old = await approve();
    fireEvent.click(old);
    act(() => store.getState().completeStream(reason));
    expect(screen.queryByRole('button', { name: '本次允许' })).toBeNull();
    act(() => store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: 'next-message' }));
    begin(store, 'same', 'reader-B');
    await screen.findByText('reader-B · Preview');
    await act(async () => fail(new Error('approval_expired')));
    expect(showGlobalNotification).not.toHaveBeenCalledWith('warning', expect.any(String), expect.any(String));
    expect(store.getState().pendingBlockingInteraction).toMatchObject({ arguments: { _serverId: 'reader-B' } });
    expect(await approve()).toBeEnabled();
  });
});
