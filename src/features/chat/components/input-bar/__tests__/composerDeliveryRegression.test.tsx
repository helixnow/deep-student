import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, it, expect, afterEach } from 'vitest';
import { globalSessionDraftLru } from '../composerDraftAndPaste';
import { readComposerDraft, readPastedContents, writeComposerDraft } from '@/shared/chat/composerDraftStorage';
import { InputBarV2 } from '@/features/chat/components/input-bar/InputBarV2';
import { createChatStore } from '@/features/chat/core/store/createChatStore';
import { QUEUE_HARD_CAP } from '@/features/chat/core/types/queue';
import { QUEUE_MODE_KEY } from '@/features/chat/queue/useQueueSettings';
import { triggerOpenSettingsModels } from '@/features/chat/readiness/readinessGate';
import { agentMeshHost, registerAgentMeshHostBridge, resetAgentMeshStore, useAgentMeshStore } from '@/features/agent-mesh';
import { skillRegistry } from '@/features/chat/skills/registry';
import { useSystemStatusStore } from '@/stores/systemStatusStore';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
const ready = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('@/features/chat/readiness/readinessGate', () => ({
  keepsTurnsWithoutChatModel: () => false,
  resolveChatReadiness: ready,
  triggerOpenSettingsModels: vi.fn(),
}));
vi.mock('@/hooks/usePdfProcessingProgress', () => ({ usePdfProcessingProgress: () => {} }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false, dropZoneProps: {} }),
}));
vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({ isMobile: false, isFullscreenContent: false }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => [], convertFileSrc: (s: string) => s }));
vi.mock('@/contexts/DialogControlContext', () => ({
  useDialogControl: () => ({
    availableMcpServers: [],
    selectedMcpServers: [],
    setSelectedMcpServers: vi.fn(),
  }),
}));
vi.mock('@/features/chat/skills/hooks/useLoadedSkills', () => ({
  useLoadedSkills: () => ({ loadedSkillIds: new Set<string>() }),
}));

const models = [
  {
    id: 'local-test-model',
    model: 'local-test-model',
    name: 'Local test model',
    vendorId: 'local',
    vendorName: 'Local',
  },
];
const tick = async (ms = 1) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
const newStore = (sessionId: string) => {
  const s = createChatStore(sessionId);
  s.setState({
    isDataLoaded: true,
    sessionStatus: 'idle',
    chatParams: { ...s.getState().chatParams, modelId: models[0].id },
  });
  return s;
};
const ui = (store: ReturnType<typeof createChatStore>) =>
  render(<InputBarV2 store={store} availableModels={models} />);
const input = () => screen.getByTestId('input-bar-v2-textarea');
const setText = (value: string) => fireEvent.change(input(), { target: { value } });
const click = async (id: string) => {
  fireEvent.click(screen.getByTestId(id));
  await tick();
};
afterEach(() => {
  cleanup();
  globalSessionDraftLru.clear();
  sessionStorage.clear();
});

it('lets another session send during a pending submission and isolates late failures', async () => {
  const first = newStore('delivery-first');
  const second = newStore('delivery-second');
  let rejectFirst!: (error: Error) => void;
  const firstSend = vi.fn(() => new Promise<void>((_, reject) => { rejectFirst = reject; }));
  const secondSend = vi.fn(async () => {});
  first.getState().setSendCallback(firstSend);
  second.getState().setSendCallback(secondSend);
  const view = ui(first);
  setText('first question');
  await click('btn-send');
  expect(firstSend).toHaveBeenCalledOnce();
  view.rerender(<InputBarV2 store={second} availableModels={models} />);
  setText('second question');
  await click('btn-send');
  const sentBeforeFailure = secondSend.mock.calls.length;
  setText('my next draft');
  await act(async () => { rejectFirst(new Error('first session offline')); });
  expect(sentBeforeFailure).toBe(1);
  expect(second.getState().inputValue).toBe('my next draft');
  expect(first.getState().unsentDrafts).toMatchObject([{ content: 'first question' }]);
  expect(second.getState().unsentDrafts).toHaveLength(0);
});

const enter = () => act(async () => {
  fireEvent.keyDown(input(), { key: 'Enter' });
});
const paste = (material: string) => fireEvent.paste(input(), {
  clipboardData: { files: [], getData: (type: string) => type === 'text/plain' ? material : '' },
});

it('keeps a rejected question separate from the full queue on immediate remount', async () => {
  const id = 'delivery-overflow';
  const store = newStore(id);
  store.setState({ sessionStatus: 'streaming' });
  const waiting = Array.from({ length: QUEUE_HARD_CAP }, (_, index) => `message ${index}`);
  waiting.forEach(text => store.getState().enqueueMessage(text, [], []));
  const view = ui(store);
  setText('这是下一条，不要自动发送');
  await enter();
  expect(store.getState().queuedMessages.map(item => item.content)).toEqual(waiting);
  expect(input()).toHaveValue('这是下一条，不要自动发送');
  view.unmount();
  store.getState().disposeRuntimeTimers?.();

  const reopened = newStore(id);
  ui(reopened);
  expect(input()).toHaveValue('这是下一条，不要自动发送');
  expect(reopened.getState().queuedMessages).toEqual([]);
  expect(reopened.getState().unsentDrafts.map(item => item.content)).toEqual(waiting);
  setText('');
  expect(globalSessionDraftLru.getDraft(id)).toBeNull();
  expect(readComposerDraft(id)).toBeNull();
});

it('keeps ordered paste material during a reply and consumes it once on enqueue', async () => {
  const id = 'delivery-paste';
  const store = newStore(id);
  store.setState({ sessionStatus: 'streaming' });
  const material = '中文材料'.repeat(300);
  const view = ui(store);
  vi.useFakeTimers();
  try {
    setText('比较这两段');
    paste(material);
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    expect(readPastedContents(id)).toEqual([material]);
    expect(readComposerDraft(id)).toBe('比较这两段');
  } finally {
    vi.useRealTimers();
  }
  view.unmount();
  ui(store);
  await enter();
  expect(store.getState().queuedMessages.map(item => item.content)).toEqual([`${material}\n\n比较这两段`]);
  expect(input()).toHaveValue('');
  expect(globalSessionDraftLru.getDraft(id)).toBeNull();
  expect(readPastedContents(id)).toEqual([]);
  expect(readComposerDraft(id)).toBeNull();
});

it('keeps a second draft when its submit is ignored while the first is in flight', async () => {
  const id = 'delivery-busy';
  const store = newStore(id);
  let release!: () => void;
  const send = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  store.getState().setSendCallback(send);
  const view = ui(store);
  setText('first');
  await enter();
  expect(send).toHaveBeenCalledOnce();
  expect(input()).toHaveValue('');
  setText('second');
  await enter();
  await act(async () => { release(); });
  expect(send).toHaveBeenCalledOnce();
  expect(store.getState().inputValue).toBe('second');
  view.unmount();
  ui(newStore(id));
  expect(input()).toHaveValue('second');
});

it.each(['older', 'newer'])('checks for a later submission before discarding identical text (%s queue item)', async age => {
  const id = 'delivery-reconnect';
  const store = newStore(id);
  const text = '再解释一次';
  await store.getState().sendMessageWithIds(text, [], 'question', 'reply');
  const sentAt = store.getState().messageMap.get('question')!.timestamp;
  store.setState({
    unsentDrafts: [{
      id: 'waiting', content: '另一个问题', status: 'draft', attachments: [], contextRefs: [],
      createdAt: sentAt + (age === 'newer' ? 1 : -1),
    }],
  });
  writeComposerDraft(id, text);
  ui(store);
  expect(input()).toHaveValue(age === 'newer' ? text : '');
  expect(store.getState().queuedMessages).toEqual([]);
  expect(store.getState().unsentDrafts).toHaveLength(1);
});

it('does not enqueue pasted material when a built-in command is blocked during streaming', async () => {
  const id = 'delivery-command';
  const store = newStore(id);
  store.setState({ sessionStatus: 'streaming' });
  ui(store);
  const material = '未提交的材料'.repeat(210);
  paste(material);
  setText('/compact');
  fireEvent.keyDown(input(), { key: 'Escape' });
  await enter();
  expect(store.getState().queuedMessages).toEqual([]);
  expect(input()).toHaveValue('/compact');
  expect(readPastedContents(id)).toEqual([material]);
});

const temporaryChanges = ['restored', 'maintenance', 'permission'];
function changeAndRestoreDraft(store: ReturnType<typeof newStore>, scenario: string, text: string) {
  if (scenario === 'restored') {
    setText('');
    setText(text);
  } else if (scenario === 'maintenance') {
    act(() => useSystemStatusStore.getState().enterMaintenanceMode('test'));
    act(() => useSystemStatusStore.getState().exitMaintenanceMode());
  } else if (scenario === 'permission') {
    act(() => store.setState({ permissionPresetSyncing: true }));
    act(() => store.setState({ permissionPresetSyncing: false }));
  }
}

const skillChanges = ['repeated', 'refused', 'edited', 'stopped', 'unmounted', 'replaced', ...temporaryChanges];
it.each(skillChanges)('submits only the current draft when skill activation is %s', async scenario => {
  const id = 'delivery-skill';
  const store = newStore(id);
  let resolve!: (ok: boolean) => void;
  const activateSkill = vi.fn(() => new Promise<boolean>(done => { resolve = done; }));
  const s = store.getState();
  await s.sendMessageWithIds('original', [], 'question', 'reply');
  s.setAbortCallback(async () => {});
  const send = vi.fn(s.sendMessageWithIds);
  s.setSendCallback(send);
  store.setState({ activateSkill });
  const skills = vi.spyOn(skillRegistry, 'getAll').mockReturnValue([{
    id: 'exercise', name: 'Exercise', description: 'Example', userInvocable: true,
    content: 'Practice', location: 'builtin', sourcePath: 'exercise',
  }]);
  try {
    const view = ui(store);
    const raw = '/exercise 第一问';
    setText(raw);
    fireEvent.keyDown(input(), { key: 'Escape' });
    await enter();
    expect(activateSkill).toHaveBeenCalledWith('exercise');
    if (scenario === 'repeated') {
      await enter();
      expect(activateSkill).toHaveBeenCalledOnce();
      await act(async () => { resolve(true); });
      expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['第一问']);
      expect(input()).toHaveValue('');
      return;
    }
    if (scenario === 'edited') setText('改成第二问');
    changeAndRestoreDraft(store, scenario, raw);
    if (scenario === 'stopped') await click('btn-stop');
    if (scenario === 'unmounted') view.unmount();
    if (scenario === 'replaced') {
      view.rerender(<InputBarV2 store={newStore(id)} availableModels={models} />);
      setText('independent');
    }
    await act(async () => { resolve(scenario !== 'refused'); });
    const expected = scenario === 'edited' ? '改成第二问' : raw;
    expect(send).not.toHaveBeenCalled();
    expect(store.getState().queuedMessages).toEqual([]);
    expect(store.getState().inputValue).toBe(expected);
    if (scenario === 'unmounted') return;
    if (scenario === 'replaced') {
      expect(input()).toHaveValue('independent');
      return;
    }
    expect(input()).toHaveValue(expected);
    expect(globalSessionDraftLru.getDraft(id)?.text).toBe(expected);
  } finally {
    skills.mockRestore();
    s.disposeRuntimeTimers?.();
  }
});


it.each(['replaced', 'disposed'])('keeps the new store’s draft after the old one is %s during preflight', async how => {
  const id = 'same-session-id';
  const old = newStore(id);
  old.setState({ sessionStatus: 'streaming' });
  let finish!: (result: { ok: boolean }) => void;
  ready.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const view = ui(old);
  setText('delayed');
  await enter();
  const fresh = newStore(id);
  if (how === 'disposed') {
    view.unmount();
    old.getState().disposeRuntimeTimers?.();
    ui(fresh);
  } else {
    view.rerender(<InputBarV2 store={fresh} availableModels={models} />);
  }
  setText('independent');
  await act(async () => finish({ ok: true }));
  expect(old.getState().queuedMessages).toEqual([]);
  expect(input()).toHaveValue('independent');
  expect(globalSessionDraftLru.getDraft(id)?.text).toBe('independent');
});

function startExternalTurn(id: string) {
  const threadId = 'turn';
  useAgentMeshStore.setState({
    threads: { [threadId]: {
      threadId, chatSessionId: id, agentId: 'codex', agentName: 'local', rootPath: '', status: 'running',
      assistantText: '', toolCalls: [], childSubagents: [], activeBgTaskCount: 0, pendingApproval: null,
      diffSummary: null, humanControlled: false, createdAt: 1, updatedAt: 1,
    } },
    sessionThreadOrder: { [id]: [threadId] },
  });
}

it.each([true, false])('preserves edits made while steering an external turn (accepted %s)', async accepted => {
  const id = 'external-delivery';
  let finish!: (accepted: boolean) => void;
  const steer = vi.spyOn(agentMeshHost, 'steerTurn').mockImplementation(
    () => new Promise((resolve) => { finish = resolve; }),
  );
  try {
    startExternalTurn(id);
    ui(newStore(id));
    setText('original');
    await click('floating-steer-btn');
    expect(steer).toHaveBeenCalledTimes(1);
    const draft = accepted ? 'newer' : '';
    setText(draft);
    await act(async () => finish(accepted));
    expect(input()).toHaveValue(draft);
    expect(globalSessionDraftLru.getDraft(id)?.text ?? '').toBe(draft);
  } finally {
    cleanup();
    steer.mockRestore();
    resetAgentMeshStore();
  }
});

it.each(['idle', 'streaming'] as const)('honors a live clear during %s restoration', status => {
  const id = 'explicit-clear';
  const store = newStore(id);
  globalSessionDraftLru.saveDraft(id, { text: 'old text', attachments: [], pastedPills: [] });
  writeComposerDraft(id, 'old text');
  store.setState({ sessionStatus: status, inputValue: '', inputValueDirty: true });
  ui(store);
  expect(input()).toHaveValue('');
  expect(readComposerDraft(id)).toBeNull();
});

it('stops without sending the next question and resumes only from the empty composer button', async () => {
  const store = newStore('stop-queue');
  const s = store.getState();
  await s.sendMessageWithIds('first', [], 'user', 'reply');
  s.setAbortCallback(async () => {});
  const send = vi.fn(async (_content: string) => {});
  s.setSendCallback(send);
  for (let i = 0; i < QUEUE_HARD_CAP; i++) s.enqueueMessage('next ' + i, [], []);
  ui(store);
  await click('btn-stop');
  expect(send).not.toHaveBeenCalled();
  const button = screen.getByTestId('btn-resume-queue');
  expect(button).toBeEnabled();
  expect(button).toHaveAccessibleName('继续发送队列');
  await enter();
  expect(send).not.toHaveBeenCalled();
  setText('new question');
  expect(screen.getByTestId('btn-send')).toHaveAccessibleName('发送消息');
  expect(screen.getByTestId('btn-send')).toBeDisabled();
  setText('');
  expect(screen.getByTestId('btn-resume-queue')).toBeEnabled();
  await click('btn-resume-queue');
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toBe('next 0');
  expect(store.getState().queuedMessages).toHaveLength(QUEUE_HARD_CAP - 1);
  s.disposeRuntimeTimers?.();
});

it('retries a rejected queue head once and leaves later edits intact', async () => {
  const store = newStore('queue-retry');
  const s = store.getState();
  const send = vi.fn(async (_content: string) => {}).mockRejectedValueOnce(new Error('offline'));
  s.setSendCallback(send);
  s.enqueueMessage('retry this', [], []);
  s.enqueueMessage('later', [], []);
  await s.maybeDequeue();
  expect(store.getState().queuedMessages[0].status).toBe('failed');
  ui(store);
  const button = screen.getByRole('button', { name: '继续发送队列' });
  fireEvent.click(button);
  fireEvent.click(button);
  await tick();
  expect(send.mock.calls.map(([text]) => text)).toEqual(['retry this', 'retry this']);
  setText('my next draft');
  expect(store.getState().inputValue).toBe('my next draft');
  expect(store.getState().queuedMessages.map(q => q.content)).toEqual(['later']);
  s.disposeRuntimeTimers?.();
});

it.each(['edit', 'paste', 'permission', 'replace', 'unmount', 'close', 'model'])(
  'cancels an in-flight queue resume on %s', async scenario => {
    const store = newStore('resume-' + scenario);
    const s = store.getState();
    const send = vi.fn(async (_content: string) => {});
    s.setSendCallback(send);
    s.enqueueMessage('first', [], []);
    s.enqueueMessage('second', [], []);
    const view = ui(store);
    let finish!: (result: { ok: boolean }) => void;
    ready.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click('btn-resume-queue');
    if (scenario === 'edit') setText('keep this');
    if (scenario === 'paste') paste('long text'.repeat(200));
    if (scenario === 'permission') act(() => store.setState({ permissionPresetSyncing: true }));
    if (scenario === 'replace') act(() => s.promoteQueued(store.getState().queuedMessages[1].id));
    if (scenario === 'unmount') view.unmount();
    if (scenario === 'close') act(() => s.setSessionClosing(true));
    await act(async () => finish({ ok: scenario !== 'model' }));
    expect(send).not.toHaveBeenCalled();
    if (scenario === 'close') expect(store.getState().unsentDrafts).toHaveLength(2);
    else expect(store.getState().queuedMessages).toHaveLength(2);
    if (scenario === 'edit') expect(input()).toHaveValue('keep this');
    if (scenario === 'paste') expect(screen.getByTestId('large-paste-pills-bar')).toBeInTheDocument();
    s.disposeRuntimeTimers?.();
  },
);

function deferResumeChecks() {
  const checks: Array<(result: { ok: boolean; cta?: string }) => void> = [];
  vi.mocked(triggerOpenSettingsModels).mockClear();
  ready.mockImplementation(() => new Promise(resolve => { checks.push(resolve); }));
  const finish = (index: number, ok = true) => act(async () => {
    checks[index]({ ok, cta: ok ? undefined : 'OPEN_SETTINGS_MODELS' });
  });
  return { checks, finish };
}

it.each(['same', 'other', 'return'])('keeps the original send route after a new engine selection (%s)', async mode => {
  const first = newStore('route-first');
  const second = newStore('route-second');
  const send = vi.fn(first.getState().sendMessageWithIds);
  first.getState().setSendCallback(send);
  const startTurn = vi.fn(async () => ({ threadId: 'local', nativeTimelineAttached: true }));
  const disconnect = registerAgentMeshHostBridge({ startTurn });
  useAgentMeshStore.getState().setAgents([{
    id: 'local-engine', name: 'Local engine', driverKind: 'custom', installed: true, capabilities: {},
  }]);
  const view = ui(first);
  const { finish } = deferResumeChecks();
  try {
    setText('private question');
    await enter();
    if (mode !== 'same') {
      view.rerender(<InputBarV2 store={second} availableModels={models} />);
      setText('separate draft');
    }
    const target = mode === 'same' ? 'route-first' : 'route-second';
    act(() => useAgentMeshStore.getState().setSelectedCliForSession(target, 'local-engine'));
    if (mode === 'return') view.rerender(<InputBarV2 store={first} availableModels={models} />);
    await finish(0);
    expect(startTurn).not.toHaveBeenCalled();
    expect(send.mock.calls.map(([text]) => text)).toEqual(['private question']);
    expect(second.getState().messageOrder).toEqual([]);
    if (mode !== 'same') expect(second.getState().inputValue).toBe('separate draft');
  } finally {
    view.unmount();
    disconnect();
    resetAgentMeshStore();
    ready.mockReset();
    first.getState().disposeRuntimeTimers?.();
    second.getState().disposeRuntimeTimers?.();
  }
});

it.each([...temporaryChanges, 'unmount', 'replace', 'attachment'].flatMap(reason =>
  [true, false].map(ok => ({ reason, ok })),
))('retires preflight on $reason, even when the draft text is identical (ready $ok)', async ({ reason, ok }) => {
  const store = newStore('retire-' + reason);
  const send = vi.fn(store.getState().sendMessageWithIds);
  const files = (name: string) => {
    const resourceId = 'res_' + name.repeat(10);
    return {
      attachments: [{
        id: name, name: name + '.txt', type: 'document' as const, resourceId,
        mimeType: 'text/plain', size: 128, status: 'ready' as const,
      }],
      pendingContextRefs: [{ resourceId, typeId: 'file', hash: name.repeat(64) }],
    };
  };
  store.getState().setSendCallback(send);
  const view = ui(store);
  const { checks, finish } = deferResumeChecks();
  try {
    setText('same');
    act(() => store.setState(files('a')));
    await enter();
    expect(checks).toHaveLength(1);
    if (temporaryChanges.includes(reason)) {
      changeAndRestoreDraft(store, reason, 'same');
    } else if (reason === 'unmount') {
      view.unmount();
    } else if (reason === 'replace') {
      view.rerender(<InputBarV2 store={newStore('retire-' + reason)} availableModels={models} />);
      setText('independent');
    } else {
      act(() => store.setState(files('b')));
    }
    await finish(0, ok);
    expect(triggerOpenSettingsModels).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ inputValue: 'same', ...files(reason === 'attachment' ? 'b' : 'a') });
    if (reason === 'replace') expect(input()).toHaveValue('independent');
  } finally {
    view.unmount();
    ready.mockReset();
    store.getState().disposeRuntimeTimers?.();
  }
});

it.each([true, false])('resumes immediately after clearing a pending draft (old ready %s)', async ok => {
  const store = newStore('resume-cleared');
  const s = store.getState();
  const send = vi.fn(s.sendMessageWithIds);
  s.setSendCallback(send);
  s.enqueueMessage('first', [], []);
  ui(store);
  const { checks, finish } = deferResumeChecks();
  try {
    setText('unsubmitted');
    await enter();
    setText('');
    await click('btn-resume-queue');
    await click('btn-resume-queue');
    expect(checks).toHaveLength(2);
    await finish(0, ok);
    expect(triggerOpenSettingsModels).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await click('btn-resume-queue');
    expect(checks).toHaveLength(2);
    await finish(1);
    expect(send.mock.calls.map(([text]) => text)).toEqual(['first']);
    expect(store.getState().queuedMessages).toHaveLength(0);
  } finally {
    ready.mockReset();
    s.disposeRuntimeTimers?.();
  }
});

it.each(['success', 'refusal', 'new click', 'late refusal'])(
  'retires a draft check at the second stop without consuming its attachment (%s)', async order => {
    const store = newStore('stopped-draft-' + order);
    const s = store.getState();
    const send = vi.fn(s.sendMessageWithIds);
    s.setSendCallback(send);
    s.setAbortCallback(async () => {});
    s.setRetryCallback(async messageId => ({ success: true, messageId }));
    await s.sendMessageWithIds('original', [], 'question', 'reply');
    s.enqueueMessage('first', [], []);
    ui(store);
    const { checks, finish } = deferResumeChecks();
    try {
      await click('btn-stop');
      await act(async () => { await s.retryMessage('reply'); });
      const resourceId = 'res_aaaaaaaaaa';
      const attachments = [{
        id: 'a', name: 'a.txt', type: 'document' as const, resourceId,
        mimeType: 'text/plain', size: 128, status: 'ready' as const,
      }];
      const pendingContextRefs = [{ resourceId, typeId: 'file', hash: 'a'.repeat(64) }];
      act(() => store.setState({ attachments, pendingContextRefs }));
      setText('next draft');
      await enter();
      await enter();
      expect(checks).toHaveLength(1);
      await click('btn-stop');
      expect(store.getState()).toMatchObject({ sessionStatus: 'idle', lastStreamOutcome: 'cancelled' });
      const freshFirst = order === 'new click' || order === 'late refusal';
      if (freshFirst) {
        await click('btn-send');
        expect(checks).toHaveLength(2);
      }
      await finish(0, !order.includes('refusal'));
      expect(triggerOpenSettingsModels).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(store.getState()).toMatchObject({
        inputValue: 'next draft', attachments, pendingContextRefs, queuedMessages: [{ content: 'first' }],
      });
      await click('btn-send');
      await enter();
      expect(checks).toHaveLength(2);
      await finish(1);
      expect(send.mock.calls.map(([text]) => text)).toEqual(['first']);
      expect(store.getState().queuedMessages).toMatchObject([
        { content: 'next draft', attachments, contextRefs: pendingContextRefs },
      ]);
    } finally {
      ready.mockReset();
      s.disposeRuntimeTimers?.();
    }
  },
);

it('does not turn a later submission into a correction when a stopped steering check returns', async () => {
  const store = newStore('stopped-steer');
  const s = store.getState();
  const abort = vi.fn(async () => {});
  s.setAbortCallback(abort);
  s.setRetryCallback(async messageId => ({ success: true, messageId }));
  s.setSendCallback(s.sendMessageWithIds);
  await s.sendMessageWithIds('original', [], 'question', 'reply');
  s.enqueueMessage('first', [], []);
  localStorage.setItem(QUEUE_MODE_KEY, 'guide');
  const { checks, finish } = deferResumeChecks();
  try {
    ui(store);
    setText('correction');
    await screen.findByTestId('floating-steer-btn');
    await click('floating-steer-btn');
    expect(checks).toHaveLength(1);
    await click('btn-stop');
    await act(async () => { await s.retryMessage('reply'); });
    setText('later');
    await enter();
    expect(checks).toHaveLength(2);
    await finish(1);
    await finish(0);
    expect(abort).toHaveBeenCalledOnce();
    expect(store.getState().sessionStatus).toBe('streaming');
    expect(store.getState().queuedMessages.map(q => q.content)).toEqual(['first', 'later']);
  } finally {
    localStorage.removeItem(QUEUE_MODE_KEY);
    ready.mockReset();
    s.disposeRuntimeTimers?.();
  }
});

it.each(['success', 'refusal'])('accepts a resume before a stopped send returns (%s)', async result => {
  const store = newStore('held-receipt-' + result);
  const s = store.getState();
  let release!: () => void;
  const receipt = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(s.sendMessageWithIds).mockImplementationOnce(async (...args) => {
    await s.sendMessageWithIds(...args);
    await receipt;
    if (result === 'refusal') throw new Error('late response');
  });
  s.setSendCallback(send);
  s.setAbortCallback(async () => {});
  s.setRetryCallback(async messageId => ({ success: true, messageId }));
  ui(store);
  setText('original');
  await click('btn-send');
  const reply = store.getState().currentStreamingMessageId!;
  act(() => s.enqueueMessage('follow-up', [], []));
  const { checks, finish } = deferResumeChecks();
  try {
    await click('btn-stop');
    await act(async () => { await s.retryMessage(reply); });
    await click('btn-stop');
    expect(screen.getByTestId('btn-resume-queue')).toBeEnabled();
    await click('btn-resume-queue');
    expect(checks).toHaveLength(1);
    await act(async () => release());
    await click('btn-resume-queue');
    expect(checks).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
    await finish(0);
    expect(send.mock.calls.map(([text]) => text)).toEqual(['original', 'follow-up']);
    expect(store.getState().queuedMessages).toEqual([]);
    expect(store.getState().unsentDrafts).toEqual([]);
  } finally {
    release();
    ready.mockReset();
    s.disposeRuntimeTimers?.();
  }
});

it.each(['success', 'stop refused'])('keeps a pending submission through %s before readiness', async outcome => {
  const store = newStore('draft-remaining-' + outcome);
  const s = store.getState();
  const send = vi.fn(s.sendMessageWithIds);
  s.setSendCallback(send);
  s.setAbortCallback(async () => false as const);
  await s.sendMessageWithIds('original', [], 'question', 'reply');
  ui(store);
  const { finish } = deferResumeChecks();
  try {
    setText('next draft');
    await enter();
    if (outcome === 'stop refused') await click('btn-stop');
    else act(() => s.completeStream('success'));
    await finish(0);
    if (outcome === 'stop refused') {
      expect(send).not.toHaveBeenCalled();
      expect(store.getState().queuedMessages.map(q => q.content)).toEqual(['next draft']);
    } else {
      expect(send.mock.calls.map(([text]) => text)).toEqual(['next draft']);
    }
  } finally {
    ready.mockReset();
    s.disposeRuntimeTimers?.();
  }
});

it.each(['assistant', 'paste', 'maintenance', 'external'].flatMap(mode =>
  ['old success', 'old refusal', 'new click'].map(order => ({ mode, order })),
))('requires a fresh resume when the button returns after $mode ($order)', async ({ mode, order }) => {
  const id = 'resume-' + mode + '-' + order;
  const store = newStore(id);
  const s = store.getState();
  const send = vi.fn(s.sendMessageWithIds);
  s.setSendCallback(send);
  s.setAbortCallback(async () => {});
  await s.sendMessageWithIds('original', [], 'question', 'reply');
  const resourceId = 'res_aaaaaaaaaa';
  s.enqueueMessage('first', [{
    id: 'a', name: 'a.pdf', type: 'document', resourceId,
    mimeType: 'application/pdf', size: 128, status: 'ready',
  }], [{ resourceId, typeId: 'file', hash: 'a'.repeat(64) }]);
  s.enqueueMessage('second', [], []);
  const [first, second] = store.getState().queuedMessages;
  if (mode === 'assistant') useAgentMeshStore.getState().setAgents([{
    id: 'codex', name: 'Codex CLI', handle: 'codex', driverKind: 'codex', installed: true, capabilities: {},
  }]);
  const view = ui(store);
  const { checks, finish } = deferResumeChecks();
  try {
    await click('btn-stop');
    await click('btn-resume-queue');
    expect(checks).toHaveLength(1);
    const user = userEvent.setup();
    if (mode === 'assistant') {
      await user.click(screen.getByTestId('thinking-runtime-menu-trigger'));
      await user.click(await screen.findByRole('menuitem', { name: /Codex CLI/ }));
    } else if (mode === 'paste') {
      paste('X'.repeat(1205));
      await tick();
    } else if (mode === 'maintenance') {
      act(() => useSystemStatusStore.getState().enterMaintenanceMode('test'));
    } else {
      act(() => startExternalTurn(id));
    }
    expect(screen.queryByTestId('btn-resume-queue')).toBeNull();
    if (mode === 'assistant') {
      await user.click(within(screen.getByTestId('session-cli-engine-badge-codex')).getByRole('button'));
    } else if (mode === 'paste') {
      await user.click(screen.getByTestId(/^large-paste-pill-remove-/));
    } else if (mode === 'maintenance') {
      act(() => useSystemStatusStore.getState().exitMaintenanceMode());
    } else {
      act(() => resetAgentMeshStore());
    }
    expect(screen.getByTestId('btn-resume-queue')).toBeEnabled();
    if (order === 'new click') await click('btn-resume-queue');
    await finish(0, order !== 'old refusal');
    expect(send).not.toHaveBeenCalled();
    expect(triggerOpenSettingsModels).not.toHaveBeenCalled();
    expect(store.getState().queuedMessages).toEqual([first, second]);
    if (order !== 'new click') await click('btn-resume-queue');
    expect(checks).toHaveLength(2);
    await click('btn-resume-queue');
    expect(checks).toHaveLength(2);
    await finish(1);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'first', first.attachments, expect.any(String), expect.any(String), first.contextRefs,
    );
    expect(store.getState().queuedMessages).toEqual([second]);
  } finally {
    view.unmount();
    ready.mockReset();
    resetAgentMeshStore();
    useSystemStatusStore.getState().exitMaintenanceMode();
    s.disposeRuntimeTimers?.();
  }
});

it.each(['maintenance', 'permission', 'restored'].flatMap(reason =>
  ['success', 'refusal', 'new click'].map(order => ({ reason, order })),
))('retires resume after a batched $reason change ($order)', async ({ reason, order }) => {
  const store = newStore(`resume-batch-${reason}-${order}`);
  const s = store.getState();
  const send = vi.fn(s.sendMessageWithIds);
  s.setSendCallback(send);
  s.enqueueMessage('first', [], []);
  s.enqueueMessage('second', [], []);
  ui(store);
  const { checks, finish } = deferResumeChecks();
  try {
    await click('btn-resume-queue');
    act(() => {
      if (reason === 'restored') {
        s.setInputValue('transient');
        s.setInputValue('');
      } else changeAndRestoreDraft(store, reason, '');
    });
    if (order === 'new click') {
      await click('btn-resume-queue');
      expect(checks).toHaveLength(2);
    }
    await finish(0, order === 'success');
    expect(triggerOpenSettingsModels).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    if (order !== 'new click') await click('btn-resume-queue');
    await click('btn-resume-queue');
    expect(checks).toHaveLength(2);
    await finish(1);
    expect(send.mock.calls.map(([content]) => content)).toEqual(['first']);
    expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['second']);
  } finally {
    ready.mockReset();
    s.disposeRuntimeTimers?.();
  }
});

it.each(['old success', 'old refusal', 'new first', 'refusal before click'])(
  'allows a new resume after deleting the pending head (%s)', async order => {
    const store = newStore('replace-head-' + order);
    const s = store.getState();
    const send = vi.fn(s.sendMessageWithIds);
    s.setSendCallback(send);
    for (const text of ['first', 'second']) {
      const resourceId = 'res_' + text.padEnd(10, '0');
      s.enqueueMessage(text, [{
        id: text, name: text + '.pdf', type: 'document', resourceId,
        mimeType: 'application/pdf', size: 128, status: 'ready',
      }], [{ resourceId, typeId: 'file', hash: text[0].repeat(64) }]);
    }
    const second = store.getState().queuedMessages[1];
    ui(store);
    const { checks, finish } = deferResumeChecks();
    try {
      await click('btn-resume-queue');
      expect(checks).toHaveLength(1);
      await click('open-message-queue');
      const dialog = screen.getByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: '删除', description: /first/ }));
      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(s.getResumableQueueHead()).toBe(second);
      if (order === 'refusal before click') {
        await finish(0, false);
        expect(triggerOpenSettingsModels).not.toHaveBeenCalled();
      }
      await click('btn-resume-queue');
      expect(checks).toHaveLength(2);
      if (order === 'old success' || order === 'old refusal') await finish(0, order === 'old success');
      await click('btn-resume-queue');
      expect(checks).toHaveLength(2);
      expect(send).not.toHaveBeenCalled();
      expect(s.getResumableQueueHead()).toBe(second);
      await finish(1);
      if (order === 'new first') await finish(0, false);
      expect(triggerOpenSettingsModels).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        'second', second.attachments, expect.any(String), expect.any(String), second.contextRefs,
      );
      expect(store.getState().queuedMessages).toEqual([]);
    } finally {
      ready.mockReset();
      s.disposeRuntimeTimers?.();
    }
  },
);

it('does not revive an old check when the original item returns to the front', async () => {
  const store = newStore('reordered-head');
  const s = store.getState();
  const send = vi.fn(s.sendMessageWithIds);
  s.setSendCallback(send);
  s.enqueueMessage('first', [], []);
  s.enqueueMessage('second', [], []);
  const [first, second] = store.getState().queuedMessages;
  ui(store);
  const { checks, finish } = deferResumeChecks();
  try {
    await click('btn-resume-queue');
    act(() => s.promoteQueued(second.id));
    act(() => s.promoteQueued(first.id));
    expect(s.getResumableQueueHead()).toBe(first);
    await click('btn-resume-queue');
    expect(checks).toHaveLength(2);
    await finish(0);
    await click('btn-resume-queue');
    expect(checks).toHaveLength(2);
    expect(send).not.toHaveBeenCalled();
    await finish(1);
    expect(send.mock.calls.map(([text]) => text)).toEqual(['first']);
    expect(store.getState().queuedMessages).toEqual([second]);
  } finally {
    ready.mockReset();
    s.disposeRuntimeTimers?.();
  }
});

it.each([
  ['cancelled', 'before the next click'],
  ['cancelled', 'during the next check'],
  ['cancelled', 'after a newer refusal'],
  ['cancelled', 'with an obsolete settings prompt'],
  ['success', 'during the next check'],
] as const)('retires a pending resume across a same-ID retry (%s, old result %s)', async (outcome, order) => {
  const store = newStore('resume-retry-' + outcome + order);
  const s = store.getState();
  const send = vi.fn(s.sendMessageWithIds);
  s.setSendCallback(send);
  s.setAbortCallback(async () => {});
  s.setRetryCallback(async messageId => ({ success: true, messageId }));
  await s.sendMessageWithIds('initial', [], 'question', 'reply');
  s.enqueueMessage('first', [], []);
  s.enqueueMessage('second', [], []);
  ui(store);
  const { checks, finish } = deferResumeChecks();
  try {
    await click('btn-stop');
    const head = s.getResumableQueueHead();
    expect(head?.content).toBe('first');
    await click('btn-resume-queue');
    expect(checks).toHaveLength(1);
    await act(async () => { await s.retryMessage('reply'); });
    expect(store.getState().currentStreamingMessageId).toBe('reply');
    if (outcome === 'cancelled') await click('btn-stop');
    else act(() => s.completeStream('success'));
    expect(store.getState()).toMatchObject({ sessionStatus: 'idle', lastStreamOutcome: outcome });
    expect(s.getResumableQueueHead()).toBe(head);

    if (order === 'before the next click') await finish(0);
    expect(send).not.toHaveBeenCalled();
    await click('btn-resume-queue');
    expect(checks).toHaveLength(2);
    if (order === 'during the next check') {
      await finish(0);
      // An old completion cannot clear the newer click's double-submit guard.
      await click('btn-resume-queue');
      expect(checks).toHaveLength(2);
    } else if (order === 'after a newer refusal') {
      await finish(1, false);
      expect(triggerOpenSettingsModels).toHaveBeenCalledOnce();
      await finish(0);
      await click('btn-resume-queue');
      expect(checks).toHaveLength(3);
    } else if (order === 'with an obsolete settings prompt') {
      await finish(0, false);
      expect(triggerOpenSettingsModels).not.toHaveBeenCalled();
    }
    expect(send).not.toHaveBeenCalled();
    expect(s.getResumableQueueHead()).toBe(head);
    await finish(checks.length - 1);
    expect(send.mock.calls.map(([text]) => text)).toEqual(['first']);
    expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['second']);
  } finally {
    ready.mockReset();
    s.disposeRuntimeTimers?.();
  }
});

it('accepts a new submission during a slow resume check without sending the head twice', async () => {
  const store = newStore('send-during-resume');
  const s = store.getState();
  const send = vi.fn(async (_content: string) => {});
  s.setSendCallback(send);
  s.enqueueMessage('first', [], []);
  ui(store);
  let finish!: (result: { ok: boolean }) => void;
  ready.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await click('btn-resume-queue');
  setText('new submission');
  await click('btn-send');
  expect(send).toHaveBeenCalledOnce();
  await act(async () => finish({ ok: true }));
  expect(send.mock.calls.map(([text]) => text)).toEqual(['first']);
  expect(store.getState().queuedMessages.map(q => q.content)).toEqual(['new submission']);
  s.disposeRuntimeTimers?.();
});

it('ignores a pointer double click that lands on the opposite queue action', async () => {
  const store = newStore('double-press');
  const s = store.getState();
  await s.sendMessageWithIds('question', [], 'user', 'reply');
  const abort = vi.fn(async () => {});
  s.setAbortCallback(abort);
  const send = vi.fn(async (...args: Parameters<typeof s.sendMessageWithIds>) => {
    await s.sendMessageWithIds(...args);
  });
  s.setSendCallback(send);
  s.enqueueMessage('first', [], []);
  s.enqueueMessage('second', [], []);
  ui(store);
  fireEvent.click(screen.getByTestId('btn-stop'), { detail: 1 });
  await tick();
  const resume = screen.getByTestId('btn-resume-queue');
  fireEvent.click(resume, { detail: 2 });
  await tick();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(resume, { detail: 1 });
  await tick();
  fireEvent.click(screen.getByTestId('btn-stop'), { detail: 2 });
  await tick();
  expect(abort).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(store.getState().sessionStatus).toBe('streaming');
  s.disposeRuntimeTimers?.();
});

it.each(['keep', 'clear'])('can stop a regenerated reply with the same ID (%s queue)', async mode => {
  const store = newStore('stop-regenerated-' + mode);
  const s = store.getState();
  const abort = vi.fn(async () => {});
  const send = vi.fn(async () => {});
  s.setAbortCallback(abort);
  s.setSendCallback(send);
  s.setRetryCallback(async messageId => ({ success: true, messageId }));
  await s.sendMessageWithIds('initial', [], 'question', 'reply');
  s.enqueueMessage('first', [], []);
  s.enqueueMessage('second', [], []);
  ui(store);
  try {
    await click('btn-stop');
    expect(store.getState().sessionStatus).toBe('idle');
    if (mode === 'clear') act(() => s.clearQueue());
    await act(async () => { await s.retryMessage('reply'); });
    expect(store.getState().currentStreamingMessageId).toBe('reply');
    await click('btn-stop');
    await tick(320);
    expect(abort).toHaveBeenCalledTimes(2);
    expect(store.getState().sessionStatus).toBe('idle');
    expect(store.getState().queuedMessages.map(q => q.content)).toEqual(mode === 'keep' ? ['first', 'second'] : []);
    expect(Boolean(screen.queryByTestId('btn-resume-queue'))).toBe(mode === 'keep');
    expect(send).not.toHaveBeenCalled();
  } finally {
    s.disposeRuntimeTimers?.();
  }
});

it.each([false, true])('ignores a late stop receipt while the same reply is stopping again (accepted %s)', async accepted => {
  const store = newStore('overlapping-stop-' + accepted);
  const s = store.getState();
  const receipts: Array<(result: false | void) => void> = [];
  s.setAbortCallback(() => new Promise(resolve => { receipts.push(resolve); }));
  s.setRetryCallback(async messageId => ({ success: true, messageId, newVariantId: 'retry' }));
  const send = vi.fn(async () => {});
  s.setSendCallback(send);
  await s.sendMessageWithIds('initial', [], 'question', 'reply');
  s.enqueueMessage('next', [], []);
  ui(store);
  try {
    await click('btn-stop');
    act(() => s.completeStream('cancelled'));
    await act(async () => { await s.retryMessage('reply'); });
    await click('btn-stop');
    expect(receipts).toHaveLength(2);
    await act(async () => { receipts[0](accepted ? undefined : false); });
    expect(store.getState().sessionStatus).toBe('aborting');
    await act(async () => { receipts[1](); });
    expect(store.getState().sessionStatus).toBe('idle');
    expect(screen.getByTestId('btn-resume-queue')).toBeEnabled();
    expect(send).not.toHaveBeenCalled();
  } finally {
    s.disposeRuntimeTimers?.();
  }
});
