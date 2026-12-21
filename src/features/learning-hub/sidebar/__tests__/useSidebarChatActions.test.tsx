import { renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { expect, it, vi } from 'vitest';
import { addTypedEventListener } from '@/events';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { batchAddSelectionToChat, useMakeCardsAction, useSidebarReferenceToChat, type BatchAddToChatContext } from '../useSidebarChatActions';

const ports = vi.hoisted(() => ({
  getBreadcrumbs: vi.fn(),
  getResourceLocation: vi.fn(),
  ensureSession: vi.fn(),
  navigate: vi.fn(),
  prefill: vi.fn(),
  setActiveSpace: vi.fn(),
}));

vi.mock('@/dstu', () => ({
  folderApi: { getBreadcrumbs: ports.getBreadcrumbs },
  pathApi: { getResourceLocation: ports.getResourceLocation },
}));
vi.mock('@/features/chat', async () => ({
  ...await import('@/features/chat/utils/appendToChatDraft'),
  ensureActiveChatSession: ports.ensureSession,
  requestChatSessionNavigation: ports.navigate,
  requestChatPrefill: ports.prefill,
}));
vi.mock('@/stores/studySpaceStore', () => ({
  useStudySpaceStore: {
    getState: () => ({
      activeSpaceId: 'space-a',
      groupsById: { 'space-a': {}, 'space-b': {} },
      getStudySpace: (id: string) => ({ rootFolderId: `root-${id}` }),
      setActiveSpace: ports.setActiveSpace,
    }),
  },
}));

it('navigates to the session for a library image in a different Study Space', async () => {
  ports.getResourceLocation.mockResolvedValue({ folderId: 'folder-photos' });
  ports.getBreadcrumbs.mockResolvedValue({ ok: true, value: [{ id: 'root-space-b' }, { id: 'folder-photos' }] });
  ports.ensureSession.mockResolvedValue('session-b');
  const injectToChat = vi.fn().mockResolvedValue({ success: true });
  const { result } = renderHook(() => useSidebarReferenceToChat({
    injectToChat, onReferenceToChat: undefined, t: ((key: string) => key) as TFunction,
  }));

  expect(await result.current({
    type: 'resource',
    resource: { id: 'file_photo', title: 'photo.jpg', type: 'file', previewType: 'image', updatedAt: 0 },
  })).toBe(true);
  expect(ports.ensureSession).toHaveBeenCalledWith({ groupId: 'space-b' });
  expect(injectToChat).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-b', sourceId: 'file_photo' }));
  expect(ports.setActiveSpace).toHaveBeenCalledWith('space-b');
  expect(ports.navigate).toHaveBeenCalledWith('session-b');
});

it('leaves the library and study space in place when a note offers mobile navigation', async () => {
  vi.clearAllMocks();
  ports.ensureSession.mockResolvedValue('session-b');
  const injectToChat = vi.fn().mockResolvedValue({ success: true, navigationOffered: true });
  const { result } = renderHook(() => useSidebarReferenceToChat({
    folderId: 'root-space-b', isSmallScreen: true, injectToChat, onReferenceToChat: undefined, t: ((key: string) => key) as TFunction,
  }));
  expect(await result.current({
    type: 'resource',
    resource: { id: 'note_a', title: '变轨笔记', type: 'note', previewType: 'markdown', updatedAt: 0 },
  })).toBe(true);
  expect(injectToChat).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-b', sourceId: 'note_a' }));
  expect(ports.ensureSession).toHaveBeenCalledWith({ groupId: 'space-b', deferActivation: true });
  expect(ports.setActiveSpace).not.toHaveBeenCalled();
  expect(ports.navigate).not.toHaveBeenCalled();
});

it('keeps a make-cards prompt with the referenced file even if a different chat gains focus', async () => {
  const target = sessionManager.getOrCreate('cards-draft');
  const other = sessionManager.getOrCreate('other-chat');
  target.setState({ isDataLoaded: true, inputValue: '我的笔记' });
  other.setState({ isDataLoaded: true, inputValue: '独立草稿' });
  sessionManager.setCurrentSessionId('cards-draft');
  ports.ensureSession.mockResolvedValue('cards-draft');
  ports.navigate.mockClear();
  ports.setActiveSpace.mockClear();
  const injectToChat = vi.fn().mockImplementation(async () => {
    target.getState().setInputValue('最新笔记');
    sessionManager.setCurrentSessionId('other-chat');
    return { success: true };
  });
  const t = ((key: string) => key) as TFunction;
  const { result } = renderHook(() => {
    const handleReferenceToChat = useSidebarReferenceToChat({
      folderId: 'root-space-b', injectToChat, onReferenceToChat: undefined, t,
    });
    return useMakeCardsAction({ handleReferenceToChat, t });
  });
  try {
    await result.current({ type: 'resource', resource: { id: 'note_a', title: '卫星', type: 'note', previewType: 'markdown', updatedAt: 0 } });
    expect(target.getState().inputValue).toBe('最新笔记\n\ncontextMenu.makeCardsPrompt');
    expect(other.getState().inputValue).toBe('独立草稿');
    expect(ports.prefill).not.toHaveBeenCalled();
    expect(ports.navigate).not.toHaveBeenCalled();
    expect(ports.setActiveSpace).not.toHaveBeenCalled();
  } finally {
    sessionManager.setCurrentSessionId(null);
    await sessionManager.destroyAll();
  }
});

it('keeps queued items and the attachment panel on the original session', async () => {
  const ids = ['a', 'b', 'c', 'd'];
  const panel = vi.fn();
  const dispose = addTypedEventListener('CHAT_V2_OPEN_ATTACHMENT_PANEL', panel);
  const injectToChat = vi.fn().mockResolvedValue({ success: true });
  try {
    await batchAddSelectionToChat({
      selectedIds: new Set(ids), canAddToChatInCurrentView: true, canInject: () => true,
      sessionId: 'original', t: ((key: string) => key) as TFunction, setIsBatchProcessing: vi.fn(),
      items: ids.map(id => ({ id, type: 'note', name: id })) as BatchAddToChatContext['items'],
      injectToChat, isMountedRef: { current: true }, clearSelection: vi.fn(), setSelectedIds: vi.fn(),
    });
    expect(injectToChat.mock.calls.map(([params]) => params.sessionId)).toEqual(ids.map(() => 'original'));
    expect(panel.mock.calls[0][0]).toEqual({ sessionId: 'original' });
  } finally {
    dispose();
  }
});

it.each(['switch', 'reopen'])('does not retarget a draft after a %s while locating the source folder', async change => {
  const original = sessionManager.getOrCreate('original');
  const other = sessionManager.getOrCreate('other');
  original.setState({ isDataLoaded: true, inputValue: '原草稿' });
  other.setState({ isDataLoaded: true, inputValue: '后来打开的草稿' });
  sessionManager.setCurrentSessionId('original');
  ports.getResourceLocation.mockImplementationOnce(async () => {
    if (change === 'reopen') {
      await sessionManager.destroy('original');
      sessionManager.getOrCreate('original').setState({ isDataLoaded: true, inputValue: '重新打开的草稿' });
      sessionManager.setCurrentSessionId('original');
    } else {
      sessionManager.setCurrentSessionId('other');
    }
    return { folderId: 'root-space-a' };
  });
  ports.ensureSession.mockImplementationOnce(async () => sessionManager.getCurrentSessionId());
  ports.navigate.mockClear();
  const injectToChat = vi.fn().mockResolvedValue({ success: true });
  const { result } = renderHook(() => useSidebarReferenceToChat({
    injectToChat, onReferenceToChat: undefined, t: ((key: string) => key) as TFunction,
  }));
  try {
    expect(await result.current({
      type: 'resource', resource: { id: 'note_xyz', title: '同名资料', type: 'note', previewType: 'markdown', updatedAt: 0 },
    }, { draftPrompt: '请制卡' })).toBe(false);
    expect(injectToChat).not.toHaveBeenCalled();
    expect(ports.navigate).not.toHaveBeenCalled();
    expect(other.getState().inputValue).toBe('后来打开的草稿');
    if (change === 'reopen') expect(sessionManager.peek('original')?.getState().inputValue).toBe('重新打开的草稿');
  } finally {
    ports.ensureSession.mockReset();
    sessionManager.setCurrentSessionId(null);
    await sessionManager.destroyAll();
  }
});
