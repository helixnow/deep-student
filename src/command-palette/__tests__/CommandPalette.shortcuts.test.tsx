import React from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installWorkbenchHost, uninstallWorkbenchHost } from '@/app/workbench/host-runtime';
import { registerWorkspaceHost, resetWorkspaceRegistryForTests, setWorkspaceActiveResource } from '@/features/workbench/apps/notes/workspaceRegistry';
import { resetWindowStoreForTests, useWindowStore } from '@/features/workbench/core/windowStore';
import { useWorkbenchShortcuts } from '@/features/workbench/hooks/useWorkbenchShortcuts';
import { closeAppsPanel, isAppsPanelOpen } from '@/features/workbench/components/appsPanelStore';
import { CommandPalette } from '../CommandPalette';
import { CommandPaletteProvider, useCommandPalette } from '../CommandPaletteProvider';
import { commandRegistry } from '../registry/commandRegistry';
import { shortcutManager } from '../registry/shortcutManager';
import { getChatCommands } from '../modules/chat.commands';
import { NOTES_WORKSPACE_COMMAND_EVENT, notesCommands } from '../modules/notes.commands';
import type { Command } from '../registry/types';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/settingsApi', () => ({ getSetting: vi.fn(), saveSetting: vi.fn(async () => {}) }));

const props = { isDarkMode: false, navigate: vi.fn(), toggleTheme: vi.fn(), switchLanguage: vi.fn() };
const toggle = { key: 'k', ctrlKey: true, code: 'KeyK' };
const save = { key: 's', ctrlKey: true, code: 'KeyS' };
const palette: Command = {
  id: 'global.command-palette', name: 'Palette', category: 'global', shortcut: 'mod+k',
  execute: (deps) => deps.openCommandPalette(),
};

function mount() {
  const execute = vi.fn();
  commandRegistry.registerAll([palette, { id: 'test.save', category: 'global', name: 'Save', shortcut: 'mod+s', execute }]);
  render(
    <CommandPaletteProvider currentView="chat-v2" {...props}>
      <div className="ProseMirror" onKeyDown={e => { if (e.key === 's') e.preventDefault(); }}>
        <span>editor</span>
      </div>
      <div role="dialog" aria-modal="true"><input aria-label="modal" /></div>
      <input aria-label="plain" />
      <CommandPalette />
    </CommandPaletteProvider>,
  );
  return { execute, editor: screen.getByText('editor'), modal: screen.getByLabelText('modal'), input: screen.getByLabelText('plain') };
}

afterEach(() => {
  cleanup();
  closeAppsPanel();
  uninstallWorkbenchHost();
  resetWindowStoreForTests();
  resetWorkspaceRegistryForTests();
  commandRegistry.clear();
  shortcutManager.setRecording(false);
  shortcutManager.resetAll();
});

describe('shortcut ownership', () => {
  it.each([
    ['backspace', { key: 'Backspace' }],
    ['shift+t', { key: 'T', shiftKey: true }],
    ['mod+a', { key: 'a', ctrlKey: true }],
  ] as const)('leaves a remapped %s to editing in a text input', (binding, key) => {
    const { input } = mount();
    act(() => { shortcutManager.setShortcut(palette.id, binding); });
    expect(fireEvent.keyDown(input, key)).toBe(true);
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.keyDown(document.body, key);
    expect(screen.getByRole('combobox')).toHaveFocus();
    expect(fireEvent.keyDown(screen.getByRole('combobox'), key)).toBe(true);
    expect(screen.getByRole('combobox')).toHaveFocus();
  });

  it('preserves standard editing actions even when a custom global command wants them', () => {
    const { input, execute } = mount();
    act(() => { shortcutManager.setShortcut('test.save', 'mod+z'); });
    expect(fireEvent.keyDown(input, { key: 'z', ctrlKey: true })).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('runs unclaimed shortcuts only after the editor and local handlers get a chance to consume them', () => {
    const { execute, editor, input } = mount();
    fireEvent.keyDown(editor, save);
    expect(execute).not.toHaveBeenCalled();
    input.addEventListener('keydown', (e) => e.stopPropagation(), { once: true });
    fireEvent.keyDown(input, save);
    expect(execute).not.toHaveBeenCalled();
    fireEvent.keyDown(input, save);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('keeps non-palette commands out of nested modal input and recording', () => {
    const { execute, modal, input } = mount();
    fireEvent.keyDown(modal, save);
    fireEvent.keyDown(modal, toggle);
    shortcutManager.setRecording(true);
    fireEvent.keyDown(input, save);
    fireEvent.keyDown(input, toggle);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }, { repeat: true }])('ignores IME and held shortcuts %j', (flags) => {
    const { execute, input } = mount();
    fireEvent.keyDown(input, { ...save, ...flags });
    fireEvent.keyDown(input, { ...toggle, ...flags });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it('lets a rich editor own both default and custom shortcuts and toggles with the new key inside the palette', () => {
    const { editor, input } = mount();
    fireEvent.keyDown(editor, toggle);
    expect(screen.queryByRole('combobox')).toBeNull();
    act(() => { shortcutManager.setShortcut(palette.id, 'mod+j'); });
    const custom = { key: 'j', ctrlKey: true };
    fireEvent.keyDown(editor, custom);
    fireEvent.keyDown(input, toggle);
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.keyDown(input, custom);
    fireEvent.keyDown(screen.getByRole('combobox'), custom);
    expect(screen.queryByRole('combobox')).toBeNull();
    act(() => { shortcutManager.disableShortcut(palette.id); });
    fireEvent.keyDown(input, custom);
    fireEvent.keyDown(input, toggle);
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('does not run a replacement through a shortcut removed in the same dispatch', () => {
    const { execute, input } = mount();
    const replacement = vi.fn();
    act(() => {
      commandRegistry.register({ id: 'test.save', name: 'New', category: 'global', shortcut: 'mod+j', execute: replacement });
      fireEvent.keyDown(input, save);
    });
    expect(execute).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'j', ctrlKey: true });
    expect(replacement).toHaveBeenCalledOnce();
  });
});

function WorkbenchProbe() {
  useWorkbenchShortcuts({ enabled: true });
  const { executeCommand } = useCommandPalette();
  return <button onClick={() => void executeCommand('notes.save')}>previous result</button>;
}

describe('real workbench command routing', () => {
  it('checks the focused window and active resource again when invoking a cached result', async () => {
    installWorkbenchHost();
    const windows = useWindowStore.getState();
    const notes = windows.openWindow({ typeId: 'notes' });
    registerWorkspaceHost(notes, { openResource: vi.fn() });
    setWorkspaceActiveResource(notes, { type: 'note', id: 'A' });
    commandRegistry.registerAll([...notesCommands, ...getChatCommands()]);
    const notesEvent = vi.fn();
    const chatEvent = vi.fn();
    const dispose = registerEventEntries([
      { target: 'window', type: NOTES_WORKSPACE_COMMAND_EVENT, listener: notesEvent },
      { target: 'window', type: 'CHAT_TOGGLE_SIDEBAR', listener: chatEvent },
    ]);
    try {
      render(
        <CommandPaletteProvider currentView="chat-v2" workbenchActive {...props}>
          <WorkbenchProbe />
        </CommandPaletteProvider>,
      );
      const result = screen.getByRole('button', { name: 'previous result' });
      await act(async () => { fireEvent.keyDown(result, save); });
      expect(notesEvent.mock.calls.map(([e]) => e.detail.action)).toEqual(['force-save']);
      setWorkspaceActiveResource(notes, { type: 'mindmap', id: 'B' });
      await act(async () => { fireEvent.click(result); fireEvent.keyDown(result, save); });
      expect(notesEvent).toHaveBeenCalledOnce();
      setWorkspaceActiveResource(notes, { type: 'note', id: 'C' });
      await act(async () => {
        windows.openWindow({ typeId: 'chat' });
        fireEvent.click(result);
        fireEvent.keyDown(result, { key: '\\', ctrlKey: true });
      });
      expect(notesEvent).toHaveBeenCalledOnce();
      expect(chatEvent).toHaveBeenCalledOnce();
      await act(async () => {
        windows.focusWindow(notes);
        fireEvent.keyDown(result, { key: '\\', ctrlKey: true });
      });
      expect(notesEvent.mock.calls.map(([e]) => e.detail.action)).toEqual(['force-save', 'toggle-sidebar']);
      expect(chatEvent).toHaveBeenCalledOnce();
      fireEvent.keyDown(result, toggle);
      expect(isAppsPanelOpen()).toBe(true);
      fireEvent.keyDown(result, { ...toggle, repeat: true });
      expect(isAppsPanelOpen()).toBe(true);
      fireEvent.keyDown(result, toggle);
      expect(isAppsPanelOpen()).toBe(false);
    } finally {
      dispose();
    }
  });
});
