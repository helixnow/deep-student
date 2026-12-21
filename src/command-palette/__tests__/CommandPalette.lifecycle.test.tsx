import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { CommandPalette } from '../CommandPalette';
import { CommandPaletteProvider, useCommandPalette } from '../CommandPaletteProvider';
import { commandRegistry } from '../registry/commandRegistry';
import { commandFavorites } from '../registry/commandFavorites';
import { commandHistory } from '../registry/commandHistory';
import { shortcutManager } from '../registry/shortcutManager';
import type { Command } from '../registry/types';
import { getNavigationCommands } from '../modules/navigation.commands';
import type { CurrentView } from '@/types/navigation';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/settingsApi', () => ({ getSetting: vi.fn(), saveSetting: vi.fn(async () => {}) }));

function Trigger() {
  const { open } = useCommandPalette();
  return <button onClick={open}>launcher</button>;
}

function command(name: string, overrides: Partial<Command> = {}): Command {
  return { id: 'test.' + name, name, category: 'global', execute: vi.fn(), ...overrides };
}

const props = { isDarkMode: false, navigate: vi.fn(), toggleTheme: vi.fn(), switchLanguage: vi.fn() };

function mount(...commands: Command[]) {
  commandRegistry.registerAll(commands);
  const view = render(
    <CommandPaletteProvider currentView="chat-v2" {...props}>
      <Trigger />
      <ContainerSizeProvider width={1180}><CommandPalette /></ContainerSizeProvider>
    </CommandPaletteProvider>,
  );
  const trigger = screen.getByText('launcher');
  trigger.focus();
  fireEvent.click(trigger);
  return { ...view, trigger, input: screen.getByRole('combobox') };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  commandRegistry.clear();
  commandHistory.clear();
  commandFavorites.clear();
  shortcutManager.resetAll();
  vi.useRealTimers();
});

describe('live command palette', () => {
  it('closes after a real navigation command changes the shell view during dispatch', async () => {
    const settings = getNavigationCommands().find(item => item.id === 'nav.goto.settings')!;
    commandRegistry.register(settings);
    function Shell() {
      const [view, setView] = React.useState<CurrentView>('chat-v2');
      return (
        <CommandPaletteProvider {...props} currentView={view} navigate={setView}>
          <Trigger /><output>{view}</output><CommandPalette />
        </CommandPaletteProvider>
      );
    }
    render(<Shell />);
    fireEvent.click(screen.getByText('launcher'));
    await act(async () => { fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' }); });
    expect(screen.getByText('settings', { selector: 'output' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(commandHistory.getRecentCommandIds()).toEqual([settings.id]);
  });

  it('retires the old dialog on a workbench transition and does not revive it when leaving', () => {
    const shell = (active: boolean) => (
      <CommandPaletteProvider currentView="chat-v2" {...props} workbenchActive={active}>
        <Trigger /><CommandPalette />
      </CommandPaletteProvider>
    );
    const { rerender } = render(shell(false));
    fireEvent.click(screen.getByText('launcher'));
    expect(screen.getByRole('combobox')).toHaveFocus();
    rerender(shell(true));
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(shell(false));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('allows a newly registered replacement to run without waiting for the old owner', async () => {
    let release!: () => void;
    const old = command('Slow', { execute: () => new Promise<void>(resolve => { release = resolve; }) });
    const next = command('Replacement', { id: old.id });
    const { input } = mount(old);
    fireEvent.keyDown(input, { key: 'Enter' });
    act(() => { commandRegistry.register(next); });
    expect(screen.getByRole('option')).toHaveTextContent('Replacement');
    await act(async () => { fireEvent.click(screen.getByRole('option')); });
    expect(next.execute).toHaveBeenCalledOnce();
    await act(async () => { release(); });
    expect(commandHistory.getHistory()).toMatchObject([{ commandId: next.id, count: 1 }]);
  });

  it('restores keyboard control if the focused favorite button is dynamically removed', () => {
    const item = command('First');
    const { input } = mount(item, command('Second'));
    const favorite = screen.getByRole('button', { name: /favorite — First/ });
    favorite.focus();
    act(() => commandRegistry.unregister(item.id));
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders late registrations and discards an unmounted selection without executing its neighbour', async () => {
    const first = command('First');
    const second = command('Second');
    const { input } = mount(first);
    let stop!: () => void;
    act(() => { stop = commandRegistry.register(second); });
    expect(screen.getAllByRole('option')).toHaveLength(2);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Second');
    act(stop);
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(input).not.toHaveAttribute('aria-activedescendant');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(first.execute).not.toHaveBeenCalled();
    expect(second.execute).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(first.execute).toHaveBeenCalledOnce();
  });

  it('does not let an old row or its owner dispatch or unregister its same-id replacement', () => {
    const old = command('Old');
    const next = command('Replacement', { id: old.id });
    const stop = commandRegistry.register(old);
    mount();
    const row = screen.getByRole('option');
    act(() => {
      commandRegistry.register(next);
      fireEvent.click(row);
      stop();
    });
    expect(old.execute).not.toHaveBeenCalled();
    expect(next.execute).not.toHaveBeenCalled();
    expect(commandRegistry.getById(next.id)).toBe(next);
    expect(screen.getByRole('option')).toHaveTextContent('Replacement');
    expect(commandHistory.getHistory()).toHaveLength(0);
  });

  it.each(['recent', 'favorites'])('refreshes %s when the command is removed', (mode) => {
    const item = command('Saved');
    commandHistory.record(item.id);
    commandFavorites.add(item.id);
    mount(item);
    fireEvent.click(screen.getByRole('button', { name: 'command_palette:mode_' + mode }));
    expect(screen.getByRole('option')).toHaveTextContent('Saved');
    act(() => commandRegistry.unregister(item.id));
    expect(screen.queryByRole('option')).toBeNull();
    expect(screen.getByTestId('command-palette-browse-all')).toBeInTheDocument();
  });

  it('rechecks availability on click without recording or closing a disabled command', async () => {
    let enabled = true;
    const item = command('Save', { isEnabled: () => enabled });
    const { input } = mount(item);
    enabled = false;
    await act(async () => { fireEvent.click(screen.getByRole('option')); });
    expect(item.execute).not.toHaveBeenCalled();
    expect(commandHistory.getHistory()).toHaveLength(0);
    expect(showGlobalNotification).toHaveBeenCalledOnce();
    expect(input.closest('[data-state]')).toHaveAttribute('data-state', 'open');
  });

  it('tracks changes to the displayed shortcut while the list is open', () => {
    const item = command('Action', { shortcut: 'mod+s' });
    mount(item);
    const row = screen.getByRole('option');
    expect(row).toHaveTextContent(/S$/);
    act(() => { shortcutManager.setShortcut(item.id, 'mod+j'); });
    expect(row).toHaveTextContent(/J$/);
    act(() => { shortcutManager.setShortcut(item.id, ''); });
    expect(row.querySelector('.command-palette-item-shortcut')).toBeNull();
  });

  it('locks an in-flight action, then keeps a reopened palette intact when it finishes', async () => {
    let release!: () => void;
    const execution = new Promise<void>((resolve) => { release = resolve; });
    const item = command('Slow', { execute: vi.fn(() => execution) });
    const { input, trigger } = mount(item);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByRole('option'));
    expect(item.execute).toHaveBeenCalledOnce();
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.click(trigger);
    const next = screen.getByRole('combobox');
    fireEvent.change(next, { target: { value: '>Next' } });
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(250); });
    expect(screen.getByRole('combobox')).toHaveValue('>Next');
    expect(screen.getByRole('combobox')).toHaveFocus();
    expect(commandHistory.getHistory()).toMatchObject([{ commandId: item.id, count: 1 }]);
  });

  it('keeps both explicit failure and rejection recoverable, recording only the successful retry', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ success: false, message: 'busy' })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ success: true });
    const { input, trigger } = mount(command('Retry', { execute }));
    fireEvent.change(input, { target: { value: '>Retry' } });
    for (let attempt = 1; attempt <= 2; attempt++) {
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(screen.getByRole('combobox')).toHaveValue('>Retry');
      expect(input).toHaveFocus();
      expect(showGlobalNotification).toHaveBeenCalledTimes(attempt);
      expect(commandHistory.getHistory()).toHaveLength(0);
    }
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(trigger).toHaveFocus();
    expect(commandHistory.getHistory()).toMatchObject([{ commandId: 'test.Retry', count: 1 }]);
  });

  it('deactivates the whole exiting dialog immediately, including pointer actions and favorites', () => {
    const item = command('Exit');
    const { input, trigger } = mount(item);
    const dialog = screen.getByRole('dialog');
    const row = screen.getByRole('option');
    const star = row.querySelector('button')!;
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(dialog.hasAttribute('inert') || !dialog.isConnected).toBe(true);
    fireEvent.click(row);
    fireEvent.click(star);
    expect(item.execute).not.toHaveBeenCalled();
    expect(commandFavorites.isFavorite(item.id)).toBe(false);
  });
});
