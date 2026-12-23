import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import en from '@/locales/en-US/chatV2.json';
import { MessageTouchActionBar } from '../message/MessageTouchActionBar';

// The shared test translation shim only serves Chinese strings.
const i18n = createInstance();
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: i18n.getFixedT('en-US', 'chatV2') }),
}));

async function openActions() {
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { chatV2: en } } });
  const actions = {
    onClose: vi.fn(),
    onCopy: vi.fn(async () => {}),
    onRetry: vi.fn(async () => {}),
    onSaveAsNote: vi.fn(async () => {}),
    onDelete: vi.fn(async () => {}),
  };
  render(<MessageTouchActionBar {...actions} open isUser={false} isLocked={false} canEdit={false} canDelete />);
  return actions;
}

describe('MessageTouchActionBar', () => {
  it('does not scroll a long reply to its end when opening the toolbar', async () => {
    await i18n.init({ lng: 'en-US', resources: { 'en-US': { chatV2: en } } });
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { observers.push(callback); }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    try {
      render(
        <div data-slot="message-list">
          <MessageTouchActionBar open isUser={false} isLocked={false} canEdit={false} canDelete
            onCopy={vi.fn()} onClose={vi.fn()} onDelete={vi.fn()} />
        </div>,
      );
      const row = screen.getByRole('toolbar').closest<HTMLElement>('[data-slot="message-touch-action-bar"]')!;
      row.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 480, 490);
      row.getBoundingClientRect = () => new DOMRect(0, 1500, 480, 42);
      row.scrollIntoView = vi.fn();
      act(() => observers.forEach(callback => callback([], {} as ResizeObserver)));
      expect(row.scrollIntoView).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('only auto-closes the toolbar that initiated the copy', async () => {
    await i18n.init({ lng: 'en-US', resources: { 'en-US': { chatV2: en } } });
    const close = vi.fn();
    const toolbar = (open: boolean) => (
      <MessageTouchActionBar
        open={open} isUser isLocked={false} canEdit canDelete
        onCopy={async () => {}} onDelete={async () => {}} onClose={close}
      />
    );
    vi.useFakeTimers();
    try {
      const { rerender } = render(toolbar(true));
      const copy = () => fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
      await act(async () => { copy(); });
      rerender(toolbar(false));
      rerender(toolbar(true));
      act(() => { vi.advanceTimersByTime(1000); });
      expect(close).not.toHaveBeenCalled();
      await act(async () => { copy(); });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps localized action names when the toolbar collapses to icons', async () => {
    const actions = await openActions();
    const save = screen.getByRole('button', { name: 'Save as Note' });
    expect(save).toHaveTextContent('Save as Note');
    expect(save).toHaveAttribute('title', 'Save as Note');
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    await waitFor(() => expect(actions.onClose).toHaveBeenCalledOnce());
    expect(actions.onRetry).toHaveBeenCalledOnce();
    expect(actions.onDelete).not.toHaveBeenCalled();
  });

  it('dedicates the row to confirmation and keeps the first cancel non-destructive', async () => {
    const actions = await openActions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('button', { name: 'Confirm Delete' })).toHaveTextContent('Confirm Delete');
    expect(screen.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeInTheDocument();
    expect(actions.onClose).not.toHaveBeenCalled();
    expect(actions.onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }));
    await waitFor(() => expect(actions.onDelete).toHaveBeenCalledOnce());
  });
});
