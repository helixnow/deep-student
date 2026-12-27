import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatStore } from '../../../core/store/createChatStore';
import { readUnsentDrafts } from '../../../core/store/queueDraftStorage';
import { DsDialog } from '@/components/ui/DsDialog';
import { QueuedMessageStack } from '../QueuedMessageStack';

const bridge = vi.hoisted(() => ({
  thread: 'original' as string | null,
  steer: vi.fn<(request: { text: string }) => Promise<boolean>>(),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/agent-mesh', () => ({
  selectActiveExternalThreadForSession: () => bridge.thread ? { threadId: bridge.thread } : null,
  useAgentMeshStore: Object.assign((select: (state: object) => unknown) => select({}), { getState: () => ({}) }),
  steerTurn: bridge.steer,
}));

function holdSteer() {
  let resolve!: (ok: boolean) => void;
  const receipt = new Promise<boolean>(r => { resolve = r; });
  bridge.steer.mockReturnValueOnce(receipt);
  return resolve;
}

function start(id: string, ...messages: string[]) {
  const store = createChatStore(id);
  store.setState({ sessionStatus: 'streaming' });
  for (const text of messages) store.getState().enqueueMessage(text, [], []);
  const view = render(<QueuedMessageStack store={store} allowSteer />);
  return { store, view };
}

const steer = (text: string) => screen.getByRole('button', { name: '引导', description: text });

afterEach(() => {
  bridge.steer.mockReset();
  bridge.thread = 'original';
});

describe('queued guidance receipts', () => {
  it.each([true, false])('keeps the reopened session drafts intact after a retired receipt (%s)', async ok => {
    const id = 'retired-guide-' + ok;
    const { store, view } = start(id, 'old guidance');
    const settle = holdSteer();
    fireEvent.click(steer('old guidance'));
    const other = createChatStore('other-' + id);
    view.rerender(<QueuedMessageStack store={other} allowSteer />);
    store.getState().disposeRuntimeTimers?.();
    const fresh = createChatStore(id);
    view.rerender(<QueuedMessageStack store={fresh} allowSteer />);
    const old = fresh.getState().unsentDrafts[0];
    expect(old.content).toBe('old guidance');
    act(() => {
      fresh.getState().removeQueued(old.id);
      fresh.getState().retainUnsentDraft('new draft', [], []);
    });
    await act(async () => { settle(ok); });
    expect(bridge.steer).toHaveBeenCalledTimes(1);
    expect(fresh.getState().unsentDrafts.map(item => item.content)).toEqual(['new draft']);
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['new draft']);
    expect(readUnsentDrafts(other.getState().sessionId)).toEqual([]);
  });

  it.each(['replacement', null])('does not reroute a click rendered for the original thread to %s', thread => {
    const { store } = start('reroute-' + thread, 'do not redirect');
    const abort = vi.fn();
    store.setState({ abortStream: abort });
    const button = steer('do not redirect');
    bridge.thread = thread;
    fireEvent.click(button);
    expect(bridge.steer).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(store.getState().queuedMessages).toMatchObject([{ content: 'do not redirect', status: 'pending' }]);
    expect(store.getState().queuedMessages[0].steered).toBeUndefined();
  });

  it('keeps a different in-flight correction recoverable if clear is used during an error', async () => {
    const { store } = start('guidance-clear', 'failed', 'in flight', 'ordinary');
    bridge.steer.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(steer('failed')); });
    const settle = holdSteer();
    fireEvent.click(steer('in flight'));
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '全部清空' }));
    await act(async () => { settle(false); });
    expect(store.getState().queuedMessages).toMatchObject([{ content: 'in flight', status: 'failed' }]);
    expect(readUnsentDrafts('guidance-clear').map(item => item.content)).toEqual(['in flight']);
  });
});

describe('queue priority across async delivery', () => {
  it('waits for a non-head correction before a terminal event can release the next message', async () => {
    const { store } = start('guidance-priority', 'later', 'correction');
    const send = vi.fn();
    store.getState().setSendCallback(send);
    const settle = holdSteer();
    fireEvent.click(steer('correction'));
    act(() => { store.getState().completeStream('success'); });
    expect(send).not.toHaveBeenCalled();
    await act(async () => { settle(false); });
    expect(store.getState().queuedMessages.map(item => item.status)).toEqual(['pending', 'failed']);
    expect(send).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '跳过' })); });
    expect(send.mock.calls.map(call => call[0])).toEqual(['later']);
    store.getState().disposeRuntimeTimers?.();
  });

  it('does not unlock a live correction when a different local send fails after commit', async () => {
    bridge.thread = null;
    const { store, view } = start('guidance-after-commit', 'local', 'correction', 'tail');
    let reject!: () => void;
    store.getState().setSendCallback(async (...args) => {
      await store.getState().sendMessageWithIds(...args);
      await new Promise<void>((_, fail) => { reject = () => fail(new Error('refused')); });
    });
    await act(async () => { store.setState({ sessionStatus: 'idle' }); });
    bridge.thread = 'external';
    view.rerender(<QueuedMessageStack store={store} allowSteer={false} />);
    const settle = holdSteer();
    fireEvent.click(steer('correction'));
    await act(async () => { reject(); });
    expect(store.getState().unsentDrafts.map(item => item.content)).toEqual(['tail']);
    expect(screen.getByRole('button', { name: /取回排队消息.*correction/ })).toBeDisabled();
    await act(async () => { settle(true); });
    expect(store.getState().queuedMessages).toEqual([]);
    expect(readUnsentDrafts('guidance-after-commit').map(item => item.content)).toEqual(['tail']);
    store.getState().disposeRuntimeTimers?.();
  });
});

describe('queue keyboard focus', () => {
  it('keeps Tab in the dialog during the last correction and its retry', async () => {
    const store = createChatStore('queue-dialog-focus');
    store.setState({ sessionStatus: 'streaming' });
    store.getState().enqueueMessage('last correction', [], []);
    render(
      <DsDialog open onOpenChange={vi.fn()} aria-label="Queue">
        <QueuedMessageStack store={store} allowSteer />
      </DsDialog>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Queue' });
    const close = document.activeElement;
    expect(close).toHaveRole('button');
    for (const action of ['引导', '重试引导']) {
      const settle = holdSteer();
      const button = within(dialog).getByRole('button', { name: action });
      button.focus();
      fireEvent.click(button);
      expect(dialog).toHaveFocus();
      fireEvent.keyDown(dialog, { key: 'Tab' });
      expect(close).toHaveFocus();
      fireEvent.keyDown(close!, { key: 'Tab', shiftKey: true });
      expect(close).toHaveFocus();
      await act(async () => { settle(action === '重试引导'); });
    }
    expect(store.getState().queuedMessages).toHaveLength(0);
    expect(bridge.steer).toHaveBeenCalledTimes(2);
    store.getState().disposeRuntimeTimers?.();
  });

  it('focuses only its own composer on recall and protects uncommitted composition text', () => {
    const store = createChatStore('queue-composition');
    store.getState().enqueueMessage('待编辑', [], []);
    const view = render(<>
      <div data-slot="composer-text-viewport"><textarea aria-label="another session" /></div>
      <div className="chat-queue-slot"><QueuedMessageStack store={store} allowSteer={false} /></div>
      <div><div data-slot="composer-text-viewport"><textarea aria-label="this session" /></div></div>
    </>);
    const field = view.getByRole('textbox', { name: 'this session' });
    const recall = view.getByRole('button', { name: /取回排队消息.*待编辑/ });
    field.focus();
    fireEvent.compositionStart(field);
    fireEvent.change(field, { target: { value: '候选词' } });
    fireEvent.click(recall);
    expect(store.getState().queuedMessages).toHaveLength(1);
    expect(field).toHaveValue('候选词');
    fireEvent.compositionEnd(field);
    fireEvent.change(field, { target: { value: '' } });
    recall.focus();
    fireEvent.click(recall);
    expect(store.getState().inputValue).toBe('待编辑');
    expect(field).toHaveFocus();
  });

  it('keeps keyboard focus on an adjacent non-destructive control when deleting', () => {
    const { store } = start('queue-delete-focus', 'A', 'B', 'C');
    const remove = (description: string) => {
      const button = screen.getByRole('button', { name: '删除', description });
      button.focus();
      fireEvent.click(button);
    };
    remove('B');
    expect(screen.getByRole('button', { name: /取回排队消息.*C/ })).toHaveFocus();
    remove('C');
    expect(screen.getByRole('button', { name: /取回排队消息.*A/ })).toHaveFocus();
    expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['A']);
  });
});

describe('queue previews', () => {
  it('offers the full clamped text without sending or recalling over the current input', () => {
    const text = '第一段\n' + 'x'.repeat(800) + ' 🧩 end';
    const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(40);
    const scroll = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return this.textContent === text ? 240 : 40;
    });
    try {
      const { store } = start('preview-long-text', text, 'short');
      store.getState().setInputValue('still typing');
      const expand = screen.getByRole('button', { name: '展开全文' });
      expect(expand).toHaveAttribute('aria-expanded', 'false');
      expect(expand.closest('button button')).toBeNull();
      expand.focus();
      fireEvent.click(expand);
      const collapse = screen.getByRole('button', { name: '收起' });
      expect(collapse).toHaveFocus();
      expect(collapse).toHaveAttribute('aria-expanded', 'true');
      const region = document.getElementById(collapse.getAttribute('aria-controls')!);
      expect(region).toBeVisible();
      expect(region?.textContent).toBe(text);
      expect(region?.closest('button')).toBeNull();
      fireEvent.click(collapse);
      expect(expand).toHaveAttribute('aria-expanded', 'false');
      expect(store.getState().inputValue).toBe('still typing');
      expect(store.getState().queuedMessages.map(q => q.content)).toEqual([text, 'short']);
      expect(bridge.steer).not.toHaveBeenCalled();
    } finally {
      scroll.mockRestore();
      height.mockRestore();
    }
  });

  it('identifies the failed message when it is not at the head and several items have similar names', async () => {
    start('queue-error-identify', 'lesson 1', 'lesson 2');
    bridge.steer.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { fireEvent.click(steer('lesson 2')); });
    const bar = within(screen.getByRole('alert'));
    expect(bar.getByRole('button', { name: '跳过' })).toHaveAccessibleDescription(/lesson 2/);
    expect(bar.getByRole('button', { name: '重试引导' })).toHaveAccessibleDescription(/lesson 2/);
    expect(bar.getByRole('button', { name: '作为普通消息排队' })).toHaveAccessibleDescription(/lesson 2/);
    expect(bar.getByText(/lesson 2/)).toBeVisible();
  });
});

describe('recovery actions during the delivery delay', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([0, 350])('does not release the remaining queue while editing a recalled failure at %i ms', async delay => {
    vi.useFakeTimers();
    bridge.thread = null;
    const { store } = start('queue-edit-delay-' + delay, 'original', 'following');
    const send = vi.fn().mockRejectedValueOnce(new Error('offline'));
    store.getState().setSendCallback(send);
    await act(async () => { store.setState({ sessionStatus: 'idle' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
    fireEvent.click(screen.getByRole('button', { name: /取回排队消息.*original/ }));
    expect(store.getState().inputValue).toBe('original');
    store.getState().setInputValue('editing');
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(send.mock.calls.map(call => call[0])).toEqual(['original']);
    expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['following']);
    await act(async () => {
      store.getState().setInputValue('');
      store.getState().enqueueMessage('edit confirmed', [], []);
      await store.getState().maybeDequeue();
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(send.mock.calls.map(call => call[0])).toEqual(['original', 'following', 'edit confirmed']);
    store.getState().disposeRuntimeTimers?.();
  });
});

describe('keyboard recovery from queue errors', () => {
  it.each([
    ['重试', 'waiting'],
    ['跳过', 'tail'],
    ['全部清空', 'manual'],
  ])('moves focus after %s to a control that survives the immediate dequeue', async (action, expected) => {
    bridge.thread = null;
    const { store } = start('keyboard-recovery-' + action, 'failed', 'waiting', 'tail');
    const send = vi.fn().mockRejectedValueOnce(new Error('offline'));
    store.getState().setSendCallback(send);
    await act(async () => {
      store.getState().retainUnsentDraft('manual', [], []);
      store.setState({ sessionStatus: 'idle' });
    });
    const button = within(screen.getByRole('alert')).getByRole('button', { name: action });
    button.focus();
    await act(async () => { fireEvent.click(button); });
    const next = within(screen.getByRole('group', { name: expected })).getAllByRole('button')[0];
    expect(next).toHaveFocus();
    expect(store.getState().inputValue).toBe('');
    expect(send.mock.calls.map(call => call[0])).toEqual(
      action === '全部清空' ? ['failed'] : ['failed', action === '重试' ? 'failed' : 'waiting'],
    );
    store.getState().disposeRuntimeTimers?.();
  });
});

describe('overlapping recovery controls', () => {
  it('cannot skip a correction that has already been reserved by a retry', async () => {
    const { store } = start('recovery-reservation', 'correction', 'next');
    bridge.steer.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(steer('correction')); });
    const bar = within(screen.getByRole('alert'));
    const retry = bar.getByRole('button', { name: '重试引导' });
    const skip = bar.getByRole('button', { name: '跳过' });
    const settle = holdSteer();
    act(() => {
      fireEvent.click(retry);
      fireEvent.click(skip);
    });
    expect(bridge.steer).toHaveBeenCalledTimes(2);
    expect(store.getState().queuedMessages.map(item => item.status)).toEqual(['steering', 'pending']);
    await act(async () => { settle(false); });
    expect(store.getState().queuedMessages.map(item => item.status)).toEqual(['failed', 'pending']);
    expect(readUnsentDrafts('recovery-reservation').map(item => item.content)).toEqual(['correction', 'next']);
    store.getState().disposeRuntimeTimers?.();
  });
});

it('ignores a queued delete click from before a correction was reserved', async () => {
  const { store } = start('reserve-before-delete', 'correct me');
  const guide = steer('correct me');
  const remove = screen.getByRole('button', { name: '删除' });
  const settle = holdSteer();
  act(() => {
    fireEvent.click(guide);
    fireEvent.click(remove);
  });
  await act(async () => { settle(false); });
  expect(store.getState().queuedMessages).toMatchObject([{ content: 'correct me', status: 'failed' }]);
  expect(readUnsentDrafts('reserve-before-delete').map(item => item.content)).toEqual(['correct me']);
  store.getState().disposeRuntimeTimers?.();
});
