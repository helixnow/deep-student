import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/ui-kernel/react', () => ({
  useSlot: () => [],
}));

vi.mock('@/ui-kernel/settingsBreadcrumb', () => ({
  resolveSettingsBreadcrumbLabel: () => 'Appearance',
}));

vi.mock('@/stores/settingsShellStore', () => ({
  useSettingsShellStore: (selector: (state: { activeTab: string }) => unknown) =>
    selector({ activeTab: 'appearance' }),
}));

vi.mock('@/features/settings/components/Settings', () => ({
  WorkbenchSettings: () => <div data-testid="mock-settings" />,
}));

vi.mock('@/features/settings/components/SettingsShellSidebar', () => ({
  SettingsShellSidebar: () => <div data-testid="mock-settings-sidebar" />,
}));

import SettingsAppWindow from '../SettingsAppWindow';
import type { AppWindowProps } from '../../core/types';

function renderSettingsWindow(requestClose: () => Promise<void>) {
  const props: AppWindowProps = {
    windowId: 'win-settings-1',
    typeId: 'settings',
    instanceKey: null,
    isFocused: true,
    onTitleChange: vi.fn(),
    requestClose,
  };
  return render(
    <div data-wb-window="win-settings-1" data-focused="true">
      <SettingsAppWindow {...props} />
    </div>,
  );
}

describe('SettingsAppWindow Escape portal guard', () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('closes the Settings window on Escape when no portal overlay is open', () => {
    const requestClose = vi.fn().mockResolvedValue(undefined);
    renderSettingsWindow(requestClose);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(requestClose).toHaveBeenCalledTimes(1);
  });

  it('lets Escape reach the focused shortcut editor before closing settings', () => {
    const requestClose = vi.fn().mockResolvedValue(undefined);
    const { container } = renderSettingsWindow(requestClose);
    const editor = document.createElement('div');
    editor.dataset.shortcutEditor = 'true';
    const button = document.createElement('button');
    editor.append(button);
    container.querySelector('[data-wb-window]')!.append(editor);
    const cancel = vi.fn();
    editor.addEventListener('keydown', cancel);
    button.focus();
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(requestClose).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'listbox portal', setup: (el: HTMLElement) => el.setAttribute('role', 'listbox') },
    { label: 'menu portal', setup: (el: HTMLElement) => el.setAttribute('role', 'menu') },
    {
      label: 'Radix popper portal',
      setup: (el: HTMLElement) => el.setAttribute('data-radix-popper-content-wrapper', ''),
    },
  ])('does not close the Settings window when $label is open in document.body', ({ setup }) => {
    const requestClose = vi.fn().mockResolvedValue(undefined);
    renderSettingsWindow(requestClose);

    const portal = document.createElement('div');
    setup(portal);
    document.body.appendChild(portal);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(requestClose).not.toHaveBeenCalled();

    portal.remove();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(requestClose).toHaveBeenCalledTimes(1);
  });
});
