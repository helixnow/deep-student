import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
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
    const guide = bubble.querySelector('button')!;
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
    const bubble = screen.getByRole('button', { name: /keep this correction/ });
    await act(async () => { fireEvent.click(bubble.querySelector('button')!); });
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
    const bubble = screen.getByRole('button', { name: /pending message/ });
    expect(bubble.querySelectorAll('button')).toHaveLength(1);
    expect(store.getState().queuedMessages[0].attachments[0].name).toBe('data.pdf');
  });
});
