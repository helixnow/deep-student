import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatSession } from '../../types/session';
import {
  __resetHiddenDraftSessionTrackingForTests,
  buildHiddenDraftSessionMetadata,
  getDraftSessionScope,
  persistHiddenDraftSessionId,
} from '../draftSession';
import { ensureActiveChatSession } from '../ensureActiveChatSession';
import { sessionManager } from '../../core/session/sessionManager';
import { useStudySpaceStore } from '@/stores/studySpaceStore';

const { invokeMock, createSessionWithDefaultsMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  createSessionWithDefaultsMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('../../core/session/createSessionWithDefaults', () => ({
  createSessionWithDefaults: createSessionWithDefaultsMock,
}));

function makeSession(overrides: Partial<ChatSession> = {}): ChatSession {
  const id = overrides.id ?? 'sess_1';
  return {
    id,
    mode: 'chat',
    title: `Session ${id}`,
    persistStatus: 'active',
    createdAt: '2026-11-24T08:00:00.000Z',
    updatedAt: '2026-11-24T08:10:00.000Z',
    ...overrides,
  };
}

describe('ensureActiveChatSession anti-hijack', () => {
  beforeEach(async () => {
    localStorage.clear();
    __resetHiddenDraftSessionTrackingForTests();
    sessionManager.setCurrentSessionId(null);
    await sessionManager.destroyAll();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
    createSessionWithDefaultsMock.mockReset();
  });

  afterEach(async () => {
    useStudySpaceStore.getState().resetForTests();
    sessionManager.setCurrentSessionId(null);
    await sessionManager.destroyAll();
    localStorage.clear();
    __resetHiddenDraftSessionTrackingForTests();
    vi.unstubAllGlobals();
  });

  it.each([true, false])('restores a space draft before attaching material (active=%s)', async (active) => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const groupId = 'physics';
    const scope = getDraftSessionScope('chat', groupId);
    const metadata = buildHiddenDraftSessionMetadata(null, scope);
    const session = makeSession({ id: 'sess_physics', groupId, metadata });
    persistHiddenDraftSessionId(scope, session.id);
    if (active) {
      sessionManager.getOrCreate(session.id).setState({ groupId, sessionMetadata: metadata, isDataLoaded: false });
      sessionManager.setCurrentSessionId(session.id);
    }
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_get_session') return session;
      if (cmd === 'chat_v2_load_session') {
        return { session, messages: [], blocks: [], state: { inputValue: '手写推导' } };
      }
      return null;
    });
    expect(await ensureActiveChatSession({ groupId, deferActivation: true })).toBe(session.id);
    expect(sessionManager.peek(session.id)?.getState()).toMatchObject({
      isDataLoaded: true, groupId, inputValue: '手写推导',
    });
    expect(invokeMock.mock.calls.filter(([name]) => name === 'chat_v2_load_session')).toHaveLength(1);
    expect(sessionManager.getCurrentSessionId()).toBe(active ? session.id : null);
  });

  it('creates and activates a fresh hidden draft instead of hijacking an active session with messages', async () => {
    const existingStore = sessionManager.getOrCreate('sess_dijkstra', { mode: 'chat' });
    existingStore.setState({ messageOrder: ['msg_1', 'msg_2'] });
    sessionManager.setCurrentSessionId('sess_dijkstra');

    const scope = getDraftSessionScope('chat', null);
    const freshDraft = makeSession({
      id: 'sess_draft_new',
      title: null,
      metadata: buildHiddenDraftSessionMetadata(null, scope),
    });
    createSessionWithDefaultsMock.mockResolvedValueOnce(freshDraft);

    const resolvedId = await ensureActiveChatSession();

    expect(resolvedId).toBe('sess_draft_new');
    expect(sessionManager.getCurrentSessionId()).toBe('sess_draft_new');
    expect(createSessionWithDefaultsMock).toHaveBeenCalledTimes(1);
    expect(sessionManager.peek('sess_draft_new')?.getState().sessionMetadata).toEqual(freshDraft.metadata);
  });

  it('does not bring an older reference back to the foreground after the user switches sessions', async () => {
    sessionManager.getOrCreate('prior').setState({ messageOrder: ['earlier'] });
    sessionManager.setCurrentSessionId('prior');
    let finish!: (draft: ChatSession) => void;
    createSessionWithDefaultsMock.mockReturnValueOnce(new Promise<ChatSession>(resolve => { finish = resolve; }));
    const pending = ensureActiveChatSession();
    sessionManager.getOrCreate('handpicked').setState({ inputValue: '新的问题' });
    sessionManager.setCurrentSessionId('handpicked');
    finish(makeSession({ id: 'slow_draft', metadata: buildHiddenDraftSessionMetadata(null, getDraftSessionScope('chat')) }));
    expect(await pending).toBeNull();
    expect(sessionManager.getCurrentSessionId()).toBe('handpicked');
  });

  it('reuses an active empty draft so multi-quote flows accumulate refs in the same draft', async () => {
    const scope = getDraftSessionScope('chat', null);
    const draftStore = sessionManager.getOrCreate('sess_draft_empty', { mode: 'chat' });
    draftStore.setState({
      messageOrder: [],
      sessionMetadata: buildHiddenDraftSessionMetadata(null, scope),
    });
    sessionManager.setCurrentSessionId('sess_draft_empty');

    const resolvedId = await ensureActiveChatSession();

    expect(resolvedId).toBe('sess_draft_empty');
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
  });

  it('creates a draft in the requested Study Space even when another space has an empty session', async () => {
    const existing = sessionManager.getOrCreate('sess_space_a', { mode: 'chat' });
    existing.setState({ groupId: 'space-a' });
    sessionManager.setCurrentSessionId('sess_space_a');
    createSessionWithDefaultsMock.mockResolvedValueOnce(makeSession({
      id: 'sess_space_b', groupId: 'space-b',
      metadata: buildHiddenDraftSessionMetadata(null, getDraftSessionScope('chat', 'space-b')),
    }));

    expect(await ensureActiveChatSession({ groupId: 'space-b' })).toBe('sess_space_b');
    expect(createSessionWithDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'space-b' }));
    expect(sessionManager.peek('sess_space_b')?.getState().groupId).toBe('space-b');
  });

  it.each([false, true])('uses the selected space while no editor is open and respects a later switch (%s)', async switched => {
    useStudySpaceStore.getState().setActiveSpace('physics');
    let finish!: (draft: ChatSession) => void;
    createSessionWithDefaultsMock.mockReturnValueOnce(new Promise<ChatSession>(resolve => { finish = resolve; }));
    const pending = ensureActiveChatSession();
    if (switched) useStudySpaceStore.getState().setActiveSpace('music');
    finish(makeSession({
      id: 'sess_reader', groupId: 'physics',
      metadata: buildHiddenDraftSessionMetadata(null, getDraftSessionScope('chat', 'physics')),
    }));
    expect(createSessionWithDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'physics' }));
    expect(await pending).toBe(switched ? null : 'sess_reader');
    expect(sessionManager.getCurrentSessionId()).toBe(switched ? null : 'sess_reader');
  });

  it('honors an explicit Inbox destination even with a selected space', async () => {
    useStudySpaceStore.getState().setActiveSpace('physics');
    createSessionWithDefaultsMock.mockResolvedValueOnce(makeSession({
      id: 'sess_inbox', metadata: buildHiddenDraftSessionMetadata(null, getDraftSessionScope('chat')),
    }));
    expect(await ensureActiveChatSession({ groupId: null })).toBe('sess_inbox');
    expect(createSessionWithDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({ groupId: null }));
  });

  it('keeps the active non-empty session when preferFreshDraft is false', async () => {
    const existingStore = sessionManager.getOrCreate('sess_existing', { mode: 'chat' });
    existingStore.setState({ messageOrder: ['msg_1'] });
    sessionManager.setCurrentSessionId('sess_existing');

    const resolvedId = await ensureActiveChatSession({ preferFreshDraft: false });

    expect(resolvedId).toBe('sess_existing');
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
  });
});
