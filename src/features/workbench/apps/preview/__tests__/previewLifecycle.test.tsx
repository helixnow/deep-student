import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentViewProps } from '@/features/learning-hub/apps/UnifiedAppPanel';
import FilePreviewAppWindow, { findTextRanges } from '../FilePreviewAppWindow';
import { QuickLookHost, requestQuickLook, closeQuickLook } from '../quickLook';

const { get, save, open, notify } = vi.hoisted(() => ({
  get: vi.fn(), save: vi.fn(), open: vi.fn(), notify: vi.fn(),
}));
vi.mock('@/dstu', () => ({ dstu: { get } }));
vi.mock('@/features/learning-hub/apps/views/NoteContentView', () => ({ default: () => null }));
vi.mock('@/features/learning-hub/apps/views/FileContentView', () => ({
  default: ({ node, focusScopeId }: ContentViewProps) =>
    <pre data-scope={focusScopeId}>{node.name}</pre>,
}));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({
  useReferenceToChat: () => ({ canReferenceToChat: () => true }),
}));
vi.mock('@/features/learning-hub/apps/views/saveResourceToDevice', () => ({
  saveResourceToDevice: save,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/utils/systemFileOpener', () => ({
  canOpenFilesExternally: () => true,
  canRevealInFolder: () => true,
  openFileExternally: open,
  revealFileOrOpen: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (_: string, { id }: { id: string }) => '/blob/' + id,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const props = {
  windowId: 'preview-1', isActive: true, isVisible: true, launchPayload: undefined,
  onTitleChange: vi.fn(), requestClose: vi.fn(),
};
function resource(id: string) {
  return { ok: true, value: { id, type: 'file', name: id + '.txt' } };
}
beforeEach(() => {
  vi.clearAllMocks();
  get.mockImplementation(async (path: string) => resource(path.slice(1)));
  save.mockResolvedValue({ canceled: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('file preview window', () => {
  it('locates literal text in the original node after Unicode case expansion', () => {
    const root = document.createElement('pre');
    root.textContent = 'İ A+B a+b';
    const ranges = findTextRanges(root, 'a+b');
    expect(ranges.map((range) => range.toString())).toEqual(['A+B', 'a+b']);
  });

  it('disables old actions while the next resource is missing and uses only the retried node', async () => {
    const view = render(<FilePreviewAppWindow {...props} instanceKey="a" />);
    await screen.findByText('a.txt');
    const button = (name: string) => screen.getByRole('button', { name: 'filePreview.' + name });
    await waitFor(() => expect(button('openExternal')).toBeEnabled());
    get.mockResolvedValueOnce({ ok: true, value: null });
    view.rerender(<FilePreviewAppWindow {...props} instanceKey="/folder/b" />);
    await screen.findByRole('alert');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(save).not.toHaveBeenCalled();
    expect(button('openExternal')).toBeDisabled();
    expect(button('showInFolder')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'common:reload' }));
    expect(await screen.findByText('b.txt')).toHaveAttribute('data-scope', props.windowId);
    await waitFor(() => expect(button('openExternal')).toBeEnabled());
    fireEvent.click(button('openExternal'));
    expect(open).toHaveBeenCalledWith('/blob/b');
  });

  it('serializes embedded and keyboard actions and releases the lock after a failure', async () => {
    render(<FilePreviewAppWindow {...props} instanceKey="a" />);
    await screen.findByText('a.txt');
    const root = document.querySelector('[data-file-preview-root]')!;
    save.mockRejectedValueOnce(new Error('save failed'));
    act(() => {
      root.dispatchEvent(new CustomEvent('file-preview-shell-action', { detail: { action: 'save' } }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    });
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', 'save failed'));
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe('Quick Look', () => {
  it('keeps Tab inside, honors normalized toggles and can reopen after dismissal', async () => {
    render(<QuickLookHost />);
    act(() => requestQuickLook('/folder/a'));
    await screen.findByRole('dialog', { name: 'a.txt' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'filePreview.quickLookClose' })).toHaveFocus();
    act(() => requestQuickLook('a', { toggle: false }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => requestQuickLook('a'));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => requestQuickLook('a'));
    await screen.findByRole('dialog', { name: 'a.txt' });
    fireEvent.pointerDown(document.querySelector('.wb-quick-look-backdrop')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the dialog open on key repeat and IME composition, then returns focus after switching', async () => {
    render(<><button>desktop</button><QuickLookHost /></>);
    const opener = screen.getByText('desktop');
    opener.focus();
    act(() => requestQuickLook('a'));
    await screen.findByRole('dialog', { name: 'a.txt' });
    fireEvent.keyDown(document.activeElement!, { key: ' ', repeat: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', isComposing: true });
    expect(screen.queryByRole('dialog')).not.toBeNull();
    act(() => requestQuickLook('b'));
    await screen.findByRole('dialog', { name: 'b.txt' });
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('does not let Quick Look shortcuts save the file in the background', async () => {
    render(<><FilePreviewAppWindow {...props} instanceKey="a" /><QuickLookHost /></>);
    await screen.findByText('a.txt');
    act(() => requestQuickLook('b'));
    await screen.findByRole('dialog', { name: 'b.txt' });
    fireEvent.keyDown(document.activeElement!, { key: 's', ctrlKey: true });
    expect(save).not.toHaveBeenCalled();
    act(() => closeQuickLook());
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(save).toHaveBeenCalledTimes(1);
  });
});
