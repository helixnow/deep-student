import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { UiKernel } from '@/ui-kernel/kernel';
import { UiKernelProvider } from '@/ui-kernel/react';
import settingsPlugin from '@/ui-plugins/official/settings';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { MobileHeaderProvider, MobileLayoutProvider, useSetMobileHeaderActiveView } from '@/components/layout';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { ViewLayerRenderer } from '@/app/components/ViewLayerRenderer';
import { BACK_PRIORITY, installAndroidBackBridge, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { APP_EVENTS, dispatchAppEvent, type SettingsTabId } from '@/events';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import common from '@/locales/en-US/common.json';
import settings from '@/locales/en-US/settings.json';
import workbench from '@/locales/en-US/workbench.json';
import { Settings } from '../Settings';
import { SettingsShellSidebar } from '../SettingsShellSidebar';
import { preferenceBatch } from '../settingsPreferences';
import { createDefaultSystemConfig } from '../settingsConfigDefaults';

const { invoke, notify } = vi.hoisted(() => {
  Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
  return { invoke: vi.fn(), notify: vi.fn() };
});
vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke,
}));
vi.mock('@/components/UnifiedNotification', async original => ({
  ...await original<typeof import('@/components/UnifiedNotification')>(), showGlobalNotification: notify,
}));
vi.mock('react-i18next', async original => {
  const translations = new Map<string, ReturnType<typeof i18next.getFixedT>>();
  return {
    ...await original<typeof import('react-i18next')>(),
    useTranslation: (ns?: string | string[]) => {
      const key = [ns].flat().join('|');
      if (!translations.has(key)) translations.set(key, i18n.getFixedT(null, ns ?? 'common'));
      return { i18n, t: translations.get(key) };
    },
  };
});
vi.mock('@/features/chat/readiness/autoAssignModel', () => ({ autoAssignAllModels: async () => ({ assigned: false }) }));

const i18n = i18next.createInstance();
const origin = 'web_search.site_whitelist';
const data = new Map<string, string>();
const write = vi.fn<(value: string) => Promise<void>>();
const leave = vi.fn(() => true);
const disposers: Array<() => void> = [];
let kernel: UiKernel;

function pendingWrite() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  write.mockReturnValueOnce(promise);
  return async () => act(async () => { resolve(); });
}

beforeEach(async () => {
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), { media, matches: false }));
  // jsdom has no layout boxes. Keep the real ancestry, inert, portal and focus checks.
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
    return this.parentElement;
  });
  data.clear();
  data.set('auto_save', 'false');
  data.set('desktop.workbenchMode', 'true');
  data.set(origin, 'before.invalid');
  write.mockReset().mockResolvedValue(undefined);
  invoke.mockReset().mockImplementation(async (cmd, args) => {
    switch (cmd) {
      case 'get_setting': return data.get(args.key) ?? null;
      case 'save_setting':
        if (args.key === origin) await write(args.value);
        data.set(args.key, args.value);
        return;
      case 'delete_setting': return data.delete(args.key);
      case 'get_vendor_configs':
      case 'get_model_profiles':
      case 'get_api_configurations': return [];
      case 'get_model_assignments': return {};
      case 'is_feature_enabled': return true;
      case 'browser_get_surface_host_mode': return 'embedded';
      default: return null;
    }
  });
  if (!i18n.isInitialized) {
    await i18n.init({ lng: 'en-US', resources: { 'en-US': { common, settings, workbench } }, defaultNS: 'common' });
  }
  kernel = new UiKernel();
  await kernel.install(settingsPlugin, { origin: 'builtin' });
  useSettingsShellStore.setState({ activeTab: 'search' });
  disposers.push(installAndroidBackBridge(), registerBackHandler(leave, BACK_PRIORITY.navigation));
});

afterEach(async () => {
  cleanup();
  disposers.splice(0).forEach(dispose => dispose());
  await kernel.dispose();
  useSettingsShellStore.setState(useSettingsShellStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  leave.mockClear();
  notify.mockClear();
});

function Page({ active = true, embedded = false }: { active?: boolean; embedded?: boolean }) {
  const setActive = useSetMobileHeaderActiveView();
  const view = active ? 'settings' : 'chat-v2';
  React.useLayoutEffect(() => setActive(view), [setActive, view]);
  return (
    <ViewLayerRenderer view="settings" currentView={view} visitedViews={new Set(['settings'])}>
      <Settings onBack={leave} isActive={active} embeddedInWorkbench={embedded} />
    </ViewLayerRenderer>
  );
}

function openSettings(tab?: SettingsTabId, width = 360, embedded = false) {
  if (tab) setPendingSettingsRoute({ tab });
  const tree = (active: boolean, viewport = width) => (
    <UiKernelProvider kernel={kernel}>
      <ContainerSizeProvider width={viewport}>
        <MobileLayoutProvider>
          <MobileHeaderProvider>
            {viewport >= 768 && !embedded && active && (
              <SettingsShellSidebar isSmallScreen={false} globalLeftPanelCollapsed={false} onBack={leave} />
            )}
            <Page active={active} embedded={embedded} />
          </MobileHeaderProvider>
        </MobileLayoutProvider>
      </ContainerSizeProvider>
    </UiKernelProvider>
  );
  const view = render(tree(true));
  return {
    activate: (value: boolean) => view.rerender(tree(value)),
    resize: (viewport: number) => view.rerender(tree(true, viewport)),
    unmount: view.unmount,
  };
}

const back = () => act(() => { expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true); });
const header = () => fireEvent.click(screen.getByRole('button', { name: common.mobile_header.back }));
const directory = () => screen.findByRole('searchbox', {}, { timeout: 3000 });
const sites = () => screen.findByPlaceholderText(settings.placeholders.whitelist_example, {}, { timeout: 4000 });
const route = (tab: SettingsTabId) => act(() => dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab }));
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

async function editSearch() {
  const view = openSettings('search');
  const input = await sites();
  expect(input).toHaveValue('before.invalid');
  type(input, 'after.invalid');
  back();
  await directory();
  expect(leave).not.toHaveBeenCalled();
  return view;
}

describe('standalone settings navigation with persisted search preferences', () => {
  it.each([['system', back], ['header', header]] as const)('waits for the pending save on %s back', async (_, exit) => {
    await editSearch();
    const finish = pendingWrite();
    exit();
    await waitFor(() => expect(write).toHaveBeenCalledWith('after.invalid'));
    expect(leave).not.toHaveBeenCalled();
    back();
    header();
    expect(leave).not.toHaveBeenCalled();
    await finish();
    expect(data.get(origin)).toBe('after.invalid');
    expect(leave).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
  });

  it('does not leave after a failed header save and retries from the directory', async () => {
    await editSearch();
    write.mockRejectedValueOnce(new Error('offline'));
    header();
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(leave).not.toHaveBeenCalled();
    expect(data.get(origin)).toBe('before.invalid');
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent(settings.notifications.silent_save_failed);
    fireEvent.click(within(error).getByRole('button', { name: common.retry }));
    await waitFor(() => expect(leave).toHaveBeenCalledOnce());
    expect(data.get(origin)).toBe('after.invalid');
  });

  it('does not write a clean directory over a newer value', async () => {
    openSettings();
    await directory();
    data.set(origin, 'other-window.invalid');
    header();
    await waitFor(() => expect(leave).toHaveBeenCalledOnce());
    expect(data.get(origin)).toBe('other-window.invalid');
    expect(write).not.toHaveBeenCalled();
  });

  it('never lets a late success navigate a new visit', async () => {
    const view = await editSearch();
    const finish = pendingWrite();
    header();
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    view.activate(false);
    back();
    expect(leave).toHaveBeenCalledOnce();
    leave.mockClear();
    view.activate(true);
    await finish();
    expect(leave).not.toHaveBeenCalled();
  });

  it('never lets a late success navigate another section', async () => {
    await editSearch();
    const finish = pendingWrite();
    header();
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    route('appearance');
    await finish();
    expect(leave).not.toHaveBeenCalled();
  });
});

describe('settings section drafts', () => {
  it('commits a focused numeric draft before consecutive native back calls', async () => {
    openSettings('search');
    await sites();
    const numeric = screen.getByDisplayValue('180');
    numeric.focus();
    type(numeric, '300');
    act(() => {
      expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true);
      expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true);
    });
    await waitFor(() => expect(leave).toHaveBeenCalledOnce());
    expect(data.get('web_search.inject.snippet_max_chars')).toBe('300');
  });

  it('keeps a registered dirty editor mounted until the user chooses to discard it', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'macos' });
    openSettings('workbench', 640);
    const advanced = await screen.findByRole('button', { name: workbench.settings.browserAdvanced }, { timeout: 4000 });
    await waitFor(() => expect(advanced).toBeEnabled());
    fireEvent.click(advanced);
    const url = screen.getByLabelText(settings.workbenchBrowserCdpUrl.title);
    url.focus();
    type(url, 'http://localhost:9999');
    expect(useSettingsShellStore.getState().hasDirtySettings()).toBe(true);
    back();
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeVisible());
    back();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(url).toHaveValue('http://localhost:9999');
    expect(url).toBeVisible();
    expect(url).toHaveFocus();
    header();
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: workbench.settings.unsavedTabGuard.confirm }));
    await directory();
    expect(data.has('desktop.workbenchBrowserCdpUrl')).toBe(false);
    expect(leave).not.toHaveBeenCalled();
  });

  it('only writes changed preferences and preserves an unrelated updated value', async () => {
    await editSearch();
    data.set('web_search.timeout_ms', '21000');
    header();
    await waitFor(() => expect(leave).toHaveBeenCalledOnce());
    expect(data.get(origin)).toBe('after.invalid');
    expect(data.get('web_search.timeout_ms')).toBe('21000');
  });

  it('does not rewrite untouched values when the initial auto-save timer expires', async () => {
    data.set('auto_save', 'true');
    openSettings();
    await directory();
    data.set(origin, 'other-window.invalid');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)); });
    expect(data.get(origin)).toBe('other-window.invalid');
    expect(write).not.toHaveBeenCalled();
  });

  it('joins a pending auto-save instead of starting a second write or leaving early', async () => {
    data.set('auto_save', 'true');
    const finish = pendingWrite();
    await editSearch();
    await waitFor(() => expect(write).toHaveBeenCalledWith('after.invalid'), { timeout: 2500 });
    header();
    await act(async () => {});
    expect(write).toHaveBeenCalledOnce();
    expect(leave).not.toHaveBeenCalled();
    await finish();
    expect(leave).toHaveBeenCalledOnce();
  });
});

async function editWorkbench(width: number) {
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'macos' });
  const view = openSettings('workbench', width);
  const advanced = await screen.findByRole('button', { name: workbench.settings.browserAdvanced }, { timeout: 4000 });
  await waitFor(() => expect(advanced).toBeEnabled());
  fireEvent.click(advanced);
  const url = screen.getByLabelText(settings.workbenchBrowserCdpUrl.title) as HTMLInputElement;
  url.focus();
  type(url, 'http://localhost:9999');
  url.setSelectionRange(7, 16, 'backward');
  expect(useSettingsShellStore.getState().hasDirtySettings()).toBe(true);
  return { view, url };
}

const decide = (choice: 'cancel' | 'confirm') => {
  const dialog = screen.getByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: workbench.settings.unsavedTabGuard[choice] }));
};
const home = () => fireEvent.click(screen.getByRole('button', { name: settings.sidebar.back_to_home }));

describe('standalone settings across layout changes', () => {
  it('preserves an open section, unsaved draft, caret and focus through both breakpoints', async () => {
    const { view, url } = await editWorkbench(844);
    for (const width of [360, 430, 844]) {
      view.resize(width);
      expect(url).toBeInTheDocument();
      expect(url).toHaveValue('http://localhost:9999');
      expect(url).toHaveFocus();
      expect([url.selectionStart, url.selectionEnd, url.selectionDirection]).toEqual([7, 16, 'backward']);
      expect(useSettingsShellStore.getState().hasDirtySettings()).toBe(true);
    }
  });

  it('keeps a pending discard prompt through rotation and cancels back to the original field', async () => {
    const { view, url } = await editWorkbench(430);
    back();
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeVisible());
    view.resize(844);
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    decide('cancel');
    await waitFor(() => expect(url).toHaveFocus());
    expect(url).toHaveValue('http://localhost:9999');
  });

  it.each([[430, 844], [844, 360]])('restores the draft when rotating removes the focused return button at %s', async (from, to) => {
    const { view, url } = await editWorkbench(from);
    const opener = screen.getByRole('button', { name: from < 768 ? common.mobile_header.back : settings.sidebar.back_to_home });
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeVisible());
    view.resize(to);
    expect(opener).not.toBeInTheDocument();
    decide('cancel');
    await waitFor(() => expect(url).toHaveFocus());
    expect([url.selectionStart, url.selectionEnd, url.selectionDirection]).toEqual([7, 16, 'backward']);
    expect(leave).not.toHaveBeenCalled();
  });

  it('returns to the search field after a cancelled search without taking focus for the draft', async () => {
    await editWorkbench(844);
    const search = screen.getByRole('combobox', { name: settings.sidebar.search_placeholder });
    search.focus();
    type(search, 'theme');
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeVisible());
    decide('cancel');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(search).toHaveFocus();
    expect(search).toHaveValue('theme');
    expect(useSettingsShellStore.getState().activeTab).toBe('workbench');
  });

  it('guards the desktop sidebar exit, including cancel, discard and re-entry', async () => {
    const { view } = await editWorkbench(1024);
    home();
    expect(leave).not.toHaveBeenCalled();
    decide('cancel');
    expect(screen.getByLabelText(settings.workbenchBrowserCdpUrl.title)).toHaveValue('http://localhost:9999');
    home();
    decide('confirm');
    await waitFor(() => expect(leave).toHaveBeenCalledOnce());
    view.activate(false);
    view.activate(true);
    await waitFor(() => expect(useSettingsShellStore.getState().hasDirtySettings()).toBe(false));
    expect(data.has('desktop.workbenchBrowserCdpUrl')).toBe(false);
  });

  it('never shows a stale section confirmation over a different view or a later visit', async () => {
    const { view, url } = await editWorkbench(430);
    route('appearance');
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeVisible());
    view.activate(false);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(useSettingsShellStore.getState().pendingTabChange).toBeNull();
    view.activate(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(url).toHaveValue('http://localhost:9999');
  });

  it('retries the original failed write after going wide and narrow again', async () => {
    const view = await editSearch();
    write.mockRejectedValueOnce(new Error('offline'));
    header();
    await screen.findByRole('alert');
    view.resize(844);
    view.resize(430);
    const retry = within(await screen.findByRole('alert')).getByRole('button', { name: common.retry });
    fireEvent.click(retry);
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(data.get(origin)).toBe('after.invalid');
  });

  it('writes the latest preference before leaving via the desktop sidebar after rotating', async () => {
    const view = openSettings('search');
    type(await sites(), 'edited.invalid');
    view.resize(844);
    const finish = pendingWrite();
    home();
    await waitFor(() => expect(write).toHaveBeenCalledWith('edited.invalid'));
    expect(leave).not.toHaveBeenCalled();
    await finish();
    await waitFor(() => expect(leave).toHaveBeenCalledOnce());
    expect(data.get(origin)).toBe('edited.invalid');
  });
});

describe('standalone settings incremental writes', () => {
  it('projects changed keys onto the declared public preferences before invoking IPC', async () => {
    const config = { ...createDefaultSystemConfig(), webSearchWhitelist: 'ok.invalid' };
    const batch = preferenceBatch(config, new Set([origin, 'deep-student-config', 'mcp.tools.list', 'other']));
    expect(batch.values).toEqual({ [origin]: 'ok.invalid' });
    await batch.save();
    expect(invoke.mock.calls).toEqual([
      ['get_setting', { key: origin }],
      ['save_setting', { key: origin, value: 'ok.invalid' }],
    ]);
  });

  it('does not overwrite a newer unrelated change from an idle wide window', async () => {
    data.set('auto_save', 'true');
    openSettings('search', 1024);
    await sites();
    data.set(origin, 'other-window.invalid');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)); });
    expect(data.get(origin)).toBe('other-window.invalid');
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps a failed desktop exit visible and retries once without overwriting unrelated changes', async () => {
    openSettings('search', 1024);
    type(await sites(), 'wide.invalid');
    data.set('web_search.timeout_ms', '24000');
    write.mockRejectedValueOnce(new Error('offline'));
    home();
    const error = await screen.findByRole('alert');
    expect(leave).not.toHaveBeenCalled();
    expect(data.get(origin)).toBe('before.invalid');
    fireEvent.click(within(error).getByRole('button', { name: common.retry }));
    await waitFor(() => expect(leave).toHaveBeenCalledOnce());
    expect(write).toHaveBeenCalledTimes(2);
    expect(data.get(origin)).toBe('wide.invalid');
    expect(data.get('web_search.timeout_ms')).toBe('24000');
  });
});

describe('settings directory return and keyboard ownership', () => {
  it('returns from a search to the same result, query and scroll position before clearing the search', async () => {
    openSettings();
    const input = await directory();
    input.focus();
    type(input, 'theme');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const option = document.activeElement as HTMLButtonElement;
    expect(option).toHaveAccessibleName(/Theme/);
    const viewport = input.closest<HTMLElement>('.settings-mobile-sheet-scroll-viewport')!;
    viewport.scrollTop = 123;
    fireEvent.click(option);
    await waitFor(() => expect(document.querySelector('.settings-search-hit h3')).toHaveFocus(), { timeout: 3000 });
    back();
    const restored = await directory();
    expect(restored).toHaveValue('theme');
    expect(restored.closest('.settings-mobile-sheet-scroll-viewport')?.scrollTop).toBe(123);
    expect(document.activeElement).toHaveTextContent(option.textContent!);
    header();
    expect(restored).toHaveValue('');
    expect(leave).not.toHaveBeenCalled();
    header();
    expect(leave).toHaveBeenCalledOnce();
  });

  it('puts focus on the new page, restores the originating row and remembers the section reading position', async () => {
    openSettings();
    const input = await directory();
    const category = () => screen.getByRole('button', { name: settings.categories.experience });
    const viewport = input.closest<HTMLElement>('.settings-mobile-sheet-scroll-viewport')!;
    viewport.scrollTop = 87;
    category().focus();
    fireEvent.click(category());
    const panel = await screen.findByRole('tabpanel');
    expect(panel).toHaveFocus();
    const body = panel.closest<HTMLElement>('.settings-scroll-viewport')!;
    body.scrollTop = 618;
    header();
    const restored = await directory();
    expect(restored.closest('.settings-mobile-sheet-scroll-viewport')?.scrollTop).toBe(87);
    expect(category()).toHaveFocus();
    fireEvent.click(category());
    const next = await screen.findByRole('tabpanel');
    expect(next.closest('.settings-scroll-viewport')?.scrollTop).toBe(618);
  });

  it.each([360, 844])('ignores unflagged confirm before the IME sends its first input at %s', async width => {
    openSettings(undefined, width);
    const input = width < 768 ? await directory() : await screen.findByRole('combobox', { name: settings.sidebar.search_placeholder });
    input.focus();
    type(input, 'theme');
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    expect(useSettingsShellStore.getState().activeTab).toBe('search');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('theme');
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useSettingsShellStore.getState().activeTab).toBe('appearance');
  });
});
