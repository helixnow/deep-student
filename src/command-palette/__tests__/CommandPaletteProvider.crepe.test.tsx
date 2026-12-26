import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CrepeEditor } from '@/components/crepe/CrepeEditor';
import { setupMilkdownTimers } from '@/components/crepe/__tests__/milkdownTimers';
import { MENU_COMMAND_PALETTE_EVENT } from '@/menu';
import { CommandPaletteProvider } from '../CommandPaletteProvider';
import { shortcutManager } from '../registry/shortcutManager';

setupMilkdownTimers();

it('routes blank editor Mod-K through the menu only when the default binding is available', async () => {
  const originalGetClientRects = Range.prototype.getClientRects;
  if (!originalGetClientRects) {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  }
  const ready = vi.fn();
  const menu = vi.fn();
  const recording = vi.spyOn(shortcutManager, 'isRecording').mockReturnValue(false);
  const customized = vi.spyOn(shortcutManager, 'hasCustomShortcut').mockReturnValue(false);
  window.addEventListener(MENU_COMMAND_PALETTE_EVENT, menu);
  const view = render(
    <CommandPaletteProvider currentView="chat-v2" navigate={vi.fn()} toggleTheme={vi.fn()}
      isDarkMode={false} switchLanguage={vi.fn()}>
      <CrepeEditor defaultValue="" onReady={ready} />
    </CommandPaletteProvider>,
  );
  try {
    await waitFor(() => expect(ready).toHaveBeenCalled(), { timeout: 5000 });
    const editor = view.container.querySelector<HTMLElement>('.ProseMirror')!;
    editor.focus();
    const mac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);
    const press = () => fireEvent.keyDown(editor, {
      key: 'k', code: 'KeyK', ctrlKey: !mac, metaKey: mac,
    });
    recording.mockReturnValue(true);
    expect(press()).toBe(true);
    recording.mockReturnValue(false);
    customized.mockReturnValue(true);
    expect(press()).toBe(true);
    expect(customized).toHaveBeenCalledWith('global.command-palette');
    customized.mockReturnValue(false);
    view.container.setAttribute('aria-modal', 'true');
    expect(press()).toBe(true);
    expect(menu).not.toHaveBeenCalled();
    view.container.removeAttribute('aria-modal');
    expect(press()).toBe(false);
    expect(menu).toHaveBeenCalledOnce();
    expect(menu.mock.calls[0][0]).toBeInstanceOf(CustomEvent);
  } finally {
    window.removeEventListener(MENU_COMMAND_PALETTE_EVENT, menu);
    view.unmount();
    recording.mockRestore();
    customized.mockRestore();
    Range.prototype.getClientRects = originalGetClientRects;
  }
});
