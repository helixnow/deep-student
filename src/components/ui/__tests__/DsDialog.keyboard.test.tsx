import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DsAlertDialog,
  DsDialog,
  DsDialogDescription,
  DsDialogHeader,
  DsDialogTitle,
} from '../DsDialog';

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => viewport.mobile }));
vi.mock('@/hooks/useKeyboardHeight', () => ({ useKeyboardHeight: () => 0, getLayoutViewportObscuredHeight: () => 0 }));

beforeEach(() => {
  viewport.mobile = false;
  // JSDOM has no layout; model visible controls for the real focus trap.
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function () { return this.parentElement; });
});
afterEach(() => vi.restoreAllMocks());

function Harness({ initiallyOpen = false, autoFocus = false }: { initiallyOpen?: boolean; autoFocus?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [confirm, setConfirm] = useState(false);
  return <>
    <button onClick={() => setOpen(true)}>Open history</button>
    <DsDialog open={open} onOpenChange={setOpen} showClose={false}>
      <input aria-label="Version name" autoFocus={autoFocus} />
      <button onClick={() => setConfirm(true)}>Restore version</button>
      <DsAlertDialog open={confirm} onOpenChange={setConfirm} title="Restore?" cancelText="Cancel restore" confirmText="Confirm restore" />
    </DsDialog>
  </>;
}

describe('DsDialog keyboard layers', () => {
  it('only offers the drag handle when the mobile sheet can be dismissed', async () => {
    viewport.mobile = true;
    const sheet = (done: boolean) => (
      <DsDialog open onOpenChange={() => {}} showClose={done} closeOnOverlay={done} aria-label="Import">
        <p>{done ? 'Done' : 'Saving'}</p>
      </DsDialog>
    );
    const view = render(sheet(false));
    const dialog = await screen.findByRole('dialog', { name: 'Import' });
    // The portal mounts before the sheet's first visible animation frame.
    await waitFor(() => expect(dialog).toBeVisible());
    expect(dialog.querySelector('.cursor-grab')).toBeNull();
    view.rerender(sheet(true));
    const handle = dialog.querySelector('.cursor-grab');
    expect(handle).toBeInTheDocument();
    await waitFor(() => expect(handle).toBeVisible());
  });

  it('keeps an open dialog visible and focused when it becomes a bottom sheet', async () => {
    const { rerender } = render(<Harness initiallyOpen />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Draft' } });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeVisible());
    for (const mobile of [true, false]) {
      viewport.mobile = mobile;
      rerender(<Harness initiallyOpen />);
      const dialog = screen.getByRole('dialog');
      expect(dialog.classList.contains('rounded-b-none')).toBe(mobile);
      await waitFor(() => expect(dialog).toBeVisible());
      expect(input).toHaveFocus();
      expect(input).toHaveValue('Draft');
    }
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('does not consume IME Escape (%j)', (composition) => {
    render(<Harness initiallyOpen />);
    expect(fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape', ...composition })).toBe(true);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('consumes only the top dialog Escape before window focus-mode handling and restores each opener', async () => {
    let focusMode = true;
    const host = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) focusMode = false; };
    window.addEventListener('keydown', host);
    try {
      render(<Harness autoFocus />);
      const opener = screen.getByRole('button', { name: 'Open history' });
      act(() => opener.focus());
      fireEvent.click(opener);
      expect(screen.getByRole('textbox')).toHaveFocus();
      const restore = screen.getByRole('button', { name: 'Restore version' });
      act(() => restore.focus());
      fireEvent.click(restore);
      const alert = screen.getByRole('alertdialog');
      expect(within(alert).getByRole('button', { name: 'Cancel restore' })).toHaveFocus();
      expect(fireEvent.keyDown(document.activeElement!, { key: 'Escape' })).toBe(false);
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(restore).toHaveFocus();
      expect(focusMode).toBe(true);
      expect(fireEvent.keyDown(restore, { key: 'Escape' })).toBe(false);
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(opener).toHaveFocus();
      expect(focusMode).toBe(true);
      fireEvent.keyDown(opener, { key: 'Escape' });
      expect(focusMode).toBe(false);
    } finally { window.removeEventListener('keydown', host); }
  });

  it('traps Tab even when mounted open, and honors an inner Escape consumer', () => {
    const onOpenChange = vi.fn();
    render(<DsDialog open onOpenChange={onOpenChange} showClose={false}>
      <input aria-label="First" onKeyDown={(event) => { if (event.key === 'Escape') event.preventDefault(); }} />
      <button>Last</button>
    </DsDialog>);
    const first = screen.getByRole('textbox');
    const last = screen.getByRole('button', { name: 'Last' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('safely renders and wraps 80-char mixed CJK/Latin/Emoji/HTML special-char titles in DsDialog and DsAlertDialog without script execution', async () => {
    const adversarialTitle =
      '量子力学笔记<script>window.__xss=1</script>[2026/05]#重点?a=1&b=2🚀📚🎉_UltraLongNoSpaceSegment_99.md';
    expect(adversarialTitle.length).toBeGreaterThanOrEqual(80);

    function TitleHarness() {
      const [dialogOpen, setDialogOpen] = useState(true);
      const [alertOpen, setAlertOpen] = useState(true);
      return (
        <>
          <DsDialog open={dialogOpen} onOpenChange={setDialogOpen}>
            <DsDialogHeader>
              <DsDialogTitle>{adversarialTitle}</DsDialogTitle>
              <DsDialogDescription>{`确认重命名：${adversarialTitle}`}</DsDialogDescription>
            </DsDialogHeader>
          </DsDialog>
          <DsAlertDialog
            open={alertOpen}
            onOpenChange={setAlertOpen}
            title={adversarialTitle}
            description={`确认彻底删除「${adversarialTitle}」？`}
          />
        </>
      );
    }

    render(<TitleHarness />);

    // Zero <script> elements injected into DOM
    expect(document.querySelectorAll('script')).toHaveLength(0);
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();

    // DsDialog title & description render literal text and carry safe wrapping classes
    const dialog = screen.getByRole('dialog');
    const dialogTitle = within(dialog).getByRole('heading', { level: 3 });
    expect(dialogTitle).toHaveTextContent(adversarialTitle);
    expect(dialogTitle.className).toContain('break-words');
    expect(dialogTitle.className).toContain('[overflow-wrap:anywhere]');

    const dialogDesc = within(dialog).getByText(`确认重命名：${adversarialTitle}`);
    expect(dialogDesc.className).toContain('break-words');
    expect(dialogDesc.className).toContain('[overflow-wrap:anywhere]');

    // DsAlertDialog title & description render literal text and carry safe wrapping classes
    const alertDialog = screen.getByRole('alertdialog');
    const alertTitle = within(alertDialog).getByRole('heading', { level: 3 });
    expect(alertTitle).toHaveTextContent(adversarialTitle);
    expect(alertTitle.className).toContain('break-words');
    expect(alertTitle.className).toContain('[overflow-wrap:anywhere]');

    const alertDesc = within(alertDialog).getByText(`确认彻底删除「${adversarialTitle}」？`);
    expect(alertDesc.className).toContain('break-words');
    expect(alertDesc.className).toContain('[overflow-wrap:anywhere]');
  });
});
