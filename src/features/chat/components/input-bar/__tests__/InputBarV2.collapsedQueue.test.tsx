import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createChatStore } from '../../../core/store/createChatStore';
import { registerAgentMeshHostBridge, resetAgentMeshStore, useAgentMeshStore } from '@/features/agent-mesh';
import { InputBarV2 } from '../InputBarV2';
import { globalSessionDraftLru } from '../composerDraftAndPaste';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/hooks/usePdfProcessingProgress', () => ({ usePdfProcessingProgress: vi.fn() }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false, dropZoneProps: {} }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => [], convertFileSrc: (s: string) => s }));
vi.mock('@/contexts/DialogControlContext', () => ({
  useDialogControl: () => ({ availableMcpServers: [], selectedMcpServers: [], setSelectedMcpServers: vi.fn() }),
}));
vi.mock('@/features/chat/skills/hooks/useLoadedSkills', () => ({
  useLoadedSkills: () => ({ loadedSkillIds: new Set<string>() }),
}));

const models = [{ id: 'local', name: 'Local', model: 'local', vendorId: 'local', vendorName: 'Local' }];
type Store = ReturnType<typeof createChatStore>;
const stores: Store[] = [];
function queued(id: string, message = 'private correction') {
  const store = createChatStore(id);
  stores.push(store);
  store.setState({
    sessionStatus: 'streaming', isDataLoaded: true,
    chatParams: { ...store.getState().chatParams, modelId: models[0].id },
  });
  store.getState().enqueueMessage(message, [], []);
  return store;
}

let disconnect: (() => void) | undefined;
function externalTurn(id: string) {
  const threadId = 'original-thread';
  useAgentMeshStore.setState({
    threads: { [threadId]: {
      threadId, chatSessionId: id, agentId: 'codex', agentName: 'local', rootPath: '', status: 'running',
      assistantText: '', toolCalls: [], childSubagents: [], activeBgTaskCount: 0, pendingApproval: null,
      diffSummary: null, humanControlled: false, createdAt: 1, updatedAt: 1,
    } },
    sessionThreadOrder: { [id]: [threadId] },
  });
  let settle!: (receipt: { ok: boolean }) => void;
  const steer = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { settle = resolve; }));
  disconnect = registerAgentMeshHostBridge({ steerTurn: steer });
  return { steer, reply: (ok: boolean) => act(async () => { settle({ ok }); }) };
}

// jsdom reports a zero-height queue slot, just like the short-screen search layout.
const dock = (store: Store) => <InputBarV2 store={store} availableModels={models} />;
const opener = () => screen.getByTestId('open-message-queue');
const editor = () => screen.getByTestId('input-bar-v2-textarea');
function openQueue() {
  opener().focus();
  fireEvent.click(opener());
  return screen.getByRole('dialog');
}
function activate(dialog: HTMLElement, name: string) {
  const button = within(dialog).getByRole('button', { name });
  button.focus();
  fireEvent.click(button);
}

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.getState().disposeRuntimeTimers?.();
  disconnect?.();
  disconnect = undefined;
  resetAgentMeshStore();
  globalSessionDraftLru.clear();
  sessionStorage.clear();
});

it('announces a paused correction at the same count and restores this editor after retry', async () => {
  const store = queued('collapsed-retry');
  const { steer, reply } = externalTurn(store.getState().sessionId);
  const send = vi.fn();
  store.getState().setSendCallback(send);
  render(dock(store));
  const dialog = openQueue();
  activate(dialog, '引导');
  expect(opener()).toHaveAttribute('aria-expanded', 'true');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  expect(opener()).toHaveFocus();
  expect(opener()).toHaveAccessibleName(/查看未发送 \(1\).*正在提交引导/);
  await reply(false);
  await act(async () => { store.setState({ sessionStatus: 'idle' }); });
  expect(send).not.toHaveBeenCalled();
  expect(opener()).toHaveAccessibleName(/查看未发送 \(1\).*引导未送达.*暂停/);
  expect(opener()).toHaveTextContent('失败');
  expect(opener()).not.toHaveAccessibleName(/private correction/);
  const status = opener().parentElement!.querySelector('[role="status"]');
  expect(status).toHaveTextContent('已暂停排队');
  const retry = openQueue();
  expect(within(retry).getByRole('alert')).toHaveTextContent('private correction');
  activate(retry, '重试引导');
  act(() => { store.getState().clearQueue(); });
  expect(store.getState().queuedMessages[0].status).toBe('steering');
  await reply(true);
  expect(steer).toHaveBeenCalledTimes(2);
  expect(steer).toHaveBeenLastCalledWith(expect.objectContaining({
    threadId: 'original-thread', text: 'private correction', priority: 'correction',
  }));
  expect(send).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByTestId('open-message-queue')).toBeNull();
  expect(editor()).toHaveFocus();
});

it('keeps a late receipt and its focus in the originating session', async () => {
  const original = queued('collapsed-before');
  const other = queued('collapsed-after', 'another message');
  const { reply } = externalTurn(original.getState().sessionId);
  const view = render(dock(original));
  activate(openQueue(), '引导');
  view.rerender(dock(other));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(opener()).not.toHaveFocus();
  editor().focus();
  await reply(false);
  expect(editor()).toHaveFocus();
  expect(original.getState().queuedMessages[0].status).toBe('failed');
  expect(opener()).toHaveAccessibleName('查看未发送 (1)');
  expect(other.getState().queuedMessages[0].status).toBe('pending');
});

it('keeps the disclosure focused when the floating action row mounts and unmounts', () => {
  const store = queued('collapsed-reparent');
  externalTurn(store.getState().sessionId);
  render(dock(store));
  opener().focus();
  act(() => { store.getState().setInputValue('still writing'); });
  expect(within(screen.getByTestId('floating-preempt-bar')).getByTestId('open-message-queue')).toHaveFocus();
  act(() => { store.getState().setInputValue(''); });
  expect(screen.queryByTestId('floating-preempt-bar')).toBeNull();
  expect(opener()).toHaveFocus();
  act(() => { store.getState().clearQueue(); });
  expect(editor()).toHaveFocus();
});

it('does not steal focus after a rapid clear or reopen an old dialog on enqueue', () => {
  const store = queued('collapsed-clear');
  render(<><button>Other pane</button>{dock(store)}</>);
  openQueue();
  const other = screen.getByText('Other pane');
  other.focus();
  act(() => {
    store.getState().clearQueue();
    store.getState().clearQueue();
  });
  expect(other).toHaveFocus();
  act(() => { store.getState().enqueueMessage('replacement', [], []); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(other).toHaveFocus();
  expect(opener()).toHaveAttribute('aria-expanded', 'false');
});

it('exposes hidden save and compaction notices without including message text', () => {
  const store = queued('collapsed-notice');
  render(dock(store));
  act(() => { store.setState({ queueDraftSaveFailed: true, compactionInProgress: true }); });
  expect(opener()).toHaveAccessibleName(/当前无法保存排队内容/);
  act(() => { store.setState({ queueDraftSaveFailed: false }); });
  expect(opener()).toHaveAccessibleName(/压缩/);
  expect(opener()).not.toHaveAccessibleName(/private correction/);
  act(() => { store.setState({ compactionInProgress: false }); });
  expect(opener()).toHaveAccessibleName('查看未发送 (1)');
});
