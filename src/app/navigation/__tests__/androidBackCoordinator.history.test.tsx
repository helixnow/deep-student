import React, { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { useAppNavigation } from '@/app/shell/useAppNavigation';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { LearningHubNavigationProvider } from '@/features/learning-hub/LearningHubNavigationContext';
import { createFinderPath, useFinderStore } from '@/features/learning-hub/stores/finderStore';
import { getBrowserHistoryTracking } from '@/utils/browserHistoryBridge';
import type { CurrentView } from '@/types/navigation';
import { BACK_PRIORITY, registerBackHandler, runUnifiedBack } from '../androidBackCoordinator';

// Keep the actual shell navigation, finder provider/store, commands, browser and native bridge.
// Isolate feature handoffs, data reads and scroll restoration.
vi.mock('@/app/hooks/useShellNavigationEvents', () => ({ useShellNavigationEvents: () => ({}) }));
vi.mock('@/app/hooks/useCrossFeatureHandoffs', () => ({ useCrossFeatureHandoffs: vi.fn() }));
vi.mock('@/app/hooks/useViewScrollRestoration', () => ({ useViewScrollRestoration: vi.fn() }));
vi.mock('@/ui-plugins/official/shell/navigation', () => ({ resolveShellView: (view: string) => view }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/shared/notes/dailyNote', () => ({ openAndNavigateDailyNote: vi.fn() }));
vi.mock('@/dstu', () => ({ folderApi: {}, trashApi: {} }));
vi.mock('@/dstu/api', () => ({ dstu: {} }));
const host = vi.hoisted(() => ({ focused: null as string | null }));
vi.mock('@/shared/workbenchHost', async original => ({
  ...await original<typeof import('@/shared/workbenchHost')>(),
  useFocusedWorkbenchAppTypeId: () => host.focused,
}));

const cancel = vi.fn();
const discard = vi.fn();
const dispose: Array<() => void> = [];

function Shell({ workbenchActive = false }: { workbenchActive?: boolean }) {
  const [currentView, setView] = useState<CurrentView>('chat-v2');
  const [confirm, setConfirm] = useState(false);
  const currentViewRef = useRef(currentView);
  React.useLayoutEffect(() => { currentViewRef.current = currentView; }, [currentView]);
  const navigation = useAppNavigation({
    currentView, currentViewRef, workbenchActive,
    setCurrentView: next => React.startTransition(() => setView(next)),
    viewEntriesRef: useRef([]), isSmallScreenRef: useRef(!workbenchActive),
    activeShell: undefined, t: ((key: string) => key) as TFunction,
  });
  return (
    <LearningHubNavigationProvider>
      <button type="button" onClick={() => setView('settings')}>Settings</button>
      <button type="button" onClick={() => setView('learning-hub')}>Files</button>
      <button type="button" onClick={() => setView('flashcards')}>Cards</button>
      <button type="button" onClick={navigation.unifiedGoBack}>Back</button>
      <button type="button" onClick={() => setConfirm(true)}>Leave</button>
      <output>{currentView}</output>
      <DsAlertDialog open={confirm} onOpenChange={setConfirm} title="Unsaved / 尚未保存"
        onConfirm={discard} onCancel={cancel} />
    </LearningHubNavigationProvider>
  );
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function nativeBack() {
  let consumed: boolean | undefined;
  act(() => { consumed = window.__DEEP_STUDENT_HANDLE_BACK__?.(); });
  return consumed;
}

function pop(view: string, index: number) {
  act(() => { window.dispatchEvent(new PopStateEvent('popstate', { state: { __dsNav: true, view, index } })); });
}

function expectView(view: CurrentView) {
  expect(screen.getByRole('status')).toHaveTextContent(view);
}

beforeEach(() => {
  host.focused = null;
  useFinderStore.getState().reset();
  // No clock advance between distinct bridge events. The UI click debounce still applies.
  vi.spyOn(Date, 'now').mockReturnValue(123456);
});

afterEach(() => {
  cleanup();
  dispose.splice(0).forEach(unregister => unregister());
  vi.restoreAllMocks();
  vi.clearAllMocks();
  delete window.__DEEP_STUDENT_HANDLE_BACK__;
});

it('keeps the UI double click guard but honors distinct system backs through to native', () => {
  render(<Shell />);
  click('Files');
  click('Settings');
  click('Cards');
  click('Back');
  click('Back');
  expectView('settings');
  expect(nativeBack()).toBe(true);
  expectView('learning-hub');
  expect(nativeBack()).toBe(true);
  expectView('chat-v2');
  expect(nativeBack()).toBe(false);
});

it.each(['shortcut', 'mouse', 'command', 'browser', 'native'])(
  '%s cancels the unsaved prompt without exiting the current page',
  source => {
    render(<Shell />);
    click('Settings');
    click('Leave');
    const modal = screen.getByRole('alertdialog');
    if (source === 'shortcut') fireEvent.keyDown(modal, { key: 'ArrowLeft', altKey: true });
    if (source === 'mouse') fireEvent.mouseDown(modal, { button: 3 });
    if (source === 'command') fireEvent(window, new CustomEvent('COMMAND_PALETTE_NAV_BACK'));
    if (source === 'browser') pop('chat-v2', 0);
    if (source === 'native') expect(nativeBack()).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(discard).not.toHaveBeenCalled();
    expectView('settings');
    expect(getBrowserHistoryTracking()).toMatchObject({ view: 'settings', index: 1 });
    if (source === 'browser') expect(window.history.state).toMatchObject({ view: 'settings', index: 1 });
    expect(nativeBack()).toBe(true);
    expectView('chat-v2');
  },
);

it('allows an overlay at the root to own Alt+Left without adding page history', () => {
  render(<Shell />);
  click('Leave');
  expect(fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'ArrowLeft', altKey: true })).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
  expect(nativeBack()).toBe(false);
});

it('keeps the finder cursor on a page round trip, then traverses explicit folder history', () => {
  render(<Shell />);
  click('Files');
  const finder = useFinderStore.getState();
  act(() => {
    finder.navigateTo(createFinderPath({ folderId: 'chapter' }));
    finder.navigateTo(createFinderPath({ folderId: 'unit' }));
  });
  expect(nativeBack()).toBe(true);
  expect(useFinderStore.getState().currentPath.folderId).toBe('chapter');
  click('Settings');
  pop('learning-hub', 1);
  expectView('learning-hub');
  pop('settings', 2);
  expectView('settings');
  expect(useFinderStore.getState().currentPath.folderId).toBe('chapter');
  pop('learning-hub', 1);
  pop('chat-v2', 0);
  expectView('chat-v2');
});

it('never uses the cached classic page history behind the focused workbench window', () => {
  const shell = render(<Shell />);
  click('Files');
  act(() => useFinderStore.getState().navigateTo(createFinderPath({ folderId: 'chapter' })));
  host.focused = 'notes';
  shell.rerender(<Shell workbenchActive />);
  expect(nativeBack()).toBe(false);
  expect(useFinderStore.getState().currentPath.folderId).toBe('chapter');
  host.focused = 'files';
  shell.rerender(<Shell workbenchActive />);
  expect(nativeBack()).toBe(true);
  expect(useFinderStore.getState().currentPath.folderId).toBeNull();
  expect(nativeBack()).toBe(false);
  expectView('learning-hub');
});

it('does not invoke a handler synchronously unregistered by an upper layer that yields', () => {
  const lower = vi.fn(() => true);
  render(<Shell />);
  click('Files');
  const unregister = registerBackHandler(lower, BACK_PRIORITY.view);
  dispose.push(unregister, registerBackHandler(() => { unregister(); return false; }));
  expect(nativeBack()).toBe(true);
  expect(lower).not.toHaveBeenCalled();
  expectView('chat-v2');
});

it('removes both system and browser listeners on shell unmount', () => {
  const app = render(<Shell />);
  click('Files');
  app.unmount();
  const fn = vi.fn(() => true);
  dispose.push(registerBackHandler(fn));
  pop('chat-v2', 0);
  expect(runUnifiedBack()).toBe(false);
  expect(window.__DEEP_STUDENT_HANDLE_BACK__).toBeUndefined();
  expect(fn).not.toHaveBeenCalled();
});

it('executes Back selected inside the command palette before the palette closes itself', () => {
  render(<Shell />);
  click('Settings');
  const closePalette = vi.fn(() => true);
  const palette = render(<div data-command-palette="" role="dialog"><input aria-label="Command" /></div>);
  dispose.push(registerBackHandler(closePalette));
  screen.getByRole('textbox', { name: 'Command' }).focus();
  fireEvent(window, new CustomEvent('COMMAND_PALETTE_NAV_BACK'));
  palette.unmount();
  expect(closePalette).not.toHaveBeenCalled();
  expectView('chat-v2');
});

it('records an explicit switch that supersedes a pending back transition', () => {
  render(<Shell />);
  click('Files');
  click('Settings');
  const cards = screen.getByRole('button', { name: 'Cards' });
  act(() => {
    expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true);
    fireEvent.click(cards);
  });
  expectView('flashcards');
  expect(getBrowserHistoryTracking()).toMatchObject({ view: 'flashcards', index: 2 });
  expect(nativeBack()).toBe(true);
  expectView('learning-hub');
});

it('does not replay the same confirmation for two browser Back events dispatched together', () => {
  render(<Shell />);
  click('Settings');
  click('Leave');
  const toRoot = () => window.dispatchEvent(new PopStateEvent('popstate', {
    state: { __dsNav: true, view: 'chat-v2', index: 0 },
  }));
  act(() => { toRoot(); toRoot(); });
  expect(cancel).toHaveBeenCalledOnce();
  expect(discard).not.toHaveBeenCalled();
  expectView('chat-v2');
});

it('does not double-step when a yielding handler dispatches a nested Back', () => {
  render(<Shell />);
  click('Files');
  click('Settings');
  let nested = false;
  const first = registerBackHandler(() => {
    first();
    nested = window.__DEEP_STUDENT_HANDLE_BACK__?.() === true;
    return false;
  });
  dispose.push(first);
  expect(nativeBack()).toBe(true);
  expect(nested).toBe(true);
  expectView('learning-hub');
});
