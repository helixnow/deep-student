import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShortcutSettings } from '../components/ShortcutSettings';
import { commandRegistry } from '../registry/commandRegistry';
import { shortcutManager } from '../registry/shortcutManager';
import type { Command } from '../registry/types';

vi.mock('@/features/settings', () => ({
  SettingSection: ({ children }: React.PropsWithChildren) => <section>{children}</section>,
  settingsQuietInteractiveRowClassName: '',
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/settingsApi', () => ({ getSetting: vi.fn(), saveSetting: vi.fn(async () => {}) }));

const item: Command = { id: 'test.note', name: 'Open note', category: 'notes', execute: vi.fn() };
function start() {
  const stop = commandRegistry.register(item);
  render(<ShortcutSettings />);
  fireEvent.click(screen.getByRole('button', { name: /Open note -/ }));
  const recorder = screen.getByText('command_palette:press_shortcut');
  expect(recorder).toHaveFocus();
  expect(shortcutManager.isRecording()).toBe(true);
  return { recorder, stop };
}

afterEach(() => {
  cleanup();
  commandRegistry.clear();
  shortcutManager.resetAll();
});

describe('shortcut recorder', () => {
  it('releases global shortcuts and removes the recorder when the command unloads', () => {
    const { stop } = start();
    act(stop);
    expect(shortcutManager.isRecording()).toBe(false);
    expect(screen.queryByText('Open note')).toBeNull();
    expect(screen.getByRole('searchbox')).toHaveFocus();
    act(() => { commandRegistry.register({ ...item, name: 'New note' }); });
    expect(screen.getByRole('button', { name: /New note -/ })).toBeInTheDocument();
  });

  it.each([{ keyCode: 229 }, { isComposing: true }, { repeat: true }])('ignores IME or repeat %j and can cancel cleanly', flags => {
    const { recorder } = start();
    fireEvent.keyDown(recorder, { key: 'j', ctrlKey: true, ...flags });
    expect(shortcutManager.isRecording()).toBe(true);
    expect(recorder).toHaveFocus();
    fireEvent.keyDown(recorder, { key: 'Escape', keyCode: 229 });
    expect(shortcutManager.isRecording()).toBe(true);
    fireEvent.keyDown(recorder, { key: 'Escape' });
    expect(shortcutManager.isRecording()).toBe(false);
    expect(screen.getByRole('button', { name: /Open note -/ })).toHaveFocus();
  });

  it('does not save the previous recording to a replacement with the same id', () => {
    const { recorder } = start();
    fireEvent.keyDown(recorder, { key: 'j', ctrlKey: true });
    expect(shortcutManager.isRecording()).toBe(false);
    const save = screen.getByRole('button', { name: '保存' });
    act(() => {
      commandRegistry.register({ ...item, name: 'New note' });
      fireEvent.click(save);
    });
    expect(shortcutManager.hasCustomShortcut(item.id)).toBe(false);
    expect(screen.getByRole('button', { name: /New note -/ })).toBeInTheDocument();
  });

  it('lets the recording be saved once the conflicting command is removed', () => {
    const stop = commandRegistry.register({ ...item, id: 'test.other', name: 'Other', shortcut: 'mod+j' });
    const { recorder } = start();
    fireEvent.keyDown(recorder, { key: 'j', ctrlKey: true });
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeDisabled();
    act(stop);
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(shortcutManager.getShortcut(item.id)).toBe('mod+j');
    expect(screen.getByRole('button', { name: /Open note -/ })).toHaveFocus();
  });
});
