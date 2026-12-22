import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MediaCitationBadge } from '@/features/chat/components/MediaCitationBadge';
import { registerChatMessageListScrollHandle } from '@/features/chat/components/messageListScrollRegistry';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { useSelectionTargetSessionId } from '@/shared/selection/SelectionTargetSessionContext';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { resolveChatPreviewSource } from '@/utils/sourceWindowId';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { registerWorkspaceHost, setWorkspaceActiveResource } from '../../apps/notes/workspaceRegistry';
import { notesAppDefinition } from '../../apps/notes/register';
import { appRegistry } from '../../core/appRegistry';
import { resetWindowStoreForTests, useWindowStore } from '../../core/windowStore';
import { workbenchBus } from '../../core/workbenchBus';
import { useChatPreviewOrigins } from '../../core/chatPreviewOrigin';
import { WindowShell } from '../WindowShell';
import { WorkbenchEventBridge } from '../WorkbenchEventBridge';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (url: string) => url }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('../../apps/files/resourceSync', () => ({ startResourceSync: vi.fn() }));

const state = useWindowStore.getState;
const launch = (typeId: string, instanceKey?: string) =>
  workbenchBus.launch({ typeId, instanceKey, reason: 'api' })!;
const visibleWindow = () => state().focusStack.at(-1)!;
const cleanups: Array<() => void> = [];
const chat = (windowId: string, sessionId = 'shared', messageId = 'msg_42') => ({
  sourceWindowId: windowId,
  sourceSessionId: sessionId,
  sourceMessageId: messageId,
});
function list(windowId: string, sessionId = 'shared') {
  const scroll = vi.fn(async (_id: string, _signal?: AbortSignal) => ({ status: 'scrolled' as const }));
  cleanups.push(registerChatMessageListScrollHandle(sessionId, { windowId, scrollToMessage: scroll }));
  return scroll;
}
function Target() {
  return <output data-testid="target">{useSelectionTargetSessionId() ?? 'none'}</output>;
}
function reader(id = visibleWindow()) {
  return render(<WindowShell windowId={id}><Target /></WindowShell>);
}
function openAttachment(origin: ReturnType<typeof chat>) {
  return act(async () => {
    window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
      detail: { type: 'file', id: 'file_material', ...origin },
    }));
  });
}

beforeEach(() => {
  resetWindowStoreForTests({ w: 1500, h: 1000 });
  workbenchBus.setEnabled(true);
  sessionManager.setCurrentSessionId('shared');
  invoke.mockResolvedValue({ status: 'active' });
  render(<WorkbenchEventBridge />);
});

afterEach(() => {
  cleanup();
  cleanups.splice(0).forEach(off => off());
  workbenchBus.setEnabled(false);
  sessionManager.setCurrentSessionId(null);
  useStudySpaceStore.getState().setActiveSpace(null);
  resetWindowStoreForTests();
  vi.clearAllMocks();
});

it('opens a media citation and returns only to its detached chat, even if the main list mounted last', async () => {
  const main = launch('chat', 'shared');
  const detached = launch('chat-session', 'shared');
  const detachedScroll = list(detached);
  const mainScroll = list(main);
  const message = render(
    <div data-window-id={detached} data-wb-chat-session="shared">
      <div data-chat-message-id="msg_42">
        <MediaCitationBadge resourceId="file_talk" seconds={12} />
      </div>
    </div>,
  );
  await act(async () => { fireEvent.click(message.getByRole('button')); });
  expect(state().windows[visibleWindow()]?.instanceKey).toBe('file_talk');
  reader();
  expect(screen.getByTestId('target')).toHaveTextContent('shared');
  fireEvent.click(screen.getByRole('button', { name: '回到提问' }));
  await waitFor(() => expect(detachedScroll).toHaveBeenCalledWith('msg_42', expect.any(AbortSignal)));
  expect(visibleWindow()).toBe(detached);
  expect(mainScroll).not.toHaveBeenCalled();
});

it('waits for the exact list to wake up, then cancels a pending return when the user leaves', async () => {
  const main = launch('chat', 'shared');
  const detached = launch('chat-session', 'shared');
  await openAttachment(chat(detached));
  const id = visibleWindow();
  reader(id);
  const back = () => fireEvent.click(screen.getByRole('button', { name: '回到提问' }));
  back();
  const otherCopy = list(main);
  expect(otherCopy).not.toHaveBeenCalled();
  act(() => state().focusWindow(id));
  const expected = list(detached);
  expect(expected).not.toHaveBeenCalled();
  back();
  await waitFor(() => expect(expected).toHaveBeenCalledTimes(1));
  expect(otherCopy).not.toHaveBeenCalled();
});

it('updates the owner when the same document is reopened, and clears it for a standalone launch', async () => {
  const first = launch('chat', 'shared');
  const second = launch('chat-session', 'other');
  await openAttachment(chat(second, 'other'));
  const id = visibleWindow();
  reader(id);
  expect(screen.getByTestId('target')).toHaveTextContent('other');
  act(() => state().focusWindow(first));
  await openAttachment(chat(first));
  expect(visibleWindow()).toBe(id);
  expect(screen.getByTestId('target')).toHaveTextContent('shared');
  act(() => { launch('file-preview', 'file_material'); });
  expect(screen.getByTestId('target')).toHaveTextContent('none');
  expect(screen.queryByRole('button', { name: '回到提问' })).toBeNull();
});

it('does not open a late attachment after the original conversation has changed', async () => {
  const main = launch('chat', 'shared');
  const oldClick = chat(main);
  act(() => sessionManager.setCurrentSessionId('another'));
  await openAttachment(oldClick);
  expect(visibleWindow()).toBe(main);
  expect(Object.keys(state().windows)).toEqual([main]);
});

it.each(['session', 'close', 'space'])('forgets the original target on a %s change', async reason => {
  const main = launch('chat', 'shared');
  await openAttachment(chat(main));
  reader();
  expect(screen.getByTestId('target')).toHaveTextContent('shared');
  act(() => {
    if (reason === 'session') sessionManager.setCurrentSessionId('another');
    if (reason === 'close') state().closeWindow(main);
    if (reason === 'space') useStudySpaceStore.getState().setActiveSpace('space_b');
  });
  expect(screen.getByTestId('target')).toHaveTextContent('none');
  expect(screen.queryByRole('button', { name: '回到提问' })).toBeNull();
});

it('shows the return only in the actual note tab', async () => {
  if (!appRegistry.get('notes')) {
    appRegistry.register(notesAppDefinition);
    cleanups.push(() => { appRegistry.unregister('notes', notesAppDefinition); });
  }
  const notes = launch('notes');
  cleanups.push(registerWorkspaceHost(notes, { openResource: vi.fn() }));
  const owner = launch('chat', 'shared');
  await act(async () => {
    window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
      detail: { type: 'note', id: 'note_material', ...chat(owner) },
    }));
  });
  expect(visibleWindow()).toBe(notes);
  reader(notes);
  expect(screen.getByTestId('target')).toHaveTextContent('shared');
  act(() => setWorkspaceActiveResource(notes, { type: 'note', id: 'note_another' }));
  expect(screen.getByTestId('target')).toHaveTextContent('none');
  act(() => setWorkspaceActiveResource(notes, { type: 'note', id: 'note_material' }));
  expect(screen.getByTestId('target')).toHaveTextContent('shared');
});

it('scopes a deferred table reveal to the newly opened workbench reader', async () => {
  const owner = launch('chat', 'shared');
  const anchor = { kind: 'custom', namespace: 'table', resourceId: 'file_table', locator: 'C2:C6' } as const;
  const source = { kind: 'document', sourceId: anchor.resourceId, anchorUri: serializeSemanticAnchor(anchor), locator: 'cells:C2:C6' };
  const other = vi.fn(() => true);
  const target = vi.fn(() => true);
  const anchors = getAppKernel().anchors;
  cleanups.push(anchors.registerAnchorRevealHandler('custom', {
    scopeId: 'other', canHandle: () => 'exact-focused', reveal: other,
  }));
  invoke.mockResolvedValueOnce({ data: JSON.stringify({ source, text: '142' }) });
  document.dispatchEvent(new CustomEvent('context-ref:preview', {
    detail: { typeId: 'selection', resourceId: 'res_snapshot', ...chat(owner) },
  }));
  await waitFor(() => expect(state().windows[visibleWindow()]?.instanceKey).toBe('file_table'));
  const id = visibleWindow();
  expect(useChatPreviewOrigins.getState()[id]).toMatchObject({ windowId: owner, sessionId: 'shared' });
  cleanups.push(anchors.registerAnchorRevealHandler('custom', {
    scopeId: id, canHandle: () => 'exact-mounted', reveal: target,
  }));
  await waitFor(() => expect(target).toHaveBeenCalledWith(anchor, expect.anything()));
  expect(other).not.toHaveBeenCalled();
  expect(Object.keys(state().windows)).toHaveLength(2);
});

it('reads the enclosing message without inventing an origin outside a chat', () => {
  const { getByText } = render(
    <div data-wb-window-id="detached" data-wb-chat-session="shared">
      <div data-chat-message-id="msg_42"><span>source</span></div>
    </div>,
  );
  expect(resolveChatPreviewSource(getByText('source'))).toEqual(chat('detached'));
  expect(resolveChatPreviewSource(document.body)).toEqual({});
});
