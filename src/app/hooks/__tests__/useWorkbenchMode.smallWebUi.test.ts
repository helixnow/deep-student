import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { i18n as I18n } from 'i18next';
import { APP_EVENTS, dispatchAppEvent } from '@/events';

const { isWebUiShellMock, mobilePlatform } = vi.hoisted(() => ({
  mobilePlatform: vi.fn(() => false),
  isWebUiShellMock: vi.fn(() => true),
}));

vi.mock('@/utils/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/platform')>();
  return {
    ...actual,
    isDesktop: () => false,
    isMobilePlatform: () => mobilePlatform(),
    isWebUiShell: () => isWebUiShellMock(),
  };
});

vi.mock('../../workbench/load', () => ({
  loadWorkbenchHost: vi.fn(async () => {}),
}));

vi.mock('@/shared/workbenchHost', () => ({
  flushWorkbenchSnapshot: vi.fn(),
  handoffWorkbenchToLegacy: vi.fn(() => null),
  hasDirtyWorkbenchWindows: vi.fn(() => false),
  installLegacyWorkbenchNavigation: vi.fn(),
  runWorkbenchDeactivationTransaction: vi.fn(async () => true),
}));

vi.mock('@/features/settings/components/workbenchMode', () => ({
  resolveWorkbenchModeEnabled: vi.fn(async () => ({ enabled: true })),
}));

import { handoffWorkbenchToLegacy, hasDirtyWorkbenchWindows } from '@/shared/workbenchHost';
import { useWorkbenchMode, WORKBENCH_MODE_CACHE_KEY } from '../useWorkbenchMode';
import { loadWorkbenchHost } from '../../workbench/load';

const fakeI18n = { t: (k: string) => k } as unknown as I18n;

describe('useWorkbenchMode small WebUI viewport cold start', () => {
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    isWebUiShellMock.mockReturnValue(true);
    mobilePlatform.mockReturnValue(false);
  });

  function resize(width: number) {
    act(() => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      window.dispatchEvent(new Event('resize'));
    });
  }

  function noteEditor(focused: boolean) {
    const note = document.createElement('section');
    note.dataset.wbWindow = '';
    if (focused) note.dataset.focused = 'true';
    note.innerHTML = `<div data-wb-notes-workspace><div class="notes-crepe-shell" data-note-id="a">
      <div class="ProseMirror" contenteditable="true" tabindex="0"></div>
    </div></div>`;
    document.body.append(note);
    const editor = note.querySelector<HTMLElement>('.ProseMirror')!;
    editor.focus();
    return editor;
  }

  afterEach(() => {
    document.querySelectorAll('[data-wb-window]').forEach((node) => node.remove());
    vi.mocked(hasDirtyWorkbenchWindows).mockReturnValue(false);
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalInnerWidth,
    });
  });

  it('does not replay startup mode over a later switch or write the cache after unmount', async () => {
    resize(1280);
    const { result, unmount } = renderHook(() => useWorkbenchMode(fakeI18n));
    act(() => dispatchAppEvent(APP_EVENTS.WORKBENCH_MODE_CHANGED, { enabled: false }));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(result.current.workbenchActive).toBe(false);
    expect(localStorage.getItem(WORKBENCH_MODE_CACHE_KEY)).toBe('false');
    unmount();
    act(() => dispatchAppEvent(APP_EVENTS.WORKBENCH_MODE_CHANGED, { enabled: true }));
    expect(localStorage.getItem(WORKBENCH_MODE_CACHE_KEY)).toBe('false');
  });

  it('keeps the narrow shell available when the host chunk fails to load', async () => {
    resize(390);
    vi.mocked(loadWorkbenchHost).mockRejectedValueOnce(new Error('host chunk unavailable'));
    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(loadWorkbenchHost).toHaveBeenCalled();
    expect(result.current.workbenchActive).toBe(false);
  });

  it('starts in mobile WebUI (workbenchActive=false) on 390px WebUI viewport', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 390,
    });

    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    expect(result.current.workbenchActive).toBe(false);

    await waitFor(() => {
      expect(result.current.workbenchActive).toBe(false);
    });
  });

  it('activates workbench on wide 1280px WebUI viewport', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1280,
    });

    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    await waitFor(() => {
      expect(result.current.workbenchActive).toBe(true);
    });
  });

  it('keeps the live editor across repeated crossings and respects a later focus change', () => {
    resize(1440);
    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    const editor = noteEditor(true);
    for (const width of [768, 767, 600, 390, 768, 767, 1440]) {
      resize(width);
      expect(result.current.workbenchActive).toBe(true);
      expect(document.activeElement).toBe(editor);
    }
    expect(handoffWorkbenchToLegacy).not.toHaveBeenCalled();
    editor.blur();
    resize(767);
    expect(result.current.workbenchActive).toBe(false);
    expect(handoffWorkbenchToLegacy).toHaveBeenCalledTimes(1);
  });

  it('never pins a background or modal note editor', () => {
    resize(1440);
    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    const editor = noteEditor(false);
    resize(600);
    expect(result.current.workbenchActive).toBe(false);
    resize(1440);
    editor.closest('section')!.dataset.focused = 'true';
    editor.setAttribute('aria-modal', 'true');
    resize(600);
    expect(result.current.workbenchActive).toBe(false);
  });

  it('retains a dirty desktop through one narrow visit, then re-evaluates next time', () => {
    resize(1440);
    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    vi.mocked(hasDirtyWorkbenchWindows).mockReturnValue(true);
    resize(767);
    vi.mocked(hasDirtyWorkbenchWindows).mockReturnValue(false);
    resize(600);
    expect(result.current.workbenchActive).toBe(true);
    resize(768);
    resize(767);
    expect(result.current.workbenchActive).toBe(false);
  });

  it('keeps mobile platform shells outside the desktop at all widths', () => {
    mobilePlatform.mockReturnValue(true);
    resize(1440);
    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    noteEditor(true);
    resize(390);
    expect(result.current.workbenchActive).toBe(false);
    resize(1440);
    expect(result.current.workbenchActive).toBe(false);
    expect(handoffWorkbenchToLegacy).not.toHaveBeenCalled();
  });

  it('does not mistake an inline search field for the active document', () => {
    resize(1440);
    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    const editor = noteEditor(true);
    const search = document.createElement('input');
    editor.parentElement!.append(search);
    search.focus();
    resize(600);
    expect(result.current.workbenchActive).toBe(false);
  });
});
