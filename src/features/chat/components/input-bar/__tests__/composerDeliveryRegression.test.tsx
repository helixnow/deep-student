import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { vi, it, expect, afterEach } from 'vitest';
import { globalSessionDraftLru } from '../composerDraftAndPaste';
import { readComposerDraft, readPastedContents, writeComposerDraft } from '@/shared/chat/composerDraftStorage';
import { InputBarV2 } from '@/features/chat/components/input-bar/InputBarV2';
import { createChatStore } from '@/features/chat/core/store/createChatStore';
import { QUEUE_HARD_CAP } from '@/features/chat/core/types/queue';
import { agentMeshHost, resetAgentMeshStore, useAgentMeshStore } from '@/features/agent-mesh';
import { skillRegistry } from '@/features/chat/skills/registry';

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

it.each(['refused', 'edited'])('preserves the draft when skill activation is %s', async scenario => {
  const id = 'delivery-skill';
  const store = newStore(id);
  let resolve!: (ok: boolean) => void;
  const activateSkill = vi.fn(() => new Promise<boolean>(done => { resolve = done; }));
  store.setState({ sessionStatus: 'streaming', activateSkill });
  const skills = vi.spyOn(skillRegistry, 'getAll').mockReturnValue([{
    id: 'exercise', name: 'Exercise', description: 'Example', userInvocable: true,
    content: 'Practice', location: 'builtin', sourcePath: 'exercise',
  }]);
  try {
    ui(store);
    const raw = '/exercise 第一问';
    setText(raw);
    fireEvent.keyDown(input(), { key: 'Escape' });
    await enter();
    expect(activateSkill).toHaveBeenCalledWith('exercise');
    if (scenario === 'edited') setText('改成第二问');
    await act(async () => { resolve(scenario !== 'refused'); });
    const expected = scenario === 'edited' ? '改成第二问' : raw;
    expect(store.getState().queuedMessages).toEqual([]);
    expect(input()).toHaveValue(expected);
    expect(globalSessionDraftLru.getDraft(id)?.text).toBe(expected);
  } finally {
    skills.mockRestore();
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

it.each([true, false])('preserves edits made while steering an external turn (accepted %s)', async accepted => {
  const id = 'external-delivery';
  const threadId = 'turn';
  let finish!: (accepted: boolean) => void;
  const steer = vi.spyOn(agentMeshHost, 'steerTurn').mockImplementation(
    () => new Promise((resolve) => { finish = resolve; }),
  );
  try {
    useAgentMeshStore.setState({
      threads: { [threadId]: {
        threadId, chatSessionId: id, agentId: 'codex', agentName: 'local', rootPath: '', status: 'running',
        assistantText: '', toolCalls: [], childSubagents: [], activeBgTaskCount: 0, pendingApproval: null,
        diffSummary: null, humanControlled: false, createdAt: 1, updatedAt: 1,
      } },
      sessionThreadOrder: { [id]: [threadId] },
    });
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
