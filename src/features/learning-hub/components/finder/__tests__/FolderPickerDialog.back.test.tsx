import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACK_PRIORITY, handleAndroidBack, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { FolderPickerDialog } from '../FolderPickerDialog';

vi.mock('@/dstu', () => ({
  folderApi: { getFolderTree: async () => ({ ok: true, value: [] }) },
}));

afterEach(cleanup);

describe('inline folder picker Android back', () => {
  const picker = (onOpenChange: (open: boolean) => void) => (
    <FolderPickerDialog inline open title="选择目录" onOpenChange={onOpenChange} onConfirm={vi.fn()} />
  );

  it('keeps its original stack position and calls the latest close callback', async () => {
    const first = vi.fn();
    const latest = vi.fn();
    const view = render(picker(first));
    await screen.findByRole('tree');
    const dialog = screen.getByRole('dialog');
    dialog.getClientRects = () => [dialog.getBoundingClientRect()] as unknown as DOMRectList;
    const menu = vi.fn(() => true);
    const unregister = registerBackHandler(menu, BACK_PRIORITY.overlay);
    try {
      view.rerender(picker(latest));
      act(() => { expect(handleAndroidBack()).toBe(true); });
      expect(menu).toHaveBeenCalledOnce();
      expect(latest).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(latest).toHaveBeenCalledExactlyOnceWith(false);
    expect(first).not.toHaveBeenCalled();
    view.unmount();
    expect(handleAndroidBack()).toBe(false);
  });

  it('leaves the picker open while the focused Radix popup handles Escape', async () => {
    const close = vi.fn();
    const escape = vi.fn();
    render(<>{picker(close)}<div role="dialog" data-state="open" tabIndex={-1} onKeyDown={escape} /></>);
    await screen.findByRole('tree');
    const dialog = screen.getByRole('dialog', { name: '选择目录' });
    dialog.getClientRects = () => [dialog.getBoundingClientRect()] as unknown as DOMRectList;
    screen.getByRole('dialog', { name: '' }).focus();
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(escape).toHaveBeenCalledWith(expect.objectContaining({ key: 'Escape' }));
    expect(close).not.toHaveBeenCalled();
  });

  it('does not swallow back through the dialog fallback when the host is hidden or inert', async () => {
    const close = vi.fn();
    const view = render(picker(close));
    await screen.findByRole('tree');
    const dialog = screen.getByRole('dialog');
    expect(handleAndroidBack()).toBe(false);
    dialog.getClientRects = () => [dialog.getBoundingClientRect()] as unknown as DOMRectList;
    view.container.setAttribute('inert', '');
    expect(handleAndroidBack()).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });
});
