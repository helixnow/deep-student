import React from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DsDialog } from '@/components/ui/DsDialog';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { CommandPalette } from '../CommandPalette';
import { CommandPaletteProvider, useCommandPalette } from '../CommandPaletteProvider';
import { commandFavorites } from '../registry/commandFavorites';
import { commandHistory } from '../registry/commandHistory';
import { commandRegistry } from '../registry/commandRegistry';

function Trigger() {
  const { open } = useCommandPalette();
  return <button onClick={open}>launcher</button>;
}

function mount(width = 1180) {
  const run = vi.fn();
  const nestedClosed = vi.fn();
  let showModal!: (open: boolean) => void;
  function Nested() {
    const [open, setOpen] = React.useState(false);
    showModal = setOpen;
    return (
      <DsDialog open={open} aria-label="Details" showClose={false}
        onOpenChange={value => { setOpen(value); if (!value) nestedClosed(); }}>
        <button>Keep editing</button>
      </DsDialog>
    );
  }
  commandRegistry.registerAll([
    { id: 'test.one', name: 'Alpha', category: 'notes', execute: () => showModal(true) },
    { id: 'test.two', name: 'Beta', category: 'notes', execute: run },
  ]);
  render(
    <CommandPaletteProvider currentView="chat-v2" navigate={vi.fn()} isDarkMode={false}
      toggleTheme={vi.fn()} switchLanguage={vi.fn()}>
      <Trigger />
      <ContainerSizeProvider width={width}><CommandPalette /></ContainerSizeProvider>
      <Nested />
    </CommandPaletteProvider>,
  );
  const trigger = screen.getByText('launcher');
  trigger.focus();
  fireEvent.click(trigger);
  return { input: screen.getByRole('combobox'), trigger, run, showModal, nestedClosed };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  commandRegistry.clear();
  commandHistory.clear();
  commandFavorites.clear();
});

describe('command palette keyboard and modal focus', () => {
  it('tracks landscape keyboard height and offset only while open and protects focus on group labels', () => {
    const viewport = Object.assign(new EventTarget(), { height: 390, offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    const { input, trigger } = mount(844);
    const backdrop = screen.getByRole('dialog');
    expect(backdrop.style.getPropertyValue('--cp-viewport-height')).toBe('390px');
    viewport.height = 214;
    viewport.dispatchEvent(new Event('resize'));
    viewport.offsetTop = 12;
    viewport.dispatchEvent(new Event('scroll'));
    expect(backdrop.style.getPropertyValue('--cp-viewport-height')).toBe('214px');
    expect(backdrop.style.getPropertyValue('--cp-viewport-top')).toBe('12px');
    expect(fireEvent.mouseDown(backdrop.querySelector('.command-palette-group-label')!)).toBe(false);
    expect(fireEvent.mouseDown(input)).toBe(true);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    viewport.dispatchEvent(new Event('resize'));
    expect(backdrop.style.getPropertyValue('--cp-viewport-height')).toBe('');
  });

  it('uses native scrollbars in forced colors and keeps the selected row visible on resize', () => {
    vi.stubGlobal('matchMedia', (query: string) => Object.assign(new EventTarget(), { matches: query === '(forced-colors: active)' }));
    const observers = new Map<Element, () => void>();
    vi.stubGlobal('ResizeObserver', class {
      private readonly callback: () => void;
      constructor(callback: () => void) { this.callback = callback; }
      observe(target: Element) { observers.set(target, this.callback); }
      disconnect() { observers.forEach((value, key) => { if (value === this.callback) observers.delete(key); }); }
    });
    const { input } = mount();
    const list = screen.getByRole('listbox');
    expect(list.closest('[data-native-scrollbars]')).toHaveAttribute('data-native-scrollbars', 'true');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    const last = screen.getByRole('option', { selected: true });
    expect(last).toHaveTextContent('Beta');
    last.scrollIntoView = vi.fn();
    observers.get(list)?.();
    expect(last.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(observers.has(list)).toBe(false);
  });

  it('keeps a command-opened modal focused across completion and the next animation frame', async () => {
    const { input, nestedClosed } = mount();
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    await act(async () => { await new Promise(requestAnimationFrame); });
    const button = screen.getByText('Keep editing');
    expect(button).toHaveFocus();
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(nestedClosed).toHaveBeenCalledOnce();
  });

  it('leaves a nested dialog in charge until its own Escape, then returns to search', async () => {
    const { input, showModal, trigger, nestedClosed } = mount();
    act(() => showModal(true));
    await act(async () => { await new Promise(requestAnimationFrame); });
    const button = screen.getByText('Keep editing');
    expect(button).toHaveFocus();
    fireEvent.keyDown(button, { key: 'k', ctrlKey: true });
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(nestedClosed).toHaveBeenCalledOnce();
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(trigger).toHaveFocus();
  });

  it('does not leak IME or navigation events into document handlers', () => {
    const { input, run } = mount();
    const background = vi.fn();
    const dispose = registerEventEntries([{ target: 'document', type: 'keydown', listener: background }]);
    try {
      fireEvent.compositionStart(input);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.keyDown(input, { key: 'Escape' });
      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Alpha');
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(run).not.toHaveBeenCalled();
      expect(background).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('returns arrow navigation to the combobox so Enter runs the selected result', async () => {
    const { input, run } = mount();
    const star = screen.getByRole('button', { name: /favorite — Alpha/ });
    star.focus();
    fireEvent.keyDown(star, { key: 'ArrowDown' });
    expect(input).toHaveFocus();
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Beta');
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Enter' }); });
    expect(run).toHaveBeenCalledOnce();
  });

  it('does not drop focus to the background when removing the last favorite', () => {
    commandFavorites.add('test.one');
    const { input } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'command_palette:mode_favorites' }));
    const star = screen.getByRole('button', { name: /unfavorite — Alpha/ });
    star.focus();
    fireEvent.click(star);
    expect(screen.queryByRole('option')).toBeNull();
    expect(input).toHaveFocus();
  });

  it.each([360, 430, 840])('refreshes the keyboard loop on width %i and skips hidden controls', (width) => {
    const { input, trigger } = mount(width);
    const first = width < 768 ? screen.getByRole('button', { name: /返回|common:back/ }) : input;
    const last = screen.getByRole('button', { name: /favorite — Beta/ });
    const hidden = document.createElement('button');
    hidden.hidden = true;
    last.parentElement!.append(hidden);
    last.focus();
    expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(false);
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: 'Escape' });
    expect(trigger).toHaveFocus();
  });

  it.each(['@a', '#x'])('does not announce a zero count before %s reaches the minimum length', (value) => {
    const { input } = mount();
    fireEvent.change(input, { target: { value } });
    expect(screen.getByTestId('command-palette-scope-min-chars')).toBeInTheDocument();
    expect(screen.queryByTestId('command-palette-result-status')).toBeNull();
    expect(screen.queryByTestId('command-palette-footer-count')).toBeNull();
  });
});
