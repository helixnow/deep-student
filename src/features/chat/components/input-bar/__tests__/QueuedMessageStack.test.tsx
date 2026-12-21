import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, type StoreApi } from 'zustand';
import { describe, expect, it, vi } from 'vitest';
import type { ChatStore } from '../../../core/types/store';
import { showGlobalNotification } from '@/components/UnifiedNotification';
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
