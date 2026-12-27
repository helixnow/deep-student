import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, type StoreApi } from 'zustand';
import { describe, expect, it, vi } from 'vitest';
import type { ChatStore } from '../../../core/types/store';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { watchComposerEdits } from '@/shared/chat/composerEdits';
import { steerTurn } from '@/features/agent-mesh';
import { createChatStore } from '../../../core/store/createChatStore';
import { QueuedMessageStack } from '../QueuedMessageStack';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/agent-mesh', () => ({
  selectActiveExternalThreadForSession: () => ({ threadId: 'thread' }),
  useAgentMeshStore: Object.assign((select: (state: object) => unknown) => select({}), { getState: () => ({}) }),
  steerTurn: vi.fn(),
}));

function renderQueue(hasAttachment = false) {
  const recallToDraft = vi.fn();
  const store = createStore(() => ({
    sessionId: 'queued-session',
    inputValue: 'unfinished draft',
    attachments: [],
    queuedMessages: [{
      id: 'q1',
      content: 'pending message',
      status: 'pending',
      attachments: hasAttachment ? [{ name: 'data.pdf' }] : [],
      contextRefs: [],
    }],
    recallToDraft,
  })) as unknown as StoreApi<ChatStore>;
  render(<QueuedMessageStack store={store} allowSteer={false} />);
  return { store, recallToDraft };
}

describe('QueuedMessageStack', () => {
  it('keeps an occupied draft and permits recall after clearing it', () => {
    const { store, recallToDraft } = renderQueue();
    fireEvent.click(screen.getByText('pending message'));
    expect(showGlobalNotification).toHaveBeenCalledWith('info', expect.any(String));
    expect(recallToDraft).not.toHaveBeenCalled();
    expect(store.getState().inputValue).toBe('unfinished draft');
    expect(store.getState().queuedMessages).toHaveLength(1);
    store.setState({ inputValue: '' });
    fireEvent.click(screen.getByText('pending message'));
    expect(recallToDraft).toHaveBeenCalledWith('q1');
  });

  it.each(['queued', 'unsent', 'attachment', 'unchanged', 'removed'])(
    'records only a successful recall and focuses its own composer (%s)',
    (action) => {
      const id = 'recall-' + action;
      const store = createChatStore(id);
      const file = {
        id: 'first', name: 'first.pdf', type: 'document' as const,
        mimeType: 'application/pdf', size: 12, status: 'ready' as const,
      };
      const state = store.getState();
      if (action === 'unsent') state.retainUnsentDraft('first', [], []);
      else if (action === 'attachment') state.enqueueMessage('', [file], []);
      else state.enqueueMessage('first', [], []);
      const recall = vi.fn(action === 'unchanged' ? () => {} : state.recallToDraft);
      store.setState({ recallToDraft: recall });
      const view = render(<>
        <button>Keep focus</button>
        {[0, 1].map(index => (
          <div key={index}>
            <div className="chat-queue-slot"><QueuedMessageStack store={store} allowSteer={false} /></div>
            <div><div data-slot="composer-text-viewport"><textarea /></div></div>
          </div>
        ))}
      </>);
      const edits = watchComposerEdits();
      try {
        const before = screen.getByText('Keep focus');
        before.focus();
        const [first, peer] = screen.getAllByRole('button', { name: /first/ });
        act(() => {
          if (action === 'removed') state.removeQueued(store.getState().queuedMessages[0].id);
          first.click();
          if (action !== 'unchanged') peer.click();
        });
        expect(edits.has('another-session')).toBe(false);
        expect(recall).toHaveBeenCalledTimes(action === 'removed' ? 0 : 1);
        if (action === 'unchanged' || action === 'removed') {
          expect(edits.has(id)).toBe(false);
          expect(before).toHaveFocus();
          return;
        }
        expect(edits.has(id)).toBe(true);
        expect(screen.getAllByRole('textbox')[0]).toHaveFocus();
        expect(store.getState().inputValue).toBe(action === 'attachment' ? '' : 'first');
        expect(store.getState().attachments).toEqual(action === 'attachment' ? [file] : []);
        expect(store.getState().queuedMessages).toHaveLength(0);
        expect(store.getState().unsentDrafts).toHaveLength(0);
      } finally {
        edits.dispose();
        view.unmount();
        store.getState().disposeRuntimeTimers?.();
      }
    },
  );

  it.each(['keyboard', 'elsewhere', 'later'])(
    'guards the vacated recall position without blocking a deliberate %s action',
    (action) => {
      const store = createChatStore('recall-position-' + action);
      store.setState({ sessionStatus: 'streaming' });
      store.getState().enqueueMessage('pending', [], []);
      store.getState().retainUnsentDraft('retrieve', [], []);
      const view = render(<>
        <div className="chat-queue-slot"><QueuedMessageStack store={store} allowSteer /></div>
        <div><div data-slot="composer-text-viewport"><textarea /></div></div>
      </>);
      const press = (button: HTMLElement, time: number, x = 215, detail = 1) => {
        const event = new MouseEvent('click', { bubbles: true, cancelable: true, detail, clientX: x, clientY: 396 });
        Object.defineProperty(event, 'timeStamp', { value: time });
        fireEvent(button, event);
      };
      try {
        const steer = screen.getByRole('button', { name: '引导' });
        const remove = screen.getByRole('button', { name: '删除', description: 'pending' });
        const calls = vi.mocked(steerTurn).mock.calls.length;
        press(screen.getByRole('button', { name: /retrieve/ }), 1000);
        expect(store.getState().inputValue).toBe('retrieve');
        press(steer, 1100, 217);
        press(remove, 1110);
        expect(steerTurn).toHaveBeenCalledTimes(calls);
        expect(screen.getByRole('textbox')).toHaveFocus();
        expect(store.getState().queuedMessages).toMatchObject([{ content: 'pending', status: 'pending' }]);

        if (action === 'keyboard') press(remove, 1120, 215, 0);
        if (action === 'elsewhere') press(remove, 1120, 270);
        if (action === 'later') press(remove, 1500);
        expect(store.getState().queuedMessages).toEqual([]);
      } finally {
        view.unmount();
        store.getState().disposeRuntimeTimers?.();
      }
    },
  );

  it('reserves in-flight external guidance across repeated clicks and an idle transition', async () => {
    const store = createChatStore('external-guidance');
    const send = vi.fn();
    store.setState({ sessionStatus: 'streaming', sendMessage: send });
    store.getState().enqueueMessage('one delivery', [], []);
    let settle!: (ok: boolean) => void;
    vi.mocked(steerTurn).mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    render(<QueuedMessageStack store={store} allowSteer />);
    const bubble = screen.getByRole('button', { name: /one delivery/ });
    const guide = screen.getByRole('button', { name: '引导', description: 'one delivery' });
    fireEvent.click(guide);
    fireEvent.click(guide);
    expect(bubble).toHaveAttribute('aria-busy', 'true');
    act(() => { store.setState({ sessionStatus: 'idle' }); });
    expect(send).not.toHaveBeenCalled();
    await act(async () => { settle(true); });
    expect(steerTurn).toHaveBeenCalledTimes(1);
    expect(store.getState().queuedMessages).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'offline'])('pauses on %s guidance and retries only on the original thread', async (failure) => {
    const store = createChatStore('guidance-' + failure);
    const send = vi.fn();
    store.setState({ sessionStatus: 'streaming', sendMessage: send });
    store.getState().enqueueMessage('keep this correction', [], []);
    if (failure === 'rejected') vi.mocked(steerTurn).mockResolvedValueOnce(false);
    else vi.mocked(steerTurn).mockRejectedValueOnce(new Error('offline'));
    render(<QueuedMessageStack store={store} allowSteer />);
    const guide = screen.getByRole('button', { name: '引导', description: 'keep this correction' });
    await act(async () => { fireEvent.click(guide); });
    act(() => { store.setState({ sessionStatus: 'idle' }); });
    expect(send).not.toHaveBeenCalled();
    expect(store.getState().queuedMessages[0]).toMatchObject({ status: 'failed', failedSteerThreadId: 'thread' });
    vi.mocked(steerTurn).mockResolvedValueOnce(true);
    const retry = screen.getByRole('alert').querySelector('button')!;
    await act(async () => { fireEvent.click(retry); });
    expect(steerTurn).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 'thread', text: 'keep this correction' }));
    expect(store.getState().queuedMessages).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not offer external text-only steering for queued attachments', () => {
    const { store } = renderQueue(true);
    const row = within(screen.getByRole('group', { name: /pending message.*data.pdf/ }));
    expect(row.getAllByRole('button')).toHaveLength(2);
    expect(row.getByRole('button', { name: /取回排队消息.*pending message.*data.pdf/ })).toBeEnabled();
    expect(row.getByRole('button', { name: '删除' })).toBeEnabled();
    expect(row.queryByRole('button', { name: '引导' })).toBeNull();
    expect(store.getState().queuedMessages[0].attachments[0].name).toBe('data.pdf');
  });

  it('distinguishes attachment-only drafts and keeps delete separate from recall', () => {
    const store = createChatStore('same-name-recall');
    const name = '章节材料-final-report-with-a-long-prefix-v3.pdf';
    for (const size of [100, 200]) {
      store.getState().retainUnsentDraft('', [{
        id: String(size), name, type: 'document', mimeType: 'application/pdf', size, status: 'ready',
      }], []);
    }
    render(<QueuedMessageStack store={store} allowSteer={false} />);
    const remove = screen.getByRole('button', { name: '删除', description: name + ' · 100 B' });
    const recall = screen.getByRole('button', { name: /未发送.*v3.pdf.*200 B/ });
    expect(recall.querySelector('button')).toBeNull();
    expect(within(recall).getByText('-v3.pdf')).toBeInTheDocument();
    remove.focus();
    expect(remove).toHaveFocus();
    fireEvent.click(remove);
    expect(store.getState().attachments).toEqual([]);
    expect(store.getState().unsentDrafts).toHaveLength(1);
    fireEvent.click(recall);
    expect(store.getState().attachments).toMatchObject([{ id: '200', name }]);
    expect(store.getState().unsentDrafts).toEqual([]);
  });
});
