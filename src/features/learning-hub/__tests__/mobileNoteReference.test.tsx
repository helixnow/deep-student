import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { addTypedEventListener } from '@/events';
import { UnifiedNotification } from '@/components/UnifiedNotification';
import { useUnifiedNotification } from '@/hooks/useUnifiedNotification';
import { adapterManager } from '@/features/chat/adapters/AdapterManager';
import { registerContentDirtyChecker, registerContentSaveHandler } from '@/shared/content/contentDirtyRegistry';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import {
  markChatPageReady, peekPendingChatNavigation, peekPendingChatPrefill,
  resetChatNavigationHandshakeForTest,
} from '@/shared/pendingChatNavigation';
import zh from '@/locales/zh-CN/notes.json';
import en from '@/locales/en-US/notes.json';
import zhChat from '@/locales/zh-CN/chatV2.json';
import enChat from '@/locales/en-US/chatV2.json';
import { useVfsContextInject } from '../hooks/useVfsContextInject';
import { useReferenceToChat } from '../useReferenceToChat';

const api = vi.hoisted(() => ({
  refs: vi.fn(), create: vi.fn(), get: vi.fn(), invoke: vi.fn(), draft: vi.fn(), mobile: true,
  multimodal: vi.fn(async () => false),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: api.invoke }));
vi.mock('@/features/chat/core/session/createSessionWithDefaults', () => ({ createSessionWithDefaults: api.draft }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: api.mobile }) }));
vi.mock('@/features/chat/hooks/useAvailableModels', () => ({ isCurrentChatModelMultimodal: api.multimodal }));
vi.mock('@/features/chat/resources', () => ({ resourceStoreApi: { createOrReuse: api.create, get: api.get } }));
vi.mock('@/features/chat/context/vfsRefApi', () => ({ getResourceRefsV2: api.refs }));
vi.mock('@/features/chat/context', () => ({ vfsRefApi: { getResourceRefsV2: api.refs } }));
vi.mock('@/features/chat/init', () => ({}));

const { sessionManager, ensureActiveChatSession } = await import('@/features/chat');

const i18n = createInstance();
const note = { sourceType: 'note' as const, sourceId: 'note_orbit', name: '变轨笔记' };
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }),
}));

function Notifications() {
  const { notifications, removeNotification } = useUnifiedNotification();
  return <>{notifications.map(item => (
    <UnifiedNotification key={item.id} notification={{ ...item, visible: true }} onClose={() => removeNotification(item.id)} />
  ))}</>;
}

beforeAll(async () => {
  await i18n.init({ lng: 'zh', resources: { zh: { notes: zh, chatV2: zhChat }, en: { notes: en, chatV2: enChat } } });
});

beforeEach(async () => {
  await i18n.changeLanguage('zh');
  api.mobile = true;
  api.invoke.mockResolvedValue({ id: 'target', groupId: 'physics', persistStatus: 'active' });
  api.refs.mockImplementation(async ([sourceId]: string[]) => ({
    ok: true, value: { refs: [{ sourceId, resourceHash: 'hash' }], totalCount: 1, truncated: false },
  }));
  api.create.mockImplementation(async ({ sourceId }) => ({ resourceId: 'ref-' + sourceId, hash: 'hash' }));
  sessionManager.getOrCreate('target').setState({ isDataLoaded: true, title: '卫星为何不掉落', inputValue: '我想问', groupId: 'physics' });
  sessionManager.setCurrentSessionId('target');
  render(<Notifications />);
});

afterEach(async () => {
  resetChatNavigationHandshakeForTest();
  sessionManager.setCurrentSessionId(null);
  await sessionManager.destroyAll();
  useStudySpaceStore.getState().setActiveSpace(null);
  vi.clearAllMocks();
});

describe('mobile note reference', () => {
  it('stays in the editor and opens the captured session even after switching before save and before tapping', async () => {
    const closeLibrary = vi.fn();
    const { result } = renderHook(() => useVfsContextInject({ onOpenChat: closeLibrary }));
    const target = result.current.getReferenceTarget()!;
    const other = sessionManager.getOrCreate('other');
    sessionManager.setCurrentSessionId('other');
    const events = vi.spyOn(window, 'dispatchEvent');
    try {
      await act(async () => {
        await result.current.injectToChat({ ...note, sessionId: target.sessionId });
      });
      expect(screen.getByText('已添加到「卫星为何不掉落」')).toBeVisible();
      expect(peekPendingChatNavigation()).toBeNull();
      expect(useStudySpaceStore.getState().activeSpaceId).not.toBe('physics');
      expect(events.mock.calls.map(([e]) => e.type)).not.toContain('navigate-to-session');
      expect(closeLibrary).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '去提问' })); });
      expect(closeLibrary).toHaveBeenCalledOnce();
      expect(peekPendingChatNavigation()).toEqual({ kind: 'session', sessionId: 'target' });
      expect(useStudySpaceStore.getState().activeSpaceId).toBe('physics');
      const release = markChatPageReady();
      release();
      expect(peekPendingChatPrefill()).toBeNull();
      const dispatched = events.mock.calls.map(([e]) => e as CustomEvent);
      expect(dispatched.filter(e => e.type === 'navigate-to-session').at(-1)?.detail).toEqual({ sessionId: 'target' });
      expect(dispatched.some(e => ['CHAT_NEW_SESSION', 'CHAT_V2_SET_INPUT', 'PREFILL_CHAT_INPUT'].includes(e.type))).toBe(false);
      expect(api.create).toHaveBeenCalledOnce();
      expect(other.getState().attachments).toEqual([]);
      expect(sessionManager.get('target')!.getState()).toMatchObject({
        inputValue: '我想问', messageOrder: [],
        attachments: [{ name: note.name, sourceId: note.sourceId, resourceId: 'ref-note_orbit' }],
        pendingContextRefs: [{ resourceId: 'ref-note_orbit', typeId: 'note' }],
      });
    } finally {
      events.mockRestore();
    }
  });

  it('keeps one chip per note across both paths, replacing only its older revision', async () => {
    const { result } = renderHook(() => ({ ...useVfsContextInject(), ...useReferenceToChat() }));
    await act(async () => {
      await result.current.injectToChat(note);
      await result.current.injectToChat({ ...note, sourceId: 'note_other' });
      await result.current.referenceToChat({ ...note, metadata: { title: note.name } });
    });
    const store = sessionManager.get('target')!;
    expect(store.getState().attachments).toHaveLength(2);
    api.create.mockResolvedValueOnce({ resourceId: 'new-revision', hash: 'new' });
    await act(async () => {
      await result.current.referenceToChat({ ...note, metadata: { title: note.name } });
    });
    expect(screen.getByText('已更新「卫星为何不掉落」中的笔记引用')).toBeVisible();
    expect(screen.getAllByRole('button', { name: '去提问' })).toHaveLength(1);
    expect(store.getState().attachments.map(a => a.resourceId)).toEqual(['ref-note_other', 'new-revision']);
    expect(store.getState().pendingContextRefs.map(r => r.resourceId)).toEqual(['ref-note_other', 'new-revision']);
    expect(peekPendingChatNavigation()).toBeNull();
  });

  it('names an empty draft in English and navigates immediately when chat is ready', async () => {
    const release = markChatPageReady();
    const navigate = vi.fn();
    const unsubscribe = addTypedEventListener('navigate-to-session', navigate);
    try {
      sessionManager.get('target')!.setState({ title: ' ' });
      await act(async () => { await i18n.changeLanguage('en'); });
      const { result } = renderHook(useReferenceToChat);
      await act(async () => { await result.current.referenceToChat(note); });
      expect(screen.getByText('Added to “New chat”')).toBeVisible();
      expect(navigate).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask in chat' })); });
      expect(navigate).toHaveBeenCalledExactlyOnceWith({ sessionId: 'target' }, expect.any(CustomEvent));
      expect(peekPendingChatNavigation()).toBeNull();
    } finally {
      release();
      unsubscribe();
    }
  });

  it('does not attach to a different conversation if the target disappears during lookup', async () => {
    const other = sessionManager.getOrCreate('other');
    api.create.mockImplementationOnce(async () => {
      sessionManager.setCurrentSessionId('other');
      await sessionManager.destroy('target');
      return { resourceId: 'late', hash: 'late' };
    });
    const { result } = renderHook(useVfsContextInject);
    await act(async () => {
      expect((await result.current.injectToChat(note)).success).toBe(false);
    });
    expect(other.getState().attachments).toEqual([]);
    expect(screen.queryByRole('button', { name: '去提问' })).toBeNull();
  });

  it.each(['sidebar', 'viewer'])('does not attach a late %s result to a recreated chat store', async entry => {
    api.create.mockImplementationOnce(async () => {
      await sessionManager.destroy('target');
      sessionManager.getOrCreate('target').setState({ isDataLoaded: true, inputValue: '另一份草稿' });
      return { resourceId: 'late', hash: 'late' };
    });
    const { result } = renderHook(() => ({ ...useVfsContextInject(), ...useReferenceToChat() }));
    await act(async () => {
      const added = entry === 'sidebar'
        ? await result.current.injectToChat(note)
        : await result.current.referenceToChat(note);
      expect(added.success).toBe(false);
    });
    expect(sessionManager.peek('target')?.getState()).toMatchObject({ inputValue: '另一份草稿', attachments: [] });
    expect(screen.queryByRole('button', { name: '去提问' })).toBeNull();
  });

  it('rejects a late reference during final save while the removed store is still cached', async () => {
    const store = sessionManager.peek('target')!;
    api.create.mockImplementationOnce(async () => {
      store.setState({ isDataLoaded: false, inputValue: '' });
      store.getState().setSessionClosing(true);
      return { resourceId: 'late', hash: 'late' };
    });
    const { result } = renderHook(useVfsContextInject);
    await act(async () => {
      expect((await result.current.injectToChat(note)).success).toBe(false);
    });
    expect(store.getState()).toMatchObject({ pendingContextRefs: [], attachments: [] });
    expect(screen.queryByRole('button', { name: '去提问' })).toBeNull();
  });

  it.each([['zh', zhChat], ['en', enChat]] as const)('offers a retry after an unreadable draft in %s', async (language, locale) => {
    await act(async () => { await i18n.changeLanguage(language); });
    const store = sessionManager.peek('target')!;
    store.setState({ isDataLoaded: false });
    const acquire = vi.spyOn(adapterManager, 'getOrCreate').mockResolvedValueOnce(
      { lease: {} } as Awaited<ReturnType<typeof adapterManager.getOrCreate>>,
    );
    const release = vi.spyOn(adapterManager, 'release').mockReturnValue(true);
    try {
      const { result } = renderHook(useVfsContextInject);
      await act(async () => { await result.current.injectToChat(note); });
      expect(screen.getByRole('alert')).toHaveTextContent(locale.error.sessionLoadFailedMessage);
      expect(api.refs).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
      store.setState({ isDataLoaded: true });
      await act(async () => { expect((await result.current.injectToChat(note)).success).toBe(true); });
      expect(store.getState().inputValue).toBe('我想问');
      expect(store.getState().attachments).toHaveLength(1);
    } finally {
      acquire.mockRestore();
      release.mockRestore();
    }
  });

  it('prepares a different space without activating its draft or broadcasting syncOnly', async () => {
    const navigate = vi.fn();
    const unsubscribe = addTypedEventListener('navigate-to-session', navigate);
    api.draft.mockResolvedValueOnce({ id: 'draft-chem', groupId: 'chemistry', mode: 'chat' });
    try {
      expect(await ensureActiveChatSession({ groupId: 'chemistry', deferActivation: true })).toBe('draft-chem');
      expect(sessionManager.getCurrentSessionId()).toBe('target');
      expect(sessionManager.peek('draft-chem')?.getState().groupId).toBe('chemistry');
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('restores before replacing a note and preserves namesakes and protected refs', async () => {
    const store = sessionManager.get('target')!;
    store.setState({ isDataLoaded: false });
    const ref = (resourceId: string) => ({ resourceId, hash: resourceId, typeId: 'note', displayName: note.name });
    const acquire = vi.spyOn(adapterManager, 'getOrCreate').mockImplementationOnce(async () => {
      store.setState({ isDataLoaded: true, pendingContextRefs: [
        ref('old'), ref('namesake'), { ...ref('pinned'), isSticky: true }, { ...ref('auto'), autoLoaded: true },
      ] });
      return { lease: {} } as Awaited<ReturnType<typeof adapterManager.getOrCreate>>;
    });
    const release = vi.spyOn(adapterManager, 'release').mockReturnValue(true);
    api.get.mockImplementation(async id => ({ sourceId: id === 'namesake' ? 'different' : note.sourceId }));
    try {
      const { result } = renderHook(useVfsContextInject);
      await act(async () => { expect((await result.current.injectToChat(note)).success).toBe(true); });
      expect(release).toHaveBeenCalledOnce();
      expect(store.getState().pendingContextRefs.map(r => r.resourceId)).toEqual([
        'namesake', 'pinned', 'auto', 'ref-note_orbit',
      ]);
    } finally {
      acquire.mockRestore();
      release.mockRestore();
    }
  });

  it('can add a note after the draft restores while the adapter is still loading model settings', async () => {
    const store = sessionManager.get('target')!;
    store.setState({ isDataLoaded: false });
    let finish!: () => void;
    const model = new Promise<void>(resolve => { finish = resolve; });
    const acquisition = { lease: { sessionId: 'target' } } as Awaited<ReturnType<typeof adapterManager.getOrCreate>>;
    const acquire = vi.spyOn(adapterManager, 'getOrCreate').mockImplementationOnce(async () => {
      store.setState({ isDataLoaded: true, inputValue: '恢复的输入' });
      await model;
      return acquisition;
    });
    const release = vi.spyOn(adapterManager, 'release').mockReturnValue(true);
    try {
      const { result } = renderHook(useVfsContextInject);
      await act(async () => {
        const pending = result.current.injectToChat(note);
        try {
          await vi.waitFor(() => expect(store.getState().attachments).toHaveLength(1));
          expect(release).not.toHaveBeenCalled();
        } finally {
          finish();
          await pending;
        }
      });
      expect(api.multimodal).not.toHaveBeenCalled();
      expect(store.getState().inputValue).toBe('恢复的输入');
      expect(release).toHaveBeenCalledExactlyOnceWith('target', acquisition.lease);
    } finally {
      acquire.mockRestore();
      release.mockRestore();
    }
  });

  it.each(['deleted', 'save-failed', 'dirty-before-attach'])('keeps the editor open for %s', async mode => {
    const close = vi.fn();
    const { result } = renderHook(() => useVfsContextInject({ onOpenChat: close }));
    let dirty = mode === 'dirty-before-attach';
    const unregister = registerContentDirtyChecker('note', note.sourceId, () => dirty);
    const unregisterSave = registerContentSaveHandler('note', note.sourceId, async () => { throw new Error('offline'); });
    try {
      await act(async () => { await result.current.injectToChat(note); });
      if (dirty) {
        expect(api.refs).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: '去提问' })).toBeNull();
      } else {
        dirty = mode === 'save-failed';
        if (!dirty) api.invoke.mockResolvedValueOnce(null);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: '去提问' })); });
        if (dirty) expect(api.invoke).not.toHaveBeenCalledWith('chat_v2_get_session', expect.anything());
      }
      expect(close).not.toHaveBeenCalled();
      expect(peekPendingChatNavigation()).toBeNull();
      expect(useStudySpaceStore.getState().activeSpaceId).not.toBe('physics');
    } finally {
      unregister();
      unregisterSave();
    }
  });

  it.each(['desktop', 'batch', 'failure'])('does not offer mobile navigation for %s', async mode => {
    api.mobile = mode !== 'desktop';
    if (mode === 'failure') api.refs.mockResolvedValueOnce({ ok: true, value: { refs: [] } });
    const { result } = renderHook(useVfsContextInject);
    await act(async () => {
      const response = await result.current.injectToChat({ ...note, openAttachmentPanel: mode !== 'batch' });
      expect(response.success).toBe(mode !== 'failure');
      expect(response.navigationOffered).toBeFalsy();
    });
    expect(screen.queryByRole('button', { name: '去提问' })).toBeNull();
    expect(peekPendingChatNavigation()).toBeNull();
  });
});
