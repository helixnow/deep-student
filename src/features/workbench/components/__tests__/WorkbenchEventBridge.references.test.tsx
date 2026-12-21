import React from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dispatchContextRefPreview } from '@/features/chat/utils/contextRefPreview';
import { openCardMediaSource } from '@/features/flashcards/library/cardMediaSource';
import {
  dispatchOpenMediaRef, MEDIA_FOCUS_RETRY_DELAYS_MS, PENDING_MEDIA_FOCUS_TTL_MS, takePendingMediaFocus,
} from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { useMediaFocusListener } from '@/features/learning-hub/apps/views/media/useMediaFocusListener';
import { usePdfFocusListener } from '@/features/learning-hub/apps/views/usePdfFocusListener';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { getEventHubDiagnostics } from '../../core/eventHub';
import { workbenchBus } from '../../core/workbenchBus';
import { resetWindowStoreForTests, useWindowStore } from '../../core/windowStore';
import WorkbenchEventBridge from '../WorkbenchEventBridge';

const { invoke, notify, announce, session, changes } = vi.hoisted(() => ({
  changes: new Set<(event: { payload: { type: string; path: string } }) => void>(),
  invoke: vi.fn(), notify: vi.fn(), announce: vi.fn(), session: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: { type: string; path: string } }) => void) => {
    if (name === 'dstu:change') changes.add(handler);
    return () => changes.delete(handler);
  },
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('../../hooks/useWorkbenchA11y', () => ({ announceWorkbench: announce }));
vi.mock('../../apps/chat/newSession', () => ({ launchNewChatSession: vi.fn() }));
vi.mock('../../apps/chat/register', () => ({ CHAT_APP_TYPE_ID: 'chat' }));
vi.mock('@/features/chat/core/session/sessionManager', () => ({ sessionManager: { subscribe: () => () => {}, getCurrentSessionId: session } }));

const store = useWindowStore.getState;
const open = (typeId: string, instanceKey: string) => workbenchBus.launch({ typeId, instanceKey, reason: 'api' })!;
const focused = () => store().windows[store().focusStack.at(-1)!];
const previewIds = () => Object.values(store().windows).filter(w => w.typeId === 'file-preview').map(w => w.instanceKey);
const attach = (id: string) => window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
  detail: { id, type: 'file', title: 'Same title.pdf' },
}));
const pdf = (sourceId: string, pageNumber: number, sourceWindowId?: string) =>
  document.dispatchEvent(new CustomEvent('pdf-ref:open', {
    detail: { sourceId, pageNumber, sourceWindowId, quote: '第二段' },
  }));
const context = (typeId = 'file') => dispatchContextRefPreview({ resourceId: 'res_old', hash: 'hash', typeId });
const tick = async (ms = 2) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
function deferCheck() {
  let finish!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  return (value: unknown) => finish(value);
}

beforeEach(() => {
  vi.useFakeTimers();
  resetWindowStoreForTests({ w: 1440, h: 900 });
  workbenchBus.setEnabled(true);
  invoke.mockResolvedValue({ status: 'active' });
  session.mockReturnValue('session_a');
});
afterEach(() => {
  cleanup();
  workbenchBus.setEnabled(false);
  resetWindowStoreForTests();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('delivers the latest timestamp only to the real file-preview window, including on reuse', async () => {
  const source = open('chat', 'session_a');
  const reader = open('file-preview', 'file_class');
  store().focusWindow(source);
  render(<WorkbenchEventBridge />);
  const study = renderHook(() => useMediaFocusListener({ enabled: true, focusScopeId: 'media-studio', nodeId: 'file_class' }));
  const target = renderHook(() => useMediaFocusListener({ enabled: true, focusScopeId: reader, nodeId: 'file_class' }));
  dispatchOpenMediaRef('file_class', 6, source);
  await tick(200);
  const first = target.result.current[0];
  expect(first?.seconds).toBe(6);
  dispatchOpenMediaRef('file_class', 58, source);
  await tick(60);
  expect(previewIds()).toEqual(['file_class']);
  expect(focused()?.id).toBe(reader);
  expect(study.result.current[0]).toBeNull();
  expect(first?.isStale?.()).toBe(true);
  expect(target.result.current[0]?.seconds).toBe(58);
  act(() => target.result.current[1](target.result.current[0]!.requestId, true));
  await tick(6000);
  expect(target.result.current[0]).toBeNull();
  dispatchOpenMediaRef('file_class', 58, source);
  await tick();
  expect(target.result.current[0]?.seconds).toBe(58);
  expect(study.result.current[0]).toBeNull();
});

it('does not expose the pending timestamp while VFS is checking, and scopes a late cold mount', async () => {
  const source = open('notes', 'note_1');
  render(<WorkbenchEventBridge />);
  const allow = deferCheck();
  dispatchOpenMediaRef('file_class', 33, source);
  expect(takePendingMediaFocus(() => true, 'media-studio')).toBeNull();
  expect(previewIds()).toEqual([]);
  allow({ status: 'active' });
  await tick(6000);
  expect(takePendingMediaFocus(() => true, 'media-studio')).toBeNull();
  expect(takePendingMediaFocus(id => id === 'file_class', focused().id)).toBe(33);
  openCardMediaSource('/course/file_class', 0);
  await tick(6000);
  expect(previewIds()).toEqual(['file_class']);
  expect(takePendingMediaFocus(id => id === 'file_class', focused().id)).toBe(0);
});

it.each([null, { status: 'deleted' }, { deletedAt: '2026-12-01' }, { deleted_at: '2026-12-01' }])(
  'warns once and discards the pending media seek for a missing file %j', async (snapshot) => {
    render(<WorkbenchEventBridge />);
    invoke.mockResolvedValueOnce(snapshot);
    dispatchOpenMediaRef('file_deleted', 12);
    await tick(6000);
    expect(previewIds()).toEqual([]);
    expect(takePendingMediaFocus(() => true)).toBeNull();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(notify.mock.calls[0][1], 'assertive');
    dispatchOpenMediaRef('file_deleted', 27);
    await tick();
    expect(previewIds()).toEqual(['file_deleted']);
    expect(takePendingMediaFocus(() => true, focused().id)).toBe(27);
  },
);

it.each(['close', 'minimize', 'leave-return', 'unmount', 'timeout'])('drops already queued media focus on %s', async reason => {
  const source = open('chat', 'session_a');
  const reader = open('file-preview', 'file_class');
  const bridge = render(<WorkbenchEventBridge />);
  const target = renderHook(() => useMediaFocusListener({ enabled: true, focusScopeId: reader, nodeId: 'file_class' }));
  dispatchOpenMediaRef('file_class', 19, source);
  await tick();
  const queued = target.result.current[0];
  expect(queued?.seconds).toBe(19);
  if (reason === 'close') store().closeWindow(reader);
  if (reason === 'minimize') store().minimizeWindow(reader);
  if (reason === 'leave-return') {
    store().focusWindow(source);
    store().focusWindow(reader);
  }
  if (reason === 'unmount') bridge.unmount();
  await tick(reason === 'timeout' ? PENDING_MEDIA_FOCUS_TTL_MS + 1 : 1000);
  expect(queued?.isStale?.()).toBe(true);
  expect(target.result.current[0]?.requestId).toBe(reason === 'timeout' ? MEDIA_FOCUS_RETRY_DELAYS_MS.length : 1);
  expect(takePendingMediaFocus(() => true, reader)).toBeNull();
});

it('targets only the chosen PDF reader and cancels old page retries and requests on replacement', async () => {
  const reader = open('file-preview', 'tb_class');
  const source = open('chat', 'session_a');
  render(<WorkbenchEventBridge />);
  const target = renderHook(() => usePdfFocusListener({ enabled: true, focusScopeId: reader, nodeId: 'tb_class' }));
  const background = renderHook(() => usePdfFocusListener({ enabled: true, focusScopeId: 'other', nodeId: 'tb_class' }));
  pdf('tb_class', 2, source);
  await tick(200);
  const first = target.result.current[0];
  expect(first).toMatchObject({ pageNumber: 2, quote: '第二段' });
  pdf('tb_class', 9, source);
  await tick(60);
  expect(background.result.current[0]).toBeNull();
  expect(first?.isStale?.()).toBe(true);
  const second = target.result.current[0]!;
  expect(second.pageNumber).toBe(9);
  store().closeWindow(reader);
  open('file-preview', 'tb_class');
  await tick(6000);
  expect(second.isStale?.()).toBe(true);
  expect(target.result.current[0]).toBe(second);
});

it.each(['file', 'selection'])('ignores a late %s context resolution after a newer media citation', async (type) => {
  render(<WorkbenchEventBridge />);
  const resolve = deferCheck();
  context(type);
  dispatchOpenMediaRef('file_recent', 14);
  await tick();
  resolve({ sourceId: 'file_old', data: { source: { kind: 'pdf', sourceId: 'file_old', locator: 'page:5' } } });
  await tick();
  expect(previewIds()).toEqual(['file_recent']);
  expect(notify).not.toHaveBeenCalled();
});

it.each(['attachment', 'media'])('a newer %s also cancels a PDF open already deferred to the next task', async (kind) => {
  render(<WorkbenchEventBridge />);
  pdf('att_old', 10);
  if (kind === 'attachment') attach('att_recent');
  else dispatchOpenMediaRef('file_recent', 8);
  await tick();
  expect(previewIds()).toEqual([kind === 'attachment' ? 'att_recent' : 'file_recent']);
});

it.each(['close', 'closing', 'session', 'focus', 'unmount', 'attachment'])('drops an outstanding check on %s', async reason => {
  const source = open('chat', 'session_a');
  const bridge = render(<WorkbenchEventBridge />);
  const resolve = deferCheck();
  pdf('file_slow', 4, source);
  if (reason === 'close') store().closeWindow(source);
  if (reason === 'closing') store().setWindowTransient(source, 'closing');
  if (reason === 'session') session.mockReturnValue('session_b');
  if (reason === 'focus') open('notes', 'note_active');
  if (reason === 'unmount') bridge.unmount();
  if (reason === 'attachment') attach('att_recent');
  resolve({ status: 'active' });
  await tick();
  expect(previewIds()).toEqual(reason === 'attachment' ? ['att_recent'] : []);
});

it('does not reopen a cached page on lookup failure, and permits a fresh click', async () => {
  const stale = open('file-preview', 'file_read');
  const source = open('chat', 'session_a');
  render(<WorkbenchEventBridge />);
  invoke.mockRejectedValueOnce(new Error('disconnected'));
  attach('file_read');
  await tick();
  expect(focused()?.id).toBe(source);
  expect(notify).toHaveBeenCalledTimes(1);
  attach('file_read');
  await tick();
  expect(focused()?.id).toBe(stale);
});

it.each(['media', 'pdf'])('revokes delivered %s focus across study spaces before the reader is ready', async kind => {
  const reader = open('file-preview', 'file_lesson');
  const source = open('chat-session', 'session_a');
  render(<WorkbenchEventBridge />);
  const options = { enabled: true, focusScopeId: reader, nodeId: 'file_lesson' };
  const media = renderHook(() => useMediaFocusListener(options));
  const page = renderHook(() => usePdfFocusListener(options));
  const click = () => kind === 'media'
    ? dispatchOpenMediaRef('file_lesson', 42, source)
    : pdf('file_lesson', 4, source);
  const current = () => kind === 'media' ? media.result.current[0] : page.result.current[0];
  click();
  await tick();
  const first = current();
  expect(first?.isStale?.()).toBe(false);
  const initial = useStudySpaceStore.getState().activeSpaceId;
  useStudySpaceStore.getState().setActiveSpace('space_other');
  useStudySpaceStore.getState().setActiveSpace(initial);
  expect(first?.isStale?.()).toBe(true);
  await tick(6000);
  expect(current()).toBe(first);
  expect(takePendingMediaFocus(() => true, reader)).toBeNull();
  store().focusWindow(source);
  click();
  await tick();
  expect(current()?.requestId).toBeGreaterThan(first!.requestId);
  expect(current()?.isStale?.()).toBe(false);
});

it.each(['deleted', 'purged'])('does not revive a %s source from a late active snapshot', async type => {
  const source = open('chat-session', 'session_a');
  render(<WorkbenchEventBridge />);
  const resolve = deferCheck();
  dispatchOpenMediaRef('/course/file_live', 8, source);
  await tick();
  expect(changes.size).toBe(1);
  for (const receive of changes) receive({ payload: { type, path: '/files/file_live' } });
  resolve({ status: 'active' });
  await tick();
  expect(focused().id).toBe(source);
  expect(previewIds()).toEqual([]);
  expect(takePendingMediaFocus(() => true)).toBeNull();
  expect(notify).not.toHaveBeenCalled();
  const retry = deferCheck();
  dispatchOpenMediaRef('/course/file_live', 0, source);
  await tick();
  for (const receive of changes) receive({ payload: { type, path: '/files/file_live_other' } });
  retry({ status: 'active' });
  await tick();
  expect(previewIds()).toEqual(['file_live']);
  expect(takePendingMediaFocus(() => true, focused().id)).toBe(0);
});

it('rechecks a cached attachment before focusing it and releases finished lookups', async () => {
  const reader = open('file-preview', 'att_handout');
  const source = open('chat-session', 'session_a');
  render(<WorkbenchEventBridge />);
  invoke.mockResolvedValueOnce({ deletedAt: '2026-12-20' });
  attach('att_handout');
  await tick();
  expect(invoke).toHaveBeenCalledWith('vfs_get_attachment', { attachmentId: 'att_handout' });
  expect(focused().id).toBe(source);
  expect(notify).toHaveBeenCalledOnce();
  expect(getEventHubDiagnostics().find(item => item.eventName === 'dstu:change')).toBeUndefined();
  attach('att_handout');
  await tick();
  expect(focused().id).toBe(reader);
  expect(getEventHubDiagnostics().find(item => item.eventName === 'dstu:change')).toBeUndefined();
});
