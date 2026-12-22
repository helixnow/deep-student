import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getOpenResourceHandler } from '@/dstu/openResource';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { usePdfFocusListener } from '@/features/learning-hub/apps/views/usePdfFocusListener';
import { FINDER_HOST_IDS, getFinderStore, resetFinderStoreRegistryForTests } from '@/features/learning-hub/stores/finderStore';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { ContextRefsDisplay } from '../../components/ContextRefsDisplay';
import { registerChatMessageListScrollHandle } from '../../components/messageListScrollRegistry';
import { sessionManager } from '../../core/session/sessionManager';
import { dispatchContextRefPreview } from '../../utils/contextRefPreview';
import { CHAT_PANEL_PDF_FOCUS_SCOPE } from '../chatPdfFocus';
import { useChatPageEvents, type UseChatPageEventsDeps } from '../useChatPageEvents';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (path: string) => path }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));

const resourceId = 'res_history';
const name = '分子生物学 Molecular Biology — Week 01';
const quote = (kind: string, sourceId: string, locator?: string) => ({
  data: JSON.stringify({ source: { kind, sourceId, locator, title: name }, text: '核糖体' }),
});

function deferNext() {
  let resolve!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  return (value: unknown) => act(async () => { resolve(value); });
}

function mount(typeId = 'selection', mobile = true) {
  const deps: UseChatPageEventsDeps = {
    notesContext: null, t: ((key: string) => key) as UseChatPageEventsDeps['t'],
    currentSessionId: 'session_a', isInitialLoading: false, loadSessions: vi.fn(async () => undefined),
    createSession: vi.fn(), createAnalysisSession: vi.fn(), setSessions: vi.fn(), setCurrentSessionId: vi.fn(),
    isSmallScreen: mobile, canvasSidebarOpen: true, toggleCanvasSidebar: vi.fn(), setPendingOpenResource: vi.fn(),
    setOpenApp: vi.fn(), setMobileResourcePanelOpen: vi.fn(), toggleRightPanel: vi.fn(), showAttachment: vi.fn(),
    sidebarCollapsed: false, handleSidebarCollapsedChange: vi.fn(),
  };
  function Page({ isSmallScreen }: { isSmallScreen: boolean }) {
    useChatPageEvents({ ...deps, isSmallScreen });
    const ref = { resourceId, hash: 'hash', typeId, displayName: name };
    return <ContextRefsDisplay
      contextSnapshot={{ userRefs: [ref], retrievalRefs: [] }}
      onPreview={item => dispatchContextRefPreview(item)}
    />;
  }
  const view = render(<Page isSmallScreen={mobile} />);
  const resize = (isSmallScreen: boolean) => view.rerender(<Page isSmallScreen={isSmallScreen} />);
  return { ...view, deps, resize, card: screen.getByRole('button', { name: /Molecular Biology/ }) };
}

beforeEach(() => {
  workbenchBus.setEnabled(false);
  sessionManager.setCurrentSessionId('session_a');
});

afterEach(() => {
  cleanup();
  workbenchBus.setEnabled(false);
  sessionManager.setCurrentSessionId(null);
  useStudySpaceStore.getState().setActiveSpace(null);
  resetFinderStoreRegistryForTests();
  invoke.mockReset();
  notify.mockReset();
});

it.each(['space', 'session', 'shell', 'remount'])('leaves a slow PDF behind after a %s round trip', async change => {
  const { card, deps, unmount } = mount();
  invoke.mockResolvedValueOnce(quote('pdf', 'file_old', 'page:7'));
  const finish = deferNext();
  await act(async () => { fireEvent.click(card); });
  expect(invoke).toHaveBeenLastCalledWith('vfs_get_file', { fileId: 'file_old' });
  if (change === 'space') {
    const initial = useStudySpaceStore.getState().activeSpaceId;
    useStudySpaceStore.getState().setActiveSpace('space_b');
    useStudySpaceStore.getState().setActiveSpace(initial);
  } else if (change === 'session') {
    sessionManager.setCurrentSessionId('session_b');
    sessionManager.setCurrentSessionId('session_a');
  } else if (change === 'shell') {
    workbenchBus.setEnabled(true);
    workbenchBus.setEnabled(false);
  } else {
    unmount();
    const next = mount();
    await finish({ status: 'active' });
    expect(next.deps.setOpenApp).not.toHaveBeenCalled();
    return;
  }
  await finish({ status: 'active' });
  expect(deps.setOpenApp).not.toHaveBeenCalled();
  expect(deps.setMobileResourcePanelOpen).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it.each(['document', 'epub', 'pdf', 'textbook'])('keeps the current panel when a %s cannot be checked, then retries', async kind => {
  const whole = kind === 'textbook';
  const { card, deps } = mount(whole ? kind : 'selection');
  const sourceId = whole ? 'tb_book' : 'file_book';
  const ref = whole ? { sourceId } : quote(kind, sourceId);
  invoke.mockResolvedValueOnce(ref).mockRejectedValueOnce(new Error('offline /Users/example/private/history.db'));
  await userEvent.setup().pointer({ keys: '[TouchA]', target: card });
  expect(invoke).toHaveBeenLastCalledWith('vfs_get_file', { fileId: sourceId });
  expect(deps.setOpenApp).not.toHaveBeenCalled();
  expect(deps.setMobileResourcePanelOpen).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledOnce();
  expect(JSON.stringify(notify.mock.calls)).not.toMatch(/private|history.db|fileDeletedOrMissing/);
  invoke.mockResolvedValueOnce(ref).mockResolvedValueOnce({ status: 'active' });
  card.focus();
  await userEvent.setup().keyboard('{Enter}');
  expect(deps.setOpenApp).toHaveBeenCalledOnce();
  expect(deps.setMobileResourcePanelOpen).toHaveBeenCalledWith(true);
  expect(notify).toHaveBeenCalledOnce();
});

it('keeps private lookup errors out of the notification, even for a non-folder reference', async () => {
  const { card, deps } = mount('note', false);
  invoke.mockRejectedValueOnce(new Error('could not open /Users/example/private/history.db'));
  await userEvent.setup().click(card);
  expect(notify).toHaveBeenCalledOnce();
  expect(JSON.stringify(notify.mock.calls)).not.toMatch(/private|history.db/);
  expect(deps.setOpenApp).not.toHaveBeenCalled();
});

it.each(['folder', 'resource', 'session'])('yields to a newer %s navigation before it commits', async navigation => {
  const { card, deps } = mount('folder', false);
  const canvas = getFinderStore(FINDER_HOST_IDS.canvas);
  invoke.mockImplementation(async cmd => cmd === 'dstu_folder_get_breadcrumbs' ? [] : undefined);
  invoke.mockResolvedValueOnce({ id: resourceId, hash: 'hash', type: 'retrieval', sourceId: 'fld_old' });
  const finish = deferNext();
  await act(async () => { fireEvent.click(card); });
  expect(invoke).toHaveBeenLastCalledWith('dstu_folder_list', {});
  if (navigation === 'folder') {
    invoke.mockResolvedValueOnce([]);
    await canvas.getState().enterFolder('fld_user', 'User choice');
  } else if (navigation === 'resource') {
    const node = {
      id: 'note_user', sourceId: 'note_user', type: 'note' as const,
      name: 'User choice', path: '/note_user', createdAt: 1, updatedAt: 1,
    };
    getOpenResourceHandler('chat-v2')!.openInPanel(node.path, node, 'view');
    expect(deps.setPendingOpenResource).toHaveBeenCalledOnce();
  } else {
    const verify = deferNext();
    window.dispatchEvent(new CustomEvent('navigate-to-session', { detail: { sessionId: 'session_b' } }));
    expect(invoke).toHaveBeenLastCalledWith('chat_v2_get_session', { sessionId: 'session_b' });
    await finish([{ id: 'fld_old', title: 'Old' }]);
    await verify({ id: 'session_b' });
    expect(deps.setCurrentSessionId).toHaveBeenCalledWith('session_b');
  }
  if (navigation !== 'session') await finish([{ id: 'fld_old', title: 'Old' }]);
  expect(canvas.getState().currentPath.folderId).toBe(navigation === 'folder' ? 'fld_user' : null);
  expect(deps.setOpenApp).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it('cancels an in-flight message scroll and reports only the latest failure', async () => {
  const { card } = mount();
  let finish!: () => void;
  const scroll = vi.fn((_id: string, _signal?: AbortSignal) => new Promise<{ status: 'view_not_ready' }>(
    done => { finish = () => done({ status: 'view_not_ready' }); },
  ));
  const off = registerChatMessageListScrollHandle('session_a', { scrollToMessage: scroll });
  try {
    invoke.mockResolvedValue(quote('message', 'message_1'));
    await userEvent.setup().click(card);
    off();
    await userEvent.setup().click(card);
    await act(async () => { finish(); });
    expect(scroll.mock.calls[0][1]?.aborted).toBe(true);
    expect(notify).toHaveBeenCalledOnce();
  } finally {
    off();
  }
});

it.each(['page:2', 'page:2-4', 'page:2,4-5'])('opens a page bundle at its first selected page without quoting its markup (%s)', async locator => {
  const { card } = mount();
  const reader = (focusScopeId: string) => renderHook(() => usePdfFocusListener({
    enabled: true, nodeId: 'file_book', focusScopeId,
  })).result;
  const active = reader(CHAT_PANEL_PDF_FOCUS_SCOPE);
  const hidden = reader('learning-hub');
  const source = { kind: 'pdf', sourceId: 'file_book', pagesContext: true, locator };
  invoke.mockResolvedValueOnce({ hash: 'hash', type: 'retrieval', data: { source, text: '文档：《Book》' } })
    .mockResolvedValueOnce({ status: 'active' });
  await userEvent.setup().click(card);
  await waitFor(() => expect(active.current[0]?.pageNumber).toBe(2));
  const request = active.current[0]!;
  expect(request.quote).toBeUndefined();
  expect(hidden.current[0]).toBeNull();
  expect(request.isStale?.()).toBe(false);
  const initial = useStudySpaceStore.getState().activeSpaceId;
  useStudySpaceStore.getState().setActiveSpace('space_b');
  useStudySpaceStore.getState().setActiveSpace(initial);
  expect(request.isStale?.()).toBe(true);
  expect(notify).not.toHaveBeenCalled();
});

it('refuses a selection when its saved version points to a different snapshot', async () => {
  const { card, deps } = mount();
  invoke.mockResolvedValueOnce({ ...quote('pdf', 'file_old', 'page:5'), hash: 'other', type: 'retrieval' });
  await userEvent.setup().click(card);
  expect(invoke).toHaveBeenCalledOnce();
  expect(deps.setOpenApp).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledOnce();
});

it('opens the exact table range in the chat reader, even if another reader holds the same file', async () => {
  const { card, deps } = mount('selection', false);
  const registry = getAppKernel().anchors;
  const other = vi.fn(() => true);
  const reveal = vi.fn(() => true);
  const anchor = {
    kind: 'custom' as const, namespace: 'table', resourceId: 'file_timetable',
    locator: 'C2:C6', params: { revision: 'v1' },
  };
  const source = {
    kind: 'document', sourceId: anchor.resourceId, locator: 'cells:C2:C6', anchorUri: serializeSemanticAnchor(anchor),
  };
  const disposeOther = registry.registerAnchorRevealHandler('custom', {
    scopeId: 'learning-hub', canHandle: () => 'exact-focused', reveal: other,
  });
  const disposeActive = registry.registerAnchorRevealHandler('custom', {
    scopeId: CHAT_PANEL_PDF_FOCUS_SCOPE, canHandle: () => 'exact-mounted', reveal,
  });
  try {
    invoke.mockResolvedValueOnce({ hash: 'hash', type: 'retrieval', data: { source, text: '12 27 20 35 48' } })
      .mockResolvedValueOnce({ status: 'active' });
    await userEvent.setup().click(card);
    await waitFor(() => expect(reveal).toHaveBeenCalledWith(anchor, expect.objectContaining({ pulse: true })));
    expect(other).not.toHaveBeenCalled();
    expect(deps.setOpenApp).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  } finally {
    disposeActive();
    disposeOther();
  }
});

it.each(['mobile', 'desktop', 'hidden'])('respects a newer search after rotation in the %s panel', async panel => {
  const mobile = panel !== 'desktop';
  const { card, deps, resize } = mount('folder', !mobile);
  invoke.mockResolvedValueOnce({ id: resourceId, hash: 'hash', type: 'retrieval', sourceId: 'fld_slow' });
  const finish = deferNext();
  invoke.mockResolvedValue([]);
  await act(async () => { fireEvent.click(card); });
  expect(invoke).toHaveBeenLastCalledWith('dstu_folder_list', {});
  resize(mobile);
  const active = getFinderStore(mobile ? FINDER_HOST_IDS.canvasMobile : FINDER_HOST_IDS.canvas);
  const hidden = getFinderStore(mobile ? FINDER_HOST_IDS.canvas : FINDER_HOST_IDS.canvasMobile);
  const search = panel === 'hidden' ? hidden : active;
  search.getState().setSearchQuery('核糖体');
  await finish([{ id: 'fld_slow', title: 'Old' }]);
  expect(active.getState().currentPath.folderId).toBe(panel === 'hidden' ? 'fld_slow' : null);
  expect(search.getState().searchQuery).toBe('核糖体');
  expect(deps.setOpenApp).toHaveBeenCalledTimes(panel === 'hidden' ? 1 : 0);
  expect(notify).not.toHaveBeenCalled();
});

it.each(['file', 'note-link', 'PDF', '', null, ['pdf']])(
  'rejects unknown selection kind %j even when a file ID looks valid',
  async kind => {
    const { card, deps } = mount();
    invoke.mockResolvedValueOnce({
      type: 'retrieval', hash: 'hash', sourceId: 'file_fallback',
      data: JSON.stringify({ source: { kind, sourceId: 'file_book', locator: 'page:2' }, text: 'quote' }),
    });
    await userEvent.setup().click(card);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('vfs_get_resource', { resourceId });
    expect(deps.setOpenApp).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith('warning', 'contextRef.previewFailedDesc', 'contextRef.previewFailedTitle');
  },
);
