import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import {
  NOTE_COPILOT_PRESETS,
  NoteInlineCopilotBar,
  buildInlineCopilotPayload,
  isInlineCopilotShortcut,
  type NoteInlineCopilotIntentPayload,
} from '../NoteInlineCopilotBar';

describe('NoteInlineCopilotBar', () => {
  it('renders all 6 academic presets without emojis and triggers accurate context payload', async () => {
    const onSubmitIntent = vi.fn<(payload: NoteInlineCopilotIntentPayload) => void>();
    const onClose = vi.fn();

    render(
      <NoteInlineCopilotBar
        open
        noteId="note-calc-1"
        noteTitle="高等数学 · 泰勒展开"
        selectedText="f(x) = f(0) + f'(0)x"
        activeHeading="二、麦克劳林公式"
        onClose={onClose}
        onSubmitIntent={onSubmitIntent}
      />,
    );

    expect(NOTE_COPILOT_PRESETS).toHaveLength(6);
    expect(screen.getByRole('button', { name: '精炼表达' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '推导补全' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '规范公式 (LaTeX)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '提炼表格' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '苏格拉底追问查漏' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '中英学术互译' })).toBeInTheDocument();
    expect(screen.getByTestId('note-inline-copilot-context').textContent).toContain('20');

    fireEvent.click(screen.getByRole('button', { name: '推导补全' }));

    await waitFor(() => expect(onSubmitIntent).toHaveBeenCalledTimes(1));
    const payload = onSubmitIntent.mock.calls[0]![0];
    expect(payload.actionType).toBe('derive');
    expect(payload.presetLabel).toBe('推导补全');
    expect(payload.noteId).toBe('note-calc-1');
    expect(payload.activeHeading).toBe('二、麦克劳林公式');
    expect(payload.selectedText).toBe("f(x) = f(0) + f'(0)x");
    expect(payload.suggestedOperation).toBe('replace');
    expect(payload.composedPrompt).toContain('高等数学 · 泰勒展开');
    expect(payload.composedPrompt).toContain('二、麦克劳林公式');
  });

  it('guards CJK IME composition Enter (isComposing and keyCode 229) from premature submission', async () => {
    const onSubmitIntent = vi.fn();
    render(
      <NoteInlineCopilotBar
        open
        activeHeading="第一章 极限"
        onClose={vi.fn()}
        onSubmitIntent={onSubmitIntent}
      />,
    );

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '补充柯西收敛准则证明' } });

    // Composing via native isComposing flag
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    // Composing via legacy WebKit/Android IME keyCode 229
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });

    expect(onSubmitIntent).not.toHaveBeenCalled();

    // Clean Enter after composition finishes submits once and clears draft
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false });
    await waitFor(() => expect(onSubmitIntent).toHaveBeenCalledTimes(1));
    expect(onSubmitIntent.mock.calls[0]![0]).toMatchObject({
      actionType: 'custom',
      instruction: '补充柯西收敛准则证明',
      activeHeading: '第一章 极限',
      suggestedOperation: 'append',
    });
    await waitFor(() => expect((input as HTMLInputElement).value).toBe(''));
  });

  it('preserves user draft and displays error alert when onSubmitIntent fails or returns false', async () => {
    const onSubmitIntent = vi.fn().mockResolvedValueOnce(false);
    render(
      <NoteInlineCopilotBar
        open
        onClose={vi.fn()}
        onSubmitIntent={onSubmitIntent}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '把这段改成对比表格' } });
    fireEvent.click(screen.getByRole('button', { name: '发送指令' }));

    await screen.findByRole('alert');
    expect(input.value).toBe('把这段改成对比表格');
  });

  it('closes on Escape and Android hardware back via registerBackHandler, and validates Mod+J shortcut', () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <NoteInlineCopilotBar
        open
        onClose={onClose}
        onSubmitIntent={vi.fn()}
      />,
    );

    const input = screen.getByRole('textbox');
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    expect(handleAndroidBack()).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(2);

    unmount();

    expect(
      isInlineCopilotShortcut({
        key: 'j',
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 74,
      }),
    ).toBe(true);
    expect(
      isInlineCopilotShortcut({
        key: 'j',
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        isComposing: true,
        keyCode: 229,
      }),
    ).toBe(false);

    const socraticPayload = buildInlineCopilotPayload({
      actionType: 'socratic',
      instruction: '追问测试',
      selectedText: '能量守恒定律',
    });
    expect(socraticPayload.suggestedOperation).toBe('append');
  });

  it('guards Enter and Escape within 80ms after IME compositionend (macOS 120Hz) and supports hideCloseButton', async () => {
    let now = 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const onSubmitIntent = vi.fn();
    const onClose = vi.fn();

    try {
      render(
        <NoteInlineCopilotBar
          open
          hideCloseButton
          onClose={onClose}
          onSubmitIntent={onSubmitIntent}
        />,
      );

      expect(screen.queryByRole('button', { name: '关闭指令栏' })).toBeNull();

      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: '补充拉格朗日乘子几何解释' } });

      // Simulate Pinyin candidate commit followed 16ms later by trailing Enter/Escape on 120Hz display
      fireEvent.compositionEnd(input);
      now += 16;
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(onSubmitIntent).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      // After 80ms guard window expires, Enter submits and Escape closes cleanly
      now += 100;
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(onSubmitIntent).toHaveBeenCalledTimes(1));

      fireEvent.keyDown(input, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('allows cancelling a pending action even when the outer menu owns close, then retries exactly once', async () => {
    let finish!: (ok: boolean) => void;
    const onSubmitIntent = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(true);
    const onClose = vi.fn();
    render(<NoteInlineCopilotBar open hideCloseButton onClose={onClose} onSubmitIntent={onSubmitIntent} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '这里怎么推导？' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(onSubmitIntent).toHaveBeenCalledOnce();
    expect(screen.getByRole('region')).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onSubmitIntent.mock.calls[0][0].signal.aborted).toBe(true);
    expect(input).toHaveValue('这里怎么推导？');
    expect(input).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(onSubmitIntent).toHaveBeenCalledTimes(2);
    await act(async () => finish(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ignores a late acknowledgement after a note switch or replacement selection', async () => {
    let finish!: (ok: boolean) => void;
    const onSubmitIntent = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const props = { open: true, onSubmitIntent, onClose: vi.fn(), noteTitle: '同名笔记' };
    const { rerender } = render(<NoteInlineCopilotBar {...props} noteId="first" />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '上一次指令' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    rerender(<NoteInlineCopilotBar {...props} noteId="second" />);
    const next = screen.getByRole('textbox');
    expect(next).toHaveValue('');
    expect(next).toBeEnabled();
    fireEvent.change(next, { target: { value: '新指令' } });
    await act(async () => finish(true));
    expect(next).toHaveValue('新指令');
    fireEvent.keyDown(next, { key: 'Enter' });
    rerender(<NoteInlineCopilotBar {...props} noteId="second" selectedText="换选区" focusSignal={2} />);
    await act(async () => finish(false));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(next).toHaveValue('新指令');
  });

  it('keeps newer typing and cancels in place on Escape or Android Back', async () => {
    let finish!: (ok: boolean) => void;
    const onSubmitIntent = vi.fn((_payload: NoteInlineCopilotIntentPayload) =>
      new Promise<boolean>(resolve => { finish = resolve; }));
    const onClose = vi.fn();
    render(<NoteInlineCopilotBar open onSubmitIntent={onSubmitIntent} onClose={onClose} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '初稿' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: '等待时的补充' } });
    await act(async () => finish(true));
    expect(input).toHaveValue('等待时的补充');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onSubmitIntent.mock.calls[1][0].signal?.aborted).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter' });
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(onSubmitIntent.mock.calls[2][0].signal?.aborted).toBe(true);
    expect(input).toHaveValue('等待时的补充');
    expect(onClose).not.toHaveBeenCalled();
  });
});
