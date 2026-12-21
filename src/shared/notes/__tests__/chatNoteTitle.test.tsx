import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveAsNoteFolderPicker, useSaveAsNoteFlow, type SaveAsNoteRequest } from '../useSaveAsNoteFlow';

const createNote = vi.fn();
const attachNoteOrigin = vi.fn();
const append = vi.fn();
let isSmallScreen = true;
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen }),
  useIsMobile: () => isSmallScreen,
}));
vi.mock('@/dstu', () => ({
  folderApi: {
    getFolderTree: async () => ({ ok: true, value: [{ folder: { id: 'physics', title: '物理' }, children: [] }] }),
    getFolderItems: async () => ({ ok: true, value: [{ itemId: 'created' }] }),
  },
  dstu: {
    list: async () => ({ ok: true, value: [{ id: 'existing', type: 'note', name: '复习', path: '/existing' }] }),
  },
}));
vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: { createNote: (...args: unknown[]) => createNote(...args) },
}));
vi.mock('@/features/notes/noteOrigin', () => ({
  attachNoteOrigin: (...args: unknown[]) => attachNoteOrigin(...args),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/api/memoryApi', () => ({ getMemoryConfig: async () => ({ memoryRootFolderId: null }) }));
vi.mock('../appendTextToNote', () => ({
  appendTextToNoteAndNotify: (...args: unknown[]) => append(...args),
}));

const request: SaveAsNoteRequest = {
  content: '## 核心纠正\n\n圆轨道速度',
  title: '核心纠正',
  suggestedTitle: '卫星为何不掉落 · 核心纠正',
  origin: { kind: 'chat', sessionId: 'session', messageId: 'msg', title: '卫星为何不掉落' },
};

function Host({ data = request }: { data?: SaveAsNoteRequest }) {
  const flow = useSaveAsNoteFlow({ openSource: 'chat-message' });
  return (
    <>
      <button onClick={() => flow.start(data)}>open</button>
      <SaveAsNoteFolderPicker {...flow.pickerProps} />
    </>
  );
}

async function openPicker() {
  fireEvent.click(screen.getByText('open'));
  await screen.findByText('物理');
  return screen.getByRole('textbox', { name: '笔记标题' });
}

beforeEach(() => {
  isSmallScreen = true;
  createNote.mockReset().mockResolvedValue({ ok: true, value: { id: 'created' } });
  attachNoteOrigin.mockReset().mockResolvedValue(true);
  append.mockReset().mockResolvedValue({ ok: true });
});
afterEach(cleanup);

describe('chat note title in the folder picker', () => {
  it('keeps the keyboard closed until tapped and saves edits in the selected folder', async () => {
    render(<Host />);
    const input = await openPicker();
    expect(input).toHaveValue(request.suggestedTitle);
    expect(input).not.toHaveFocus();
    fireEvent.click(screen.getByText('物理'));
    input.focus();
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '  卫星升轨辨析  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).not.toHaveFocus();
    expect(createNote).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByText('保存到此处')));
    expect(createNote).toHaveBeenCalledWith('卫星升轨辨析', request.content, [], 'physics');
    expect(attachNoteOrigin).toHaveBeenCalledWith('created', request.origin);
  });

  it('keeps IME confirmation separate from the keyboard Done action', async () => {
    render(<Host />);
    const input = await openPicker();
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '卫星' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveFocus();
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveFocus();
    expect(createNote).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByText('保存到此处')));
    expect(createNote).toHaveBeenCalledWith('卫星', request.content, [], null);
  });

  it('resets on cancel and falls back to the suggestion for blank edits on desktop', async () => {
    isSmallScreen = false;
    render(<Host data={{ content: '选中段落', suggestedTitle: '选中段落' }} />);
    fireEvent.change(await openPicker(), { target: { value: 'Draft' } });
    fireEvent.click(screen.getByText('取消'));
    const input = await openPicker();
    expect(input).toHaveValue('选中段落');
    fireEvent.change(input, { target: { value: '   ' } });
    await act(async () => fireEvent.click(screen.getByText('保存到此处')));
    expect(createNote).toHaveBeenCalledWith('选中段落', '选中段落', [], null);
  });

  it.each(['Orbital velocity', 'Orbital velocity…'])('preserves the full heading after editing to %s', async (edited) => {
    const content = '## Orbital velocity on Mars\n\n3.55 km/s';
    render(<Host data={{ content, suggestedTitle: 'Orbital velocity on Mars' }} />);
    fireEvent.change(await openPicker(), { target: { value: edited } });
    await act(async () => fireEvent.click(screen.getByText('保存到此处')));
    expect(createNote).toHaveBeenCalledWith(edited, content, [], null);
  });

  it('keeps the mobile folder and draft through append, late requests and a failed write', async () => {
    const { rerender } = render(<Host />);
    fireEvent.change(await openPicker(), { target: { value: '轨道' } });
    fireEvent.click(screen.getByText('物理'));
    fireEvent.click(screen.getByText('追加到已有笔记'));
    fireEvent.click(await screen.findByText('改为新建笔记'));
    rerender(<Host data={{ content: '另一条', suggestedTitle: '轨道' }} />);
    fireEvent.click(screen.getByText('open'));
    let rejectWrite!: (error: Error) => void;
    createNote.mockImplementationOnce(() => new Promise((_, reject) => { rejectWrite = reject; }));
    fireEvent.click(screen.getByText('保存到此处'));
    fireEvent.click(screen.getByText('保存到此处'));
    fireEvent.click(screen.getByText('open'));
    expect(createNote).toHaveBeenCalledTimes(1);
    expect(createNote).toHaveBeenCalledWith('轨道', request.content, [], 'physics');
    await act(async () => { rejectWrite(new Error('failed')); });
    expect(screen.getByLabelText('笔记标题')).toHaveValue('轨道');
    await act(async () => fireEvent.click(screen.getByText('保存到此处')));
    expect(createNote).toHaveBeenCalledTimes(2);
    expect(createNote).toHaveBeenLastCalledWith('轨道', request.content, [], 'physics');
    expect(attachNoteOrigin).toHaveBeenCalledWith('created', request.origin);
  });

  it('keeps the draft on failure and strips a heading only when the final title matches', async () => {
    createNote.mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'failed' } });
    render(<Host />);
    fireEvent.change(await openPicker(), { target: { value: '核心纠正' } });
    await act(async () => fireEvent.click(screen.getByText('保存到此处')));
    expect(screen.getByLabelText('笔记标题')).toHaveValue('核心纠正');
    await act(async () => fireEvent.click(screen.getByText('保存到此处')));
    expect(createNote).toHaveBeenLastCalledWith('核心纠正', '圆轨道速度', [], null);
    expect(screen.queryByLabelText('笔记标题')).toBeNull();
  });

  it('keeps the draft when going back but appends with the original section title', async () => {
    render(<Host />);
    fireEvent.change(await openPicker(), { target: { value: '新标题' } });
    fireEvent.click(screen.getByText('追加到已有笔记'));
    await screen.findByText('复习');
    expect(screen.queryByLabelText('笔记标题')).toBeNull();
    fireEvent.click(screen.getByText('改为新建笔记'));
    expect(screen.getByLabelText('笔记标题')).toHaveValue('新标题');
    fireEvent.click(screen.getByText('追加到已有笔记'));
    fireEvent.click(await screen.findByText('复习'));
    fireEvent.click(screen.getByRole('button', { name: '追加' }));
    await waitFor(() => expect(append).toHaveBeenCalledWith(
      { noteId: 'existing', content: '圆轨道速度', title: request.title, origin: request.origin },
      { openSource: 'chat-message' },
    ));
    expect(createNote).not.toHaveBeenCalled();
  });

  it('does not introduce an editor unless the caller supplies a suggestion', async () => {
    render(<Host data={{ content: '摘录', title: 'PDF' }} />);
    fireEvent.click(screen.getByText('open'));
    await screen.findByText('物理');
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
