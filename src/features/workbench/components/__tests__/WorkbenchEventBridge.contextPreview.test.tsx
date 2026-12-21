import React from 'react';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ContextRefsDisplay } from '@/features/chat/components/ContextRefsDisplay';
import { ContextRefChips } from '@/features/chat/components/input-bar/ContextRefChips';
import { registerChatMessageListScrollHandle } from '@/features/chat/components/messageListScrollRegistry';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { useChatPageEvents, type UseChatPageEventsDeps } from '@/features/chat/pages/useChatPageEvents';
import { dispatchContextRefPreview } from '@/features/chat/utils/contextRefPreview';
import { FINDER_HOST_IDS, getFinderStore, resetFinderStoreRegistryForTests } from '@/features/learning-hub/stores/finderStore';
import { createMindMapStore, registerMindMapStore } from '@/features/mindmap/store/mindmapStore';
import { consumeNotesHeadingTarget, clearPendingNotesHeadingTargetsForTests } from '@/features/notes/headingTargetBridge';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import {
  registerWorkspaceHost, resetWorkspaceRegistryForTests, setWorkspaceActiveResource,
} from '../../apps/notes/workspaceRegistry';
import { FILES_APP_DEFINITION } from '../../apps/files/register';
import { appRegistry } from '../../core/appRegistry';
import { markWindowActivationPending, markWindowActivationReady, workbenchBus } from '../../core/workbenchBus';
import { resetWindowStoreForTests, useWindowStore } from '../../core/windowStore';
import WorkbenchEventBridge from '../WorkbenchEventBridge';

const { invoke, notify, announce } = vi.hoisted(() => ({
  invoke: vi.fn(), notify: vi.fn(), announce: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (path: string) => path }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('../../hooks/useWorkbenchA11y', () => ({ announceWorkbench: announce }));
vi.mock('../../apps/files/resourceSync', () => ({ startResourceSync: vi.fn() }));

const state = useWindowStore.getState;
const launch = (typeId: string, instanceKey: string) => workbenchBus.launch({ typeId, instanceKey, reason: 'api' })!;
const active = () => state().focusStack.at(-1);
const release: Array<() => void> = [];
const selection = (source: object) => ({ data: JSON.stringify({ source, text: '选段' }) });
const quotedMessage = selection({ kind: 'message', messageId: 'msg_original' });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function MainPage({ show }: { show: () => void }) {
  useChatPageEvents({
    notesContext: null, t: ((key: string) => key) as UseChatPageEventsDeps['t'],
    currentSessionId: 'session_a', isInitialLoading: true, loadSessions: vi.fn(async () => undefined),
    createSession: vi.fn(), createAnalysisSession: vi.fn(), setSessions: vi.fn(), setCurrentSessionId: vi.fn(),
    isSmallScreen: true, canvasSidebarOpen: false, toggleCanvasSidebar: show, setPendingOpenResource: vi.fn(),
    setOpenApp: show, setMobileResourcePanelOpen: show, toggleRightPanel: vi.fn(), showAttachment: show,
    sidebarCollapsed: false, handleSidebarCollapsedChange: vi.fn(),
  });
  return null;
}

function mountCard({ typeId = 'selection', sessionId = 'session_b', mainFirst = false, detachedOnly = false } = {}) {
  const main = launch('chat', 'session_a');
  const show = vi.fn();
  if (mainFirst) render(<MainPage show={show} />);
  const bridge = render(<WorkbenchEventBridge />);
  if (!mainFirst && !detachedOnly) render(<MainPage show={show} />);
  if (detachedOnly) state().closeWindow(main);
  const owner = launch('chat-session', sessionId);
  const ref = { resourceId: 'res_history', hash: 'hash', typeId, displayName: '物理 Physics 2026' };
  const view = render(
    <div data-wb-window-id={owner} data-wb-chat-session={sessionId} style={{ width: 360 }}>
      <ContextRefsDisplay contextSnapshot={{ userRefs: [ref], retrievalRefs: [] }} onPreview={item => dispatchContextRefPreview(item)} />
    </div>,
  );
  return { bridge, main, owner, show, card: within(view.container).getByRole('button', { name: /物理 Physics/ }) };
}

function registerList(windowId: string, sessionId: string) {
  const scroll = vi.fn(async (_messageId: string, _signal?: AbortSignal) => ({ status: 'scrolled' as const }));
  release.push(registerChatMessageListScrollHandle(sessionId, { windowId, scrollToMessage: scroll }));
  return scroll;
}

beforeEach(() => {
  resetWindowStoreForTests({ w: 1440, h: 900 });
  sessionManager.setCurrentSessionId('session_a');
  workbenchBus.setEnabled(true);
});

afterEach(() => {
  cleanup();
  release.splice(0).forEach(off => off());
  clearPendingNotesHeadingTargetsForTests();
  resetWorkspaceRegistryForTests();
  resetFinderStoreRegistryForTests();
  workbenchBus.setEnabled(false);
  sessionManager.setCurrentSessionId(null);
  useStudySpaceStore.getState().setActiveSpace(null);
  resetWindowStoreForTests();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each([true, false])('reads a history card once, regardless of root order (main first %s)', async mainFirst => {
  const { card, show } = mountCard({ typeId: 'textbook', mainFirst });
  const open = vi.spyOn(workbenchBus, 'launch');
  invoke.mockImplementation(async cmd => cmd === 'vfs_get_resource' ? { sourceId: 'tb_history' } : { status: 'active' });
  card.focus();
  await userEvent.setup().keyboard('{Enter}');
  expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['vfs_get_resource', 'vfs_get_file']);
  expect(open).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ instanceKey: 'tb_history' }));
  expect(show).not.toHaveBeenCalled();
});

it.each(['session_b', 'session_a'])('scrolls the originating window only for a quote from %s', async sessionId => {
  const { main, owner, card } = mountCard({ sessionId });
  const target = registerList(owner, sessionId);
  const background = registerList(main, 'session_a');
  invoke.mockResolvedValue(quotedMessage);
  await userEvent.setup().click(card);
  expect(background).not.toHaveBeenCalled();
  expect(target).toHaveBeenCalledOnce();
  expect(target.mock.calls[0]?.[0]).toBe('msg_original');
  expect(invoke).toHaveBeenCalledOnce();
  expect(active()).toBe(owner);
  expect(notify).not.toHaveBeenCalled();
});

it('keeps a detached-only note heading when the main chat is closed', async () => {
  const { card } = mountCard({ detachedOnly: true });
  invoke.mockResolvedValue(selection({ kind: 'note', sourceId: 'note_1', locator: 'heading:力学' }));
  await userEvent.setup().click(card);
  expect(consumeNotesHeadingTarget('note_1')).toBe('力学');
  expect(state().windows[active()!]?.typeId).toBe('notes');
});

it.each(['document', 'epub', 'translation'])('opens a %s selection in a detached chat without a page listener', async kind => {
  const { card } = mountCard({ detachedOnly: true });
  const sourceId = kind === 'translation' ? 'tr_history' : 'file_history';
  invoke.mockImplementation(async cmd => cmd === 'vfs_get_resource' ? selection({ kind, sourceId }) : { status: 'active' });
  const open = vi.spyOn(workbenchBus, 'launch');
  await userEvent.setup().click(card);
  expect(open).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ instanceKey: sourceId }));
  expect(notify).not.toHaveBeenCalled();
});

it.each(['space', 'session', 'reopen'])('drops a lookup after leaving and returning to its %s', async change => {
  const { main, owner, card, show } = mountCard({ typeId: 'textbook' });
  if (change === 'session') state().focusWindow(main);
  const start = active();
  const slow = deferred<unknown>();
  invoke.mockImplementation(async cmd => cmd === 'vfs_get_resource' ? slow.promise : { status: 'active' });
  fireEvent.click(card);
  if (change === 'space') {
    const previous = useStudySpaceStore.getState().activeSpaceId;
    useStudySpaceStore.getState().setActiveSpace('space_b');
    useStudySpaceStore.getState().setActiveSpace(previous);
  } else if (change === 'session') {
    sessionManager.setCurrentSessionId('session_c');
    sessionManager.setCurrentSessionId('session_a');
  } else {
    state().closeWindow(owner);
    launch('chat-session', 'session_b');
    expect(active()).not.toBe(start);
  }
  const current = active();
  await act(async () => { slow.resolve({ sourceId: 'tb_old' }); });
  expect(active()).toBe(current);
  expect(invoke).toHaveBeenCalledOnce();
  expect(show).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it.each(['space', 'focus', 'remount', 'shell'])('drops a slow file check after a %s round trip', async change => {
  const { bridge, main, owner, card, show } = mountCard();
  const slow = deferred<unknown>();
  invoke.mockResolvedValueOnce(selection({ kind: 'document', sourceId: 'file_slow' }))
    .mockReturnValueOnce(slow.promise);
  await act(async () => { fireEvent.click(card); });
  expect(invoke).toHaveBeenLastCalledWith('vfs_get_file', { fileId: 'file_slow' });
  if (change === 'space') {
    const previous = useStudySpaceStore.getState().activeSpaceId;
    useStudySpaceStore.getState().setActiveSpace('space_b');
    useStudySpaceStore.getState().setActiveSpace(previous);
  } else if (change === 'focus') {
    state().focusWindow(main);
    state().focusWindow(owner);
  } else if (change === 'remount') {
    bridge.unmount();
    render(<WorkbenchEventBridge />);
  } else {
    workbenchBus.setEnabled(false);
    workbenchBus.setEnabled(true);
  }
  await act(async () => { slow.resolve({ status: 'active' }); });
  expect(active()).toBe(owner);
  expect(show).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it('lets a touch on the draft supersede a slow history lookup and reuses only the matching file', async () => {
  const title = '经典物理 Physics 2026 — Condensed lecture notes and exercises.pdf';
  const openFile = (instanceKey: string) => workbenchBus.launch({
    typeId: 'file-preview', instanceKey, reason: 'api', payload: { title },
  });
  const target = openFile('file_target');
  const other = openFile('file_other');
  const { card, owner, show } = mountCard();
  const remove = vi.fn();
  const ref = { typeId: 'selection', resourceId: 'res_draft', hash: 'hash', displayName: title + ' p. 12' };
  const draft = render(
    <div data-wb-window-id={owner} style={{ width: 430 }}>
      <ContextRefChips refs={[ref]} onRemove={remove} onClearAll={vi.fn()} />
    </div>,
  );
  const chip = within(draft.container).getByText('p. 12').closest('button')!;
  expect(chip).toHaveAccessibleName(/经典物理 Physics.*exercises\.pdf p\. 12/);
  const slow = deferred<unknown>();
  invoke.mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce(selection({ kind: 'document', sourceId: 'file_target', title }))
    .mockResolvedValueOnce({ status: 'active' });
  fireEvent.click(card);
  await userEvent.setup().pointer({ keys: '[TouchA]', target: chip });
  await act(async () => { slow.resolve(selection({ kind: 'document', sourceId: 'file_other', title })); });
  expect(active()).toBe(target);
  expect(state().windows[other!].instanceKey).toBe('file_other');
  expect(invoke.mock.calls.map(([, args]) => args)).toEqual([
    { resourceId: 'res_history' }, { resourceId: 'res_draft' }, { fileId: 'file_target' },
  ]);
  expect(show).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it.each(['no list', 'missing message', 'malformed snapshot'])('announces %s once and allows a retry', async failure => {
  const { card, main, owner } = mountCard({ sessionId: 'session_a' });
  const other = registerList(main, 'session_a');
  if (failure === 'missing message') {
    release.push(registerChatMessageListScrollHandle('session_a', {
      windowId: owner, scrollToMessage: async () => ({ status: 'message_not_found' }),
    }));
  }
  invoke.mockResolvedValueOnce(failure === 'malformed snapshot' ? { data: '{' } : quotedMessage);
  await userEvent.setup().click(card);
  expect(notify).toHaveBeenCalledOnce();
  expect(announce).toHaveBeenCalledWith(notify.mock.calls[0][1], 'assertive');
  expect(other).not.toHaveBeenCalled();
  expect(active()).toBe(owner);
  const target = registerList(owner, 'session_a');
  invoke.mockResolvedValueOnce(quotedMessage);
  await userEvent.setup().keyboard(' ');
  expect(target).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
});

it('stops paging for a quoted message when the user leaves its window', async () => {
  const { main, owner, card } = mountCard();
  const slow = deferred<{ status: 'view_not_ready' }>();
  const scroll = vi.fn((_id: string, _signal?: AbortSignal) => slow.promise);
  release.push(registerChatMessageListScrollHandle('session_b', { windowId: owner, scrollToMessage: scroll }));
  invoke.mockResolvedValueOnce(quotedMessage);
  await userEvent.setup().click(card);
  const signal = scroll.mock.calls[0][1];
  expect(signal?.aborted).toBe(false);
  state().focusWindow(main);
  await act(async () => { slow.resolve({ status: 'view_not_ready' }); });
  expect(signal?.aborted).toBe(true);
  expect(notify).not.toHaveBeenCalled();
});

it('does not revive a trashed attachment from a cached reader, then reuses it after restore', async () => {
  const cached = launch('file-preview', 'att_reading');
  const { owner, card, show } = mountCard();
  const snapshot = selection({ kind: 'pdf', sourceId: '/chapter/att_reading' });
  invoke.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ deletedAt: '2026-12-20' })
    .mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ id: 'att_reading' });
  const user = userEvent.setup();
  await user.click(card);
  expect(invoke).toHaveBeenLastCalledWith('vfs_get_attachment', { attachmentId: 'att_reading' });
  expect(active()).toBe(owner);
  expect(notify).toHaveBeenCalledOnce();
  expect(announce).toHaveBeenCalledOnce();
  await user.keyboard('{Enter}');
  expect(active()).toBe(cached);
  expect(show).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledOnce();
});

it.each(['ready', 'navigation', 'back', 'space', 'unmount'])('rechecks a queued Files action on %s', async change => {
  if (!appRegistry.get('files')) {
    appRegistry.register(FILES_APP_DEFINITION);
    release.push(() => { appRegistry.unregister('files', FILES_APP_DEFINITION); });
  }
  const files = launch('files', '');
  markWindowActivationPending(files);
  const { card, bridge } = mountCard({ typeId: 'folder' });
  const finder = getFinderStore(FINDER_HOST_IDS.files);
  const open = vi.spyOn(workbenchBus, 'activate');
  invoke.mockImplementation(async cmd => {
    if (cmd === 'vfs_get_resource') return { id: 'res_history', hash: 'hash', type: 'retrieval', sourceId: 'fld_old' };
    if (cmd === 'dstu_folder_list') return [{ id: 'fld_old', title: 'Physics' }];
    if (cmd === 'dstu_folder_get_breadcrumbs') return [];
    if (cmd === 'dstu_list') return [];
    throw new Error(cmd);
  });
  await userEvent.setup().click(card);
  await waitFor(() => expect(active()).toBe(files));
  expect(finder.getState().currentPath.folderId).toBeNull();
  if (change === 'navigation' || change === 'back') await finder.getState().enterFolder('fld_user', 'Chosen folder');
  if (change === 'back') finder.getState().goBack();
  if (change === 'space') useStudySpaceStore.getState().setActiveSpace('space_b');
  if (change === 'unmount') bridge.unmount();
  markWindowActivationReady(files);
  await act(async () => { await open.mock.results[0].value; });
  expect(finder.getState().currentPath.folderId).toBe(
    change === 'ready' ? 'fld_old' : change === 'navigation' ? 'fld_user' : null,
  );
  expect(notify).not.toHaveBeenCalled();
});

it.each(['ready', 'away', 'tab round trip'])('targets only the original Notes instance when a mindmap becomes ready (%s)', async change => {
  const { owner, card } = mountCard();
  const id = 'mm_physics';
  const register = (instance: string, ready: boolean) => {
    const map = createMindMapStore();
    map.setState({
      mindmapId: ready ? id : null,
      document: {
        version: '1.0',
        root: { id: 'root', text: 'Physics', children: [{ id: 'wave', text: '波', children: [] }] },
        meta: { createdAt: '2026-12-21T00:00:00Z' },
      },
    });
    release.push(registerMindMapStore(id, map, instance), () => map.getState().reset());
    return map;
  };
  const background = register(`learning-hub:${id}`, true);
  invoke.mockResolvedValueOnce(selection({ kind: 'mindmap', sourceId: id, locator: 'node:wave' }));
  await userEvent.setup().click(card);
  await act(async () => { await vi.dynamicImportSettled(); });
  const win = active()!;
  expect(state().windows[win].typeId).toBe('notes');
  const target = register(`${win}:mindmap:${id}`, false);
  release.push(registerWorkspaceHost(win, {
    openResource: ref => setWorkspaceActiveResource(win, ref),
  }));
  if (change === 'away') state().focusWindow(owner);
  if (change === 'tab round trip') {
    setWorkspaceActiveResource(win, { type: 'note', id: 'note_user' });
    setWorkspaceActiveResource(win, { type: 'mindmap', id });
  }
  target.setState({ mindmapId: id });
  expect(target.getState().focusedNodeId).toBe(change === 'ready' ? 'wave' : null);
  expect(background.getState().focusedNodeId).toBeNull();
  expect(notify).not.toHaveBeenCalled();
});

it.each(['space', 'shell', 'session', 'stale missing'])(
  'discards a direct file check across a %s round trip, then accepts a fresh click', async change => {
    const reader = launch('file-preview', 'file_unit');
    const source = launch('chat', 'session_a');
    render(<WorkbenchEventBridge />);
    const slow = deferred<unknown>();
    invoke.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ status: 'active' });
    const preview = () => window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
      detail: { id: '/folder/file_unit', type: 'file', title: '同名 Same title.pdf' },
    }));
    preview();
    expect(invoke).toHaveBeenCalledWith('vfs_get_file', { fileId: 'file_unit' });
    if (change === 'shell') {
      workbenchBus.setEnabled(false);
      workbenchBus.setEnabled(true);
    } else if (change === 'session') {
      sessionManager.setCurrentSessionId('session_b');
      sessionManager.setCurrentSessionId('session_a');
    } else {
      const initial = useStudySpaceStore.getState().activeSpaceId;
      useStudySpaceStore.getState().setActiveSpace('space_b');
      useStudySpaceStore.getState().setActiveSpace(initial);
    }
    await act(async () => { slow.resolve(change === 'stale missing' ? null : { status: 'active' }); });
    expect(active()).toBe(source);
    expect(notify).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
    await act(async () => { preview(); });
    expect(active()).toBe(reader);
  },
);

it.each(['media', 'window', 'late missing', 'resolve'])('keeps an indexed PDF tied to its original window (%s)', async action => {
  const { owner, main, show } = mountCard({ mainFirst: action === 'media' });
  const lookup = deferred<unknown>();
  invoke.mockImplementation((command: string) => command === 'vfs_get_resource'
    ? lookup.promise : Promise.resolve({ status: 'active' }));
  document.dispatchEvent(new CustomEvent('pdf-ref:open', {
    detail: { sourceId: 'res_indexed', sourceWindowId: owner, pageNumber: 3 },
  }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('vfs_get_resource', { resourceId: 'res_indexed' }));
  if (action === 'window') state().focusWindow(main);
  if (action === 'media' || action === 'late missing') {
    document.dispatchEvent(new CustomEvent('media-ref:open', {
      detail: { resourceId: 'file_newer', seconds: 48, sourceWindowId: owner },
    }));
    await waitFor(() => expect(state().windows[active()!]?.instanceKey).toBe('file_newer'));
  }
  const last = active();
  await act(async () => {
    lookup.resolve(action === 'late missing' ? null : { type: 'file', sourceId: 'file_paper' });
  });
  if (action === 'resolve') {
    await waitFor(() => expect(state().windows[active()!]?.instanceKey).toBe('file_paper'));
  } else {
    expect(invoke).not.toHaveBeenCalledWith('vfs_get_file', { fileId: 'file_paper' });
    expect(active()).toBe(last);
  }
  expect(notify).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
});

it('resolves an omitted PDF id from the detached conversation instead of a same-name file in the main chat', async () => {
  const { owner, show } = mountCard();
  for (const id of ['session_a', 'session_b']) {
    const store = sessionManager.getOrCreate(id);
    store.setState({
      messageOrder: ['m'],
      messageMap: new Map([['m', {
        id: 'm', role: 'user', blockIds: [], timestamp: 0,
        attachments: [{
          id: 'handout', sourceId: 'file_' + id, name: 'Physics.pdf',
          type: 'document' as const, mimeType: 'application/pdf', size: 200, status: 'ready' as const,
        }],
      }]]),
    });
  }
  try {
    invoke.mockResolvedValue({ status: 'active' });
    document.dispatchEvent(new CustomEvent('pdf-ref:open', {
      detail: { sourceWindowId: owner, pageNumber: 3 },
    }));
    await waitFor(() => expect(state().windows[active()!]?.instanceKey).toBe('file_session_b'));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('vfs_get_file', { fileId: 'file_session_b' });
    expect(show).not.toHaveBeenCalled();
  } finally {
    await sessionManager.destroy('session_a');
    await sessionManager.destroy('session_b');
  }
});
