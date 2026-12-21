import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { createChatStore } from '../../core/store/createChatStore';
import type { BackendBlockForRestore } from '../../core/types/store';
import { consumePendingBranchContinuation } from '../../navigation/pendingBranchContinuation';
import '../../plugins/blocks/content';
import { MessageItem } from '../MessageItem';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('../message/MemoryKernelAttributionPill', () => ({ MemoryKernelAttributionPill: () => null }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));

const original = '    if (a && b) {\n  旧问题🙂  }  ';
const first = '    if (a &&';
const tail = ' b) {\n  旧问题🙂  }  ';
const question = 'msg_question';
const answer = 'msg_answer';
const content = (id: string, text: string): BackendBlockForRestore => ({
  id, messageId: question, type: 'content', status: 'success', content: text,
});

function history(sessionId = 'edit', body = [content('first', first), content('tail', tail)], reply = true) {
  const store = createChatStore(sessionId);
  const tool: BackendBlockForRestore = {
    id: 'tool', messageId: question, type: 'mcp_tool', status: 'success', toolName: 'test', content: 'tool input',
  };
  store.getState().restoreFromBackend({
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    messages: [
      { id: question, role: 'user', sessionId, timestamp: 1, blockIds: [...body.slice(0, 1).map(b => b.id), 'tool', ...body.slice(1).map(b => b.id)] },
      ...(reply ? [{ id: answer, role: 'assistant' as const, sessionId, timestamp: 2, blockIds: ['reply'] }] : []),
    ],
    blocks: [tool, ...[...body].reverse(), ...(reply ? [{ ...content('reply', 'answer'), messageId: answer }] : [])],
  });
  const edit = vi.fn(async () => ({ success: true, newMessageId: 'new', deletedMessageIds: reply ? [answer] : [] }));
  store.getState().setEditAndResendCallback(edit);
  return { store, edit };
}

function item(store: ReturnType<typeof createChatStore>, width = 1024) {
  return <ContainerSizeProvider width={width}><MessageItem messageId={question} store={store} /></ContainerSizeProvider>;
}

const button = (name: string) => screen.getByRole('button', { name });
const editor = () => screen.getByRole('textbox');
const confirm = () => screen.getByTestId('edit-downstream-confirm-button');
const change = (value: string) => fireEvent.change(editor(), { target: { value } });
async function menu(name: string) {
  const user = userEvent.setup();
  await user.click(button('更多'));
  await user.click(await screen.findByRole('menuitem', { name }));
}

beforeEach(() => vi.clearAllMocks());

describe('editing a sent question', () => {
  it('edits all ordered content and clears the old tail without touching other blocks', async () => {
    const { store, edit } = history();
    const tool = store.getState().blocks.get('tool');
    render(item(store));
    fireEvent.click(button('编辑'));
    expect.soft(editor()).toHaveValue(original);
    expect.soft(editor()).toHaveAccessibleName('编辑消息');
    const replacement = '  新问题\nnew text  ';
    change(replacement);
    fireEvent.click(button('发送'));
    fireEvent.click(confirm());
    await waitFor(() => expect(edit).toHaveBeenCalledWith(question, replacement, undefined));
    expect.soft(store.getState().getMessageBlocks(question).map(b => b.content)).toEqual([replacement, 'tool input', '']);
    expect(store.getState().blocks.get('tool')).toBe(tool);
    expect(document.querySelector('.user-message-bubble')).not.toHaveTextContent('旧问题');
  });

  it.each([360, 430])('resends the full question from the real menu at %dpx', async width => {
    const { store, edit } = history();
    render(item(store, width));
    await menu('重新发送');
    expect.soft(editor()).toHaveValue(original);
    expect(edit).not.toHaveBeenCalled();
    fireEvent.click(confirm());
    await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
    expect(edit).toHaveBeenCalledWith(question, original, undefined);
  });

  it('resends a last question whose first content block is empty', async () => {
    const { store, edit } = history('last', [content('first', ''), content('tail', tail)], false);
    render(item(store));
    await menu('重新发送');
    expect(edit).toHaveBeenCalledWith(question, tail, undefined);
  });

  it('keeps composition, held keys and dismissing the warning from discarding or sending the edit', async () => {
    const { store, edit } = history();
    render(item(store));
    fireEvent.click(button('编辑'));
    change('draft');
    fireEvent.compositionStart(editor());
    fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true, isComposing: true });
    fireEvent.keyDown(editor(), { key: 'Escape', keyCode: 229 });
    fireEvent.compositionEnd(editor());
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.keyDown(editor(), { key: 'Enter', metaKey: true });
    expect(confirm()).toBeEnabled();
    fireEvent.keyDown(editor(), { key: 'Enter', metaKey: true, repeat: true });
    expect(edit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('edit-downstream-cancel'));
    expect(editor()).toHaveFocus();
    expect(editor()).toHaveValue('draft');
    fireEvent.keyDown(editor(), { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(button('编辑')).toHaveFocus();
  });

  it('does not transfer a draft or confirmation to the same message ID in a new store', () => {
    const a = history('a');
    const b = history('b');
    const view = render(item(a.store));
    fireEvent.click(button('编辑'));
    change('draft A');
    fireEvent.click(button('发送'));
    view.rerender(item(b.store));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('edit-downstream-confirm')).toBeNull();
    expect(b.edit).not.toHaveBeenCalled();
  });

  it('does not reopen the wrong editor on a late failure', async () => {
    const a = history('a');
    const b = history('b');
    let reject!: (error: Error) => void;
    a.edit.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const view = render(item(a.store));
    fireEvent.click(button('编辑'));
    change('draft A');
    fireEvent.click(button('发送'));
    fireEvent.click(confirm());
    view.rerender(item(b.store));
    await act(async () => reject(new Error('old connection failed')));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(showGlobalNotification).not.toHaveBeenCalled();
    expect(b.edit).not.toHaveBeenCalled();
  });

  it('offers to add text to an attachment but never submits a blank question', async () => {
    const { store, edit } = history('file', [content('first', '')]);
    const attachments = [{
      id: 'original-file', type: 'document' as const, status: 'ready' as const,
      size: 10, mimeType: 'text/plain', name: 'old.txt',
    }];
    store.setState(s => ({
      messageMap: new Map(s.messageMap).set(question, { ...s.getMessage(question)!, attachments }),
    }));
    render(item(store));
    fireEvent.click(button('编辑'));
    expect(editor()).toHaveValue('');
    expect(button('发送')).toBeDisabled();
    change('   ');
    fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true });
    expect(edit).not.toHaveBeenCalled();
    change('Review the attachment');
    fireEvent.click(button('发送'));
    fireEvent.click(confirm());
    await waitFor(() => expect(edit).toHaveBeenCalledWith(question, 'Review the attachment', undefined));
    expect(store.getState().getMessage(question)?.attachments).toEqual(attachments);
  });

  it('does not offer edit or resend for an old row without a text block', async () => {
    const { store } = history('no-text', []);
    render(item(store));
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
    await userEvent.setup().click(button('更多'));
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: '重新发送' })).toBeNull();
  });

  it('requires fresh confirmation when an equally long suffix is substituted', async () => {
    const { store, edit } = history();
    render(item(store));
    fireEvent.click(button('编辑'));
    change('new');
    fireEvent.click(button('发送'));
    expect(screen.getByRole('alert')).toHaveTextContent('1 条消息');
    act(() => store.setState(s => ({
      messageMap: new Map([[question, s.getMessage(question)!], ['peer', { ...s.getMessage(answer)!, id: 'peer', blockIds: [] }]]),
      messageOrder: [question, 'peer'],
    })));
    fireEvent.click(confirm());
    expect(edit).not.toHaveBeenCalled();
    expect(editor()).toHaveValue('new');
    const save = confirm();
    act(() => { save.click(); save.click(); });
    await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
  });

  it('keeps the branch keyboard target separate from the destructive shortcut', async () => {
    const { store, edit } = history();
    const branch = vi.fn().mockResolvedValue({ id: 'new-branch', mode: 'chat' });
    store.getState().setBranchSessionCallback?.(branch);
    render(item(store));
    await menu('重新发送');
    const choice = screen.getByTestId('edit-downstream-branch-button');
    choice.focus();
    fireEvent.keyDown(choice, { key: 'Enter', ctrlKey: true });
    expect(edit).not.toHaveBeenCalled();
    act(() => { choice.click(); choice.click(); });
    await waitFor(() => expect(branch).toHaveBeenCalledTimes(1));
    expect(consumePendingBranchContinuation('new-branch')).toEqual({ type: 'resend_last_edited', content: original });
    expect(store.getState().messageOrder).toEqual([question, answer]);
  });

  it('recovers a stopped draft without reopening an accepted resend after an earlier Stop', async () => {
    const { store } = history();
    store.getState().setEditAndResendCallback(async () => ({ success: false, cancelled: true }));
    render(item(store));
    fireEvent.click(button('编辑'));
    change('draft');
    fireEvent.click(button('发送'));
    fireEvent.click(confirm());
    expect(await screen.findByRole('textbox')).toHaveValue('draft');
    expect(store.getState().messageOrder).toEqual([question, answer]);
    change(original);
    store.getState().setEditAndResendCallback(async () => ({ success: true, newMessageId: 'accepted' }));
    fireEvent.click(button('发送'));
    fireEvent.click(confirm());
    await waitFor(() => expect(store.getState().getMessage('accepted')).toBeDefined());
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
