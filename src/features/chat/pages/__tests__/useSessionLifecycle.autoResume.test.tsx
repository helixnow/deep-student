import { act, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatSession } from '../../types/session';
import {
  __resetSessionListStoreForTests,
  useSessionListStore,
} from '../../stores/sessionListStore';
import {
  __resetHiddenDraftSessionTrackingForTests,
  buildHiddenDraftSessionMetadata,
  getDraftSessionScope,
  getStoredDraftSessionId,
  persistHiddenDraftSessionId,
  clearHiddenDraftSessionId,
} from '../draftSession';
import { ensureActiveChatSession } from '../ensureActiveChatSession';
import {
  LAST_ACTIVE_SESSION_KEY,
  clearLastActiveSessionId,
  clearLastActiveSessionIdIfMatches,
  readLastActiveSessionId,
} from '@/shared/chat/sessionStorage';
import {
  isResumableSession,
  isResumableSessionId,
  persistLastActiveSessionId,
  resolveStartupResumableSessionId,
} from '../lastActiveSession';
import {
  confirmChatPrefillRender,
  takeNewSessionPrefill,
  requestChatNewSession,
  requestChatSessionNavigation,
  resetChatNavigationHandshakeForTest,
} from '../../navigation/pendingChatNavigation';
import { sessionManager } from '../../core/session/sessionManager';
import { beginSessionHoverPrefetch } from '../../core/session/sessionPrefetch';
import { resetChatInputInbox, takeChatInputFiles } from '../../context/chatInputInbox';
import { ATTACHMENT_MAX_COUNT } from '../../core/constants';
import { globalSessionDraftLru } from '../../components/input-bar/composerDraftAndPaste';
import { readComposerDraft, writeComposerDraft } from '@/shared/chat/composerDraftStorage';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { makeDraftSession, makeSession, renderLifecycle, type HarnessApi } from './sessionLifecycleHarness';

const { invokeMock, createSessionWithDefaultsMock, notifyMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  createSessionWithDefaultsMock: vi.fn(),
  notifyMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('../../core/session/createSessionWithDefaults', () => ({
  createSessionWithDefaults: createSessionWithDefaultsMock,
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: notifyMock,
}));

describe('lastActiveSession helpers', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetHiddenDraftSessionTrackingForTests();
  });

  afterEach(() => {
    localStorage.clear();
    __resetHiddenDraftSessionTrackingForTests();
  });

  it('persists real persisted sessions and rejects hidden drafts and subagents', () => {
    const scope = getDraftSessionScope('chat', null);
    persistHiddenDraftSessionId(scope, 'sess_draft_hidden');

    expect(isResumableSessionId('sess_real_1')).toBe(true);
    expect(isResumableSessionId('sess_draft_hidden')).toBe(false);
    expect(isResumableSessionId('agent_worker_1')).toBe(false);
    expect(isResumableSessionId('subagent_research_1')).toBe(false);
    expect(isResumableSessionId('demo-draft-123')).toBe(false);
    expect(isResumableSessionId('sess_sub', { mode: 'subagent' })).toBe(false);
    expect(isResumableSessionId('sess_sub_meta', { metadata: { is_subagent: true } })).toBe(false);
    expect(isResumableSessionId('sess_meta_draft', {
      metadata: buildHiddenDraftSessionMetadata(null, scope),
    })).toBe(false);

    expect(persistLastActiveSessionId('sess_real_1')).toBe(true);
    expect(readLastActiveSessionId()).toBe('sess_real_1');

    // Hidden drafts and subagents never clobber the stored real session
    expect(persistLastActiveSessionId('sess_draft_hidden')).toBe(false);
    expect(persistLastActiveSessionId('agent_worker_1')).toBe(false);
    expect(readLastActiveSessionId()).toBe('sess_real_1');

    // After promoting a hidden draft, it becomes resumable and persistable
    clearHiddenDraftSessionId(scope, 'sess_draft_hidden');
    expect(persistLastActiveSessionId('sess_draft_hidden')).toBe(true);
    expect(readLastActiveSessionId()).toBe('sess_draft_hidden');
  });

  it('retains the replacement draft if an older promotion completes late', () => {
    const scope = getDraftSessionScope('chat');
    persistHiddenDraftSessionId(scope, 'sess_old');
    persistHiddenDraftSessionId(scope, 'sess_new');
    clearHiddenDraftSessionId(scope, 'sess_old');
    expect(getStoredDraftSessionId(scope)).toBe('sess_new');
    expect(isResumableSessionId('sess_new')).toBe(false);
    expect(isResumableSessionId('sess_old')).toBe(true);
  });

  it('does not persist an older hidden draft without a scope over a valid selection', () => {
    const hidden = makeSession({ id: 'sess_old_hidden', metadata: { chatV2Draft: { hidden: true, version: 1 } } });
    const superSession = makeSession({ id: 'sess_super', metadata: { super_agent: { active: true } } });
    expect(persistLastActiveSessionId(superSession.id, LAST_ACTIVE_SESSION_KEY, superSession)).toBe(true);
    expect(persistLastActiveSessionId(hidden.id, LAST_ACTIVE_SESSION_KEY, hidden)).toBe(false);
    expect(readLastActiveSessionId()).toBe(superSession.id);
    expect(isResumableSession(hidden)).toBe(false);
  });

  it('resolves startup resumable session and cleans up deleted/archived/stale entries', () => {
    const active = makeSession({ id: 'sess_active' });
    const archived = makeSession({ id: 'sess_archived', persistStatus: 'archived' });
    const deleted = makeSession({ id: 'sess_deleted', persistStatus: 'deleted' });

    expect(isResumableSession(active)).toBe(true);
    expect(isResumableSession(archived)).toBe(false);
    expect(isResumableSession(deleted)).toBe(false);

    persistLastActiveSessionId('sess_active');
    expect(resolveStartupResumableSessionId([active, archived])).toBe('sess_active');

    // Archived session is rejected and cleaned up
    persistLastActiveSessionId('sess_archived');
    expect(resolveStartupResumableSessionId([active, archived])).toBeNull();
    expect(readLastActiveSessionId()).toBeNull();

    // Missing/deleted session is rejected and cleaned up
    persistLastActiveSessionId('sess_missing');
    expect(resolveStartupResumableSessionId([active])).toBeNull();
    expect(readLastActiveSessionId()).toBeNull();

    // clearLastActiveSessionIdIfMatches only clears when matching
    persistLastActiveSessionId('sess_keep');
    clearLastActiveSessionIdIfMatches('sess_other');
    expect(readLastActiveSessionId()).toBe('sess_keep');
    clearLastActiveSessionIdIfMatches('sess_keep');
    expect(readLastActiveSessionId()).toBeNull();
  });
});

describe('useSessionLifecycle auto-resume', () => {
  it('keeps the newest ungrouped count even if selection changes and the older request resolves last', async () => {
    const api = renderLifecycle();
    let resolveFirst!: (value: number) => void;
    invokeMock.mockImplementationOnce(() => new Promise<number>(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(7);
    const first = api.lifecycle.loadUngroupedCount();
    const second = api.lifecycle.loadUngroupedCount();
    api.selectionEpochRef.current++;
    await second;
    resolveFirst(2);
    await first;
    expect(api.setUngroupedSessionCount.mock.calls).toEqual([[7]]);
  });

  function mockSessionListIpc(
    ungrouped: ChatSession[],
    grouped: ChatSession[] = [],
    lookup: Promise<ChatSession> | null = null,
  ) {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'chat_v2_list_sessions') {
        if (args?.groupId === '*') return grouped;
        return ungrouped;
      }
      if (command === 'chat_v2_list_groups') return [];
      if (command === 'chat_v2_count_sessions') {
        if (args?.groupId === '') return ungrouped.length;
        return ungrouped.length + grouped.length;
      }
      if (command === 'chat_v2_delete_session') return null;
      if (command === 'chat_v2_get_session') return lookup;
      return null;
    });
  }

  beforeEach(async () => {
    localStorage.clear();
    useStudySpaceStore.getState().resetForTests();
    __resetSessionListStoreForTests();
    __resetHiddenDraftSessionTrackingForTests();
    resetChatNavigationHandshakeForTest();
    sessionManager.setCurrentSessionId(null);
    await sessionManager.destroyAll();
    invokeMock.mockReset();
    createSessionWithDefaultsMock.mockReset();
    notifyMock.mockReset();
  });

  afterEach(async () => {
    localStorage.clear();
    resetChatInputInbox();
    __resetSessionListStoreForTests();
    __resetHiddenDraftSessionTrackingForTests();
    resetChatNavigationHandshakeForTest();
    sessionManager.setCurrentSessionId(null);
    await sessionManager.destroyAll();
  });

  function ask(api: HarnessApi, content: string, result: (ok: boolean) => void, signal?: AbortSignal) {
    requestChatNewSession({ content, signal, onPrefillResult: result });
    return api.lifecycle.createSession(undefined, takeNewSessionPrefill()!);
  }

  function imagePicker() {
    return document.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
  }

  it('delivers each selected image to the editable draft once without storing image bytes in session metadata', async () => {
    const api = renderLifecycle();
    useStudySpaceStore.getState().setActiveSpace('space_math');
    const draft = makeDraftSession('sess_analysis', 'space_math');
    createSessionWithDefaultsMock.mockResolvedValueOnce(draft);
    const files = [
      new File(['one'], '第一题.png', { type: 'image/png' }),
      new File(['two'], 'photo.HEIC', { type: 'application/octet-stream' }),
    ];
    await act(async () => {
      const pending = api.lifecycle.createAnalysisSession();
      const picker = imagePicker();
      expect(picker.accept).toMatch(/^image\//);
      await api.lifecycle.createAnalysisSession();
      expect(imagePicker()).toBe(picker);
      fireEvent.change(picker, { target: { files } });
      await pending;
    });
    expect(imagePicker()).toBeNull();
    expect(createSessionWithDefaultsMock).toHaveBeenCalledOnce();
    expect(createSessionWithDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'chat', groupId: 'space_math',
    }));
    expect(createSessionWithDefaultsMock.mock.calls[0][0]).not.toHaveProperty('initConfig');
    expect(api.currentSessionIdRef.current).toBe(draft.id);
    expect(sessionManager.peek(draft.id)?.getState().inputValue).toBe('page.analysisPrompt');
    expect(takeChatInputFiles(draft.id)).toEqual(files);
    expect(takeChatInputFiles(draft.id)).toHaveLength(0);
  });

  it.each(['cancel', 'switch', 'space', 'invalid', 'empty', 'limit'])(
    'preserves the active conversation when analysis selection ends with %s', async (action) => {
      const api = renderLifecycle();
      api.setCurrentSessionId('sess_prior');
      const prior = sessionManager.getOrCreate('sess_prior');
      prior.getState().setInputValue('未发送');
      const image = new File(['data'], 'photo.jpg', { type: 'image/jpeg' });
      await act(async () => {
        const pending = api.lifecycle.createAnalysisSession();
        const picker = imagePicker();
        if (action === 'cancel') {
          fireEvent(picker, new Event('cancel'));
        } else {
          if (action === 'switch') api.setCurrentSessionId('sess_other');
          if (action === 'space') useStudySpaceStore.getState().setActiveSpace('space_math');
          const files = [image];
          if (action === 'invalid') files.push(new File(['pdf'], 'other.pdf', { type: 'application/pdf' }));
          if (action === 'empty') files.push(new File([], 'blank.png', { type: 'image/png' }));
          if (action === 'limit') files.push(...Array<File>(ATTACHMENT_MAX_COUNT).fill(image));
          fireEvent.change(picker, { target: { files } });
        }
        await pending;
      });
      expect(imagePicker()).toBeNull();
      expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
      expect(api.currentSessionIdRef.current).toBe(action === 'switch' ? 'sess_other' : 'sess_prior');
      expect(prior.getState().inputValue).toBe('未发送');
      expect(takeChatInputFiles('sess_prior')).toHaveLength(0);
      if (['invalid', 'empty', 'limit'].includes(action)) {
        expect(notifyMock).toHaveBeenCalledWith('warning', 'page.analysisImagesInvalid');
      } else {
        expect(notifyMock).not.toHaveBeenCalled();
      }
    },
  );

  it('does not deliver attachments when the active space changes during draft creation', async () => {
    const api = renderLifecycle();
    const result = vi.fn();
    let finish!: (session: ChatSession) => void;
    createSessionWithDefaultsMock.mockReturnValueOnce(new Promise<ChatSession>((resolve) => { finish = resolve; }));
    requestChatNewSession({ content: '', attachmentOnly: true, onPrefillResult: result });
    await act(async () => {
      const pending = api.lifecycle.createSession(undefined, takeNewSessionPrefill()!);
      await waitFor(() => expect(createSessionWithDefaultsMock).toHaveBeenCalledOnce());
      useStudySpaceStore.getState().setActiveSpace('space_math');
      finish(makeDraftSession('sess_previous'));
      await pending;
    });
    expect(result.mock.calls).toEqual([[false]]);
    expect(api.currentSessionIdRef.current).toBeNull();
  });

  it.each(['abort', 'edited', 'confirmed', 'replaced'])(
    'withdraws only an untouched and unconfirmed new-session prefill after %s', async (outcome) => {
      const api = renderLifecycle();
      const id = 'sess_provisional';
      const draft = makeDraftSession(id);
      const store = sessionManager.getOrCreate(id);
      store.setState({ isDataLoaded: true, sessionMetadata: draft.metadata });
      api.setCurrentSessionId(id);
      const controller = new AbortController();
      const result = vi.fn();
      const text = '请解释这一段笔记';
      try {
        await act(async () => { await ask(api, text, result, controller.signal); });
        expect(store.getState().inputValue).toBe(text);
        expect(result).not.toHaveBeenCalled();
        const displayed = outcome === 'edited' ? text + '，并给一条例子' : text;
        if (outcome === 'edited') store.getState().setInputValue(displayed);
        writeComposerDraft(id, displayed);
        globalSessionDraftLru.saveDraft(id, { text: displayed, attachments: [], pastedPills: [] });
        if (outcome === 'confirmed') confirmChatPrefillRender(id, text);
        if (outcome === 'replaced') requestChatSessionNavigation('sess_other');
        controller.abort();
        confirmChatPrefillRender(id, text);
        const keep = outcome === 'edited' || outcome === 'confirmed';
        expect(result.mock.calls).toEqual(outcome === 'confirmed' ? [[true, id]] : [[false]]);
        expect(store.getState().inputValue).toBe(keep ? displayed : '');
        expect(readComposerDraft(id)).toBe(keep ? displayed : null);
        expect(globalSessionDraftLru.getDraft(id)?.text).toBe(keep ? displayed : undefined);
      } finally {
        writeComposerDraft(id, '');
        globalSessionDraftLru.deleteDraft(id);
      }
    },
  );

  it('shares one hidden draft between chat startup and an external study reference', async () => {
    const api = renderLifecycle();
    createSessionWithDefaultsMock
      .mockResolvedValueOnce(makeDraftSession('sess_started'))
      .mockResolvedValueOnce(makeDraftSession('sess_extra'));
    const [chat, reference] = await Promise.all([
      api.lifecycle.getOrCreateHiddenDraftSession(null),
      ensureActiveChatSession({ deferActivation: true, groupId: null }),
    ]);
    expect(reference).toBe(chat.id);
    expect(getStoredDraftSessionId(getDraftSessionScope('chat'))).toBe(chat.id);
    expect(createSessionWithDefaultsMock).toHaveBeenCalledOnce();
    expect(sessionManager.getCurrentSessionId()).toBeNull();
  });

  it('does not replace an unavailable draft on a transient read failure', async () => {
    const scope = getDraftSessionScope('chat');
    persistHiddenDraftSessionId(scope, 'sess_unsent');
    invokeMock.mockRejectedValueOnce(new Error('storage temporarily busy'));
    createSessionWithDefaultsMock.mockResolvedValue(makeDraftSession('sess_extra'));
    expect(await ensureActiveChatSession({ deferActivation: true })).toBeNull();
    expect(getStoredDraftSessionId(scope)).toBe('sess_unsent');
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
  });

  it('keeps a reference out of an active conversation whose history is still loading', async () => {
    const store = sessionManager.getOrCreate('sess_recent');
    store.setState({ isDataLoaded: false, messageOrder: [] });
    sessionManager.setCurrentSessionId('sess_recent');
    createSessionWithDefaultsMock.mockResolvedValueOnce(makeDraftSession('sess_clean'));
    expect(await ensureActiveChatSession()).toBe('sess_clean');
    expect(sessionManager.getCurrentSessionId()).toBe('sess_clean');
  });

  it('rejects a degraded empty store when the persisted draft was never restored', async () => {
    const api = renderLifecycle();
    const id = 'sess_unrestored';
    persistHiddenDraftSessionId(getDraftSessionScope('chat'), id);
    const store = sessionManager.getOrCreate(id);
    store.setState({ isDataLoaded: true, sessionMetadata: null });
    invokeMock.mockResolvedValue(makeDraftSession(id));
    const result = vi.fn();
    await act(async () => { await ask(api, 'A', result); });
    expect(result.mock.calls).toEqual([[false]]);
    expect(store.getState().inputValue).toBe('');
    expect(api.setCurrentSessionId).not.toHaveBeenCalled();
  });

  it('shares promotion across two cards and only fills the second after saving the old draft', async () => {
    const old = makeDraftSession('sess_old');
    const fresh = makeDraftSession('sess_new');
    const api = renderLifecycle();
    api.currentSessionIdRef.current = old.id;
    persistHiddenDraftSessionId(getDraftSessionScope('chat'), old.id);
    const store = sessionManager.getOrCreate(old.id);
    store.setState({ isDataLoaded: true, sessionMetadata: old.metadata, inputValue: 'old' });
    store.getState().setSaveCallback(vi.fn().mockResolvedValue(undefined));
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd !== 'chat_v2_update_session_settings') return 0;
      await gate;
      return { ...old, metadata: null };
    });
    createSessionWithDefaultsMock.mockResolvedValue(fresh);
    const result = vi.fn();
    await act(async () => {
      const first = ask(api, 'A', result);
      await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('chat_v2_update_session_settings', expect.anything()));
      const second = ask(api, 'B', result);
      finish();
      await Promise.all([first, second]);
    });
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'chat_v2_update_session_settings')).toHaveLength(1);
    expect(store.getState().inputValue).toBe('old');
    expect(sessionManager.peek(fresh.id)?.getState().inputValue).toBe('B');
    expect(result.mock.calls).toEqual([[false]]);
    confirmChatPrefillRender(fresh.id, 'B');
    expect(result.mock.calls).toEqual([[false], [true, fresh.id]]);
  });

  it.each(['reference', 'abort', 'switch'])('does not redirect a prefill during lookup after %s', async (action) => {
    const api = renderLifecycle();
    const old = makeDraftSession('sess_lookup');
    persistHiddenDraftSessionId(getDraftSessionScope('chat'), old.id);
    const store = sessionManager.getOrCreate(old.id);
    store.setState({ isDataLoaded: true, sessionMetadata: old.metadata });
    invokeMock.mockResolvedValue(old);
    const controller = new AbortController();
    const result = vi.fn();
    await act(async () => {
      const pending = ask(api, 'A', result, controller.signal);
      if (action === 'abort') controller.abort();
      if (action === 'switch') api.setCurrentSessionId('sess_other');
      if (action === 'reference') store.setState({
        pendingContextRefs: [{ typeId: 'file', resourceId: 'res_abcdef1234', hash: 'b'.repeat(64) }],
      });
      await pending;
    });
    expect(result.mock.calls).toEqual([[false]]);
    expect(store.getState().inputValue).toBe('');
    expect(api.currentSessionIdRef.current).toBe(action === 'switch' ? 'sess_other' : null);
  });

  it('keeps a draft with an unsent reference accessible and opens a separate blank session', async () => {
    const old = makeDraftSession('sess_draft_file');
    const empty = makeDraftSession('sess_draft_blank');
    const store = sessionManager.getOrCreate(old.id);
    const save = vi.fn().mockResolvedValue(undefined);
    store.getState().setSaveCallback(save);
    store.setState({
      sessionMetadata: old.metadata,
      pendingContextRefs: [{ typeId: 'file', resourceId: 'res_abcdef1234', hash: 'b'.repeat(64) }],
    });
    persistHiddenDraftSessionId(getDraftSessionScope('chat', null), old.id);
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'chat_v2_update_session_settings'
      ? { ...old, metadata: null } : 0);
    createSessionWithDefaultsMock.mockResolvedValue(empty);
    const api = renderLifecycle();
    api.currentSessionIdRef.current = old.id;
    await act(async () => { await api.lifecycle.createSession(); });
    expect(save).toHaveBeenCalledOnce();
    expect(api.currentSessionIdRef.current).toBe(empty.id);
    expect(api.sessionsRef.current.map((s) => s.id)).toContain(old.id);
    expect(store.getState().pendingContextRefs).toHaveLength(1);
    expect(readLastActiveSessionId()).toBeNull();
  });

  it('reuses an empty draft and stays on an edited one if saving fails', async () => {
    const old = makeDraftSession('sess_draft_keep');
    const store = sessionManager.getOrCreate(old.id);
    store.setState({ sessionMetadata: old.metadata });
    const api = renderLifecycle();
    api.currentSessionIdRef.current = old.id;
    await act(async () => { await api.lifecycle.createSession(); });
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
    store.setState({ inputValue: 'draft' });
    store.getState().setSaveCallback(vi.fn().mockRejectedValue(new Error('offline')));
    await act(async () => { await api.lifecycle.createSession(); });
    expect(api.currentSessionIdRef.current).toBe(old.id);
    expect(store.getState().inputValue).toBe('draft');
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
    expect(notifyMock).toHaveBeenCalledWith('error', 'page.createSessionFailed');
  });

  it('auto-resumes stored lastActiveSessionId when it exists in the loaded session list', async () => {
    const sess1 = makeSession({ id: 'sess_recent_1', title: 'Commute Notes' });
    const sess2 = makeSession({ id: 'sess_older_2', title: 'Old Topic' });
    persistLastActiveSessionId('sess_recent_1');
    mockSessionListIpc([sess1, sess2]);

    const api = renderLifecycle();
    await act(async () => {
      await api.lifecycle.loadSessions();
    });

    expect(api.setCurrentSessionId).toHaveBeenCalledWith('sess_recent_1');
    expect(api.currentSessionIdRef.current).toBe('sess_recent_1');
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
    expect(readLastActiveSessionId()).toBe('sess_recent_1');
    expect(api.setIsInitialLoading).toHaveBeenCalledWith(false);
  });

  it('falls back cleanly to a blank hidden draft when stored lastActiveSessionId no longer exists', async () => {
    const other = makeSession({ id: 'sess_other' });
    const draft = makeDraftSession('sess_draft_fallback');
    persistLastActiveSessionId('sess_deleted_before_reload');
    mockSessionListIpc([other]);
    createSessionWithDefaultsMock.mockResolvedValue(draft);

    const api = renderLifecycle();
    await act(async () => {
      await api.lifecycle.loadSessions();
    });

    expect(api.setCurrentSessionId).toHaveBeenCalledWith('sess_draft_fallback');
    expect(api.currentSessionIdRef.current).toBe('sess_draft_fallback');
    // Stale ID was cleaned up and the hidden draft ID was NOT persisted as last active session
    expect(readLastActiveSessionId()).toBeNull();
  });

  it('clears lastActiveSessionId on explicit New Session so a reload stays on blank draft', async () => {
    const active = makeSession({ id: 'sess_active_1' });
    const draft = makeDraftSession('sess_draft_new');
    persistLastActiveSessionId('sess_active_1');
    mockSessionListIpc([active]);
    createSessionWithDefaultsMock.mockResolvedValue(draft);

    const api = renderLifecycle({ initialSessions: [active] });
    await act(async () => {
      await api.lifecycle.createSession();
    });

    expect(api.currentSessionIdRef.current).toBe('sess_draft_new');
    expect(readLastActiveSessionId()).toBeNull();

    // Simulate reload: fresh lifecycle mount should open blank draft, NOT hijack back to sess_active_1
    __resetSessionListStoreForTests();
    sessionManager.setCurrentSessionId(null);
    const reloadedApi = renderLifecycle();
    // Reuse stored draft from chat_v2_get_session on reload
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'chat_v2_list_sessions') return args?.groupId === '*' ? [] : [active];
      if (command === 'chat_v2_list_groups') return [];
      if (command === 'chat_v2_count_sessions') return 1;
      if (command === 'chat_v2_get_session' && args?.sessionId === 'sess_draft_new') return draft;
      return null;
    });

    await act(async () => {
      await reloadedApi.lifecycle.loadSessions();
    });

    expect(reloadedApi.currentSessionIdRef.current).toBe('sess_draft_new');
    expect(readLastActiveSessionId()).toBeNull();
  });

  it('never overwrites a user-initiated session selection that happens while loadSessions is in flight', async () => {
    const stored = makeSession({ id: 'sess_stored' });
    const userPicked = makeSession({ id: 'sess_user_picked' });
    persistLastActiveSessionId('sess_stored');

    let resolveUngrouped!: (value: ChatSession[]) => void;
    invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === 'chat_v2_list_sessions') {
        if (args?.groupId === '*') return Promise.resolve([]);
        return new Promise<ChatSession[]>((resolve) => {
          resolveUngrouped = resolve;
        });
      }
      if (command === 'chat_v2_list_groups') return Promise.resolve([]);
      if (command === 'chat_v2_count_sessions') return Promise.resolve(2);
      return Promise.resolve(null);
    });

    const api = renderLifecycle({ initialSessions: [stored, userPicked] });
    const loadPromise = api.lifecycle.loadSessions();

    // User clicks another session before the async list load completes
    act(() => {
      api.setCurrentSessionId('sess_user_picked');
    });

    await act(async () => {
      resolveUngrouped([stored, userPicked]);
      await loadPromise;
    });

    expect(api.currentSessionIdRef.current).toBe('sess_user_picked');
    expect(api.setCurrentSessionId).toHaveBeenCalledTimes(1);
    expect(readLastActiveSessionId()).toBe('sess_user_picked');
  });

  it('never overwrites an explicit New Session click triggered while loadSessions is in flight', async () => {
    const stored = makeSession({ id: 'sess_stored' });
    const draft = makeDraftSession('sess_draft_clicked');
    persistLastActiveSessionId('sess_stored');
    createSessionWithDefaultsMock.mockResolvedValue(draft);

    let resolveUngrouped!: (value: ChatSession[]) => void;
    invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === 'chat_v2_list_sessions') {
        if (args?.groupId === '*') return Promise.resolve([]);
        return new Promise<ChatSession[]>((resolve) => {
          resolveUngrouped = resolve;
        });
      }
      if (command === 'chat_v2_list_groups') return Promise.resolve([]);
      if (command === 'chat_v2_count_sessions') return Promise.resolve(1);
      return Promise.resolve(null);
    });

    const api = renderLifecycle();
    const loadPromise = api.lifecycle.loadSessions();

    await act(async () => {
      await api.lifecycle.createSession();
    });

    await act(async () => {
      resolveUngrouped([stored]);
      await loadPromise;
    });

    expect(api.currentSessionIdRef.current).toBe('sess_draft_clicked');
    expect(readLastActiveSessionId()).toBeNull();
  });

  it('skips auto-resume when explicit new-session or session navigation intent is pending', async () => {
    const stored = makeSession({ id: 'sess_stored' });
    const draft = makeDraftSession('sess_draft_pending');
    persistLastActiveSessionId('sess_stored');
    mockSessionListIpc([stored]);
    createSessionWithDefaultsMock.mockResolvedValue(draft);

    // 1. Pending new-session handshake
    requestChatNewSession();
    const api1 = renderLifecycle();
    await act(async () => {
      await api1.lifecycle.loadSessions();
    });
    expect(api1.currentSessionIdRef.current).toBe('sess_draft_pending');
    expect(readLastActiveSessionId()).toBeNull();

    // 2. Pending target session navigation handshake (e.g., workshop / note origin)
    __resetSessionListStoreForTests();
    resetChatNavigationHandshakeForTest();
    persistLastActiveSessionId('sess_stored');
    requestChatSessionNavigation('sess_workshop_target');
    const api2 = renderLifecycle();
    await act(async () => {
      await api2.lifecycle.loadSessions();
    });
    // Does not auto-resume sess_stored while target navigation is pending
    expect(api2.currentSessionIdRef.current).not.toBe('sess_stored');

    // 3. Early CHAT_NEW_SESSION event during cold load (e.g., PREFILL_CHAT_INPUT newSession)
    __resetSessionListStoreForTests();
    resetChatNavigationHandshakeForTest();
    persistLastActiveSessionId('sess_stored');
    const api3 = renderLifecycle();
    api3.earlyNewSessionIntentRef.current = true;
    await act(async () => {
      await api3.lifecycle.loadSessions();
    });
    expect(api3.currentSessionIdRef.current).toBe('sess_draft_pending');
    expect(readLastActiveSessionId()).toBeNull();
  });

  it('preserves an external hidden draft that already has user-attached context/input', async () => {
    const stored = makeSession({ id: 'sess_stored' });
    const externalDraftId = 'sess_external_draft';
    const scope = getDraftSessionScope('chat', null);
    persistLastActiveSessionId('sess_stored');
    persistHiddenDraftSessionId(scope, externalDraftId);
    mockSessionListIpc([stored]);

    const draftStore = sessionManager.getOrCreate(externalDraftId);
    draftStore.setState({
      sessionMetadata: buildHiddenDraftSessionMetadata(null, scope),
      inputValue: 'Summarize this PDF excerpt',
    });
    sessionManager.setCurrentSessionId(externalDraftId);

    const api = renderLifecycle();
    await act(async () => {
      await api.lifecycle.loadSessions();
    });

    expect(api.currentSessionIdRef.current).toBe(externalDraftId);
  });

  it.each([
    ['math', 'physics', 'text', 'physics'],
    ['math', null, 'attachment', null],
    [null, 'physics', 'attachment', 'physics'],
    ['math', 'math', 'attachment', 'math'],
    ['math', null, 'attachment', 'math'],
    ['math', 'physics', 'attachment', 'math'],
    ['math', null, 'manual', 'math'],
  ] as const)('matches a pending draft on %s → %s (%s, last space %s)', async (source, target, kind, last) => {
    useStudySpaceStore.getState().setActiveSpace(source);
    const scope = getDraftSessionScope('chat', source);
    const draft = makeDraftSession('sess_external', source);
    const history = makeSession({ id: 'sess_history', groupId: target ?? undefined });
    const previous = makeSession({ id: 'sess_previous', groupId: last ?? undefined });
    const rows = last === target ? [history] : [previous, history];
    persistLastActiveSessionId(rows[0].id);
    persistHiddenDraftSessionId(scope, draft.id);
    mockSessionListIpc(rows.filter(row => !row.groupId), rows.filter(row => row.groupId));
    const store = sessionManager.getOrCreate(draft.id);
    store.setState({
      groupId: source,
      sessionMetadata: draft.metadata,
      inputValue: kind === 'text' ? 'Review this proof' : '',
      attachments: kind === 'text' ? [] : [{
        id: 'notes', name: 'notes.pdf', type: 'document', mimeType: 'application/pdf', size: 100, status: 'ready',
      }],
    });
    sessionManager.setCurrentSessionId(draft.id);
    const { inputValue, attachments } = store.getState();

    const api = renderLifecycle();
    await act(async () => {
      const loading = api.lifecycle.loadSessions();
      useStudySpaceStore.getState().setActiveSpace(target);
      if (kind === 'manual') api.setCurrentSessionId('sess_manual');
      await loading;
    });

    const selected = kind === 'manual' ? 'sess_manual' : source === target ? draft.id : history.id;
    expect(api.setCurrentSessionId.mock.calls).toEqual([[selected]]);
    expect(sessionManager.getCurrentSessionId()).toBe(selected);
    expect(sessionManager.peek(draft.id)?.getState()).toMatchObject({ inputValue, attachments, groupId: source });
    expect(getStoredDraftSessionId(scope)).toBe(draft.id);
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
  });

  it.each([
    ['list', 'math', null, 'sess_inbox'],
    ['lookup', 'math', null, 'sess_inbox'],
    ['lookup', 'math', 'physics', 'sess_physics'],
    ['manual', 'math', null, 'sess_manual'],
    ['list', null, null, 'sess_math'],
    ['lookup', null, null, 'sess_math'],
  ] as const)('resumes history after %s (%s → %s) as %s', async (phase, initial, target, expected) => {
    useStudySpaceStore.getState().setActiveSpace(initial);
    const saved = makeSession({ id: 'sess_math', groupId: 'math' });
    const inbox = makeSession({ id: 'sess_inbox' });
    const physics = makeSession({ id: 'sess_physics', groupId: 'physics' });
    persistLastActiveSessionId(saved.id);
    let finish!: (session: ChatSession) => void;
    const lookup = new Promise<ChatSession>(resolve => { finish = resolve; });
    mockSessionListIpc([inbox], phase === 'list' ? [saved, physics] : [physics], lookup);

    const api = renderLifecycle();
    await act(async () => {
      const loading = api.lifecycle.loadSessions();
      if (phase !== 'list') {
        await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('chat_v2_get_session', { sessionId: saved.id }));
      }
      if (initial !== target) useStudySpaceStore.getState().setActiveSpace(target);
      if (phase === 'manual') api.setCurrentSessionId('sess_manual');
      finish(saved);
      await loading;
    });

    expect(api.setCurrentSessionId.mock.calls).toEqual([[expected]]);
    expect(sessionManager.getCurrentSessionId()).toBe(expected);
    expect(readLastActiveSessionId()).toBe(expected);
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
  });

  it('opens an Inbox draft if the user switches there without any matching history', async () => {
    useStudySpaceStore.getState().setActiveSpace('math');
    const saved = makeSession({ id: 'sess_math', groupId: 'math' });
    persistLastActiveSessionId(saved.id);
    mockSessionListIpc([], [saved]);
    createSessionWithDefaultsMock.mockResolvedValueOnce(makeDraftSession('sess_inbox_draft'));
    const api = renderLifecycle();
    await act(async () => {
      const loading = api.lifecycle.loadSessions();
      useStudySpaceStore.getState().setActiveSpace(null);
      await loading;
    });
    expect(api.setCurrentSessionId.mock.calls).toEqual([['sess_inbox_draft']]);
    expect(createSessionWithDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({ groupId: null }));
  });

  it('clears lastActiveSessionId and falls back cleanly when deleting the only active session', async () => {
    const onlySession = makeSession({ id: 'sess_only' });
    const replacementDraft = makeDraftSession('sess_draft_after_delete');
    persistLastActiveSessionId('sess_only');
    mockSessionListIpc([onlySession]);
    createSessionWithDefaultsMock.mockResolvedValue(replacementDraft);

    const api = renderLifecycle({ initialSessions: [onlySession] });
    api.currentSessionIdRef.current = 'sess_only';

    await act(async () => {
      await api.lifecycle.deleteSession('sess_only');
    });

    await waitFor(() => {
      expect(api.currentSessionIdRef.current).toBe('sess_draft_after_delete');
    });
    expect(readLastActiveSessionId()).toBeNull();
  });

  it('releases the deleted conversation before its replacement loads and cancels hover prefetch', async () => {
    const only = makeSession({ id: 'sess_removed_before_load' });
    mockSessionListIpc([only]);
    let finish!: () => void;
    const replacement = new Promise<ChatSession>(resolve => {
      finish = () => resolve(makeDraftSession('sess_replacement'));
    });
    createSessionWithDefaultsMock.mockReturnValueOnce(replacement);
    const api = renderLifecycle({ initialSessions: [only] });
    api.setCurrentSessionId(only.id);
    const store = sessionManager.getOrCreate(only.id);
    store.setState({ isDataLoaded: true, inputValue: 'private draft' });
    writeComposerDraft(only.id, 'private draft');
    globalSessionDraftLru.saveDraft(only.id, { text: 'private draft', attachments: [], pastedPills: [] });
    vi.useFakeTimers();
    try {
      beginSessionHoverPrefetch(only.id);
      const pending = api.lifecycle.deleteSession(only.id);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(sessionManager.getCurrentSessionId()).toBeNull();
      expect(api.currentSessionIdRef.current).toBeNull();
      expect(store.getState().isDataLoaded).toBe(false);
      expect(readComposerDraft(only.id)).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(sessionManager.has(only.id)).toBe(false);
      expect(globalSessionDraftLru.getDraft(only.id)).toBeNull();
      await act(async () => { finish(); await pending; });
      expect(sessionManager.getCurrentSessionId()).toBe('sess_replacement');
    } finally {
      finish();
      vi.useRealTimers();
    }
  });

  it('preserves the active store and its draft when the host refuses deletion', async () => {
    const only = makeSession({ id: 'sess_refused' });
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'chat_v2_delete_session') throw new Error('read-only');
      return [];
    });
    const api = renderLifecycle({ initialSessions: [only] });
    api.setCurrentSessionId(only.id);
    const store = sessionManager.getOrCreate(only.id);
    store.setState({ isDataLoaded: true, inputValue: 'keep me' });
    store.getState().setSaveCallback(async () => {});
    writeComposerDraft(only.id, 'keep me');
    try {
      await act(async () => { await api.lifecycle.deleteSession(only.id); });
      expect(notifyMock).toHaveBeenCalledWith('error', 'page.deleteSessionFailed');
      expect(sessionManager.getCurrentSessionId()).toBe(only.id);
      expect(sessionManager.peek(only.id)).toBe(store);
      expect(store.getState().isDataLoaded).toBe(true);
      expect(readComposerDraft(only.id)).toBe('keep me');
      expect(api.sessionsRef.current).toEqual([only]);
      expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
    } finally {
      writeComposerDraft(only.id, '');
    }
  });

  it.each(['success', 'failure'])('ignores a late replacement draft %s after a manual switch', async outcome => {
    const only = makeSession({ id: 'sess_only' });
    const picked = makeSession({ id: 'sess_picked' });
    mockSessionListIpc([only]);
    let finish!: () => void;
    createSessionWithDefaultsMock.mockImplementationOnce(() => new Promise<ChatSession>((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve(makeDraftSession('sess_fallback')) : reject(new Error('offline'));
    }));
    const api = renderLifecycle({ initialSessions: [only] });
    api.currentSessionIdRef.current = only.id;
    const pending = api.lifecycle.deleteSession(only.id);
    await waitFor(() => expect(createSessionWithDefaultsMock).toHaveBeenCalledOnce());
    api.sessionsRef.current = [picked];
    api.setCurrentSessionId(picked.id);
    await act(async () => { finish(); await pending; });
    expect(api.currentSessionIdRef.current).toBe(picked.id);
    expect(api.sessionsRef.current).toEqual([picked]);
    expect(readLastActiveSessionId()).toBe(picked.id);
  });

  it('uses the active space when removing its last chat while other spaces have history', async () => {
    const current = makeSession({ id: 'sess_current', groupId: 'space_physics' });
    const other = makeSession({ id: 'sess_other', groupId: 'space_arts' });
    useStudySpaceStore.getState().setActiveSpace('space_physics');
    mockSessionListIpc([], [current, other]);
    createSessionWithDefaultsMock.mockResolvedValueOnce(makeDraftSession('sess_new_physics', 'space_physics'));
    const api = renderLifecycle({ initialSessions: [current, other] });
    api.currentSessionIdRef.current = current.id;
    await act(async () => { await api.lifecycle.deleteSession(current.id); });
    expect(api.currentSessionIdRef.current).toBe('sess_new_physics');
    expect(createSessionWithDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'space_physics' }));
    expect(api.sessionsRef.current).toEqual([other]);
  });

  it('keeps the inbox separate from grouped history after deleting its last chat', async () => {
    const inbox = makeSession({ id: 'sess_removed_inbox' });
    const other = makeSession({ id: 'sess_private', groupId: 'physics' });
    useStudySpaceStore.getState().setActiveSpace(null);
    mockSessionListIpc([inbox], [other]);
    createSessionWithDefaultsMock.mockResolvedValueOnce(makeDraftSession('sess_new_inbox'));
    const api = renderLifecycle({ initialSessions: [other, inbox] });
    api.setCurrentSessionId(inbox.id);
    await act(async () => { await api.lifecycle.deleteSession(inbox.id); });
    expect(api.currentSessionIdRef.current).toBe('sess_new_inbox');
    expect(createSessionWithDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({ groupId: null }));
    expect(api.sessionsRef.current).toEqual([other]);
  });

  it.each([true, false])('rechecks the selected space if a replacement from a deleted chat settles late (success %s)', async ok => {
    const current = makeSession({ id: 'sess_physics', groupId: 'physics' });
    const next = makeSession({ id: 'sess_arts', groupId: 'arts' });
    useStudySpaceStore.getState().setActiveSpace('physics');
    mockSessionListIpc([], [current, next]);
    let finish!: () => void;
    createSessionWithDefaultsMock.mockImplementationOnce(() => new Promise<ChatSession>((resolve, reject) => {
      finish = () => ok ? resolve(makeDraftSession('sess_old_draft', 'physics')) : reject(new Error('busy'));
    }));
    const api = renderLifecycle({ initialSessions: [current, next] });
    api.currentSessionIdRef.current = current.id;
    const pending = api.lifecycle.deleteSession(current.id);
    await waitFor(() => expect(createSessionWithDefaultsMock).toHaveBeenCalledOnce());
    useStudySpaceStore.getState().setActiveSpace('arts');
    await act(async () => { finish(); await pending; });
    expect(api.currentSessionIdRef.current).toBe(next.id);
    expect(readLastActiveSessionId()).toBe(next.id);
  });

  it('leaves an open draft alone when deleting the last visible history row', async () => {
    const only = makeSession({ id: 'sess_delete_background' });
    mockSessionListIpc([only]);
    createSessionWithDefaultsMock.mockResolvedValueOnce(makeDraftSession('sess_fallback'));
    const api = renderLifecycle({ initialSessions: [only] });
    api.currentSessionIdRef.current = 'sess_active_draft';
    await act(async () => { await api.lifecycle.deleteSession(only.id); });
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
    expect(api.setCurrentSessionId).not.toHaveBeenCalled();
    expect(api.sessionsRef.current).toEqual([]);
  });

  it('submits one deletion and selects only an active conversation', async () => {
    const current = makeSession({ id: 'sess_current' });
    const next = makeSession({ id: 'sess_next' });
    const legacy = makeSession({ id: 'sess_old_hidden', metadata: { chatV2Draft: { hidden: true, version: 1 } } });
    const sessions = [current, makeDraftSession('sess_hidden'), legacy, makeSession({ id: 'sess_old', persistStatus: 'archived' }), next];
    mockSessionListIpc(sessions);
    const api = renderLifecycle({ initialSessions: sessions });
    api.currentSessionIdRef.current = current.id;
    await act(async () => {
      await Promise.all([api.lifecycle.deleteSession(current.id), api.lifecycle.deleteSession(current.id)]);
    });
    expect(invokeMock.mock.calls.filter(([name]) => name === 'chat_v2_delete_session')).toHaveLength(1);
    expect(api.currentSessionIdRef.current).toBe(next.id);
  });

  it('does not erase a newly loaded history page while waiting for a replacement', async () => {
    const only = makeSession({ id: 'sess_only' });
    const later = makeSession({ id: 'sess_later' });
    mockSessionListIpc([only]);
    let finish!: () => void;
    createSessionWithDefaultsMock.mockImplementationOnce(() => new Promise<ChatSession>(resolve => {
      finish = () => resolve(makeDraftSession('sess_fallback'));
    }));
    const api = renderLifecycle({ initialSessions: [only] });
    api.currentSessionIdRef.current = only.id;
    const pending = api.lifecycle.deleteSession(only.id);
    await waitFor(() => expect(createSessionWithDefaultsMock).toHaveBeenCalledOnce());
    api.sessionsRef.current = [later];
    await act(async () => { finish(); await pending; });
    expect(api.sessionsRef.current).toEqual([later]);
  });

  it('recovers stored lastActiveSessionId via chat_v2_get_session when it is not in the first page list', async () => {
    const page1Session = makeSession({ id: 'sess_page_1', title: 'Page 1' });
    const olderStored = makeSession({ id: 'sess_older_active', title: 'Older Commute Session' });
    persistLastActiveSessionId('sess_older_active');

    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'chat_v2_list_sessions') {
        if (args?.groupId === '*') return [];
        return [page1Session];
      }
      if (command === 'chat_v2_list_groups') return [];
      if (command === 'chat_v2_count_sessions') return 1;
      if (command === 'chat_v2_get_session' && args?.sessionId === 'sess_older_active') {
        return olderStored;
      }
      return null;
    });

    const api = renderLifecycle();
    await act(async () => {
      await api.lifecycle.loadSessions();
    });

    expect(api.currentSessionIdRef.current).toBe('sess_older_active');
    expect(readLastActiveSessionId()).toBe('sess_older_active');
    expect(api.sessionsRef.current.some((s) => s.id === 'sess_older_active')).toBe(true);
  });

  it('G30: recovers to an active resumable session when draft creation fails instead of stalling on a blank canvas', async () => {
    const subagent = makeSession({ id: 'sess_sub', metadata: { is_subagent: true } });
    const resumable = makeSession({ id: 'sess_seed_001', title: 'Seeded 1' });
    mockSessionListIpc([subagent, resumable]);
    createSessionWithDefaultsMock.mockRejectedValue(new Error('draft create failed'));

    const api = renderLifecycle();
    await act(async () => {
      await api.lifecycle.loadSessions();
    });

    expect(api.currentSessionIdRef.current).toBe('sess_seed_001');
    expect(api.setIsInitialLoading).toHaveBeenCalledWith(false);
  });

  it('G30: recovers to a draft session when initial session list loading fails', async () => {
    const fallbackDraft = makeDraftSession('sess_recovered_draft');
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'chat_v2_list_sessions') throw new Error('sqlite busy');
      if (command === 'chat_v2_list_groups') return [];
      return 0;
    });
    createSessionWithDefaultsMock.mockResolvedValue(fallbackDraft);

    const api = renderLifecycle();
    await act(async () => {
      await api.lifecycle.loadSessions();
    });

    expect(notifyMock).toHaveBeenCalledWith('error', 'page.loadSessionsFailed');
    expect(api.currentSessionIdRef.current).toBe('sess_recovered_draft');
    expect(api.setIsInitialLoading).toHaveBeenCalledWith(false);
  });

  it('keeps the active space on local fallback instead of opening a different subject', async () => {
    const other = makeSession({ id: 'sess_other', groupId: 'space_arts' });
    useStudySpaceStore.getState().setActiveSpace('space_physics');
    mockSessionListIpc([], [other]);
    createSessionWithDefaultsMock.mockRejectedValueOnce(new Error('database unavailable'));
    const api = renderLifecycle();
    await act(async () => { await api.lifecycle.loadSessions(); });
    const id = api.currentSessionIdRef.current!;
    expect(id).toMatch(/^draft_local_/);
    expect(sessionManager.peek(id)?.getState().groupId).toBe('space_physics');
    expect(readLastActiveSessionId()).toBeNull();
  });

  it('retries a failed startup with a real session and never loads the local placeholder', async () => {
    mockSessionListIpc([]);
    const ready = makeDraftSession('sess_ready');
    createSessionWithDefaultsMock
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce(ready);
    const api = renderLifecycle();
    await act(async () => { await api.lifecycle.loadSessions(); });
    const placeholder = api.currentSessionIdRef.current;
    expect(placeholder).toMatch(/^draft_local_/);
    await act(async () => { await api.lifecycle.createSession(); });
    expect(api.currentSessionIdRef.current).toBe(ready.id);
    expect(getStoredDraftSessionId(getDraftSessionScope('chat'))).toBe(ready.id);
    expect(invokeMock).not.toHaveBeenCalledWith('chat_v2_load_session',
      expect.objectContaining({ sessionId: placeholder }));
  });

  it('SOTA01 Bug 3: times out stalled startup draft even when allSessions is empty and selects a local placeholder instead of null', async () => {
    vi.useFakeTimers();
    try {
      mockSessionListIpc([]);
      let resolveStalledDraft!: (session: ChatSession) => void;
      createSessionWithDefaultsMock.mockReturnValue(
        new Promise<ChatSession>((resolve) => {
          resolveStalledDraft = resolve;
        }),
      );

      const api = renderLifecycle();
      const loadPromise = api.lifecycle.loadSessions();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_500);
        await loadPromise;
      });

      const placeholderId = api.currentSessionIdRef.current;
      expect(placeholderId).toBeTruthy();
      expect(placeholderId).toMatch(/^draft_local_/);
      expect(sessionManager.has(placeholderId!)).toBe(true);
      expect(api.setIsInitialLoading).toHaveBeenCalledWith(false);
      // Local placeholder is hidden draft, so it must NOT clobber lastActiveSessionId
      expect(readLastActiveSessionId()).toBeNull();

      // When the stalled backend draft eventually resolves while untouched, upgrade seamlessly
      const lateDraft = makeDraftSession('sess_late_draft');
      await act(async () => {
        resolveStalledDraft(lateDraft);
        await Promise.resolve();
      });
      expect(api.currentSessionIdRef.current).toBe('sess_late_draft');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['draft', 'lookup', 'offline'])('follows the newly selected space during a pending startup %s', async (phase) => {
    useStudySpaceStore.getState().setActiveSpace('history');
    const earlier = makeSession({ id: 'sess_history', groupId: 'history' });
    const later = makeSession({ id: 'sess_language', groupId: 'language' });
    if (phase === 'lookup') persistLastActiveSessionId(earlier.id);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    invokeMock.mockImplementation(async (command: string, args: { groupId?: string }) => {
      if (command === 'chat_v2_list_sessions') {
        if (phase === 'offline') throw new Error('list offline');
        return args.groupId === '*' ? [later] : [];
      }
      if (command === 'chat_v2_list_groups') return [];
      if (command === 'chat_v2_get_session') {
        await gate;
        return earlier;
      }
      return 0;
    });
    createSessionWithDefaultsMock.mockImplementation(async ({ groupId }: { groupId: string }) => {
      await gate;
      return makeDraftSession('sess_new_' + groupId, groupId);
    });
    const api = renderLifecycle();
    await act(async () => {
      const loading = api.lifecycle.loadSessions();
      await waitFor(() => {
        if (phase === 'lookup') {
          expect(invokeMock).toHaveBeenCalledWith('chat_v2_get_session', { sessionId: earlier.id });
        } else if (phase === 'offline') {
          expect(notifyMock).toHaveBeenCalledWith('error', 'page.loadSessionsFailed');
        } else {
          expect(useSessionListStore.getState().sessions.some((item) => item.id === later.id)).toBe(true);
        }
      });
      useStudySpaceStore.getState().setActiveSpace('language');
      finish();
      await loading;
    });
    const expected = phase === 'offline' ? 'sess_new_language' : later.id;
    expect(api.setCurrentSessionId.mock.calls).toEqual([[expected]]);
    expect(api.currentSessionIdRef.current).toBe(expected);
  });

  it('provides a scoped local draft when both list and draft creation are unavailable', async () => {
    useStudySpaceStore.getState().setActiveSpace('math');
    invokeMock.mockRejectedValue(new Error('storage unavailable'));
    createSessionWithDefaultsMock.mockRejectedValue(new Error('storage unavailable'));
    const api = renderLifecycle();
    await act(async () => { await api.lifecycle.loadSessions(); });
    const id = api.currentSessionIdRef.current!;
    expect(id).toMatch(/^draft_local_/);
    expect(sessionManager.peek(id)?.getState().groupId).toBe('math');
    expect(api.setIsInitialLoading).toHaveBeenCalledWith(false);
    expect(createSessionWithDefaultsMock).toHaveBeenCalledTimes(1);
  });

  it('prefers a resumable session in activeSpaceId on startup when stored lastActiveSessionId belongs to a different space', async () => {
    const inboxSession = makeSession({ id: 'sess_inbox_old', title: 'Inbox Thread', groupId: undefined });
    const spaceSession = makeSession({ id: 'sess_space_physics', title: 'Physics Thread', groupId: 'grp_physics' });
    persistLastActiveSessionId('sess_inbox_old');
    useStudySpaceStore.getState().setActiveSpace('grp_physics');
    mockSessionListIpc([inboxSession], [spaceSession]);

    const api = renderLifecycle();
    await act(async () => {
      await api.lifecycle.loadSessions();
    });

    expect(api.currentSessionIdRef.current).toBe('sess_space_physics');
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
  });
});
