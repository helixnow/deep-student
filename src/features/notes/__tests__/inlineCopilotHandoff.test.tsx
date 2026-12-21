import React, { useCallback, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { useStore } from 'zustand';
import { addTypedEventListener } from '@/events';
import { addAppEventListener, APP_EVENTS, dispatchAppEvent, type PrefillChatInputDetail } from '@/events/app';
import { setWorkbenchHostBridge, type WorkbenchHostBridge } from '@/shared/workbenchHost';
import { useCrossFeatureHandoffs } from '@/app/hooks/useCrossFeatureHandoffs';
import { globalSessionDraftLru } from '@/features/chat/components/input-bar/composerDraftAndPaste';
import { InputBarUI } from '@/features/chat/components/input-bar/InputBarUI';
import { createDefaultPanelStates } from '@/features/chat/core/types/common';
import { buildHiddenDraftSessionMetadata, getDraftSessionScope } from '@/features/chat/pages/draftSession';
import { useChatPageEvents } from '@/features/chat/pages/useChatPageEvents';
import { useSessionLifecycle } from '@/features/chat/pages/useSessionLifecycle';
import type { ChatSession } from '@/features/chat/types/session';
import {
  confirmChatPrefillRender,
  invalidatePendingChatNavigation,
  peekPendingChatNavigation,
  requestChatNewSession,
  resetChatNavigationHandshakeForTest,
} from '@/shared/pendingChatNavigation';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { buildInlineCopilotPayload, NoteInlineCopilotBar } from '../components/NoteInlineCopilotBar';
import { dispatchCompanionPromptToChat, dispatchInlineCopilotIntent, INLINE_COPILOT_SUBMITTED_EVENT } from '../inlineCopilotBridge';

const host = vi.hoisted(() => ({
  create: vi.fn(), resource: vi.fn(), openAssistant: vi.fn(), invoke: vi.fn(), showChat: vi.fn(),
  notify: vi.fn(), send: vi.fn(), submitted: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: host.invoke, convertFileSrc: (s: string) => s }));
vi.mock('@/features/chat/core/session/createSessionWithDefaults', () => ({ createSessionWithDefaults: host.create }));
vi.mock('@/features/chat/resources', () => ({ resourceStoreApi: { createOrReuse: host.resource } }));
vi.mock('@/quick-assistant/window', () => ({ openQuickAssistantWindow: host.openAssistant }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: host.notify }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({ useTauriDragAndDrop: () => ({ isDragging: false, dropZoneProps: {} }) }));
vi.mock('@/hooks/usePdfProcessingProgress', () => ({ usePdfProcessingProgress: vi.fn() }));

const { sessionManager } = await import('@/features/chat');

const note = { noteId: 'note_A', noteTitle: '同名笔记', activeHeading: '过程', selectedText: '等温条件' };
const noop = () => {};
const t = ((key: string) => key) as TFunction;

// Keep the shell handoff, page events, draft lifecycle, stores and textarea real.
// The clock deciding when the chat window mounts belongs to the test.
function Chat({ cold, mounted }: { cold: boolean; mounted: boolean }) {
  const [id, setId] = useState(sessionManager.getCurrentSessionId());
  const currentSessionIdRef = useRef(id);
  const selectionEpochRef = useRef(0);
  const sessionsRef = useRef<ChatSession[]>([]);
  const setCurrentSessionId = useCallback((value: React.SetStateAction<string | null>) => {
    const next = typeof value === 'function' ? value(currentSessionIdRef.current) : value;
    selectionEpochRef.current++;
    currentSessionIdRef.current = next;
    sessionManager.setCurrentSessionId(next);
    setId(next);
  }, []);
  const { createSession, createAnalysisSession } = useSessionLifecycle({
    currentSessionId: id, currentSessionIdRef, selectionEpochRef, sessionsRef, setCurrentSessionId, t,
    setSessions: noop, setIsLoading: noop, setIsInitialLoading: noop, setTotalSessionCount: noop,
    setUngroupedSessionCount: noop, LAST_SESSION_KEY: 'inline-copilot-test',
  });
  useChatPageEvents({
    currentSessionId: id, setCurrentSessionId, selectionEpochRef, createSession, createAnalysisSession,
    isInitialLoading: cold, notesContext: null, t, loadSessions: async () => {}, setSessions: noop,
    canvasSidebarOpen: false, toggleCanvasSidebar: noop, setPendingOpenResource: noop, setOpenApp: noop,
    isSmallScreen: false, setMobileResourcePanelOpen: noop, toggleRightPanel: noop,
    showAttachment: noop, sidebarCollapsed: false, handleSidebarCollapsedChange: noop,
  });
  return id && mounted ? <Composer id={id} /> : null;
}

function Composer({ id }: { id: string }) {
  const store = sessionManager.getOrCreate(id);
  const value = useStore(store, s => s.inputValue);
  const refs = useStore(store, s => s.pendingContextRefs);
  return <InputBarUI
    sessionId={id} inputValue={value} onInputChange={store.getState().setInputValue}
    pendingContextRefs={refs} onSend={host.send} onAbort={noop} isStreaming={false}
    canSend canAbort={false} attachments={[]} panelStates={createDefaultPanelStates()}
    onAddAttachment={noop} onUpdateAttachment={noop} onRemoveAttachment={noop}
    onClearAttachments={noop} onSetPanelState={noop} placeholder="chat input"
  />;
}

function Workspace({ cold = false, mounted = false, desktop = false, noteId = note.noteId } = {}) {
  useCrossFeatureHandoffs(noop, host.showChat, desktop);
  return <>
    <NoteInlineCopilotBar {...note} noteId={noteId} open onClose={noop}
      onSubmitIntent={payload => dispatchInlineCopilotIntent(payload, { noteId })} />
    <Chat cold={cold} mounted={mounted} />
  </>;
}

function submit(value = '把这句写得简洁一些') {
  const input = within(screen.getByTestId('note-inline-copilot-bar')).getByRole('textbox');
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter' });
  return input;
}

let unsubscribe: () => void;

beforeEach(() => {
  unsubscribe = addTypedEventListener(INLINE_COPILOT_SUBMITTED_EVENT, host.submitted);
  host.openAssistant.mockResolvedValue(true);
  host.create.mockImplementation(async opts => ({ ...opts, id: 'fresh', persistStatus: 'active' }));
  host.resource.mockImplementation(async ({ sourceId }) => ({ resourceId: 'ref-' + sourceId, hash: 'hash' }));
  useStudySpaceStore.getState().setActiveSpace(null);
  sessionManager.getOrCreate('old').setState({
    isDataLoaded: true, inputValue: '前一份未发送的文字',
    pendingContextRefs: [{ resourceId: 'other', hash: 'other', typeId: 'note', displayName: note.noteTitle }],
  });
  sessionManager.setCurrentSessionId('old');
});

afterEach(async () => {
  cleanup();
  unsubscribe();
  setWorkbenchHostBridge(null);
  resetChatNavigationHandshakeForTest();
  sessionManager.setCurrentSessionId(null);
  await sessionManager.destroyAll();
  globalSessionDraftLru.clear();
  sessionStorage.clear();
  localStorage.clear();
  for (const mock of Object.values(host)) mock.mockReset();
});

describe('inline note → chat', () => {
  it('confirms Windows line breaks as displayed by the textarea, preserving the original selection snapshot', async () => {
    render(<Workspace mounted />);
    const selectedText = '第一行\r\n第二行\r第三行';
    const payload = buildInlineCopilotPayload({
      ...note, selectedText, instruction: '拆成三点', actionType: 'custom',
    });
    await act(async () => {
      void dispatchInlineCopilotIntent(payload, note);
    });
    await waitFor(() => expect((screen.getByTestId('input-bar-v2-textarea') as HTMLTextAreaElement).value)
      .toContain('第一行\n第二行\n第三行'));
    expect(host.submitted).toHaveBeenCalledOnce();
    expect(JSON.parse(host.resource.mock.calls[0][0].data).text).toBe(selectedText);
    expect(sessionManager.peek('fresh')!.getState().pendingContextRefs).toHaveLength(1);
  });

  it('refuses an acknowledgement for a previous session even if another session has identical text', async () => {
    render(<Workspace />);
    submit();
    await waitFor(() => expect(sessionManager.getCurrentSessionId()).toBe('fresh'));
    const inputValue = sessionManager.peek('fresh')!.getState().inputValue;
    const other = sessionManager.getOrCreate('same-content');
    other.setState({ inputValue, isDataLoaded: true });
    sessionManager.setCurrentSessionId('same-content');
    await act(async () => confirmChatPrefillRender('fresh', inputValue));
    expect(other.getState().pendingContextRefs).toEqual([]);
    expect(host.submitted).not.toHaveBeenCalled();
  });

  it('keeps a namesake and its draft intact, then confirms the new visible composer once', async () => {
    const { rerender } = render(<Workspace cold />);
    const input = submit();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(host.showChat).toHaveBeenCalledOnce());
    expect(peekPendingChatNavigation()).toEqual({ kind: 'new-session' });
    expect(host.submitted).not.toHaveBeenCalled();
    expect(host.openAssistant).not.toHaveBeenCalled();
    expect(input).toHaveValue('把这句写得简洁一些');
    expect(host.resource).toHaveBeenCalledOnce();
    expect(JSON.parse(host.resource.mock.calls[0][0].data)).toEqual({
      text: note.selectedText,
      source: { kind: 'note', title: note.noteTitle, sourceId: note.noteId, locator: 'heading:过程' },
    });
    rerender(<Workspace />);
    await waitFor(() => expect(sessionManager.getCurrentSessionId()).toBe('fresh'));
    expect(host.submitted).not.toHaveBeenCalled();
    expect(sessionManager.peek('old')!.getState()).toMatchObject({
      inputValue: '前一份未发送的文字', pendingContextRefs: [{ resourceId: 'other' }],
    });
    rerender(<Workspace mounted />);
    await waitFor(() => expect(host.submitted).toHaveBeenCalledOnce());
    const textarea = screen.getByTestId('input-bar-v2-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toContain(note.selectedText);
    expect(textarea.value).toContain('把这句写得简洁一些');
    expect(textarea.value).not.toContain('前一份未发送的文字');
    expect(sessionManager.peek('fresh')!.getState()).toMatchObject({
      pendingContextRefs: [{ resourceId: 'ref-note_A', typeId: 'selection' }], messageOrder: [],
    });
    expect(host.send).not.toHaveBeenCalled();
    expect(host.create).toHaveBeenCalledOnce();
    expect(input).toHaveValue('');
  });

  it('reports a failed snapshot in place and retries into an already open empty draft', async () => {
    sessionManager.peek('old')!.setState({
      sessionMetadata: buildHiddenDraftSessionMetadata(null, getDraftSessionScope('chat')),
      inputValue: '', pendingContextRefs: [],
    });
    host.resource.mockRejectedValueOnce(new Error('offline'));
    render(<Workspace mounted />);
    const input = submit();
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(host.showChat).not.toHaveBeenCalled();
    expect(input).toHaveValue('把这句写得简洁一些');
    expect(host.submitted).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(host.submitted).toHaveBeenCalledOnce());
    expect(host.create).not.toHaveBeenCalled();
    expect(host.showChat).toHaveBeenCalledOnce();
    expect(sessionManager.peek('old')!.getState().pendingContextRefs.map(r => r.resourceId)).toEqual(['ref-note_A']);
  });

  it('discards a late snapshot after the learner selects another chat', async () => {
    let finish!: () => void;
    host.resource.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ hash: 'late', resourceId: 'late' });
    }));
    render(<Workspace />);
    const input = submit();
    await waitFor(() => expect(host.resource).toHaveBeenCalledOnce());
    sessionManager.getOrCreate('other').setState({ isDataLoaded: true, inputValue: '还在编辑' });
    sessionManager.setCurrentSessionId('other');
    await act(async () => finish());
    expect(host.showChat).not.toHaveBeenCalled();
    expect(host.submitted).not.toHaveBeenCalled();
    expect(input).toHaveValue('把这句写得简洁一些');
    expect(sessionManager.peek('other')!.getState()).toMatchObject({ inputValue: '还在编辑', pendingContextRefs: [] });
    expect(sessionManager.peek('old')!.getState().pendingContextRefs.map(r => r.resourceId)).toEqual(['other']);
  });

  it('returns the instruction to the user on a superseding navigation during startup', async () => {
    const { rerender } = render(<Workspace cold />);
    const input = submit();
    await waitFor(() => expect(host.showChat).toHaveBeenCalledOnce());
    act(invalidatePendingChatNavigation);
    rerender(<Workspace mounted />);
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(input).toHaveValue('把这句写得简洁一些');
    expect(host.submitted).not.toHaveBeenCalled();
    expect(sessionManager.peek('old')!.getState().inputValue).toBe('前一份未发送的文字');
    expect(host.create).not.toHaveBeenCalled();
  });

  it.each(['immediate', 'late'])('ignores %s replay of a rejected prefill and its acknowledgement', async timing => {
    let old!: PrefillChatInputDetail;
    const stop = addAppEventListener(APP_EVENTS.PREFILL_CHAT_INPUT, detail => { old = detail; });
    try {
      render(<Workspace cold />);
      const input = submit();
      await waitFor(() => expect(host.showChat).toHaveBeenCalledOnce());
      if (timing === 'late') {
        act(invalidatePendingChatNavigation);
        expect(await screen.findByRole('alert')).toBeVisible();
      }
      const other = sessionManager.getOrCreate('other');
      other.setState({ isDataLoaded: true, inputValue: old.content });
      sessionManager.setCurrentSessionId('other');
      act(() => {
        if (timing === 'immediate') invalidatePendingChatNavigation();
        old.onPrefillResult?.(true, 'other');
        dispatchAppEvent(APP_EVENTS.PREFILL_CHAT_INPUT, old);
      });
      expect(await screen.findByRole('alert')).toBeVisible();
      expect(other.getState().pendingContextRefs).toEqual([]);
      expect(peekPendingChatNavigation()).toBeNull();
      expect(host.showChat).toHaveBeenCalledOnce();
      expect(host.submitted).not.toHaveBeenCalled();
      expect(input).toHaveValue('把这句写得简洁一些');
    } finally {
      stop();
    }
  });

  it('rejects a source ID that no longer matches the editor, even with the same title', async () => {
    const payload = buildInlineCopilotPayload({ ...note, instruction: '自测', actionType: 'socratic' });
    render(<Workspace />);
    expect(await dispatchInlineCopilotIntent(payload, { ...note, noteId: 'note_B' })).toBe(false);
    expect(host.resource).not.toHaveBeenCalled();
    expect(host.showChat).not.toHaveBeenCalled();
  });

  it('does not displace a different new chat requested while creating the selection', async () => {
    let finish!: () => void;
    host.resource.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ hash: 'late', resourceId: 'late' });
    }));
    const { rerender } = render(<Workspace cold />);
    const input = submit();
    await waitFor(() => expect(host.resource).toHaveBeenCalledOnce());
    act(() => requestChatNewSession({ content: '另一窗口刚请求的话题' }));
    await act(async () => finish());
    rerender(<Workspace mounted />);
    await waitFor(() => expect(screen.getByTestId('input-bar-v2-textarea')).toHaveValue('另一窗口刚请求的话题'));
    expect(input).toHaveValue('把这句写得简洁一些');
    expect(host.submitted).not.toHaveBeenCalled();
    expect(sessionManager.peek('fresh')!.getState().pendingContextRefs).toEqual([]);
  });

  it('cancels a cold desktop handoff, retries once, and does not write to the secondary composer', async () => {
    const launch = vi.fn(() => 'chat-window');
    setWorkbenchHostBridge({ isEnabled: () => true, launch } as unknown as WorkbenchHostBridge);
    const { rerender } = render(<Workspace desktop cold />);
    const input = submit();
    await waitFor(() => expect(launch).toHaveBeenCalledOnce());
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(peekPendingChatNavigation()).toBeNull();
    expect(input).toHaveValue('把这句写得简洁一些');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
    const other = sessionManager.getOrCreate('separate');
    other.setState({ isDataLoaded: true, inputValue: '窗口二' });
    render(<Composer id="separate" />);
    rerender(<Workspace desktop mounted />);
    await waitFor(() => expect(host.submitted).toHaveBeenCalledOnce());
    expect(host.showChat).not.toHaveBeenCalled();
    expect(host.openAssistant).not.toHaveBeenCalled();
    expect(host.send).not.toHaveBeenCalled();
    expect(other.getState()).toMatchObject({ inputValue: '窗口二', pendingContextRefs: [] });
    expect(sessionManager.peek('fresh')!.getState().pendingContextRefs).toHaveLength(1);
  });

  it('never applies a detached snapshot after switching to a namesake in the same pane', async () => {
    let finish!: () => void;
    host.resource.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ hash: 'late', resourceId: 'late' });
    }));
    const { rerender } = render(<Workspace cold />);
    submit();
    await waitFor(() => expect(host.resource).toHaveBeenCalledOnce());
    rerender(<Workspace noteId="note_B" mounted />);
    const next = within(screen.getByTestId('note-inline-copilot-bar')).getByRole('textbox');
    fireEvent.change(next, { target: { value: '另一篇的指令' } });
    await act(async () => finish());
    expect(host.showChat).not.toHaveBeenCalled();
    expect(next).toHaveValue('另一篇的指令');
    expect(host.submitted).not.toHaveBeenCalled();
    expect(peekPendingChatNavigation()).toBeNull();
  });

  it('times out cleanly with no receiving shell', async () => {
    vi.useFakeTimers();
    try {
      const delivered = dispatchCompanionPromptToChat({ prompt: '不应误报成功' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await delivered).toBe(false);
      expect(sessionManager.peek('old')!.getState().inputValue).toBe('前一份未发送的文字');
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves a newer draft when the receiving store changes before the textarea mounts', async () => {
    const { rerender } = render(<Workspace />);
    const input = submit();
    await waitFor(() => expect(sessionManager.getCurrentSessionId()).toBe('fresh'));
    const target = sessionManager.peek('fresh')!;
    target.getState().setInputValue('已经自己输入了');
    rerender(<Workspace mounted />);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(host.submitted).not.toHaveBeenCalled();
    expect(target.getState()).toMatchObject({ inputValue: '已经自己输入了', pendingContextRefs: [] });
    expect(input).toHaveValue('把这句写得简洁一些');
  });
});
