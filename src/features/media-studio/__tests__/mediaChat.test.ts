import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addAppEventListener, APP_EVENTS } from '@/events';
import { adapterManager, type AdapterAcquisition } from '@/features/chat/adapters/AdapterManager';
import { buildHiddenDraftSessionMetadata, getDraftSessionScope } from '@/features/chat/pages/draftSession';
import { resourceStoreApi } from '@/features/chat/resources';
import { useReferenceToChat } from '@/features/learning-hub/useReferenceToChat';
import { useViewStore } from '@/stores/viewStore';
import * as workbench from '@/shared/workbenchHost';
import {
  awaitChatPrefillRender,
  confirmChatPrefillRender,
  markChatPageReady,
  peekPendingChatNavigation,
  requestChatSessionNavigation,
  resetChatNavigationHandshakeForTest,
  takeNewSessionPrefill,
} from '@/shared/pendingChatNavigation';
import { getCtInvokeCalls, resetCtInvokeHandlers, setCtInvokeHandlers } from '../../../../tests/ct/mocks/tauri-core-mock';
import { startMediaChat } from '../mediaChat';

const notify = vi.hoisted(() => vi.fn());
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));

const { sessionManager, skillRegistry } = await import('@/features/chat');

const course = { resourceId: 'file_course', name: '代数.mp4', mimeType: 'video/mp4', size: 1234 };
const question = '请根据字幕出题。\n\n';
const refData = {
  refs: [{ sourceId: course.resourceId, resourceHash: 'v1', type: 'file' }],
  totalCount: 1,
  truncated: false,
};
const resource = { resourceId: 'res_course', hash: 'v1', isNew: true };
let releasePage: (() => void) | undefined;
const resolveRefs = vi.fn(async () => refData);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function draft(id: string, groupId?: string) {
  const store = sessionManager.getOrCreate(id);
  store.setState({
    isDataLoaded: true, groupId,
    sessionMetadata: buildHiddenDraftSessionMetadata(null, getDraftSessionScope('chat', groupId)),
    activateSkill: vi.fn(async () => true),
  });
  sessionManager.setCurrentSessionId(id);
  return store;
}

function sender() {
  const { result } = renderHook(useReferenceToChat);
  return (prompt = question) => startMediaChat({ ...course, prompt, referenceToChat: result.current.referenceToChat });
}

function receive(id: string) {
  const request = takeNewSessionPrefill()!;
  expect(request).toBeTruthy();
  awaitChatPrefillRender(id, request);
  if (request.content) {
    sessionManager.peek(id)!.getState().setInputValue(request.content);
    confirmChatPrefillRender(id, request.content);
  }
  return request;
}

beforeEach(() => {
  notify.mockClear();
  resolveRefs.mockReset();
  setCtInvokeHandlers({ vfs_get_resource_refs: () => resolveRefs() });
  vi.spyOn(resourceStoreApi, 'createOrReuse').mockResolvedValue(resource);
  vi.spyOn(skillRegistry, 'isSkillsLoaded').mockReturnValue(true);
  releasePage = markChatPageReady();
});

afterEach(async () => {
  releasePage?.();
  resetChatNavigationHandshakeForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await sessionManager.destroyAll();
  resetCtInvokeHandlers();
});

describe('course handoff to the main chat', () => {
  it('matches textarea line endings for multiline subtitle quotes while preserving the final blank line', async () => {
    const store = draft('sess_quote');
    const pending = sender()('> 第一行\r\n> 第二行\r> 第三行\n\n');
    const request = takeNewSessionPrefill()!;
    awaitChatPrefillRender('sess_quote', request);
    store.getState().setInputValue(request.content);
    const textarea = document.createElement('textarea');
    textarea.value = request.content;
    expect(request.content).toBe(textarea.value);
    confirmChatPrefillRender('sess_quote', textarea.value);
    await expect(pending).resolves.toBe(true);
    expect(store.getState().inputValue).toBe('> 第一行\n> 第二行\n> 第三行\n\n');
  });

  it('opens the workbench shell before its new-session listener can launch a competing session', async () => {
    vi.spyOn(workbench, 'isWorkbenchHostEnabled').mockReturnValue(true);
    const launch = vi.spyOn(workbench, 'launchWorkbenchApp').mockImplementation(() => {});
    const opened = vi.fn();
    const dispose = addAppEventListener(APP_EVENTS.CHAT_NEW_SESSION, opened);
    try {
      draft('sess_desktop');
      const pending = sender()();
      receive('sess_desktop');
      await expect(pending).resolves.toBe(true);
      expect(launch).toHaveBeenCalledExactlyOnceWith({ typeId: 'chat', reason: 'api' });
      expect(launch).toHaveBeenCalledBefore(opened);
    } finally {
      dispose();
    }
  });

  it('does not use the previous draft after 400 ms or another selection after 6 s during cold start', async () => {
    releasePage?.();
    vi.useFakeTimers();
    const old = draft('sess_old');
    old.getState().setInputValue('待续的推导');
    const pending = sender()();
    await vi.advanceTimersByTimeAsync(400);
    const unrelated = draft('sess_unrelated');
    await vi.advanceTimersByTimeAsync(6000);
    expect(peekPendingChatNavigation()).toEqual({ kind: 'new-session' });
    expect(resolveRefs).not.toHaveBeenCalled();
    expect(old.getState().activateSkill).not.toHaveBeenCalled();
    expect(unrelated.getState().activateSkill).not.toHaveBeenCalled();

    releasePage = markChatPageReady();
    const target = draft('sess_received', 'group_math');
    const request = takeNewSessionPrefill()!;
    expect(request.content).toBe(question);
    awaitChatPrefillRender('sess_received', request);
    target.getState().setInputValue(question);
    confirmChatPrefillRender('sess_unrelated', question);
    await vi.advanceTimersByTimeAsync(0);
    expect(target.getState().activateSkill).not.toHaveBeenCalled();
    confirmChatPrefillRender('sess_received', question);
    await expect(pending).resolves.toBe(true);
    expect(target.getState().activateSkill).toHaveBeenCalledExactlyOnceWith('course-study');
    expect(target.getState().attachments).toMatchObject([{ ...course, resourceId: 'res_course', sourceId: course.resourceId }]);
    expect(target.getState().pendingContextRefs).toMatchObject([{ resourceId: 'res_course', typeId: 'file' }]);
    expect(old.getState().inputValue).toBe('待续的推导');
    expect(unrelated.getState().attachments).toEqual([]);
    expect(getCtInvokeCalls().map(call => call.command)).not.toContain('get_model_assignments');
  });

  it('times out without a consumer, clears the intent and allows retry on the same empty draft', async () => {
    vi.useFakeTimers();
    releasePage?.();
    const target = draft('sess_target');
    const start = sender();
    const pending = start();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(peekPendingChatNavigation()).toBeNull();
    expect(resolveRefs).not.toHaveBeenCalled();
    releasePage = markChatPageReady();
    const retry = start();
    receive('sess_target');
    await expect(retry).resolves.toBe(true);
    expect(target.getState().attachments).toHaveLength(1);
  });

  it('requires an explicit acknowledgement even if a different session contains identical text', async () => {
    const a = draft('sess_a');
    const pending = sender()();
    receive('sess_a');
    const b = draft('sess_b');
    b.getState().setInputValue(question);
    await expect(pending).resolves.toBe(false);
    for (const store of [a, b]) expect(store.getState().activateSkill).not.toHaveBeenCalled();
    expect(resolveRefs).not.toHaveBeenCalled();
  });

  it('binds the receiver at acknowledgement even when a switch and return happen in the same tick', async () => {
    const target = draft('sess_first');
    const pending = sender()();
    receive('sess_first');
    const second = draft('sess_other');
    sessionManager.setCurrentSessionId('sess_first');
    await expect(pending).resolves.toBe(false);
    expect(resolveRefs).not.toHaveBeenCalled();
    expect(target.getState().activateSkill).not.toHaveBeenCalled();
    expect(second.getState().attachments).toEqual([]);
  });

  it('cancels a claimed prefill on navigation, ignoring late confirmation', async () => {
    draft('sess_a');
    const pending = sender()();
    const request = takeNewSessionPrefill()!;
    awaitChatPrefillRender('sess_a', request);
    requestChatSessionNavigation('sess_b');
    confirmChatPrefillRender('sess_a', question);
    await expect(pending).resolves.toBe(false);
    expect(resolveRefs).not.toHaveBeenCalled();
  });

  it('waits for the exact store to restore for an attachment-only request and never replaces its draft', async () => {
    const target = draft('sess_a');
    target.setState({ isDataLoaded: false });
    const loading = deferred<AdapterAcquisition>();
    const get = vi.spyOn(adapterManager, 'getOrCreate').mockReturnValue(loading.promise);
    const release = vi.spyOn(adapterManager, 'release').mockReturnValue(true);
    const pending = sender()('   ');
    expect(receive('sess_a')).toMatchObject({ attachmentOnly: true, content: '' });
    await vi.waitFor(() => expect(get).toHaveBeenCalledExactlyOnceWith('sess_a', target));
    expect(resolveRefs).not.toHaveBeenCalled();
    target.setState({ isDataLoaded: true, inputValue: '从磁盘恢复的草稿' });
    const acquisition = { lease: { sessionId: 'sess_a' } } as AdapterAcquisition;
    loading.resolve(acquisition);
    await expect(pending).resolves.toBe(false);
    expect(release).toHaveBeenCalledExactlyOnceWith('sess_a', acquisition.lease);
    expect(target.getState().inputValue).toBe('从磁盘恢复的草稿');
    expect(target.getState().activateSkill).not.toHaveBeenCalled();
  });

  it('can attach once the draft is loaded even when model lookup is still pending', async () => {
    const target = draft('sess_loading');
    target.setState({ isDataLoaded: false });
    const loading = deferred<AdapterAcquisition>();
    const get = vi.spyOn(adapterManager, 'getOrCreate').mockReturnValue(loading.promise);
    const release = vi.spyOn(adapterManager, 'release').mockReturnValue(true);
    const pending = sender()('');
    receive('sess_loading');
    await vi.waitFor(() => expect(get).toHaveBeenCalledExactlyOnceWith('sess_loading', target));
    target.setState({ isDataLoaded: true });
    await expect(pending).resolves.toBe(true);
    expect(target.getState().attachments).toHaveLength(1);
    expect(release).not.toHaveBeenCalled();
    const acquisition = { lease: { sessionId: 'sess_loading' } } as AdapterAcquisition;
    loading.resolve(acquisition);
    await Promise.resolve();
    expect(release).toHaveBeenCalledExactlyOnceWith('sess_loading', acquisition.lease);
  });

  it('never attaches after switching away and back during skill activation', async () => {
    const first = draft('sess_first');
    const skill = deferred<boolean>();
    const activateSkill = vi.fn(() => skill.promise);
    first.setState({ activateSkill });
    const pending = sender()();
    receive('sess_first');
    await vi.waitFor(() => expect(activateSkill).toHaveBeenCalledOnce());
    const second = draft('sess_second');
    sessionManager.setCurrentSessionId('sess_first');
    skill.resolve(true);
    await expect(pending).resolves.toBe(false);
    expect(resolveRefs).not.toHaveBeenCalled();
    expect(first.getState().attachments).toEqual([]);
    expect(second.getState().attachments).toEqual([]);
  });

  it('allows the skills from a cold start to load before activating the course', async () => {
    const loading = deferred<boolean>();
    vi.mocked(skillRegistry.isSkillsLoaded).mockReturnValue(false);
    const wait = vi.spyOn(skillRegistry, 'waitForSkillsLoaded').mockReturnValue(loading.promise);
    const store = draft('sess_skills');
    const pending = sender()();
    receive('sess_skills');
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
    expect(store.getState().activateSkill).not.toHaveBeenCalled();
    loading.resolve(true);
    await expect(pending).resolves.toBe(true);
    expect(store.getState().activateSkill).toHaveBeenCalledOnce();
  });

  it.each(['switch', 'edit', 'send', 'unmount', 'remount', 'return', 'replace'])('invalidates a late VFS result after %s', async change => {
    const target = draft('sess_a');
    const lookup = deferred<typeof refData>();
    resolveRefs.mockReturnValueOnce(lookup.promise);
    const pending = sender()();
    receive('sess_a');
    await vi.waitFor(() => expect(resolveRefs).toHaveBeenCalledOnce());
    if (change === 'switch') draft('sess_other');
    if (change === 'edit') target.getState().setInputValue('新的问题');
    if (change === 'send') target.setState({ messageOrder: ['msg_new'] });
    if (change === 'unmount') releasePage?.();
    if (change === 'remount') {
      releasePage?.();
      // On startup the page restores its selected id before marking itself ready.
      sessionManager.setCurrentSessionId('sess_a');
      releasePage = markChatPageReady();
    }
    if (change === 'return') {
      useViewStore.getState().setCurrentView('media');
      useViewStore.getState().setCurrentView('chat-v2');
    }
    if (change === 'replace') {
      await sessionManager.destroy('sess_a');
      draft('sess_a').getState().setInputValue(question);
    }
    lookup.resolve(refData);
    await expect(pending).resolves.toBe(false);
    expect(target.getState().attachments).toEqual([]);
    expect(target.getState().pendingContextRefs).toEqual([]);
    expect(resourceStoreApi.createOrReuse).not.toHaveBeenCalled();
    expect(notify.mock.calls.map(([level]) => level)).toEqual(['warning']);
  });

  it('checks again after resource storage before adding the attachment or reporting success', async () => {
    const target = draft('sess_target');
    const writing = deferred<typeof resource>();
    vi.mocked(resourceStoreApi.createOrReuse).mockReturnValueOnce(writing.promise);
    const pending = sender()();
    receive('sess_target');
    await vi.waitFor(() => expect(resourceStoreApi.createOrReuse).toHaveBeenCalledOnce());
    const other = draft('sess_other');
    writing.resolve(resource);
    await expect(pending).resolves.toBe(false);
    expect(target.getState().attachments).toEqual([]);
    expect(other.getState().attachments).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('reports a failed reference once, keeps the editable prompt and permits a retry', async () => {
    const target = draft('sess_a');
    const start = sender();
    resolveRefs.mockRejectedValueOnce(new Error('offline'));
    const failed = start();
    receive('sess_a');
    await expect(failed).resolves.toBe(false);
    expect(target.getState().inputValue).toBe(question);
    expect(target.getState().attachments).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).not.toBe('success');
    draft('sess_retry');
    const retry = start();
    receive('sess_retry');
    await expect(retry).resolves.toBe(true);
  });

  it('coalesces double taps and drops stale work when a different question follows', async () => {
    const a = draft('sess_a');
    const start = sender();
    const lookup = deferred<typeof refData>();
    resolveRefs.mockReturnValueOnce(lookup.promise);
    const first = start();
    const duplicate = start();
    expect(duplicate).toBe(first);
    receive('sess_a');
    await vi.waitFor(() => expect(resolveRefs).toHaveBeenCalledOnce());
    const latest = start('请制卡');
    const b = draft('sess_b');
    receive('sess_b');
    await expect(latest).resolves.toBe(true);
    lookup.resolve(refData);
    await expect(first).resolves.toBe(false);
    expect(a.getState().attachments).toEqual([]);
    expect(b.getState().attachments).toHaveLength(1);
    expect(notify.mock.calls.map(([level]) => level)).toEqual(['success']);
  });
});
