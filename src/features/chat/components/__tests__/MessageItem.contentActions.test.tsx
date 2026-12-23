import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { save } from '@tauri-apps/plugin-dialog';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { createChatStore } from '../../core/store/createChatStore';
import type { BackendMessageForRestore, BackendBlockForRestore } from '../../core/types/store';
import '../../plugins/blocks/content';
import { MessageItem } from '../MessageItem';
import FlowTokenDefaultCodeStub from '../renderers/FlowTokenDefaultCodeStub';
import * as Notes from '@/shared/notes';
import { resourceStoreApi } from '../../resources';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn(), open: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/tauriApi', async () => ({
  TauriAPI: { saveTextToFile: (await import('@/utils/settingsApi')).saveTextToFile },
}));
vi.mock('../message/MemoryKernelAttributionPill', () => ({ MemoryKernelAttributionPill: () => null }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));

const notify = vi.mocked(showGlobalNotification);
const clipboard = vi.mocked(writeText);
const dialog = vi.mocked(save);
const ipc = vi.mocked(invoke);
const id = 'msg_sample';
const sessionId = 'sess_sample';
const internal: BackendBlockForRestore[] = [
  { id: 'thinking', messageId: id, type: 'thinking', status: 'success', content: 'private reasoning' },
  { id: 'tool', messageId: id, type: 'mcp_tool', status: 'success', toolName: 'example', content: 'private tool arguments' },
];

function content(text: string, blockId = 'answer'): BackendBlockForRestore {
  return { id: blockId, messageId: id, type: 'content', status: 'success', content: text };
}

function restore(blocks: BackendBlockForRestore[], message: Partial<BackendMessageForRestore> = {}) {
  const store = createChatStore(sessionId);
  store.getState().restoreFromBackend({
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    messages: [
      { id: 'other', role: 'user', timestamp: 1, sessionId, blockIds: ['unrelated'] },
      { id, role: 'assistant', timestamp: 2, sessionId, blockIds: blocks.map(b => b.id), ...message },
    ],
    blocks: [{ ...content('from another message', 'unrelated'), messageId: 'other' }, ...blocks],
  });
  return store;
}

function item(store: ReturnType<typeof restore>, width = 1024, isLatest = true) {
  return (
    <ContainerSizeProvider width={width}>
      <MessageItem store={store} messageId={id} isLatest={isLatest} />
    </ContainerSizeProvider>
  );
}

// Indented Markdown may also have its own code-block Copy control.
const copy = () => screen.getByLabelText('复制', { selector: 'button:not([tabindex="-1"])' });
const more = () => screen.getByRole('button', { name: '更多' });
async function menuAction(name: string) {
  const user = userEvent.setup();
  await user.click(more());
  await user.click(await screen.findByRole('menuitem', { name }));
}

beforeEach(() => {
  vi.clearAllMocks();
  clipboard.mockReset();
  ipc.mockReset();
  dialog.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MessageItem content actions on restored messages', () => {
  it('keeps the exact table range from the paired question separate from answer citations on save', async () => {
    const store = restore([content('单班人数是 48，累计人数是 142。')]);
    const ref = { typeId: 'selection', resourceId: 'res_rows', hash: 'h1', displayName: 'ferry.csv C2:C6' };
    const messageMap = new Map(store.getState().messageMap);
    const user = messageMap.get('other')!;
    messageMap.set('other', {
      ...user, _meta: { ...user._meta, contextSnapshot: { userRefs: [ref], retrievalRefs: [] } },
    });
    store.setState({ messageMap, pendingContextRefs: [{ ...ref, resourceId: 'unsent', displayName: 'private draft' }] });
    const anchorUri = serializeSemanticAnchor({
      kind: 'custom', namespace: 'table', resourceId: 'file_ferry', locator: 'C2:C6', params: { revision: 'v1' },
    });
    const source = { kind: 'document', sourceId: 'file_ferry', locator: 'cells:C2:C6', anchorUri };
    const read = vi.spyOn(resourceStoreApi, 'get').mockResolvedValue({
      type: 'retrieval', hash: 'h1', data: JSON.stringify({ text: '12 27 20 35 48', source }),
    } as never);
    const start = vi.fn();
    const saveNote = vi.spyOn(Notes, 'useSaveAsNoteFlow').mockReturnValue({
      start, isSaving: false, pickerProps: { open: false } as never,
    });
    try {
      render(item(store));
      await menuAction('保存为笔记');
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(read).toHaveBeenCalledExactlyOnceWith('res_rows');
      const request = start.mock.calls[0][0];
      expect(request.origin).toMatchObject({ kind: 'chat', sessionId, messageId: id });
      expect(request.content).toContain('提问时附上的材料');
      expect(request.content).toContain(`[ferry.csv C2:C6](${anchorUri})`);
      expect(request.content).not.toContain('private draft');
    } finally {
      saveNote.mockRestore();
      read.mockRestore();
    }
  });

  it('copies only the body in display order with Markdown spacing intact', async () => {
    const first = '    const x = 42;  ';
    const last = '第二行🙂  ';
    render(item(restore([content(first), ...internal, content(last, 'tail')])));
    const user = userEvent.setup();
    copy().focus();
    await user.keyboard('{Enter}');
    expect(clipboard).toHaveBeenCalledWith(first + '\n' + last);
    expect(notify).toHaveBeenCalledWith('success', '已复制到剪贴板');
    expect(copy().querySelector('.t-icon-swap')).toHaveAttribute('data-state', 'b');
  });

  it.each([360, 1024])('offers no body actions for internal blocks and whitespace at %dpx', async width => {
    render(item(restore([...internal, content(' \n\t')]), width));
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    await userEvent.setup().click(more());
    const menu = within(await screen.findByRole('menu'));
    expect(menu.queryByRole('menuitem', { name: /Markdown|朗读|保存为笔记|存为闪卡|创建待办/ })).toBeNull();
    expect(menu.getByRole('menuitem', { name: '从此处分支' })).toBeEnabled();
    expect(clipboard).not.toHaveBeenCalled();
  });

  it('does not offer body actions when the user message has no editable block', () => {
    render(item(restore([], { role: 'user' })));
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
  });

  it('never offers a fake copy for an empty user bubble', () => {
    // A persisted empty question still has a content block for edit-and-resend.
    render(item(restore([content('')], { role: 'user' })));
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled();
  });

  it('isolates stale block references pointing to another message in the same history', async () => {
    render(item(restore([content('own answer')], { blockIds: ['unrelated', 'answer'] })));
    await userEvent.setup().click(copy());
    expect(clipboard).toHaveBeenCalledWith('own answer');
    expect(screen.queryByText('from another message')).toBeNull();
  });

  it('passes exact body text through the file manager, including code indentation and trailing whitespace', async () => {
    dialog.mockResolvedValue('/sample/chosen.md');
    const body = '    x = 1\n中文 English  ';
    render(item(restore([...internal, content(body)]), 430));
    await menuAction('导出为 Markdown');
    expect(ipc).toHaveBeenCalledWith('save_text_to_file', { path: '/sample/chosen.md', content: body });
    expect(notify).toHaveBeenCalledWith('success', '已导出 Markdown 文件');
  });
});

function versions(second: BackendBlockForRestore[], parallel = false) {
  const meta = parallel ? undefined : { versioned: true, skillSnapshotBefore: {} };
  const variants = [
    { id: 'first', modelId: 'Alpha', blockIds: ['old'], status: 'success' as const, createdAt: 1, meta },
    { id: 'second', modelId: 'Beta', blockIds: second.map(b => b.id), status: 'success' as const, createdAt: 2, meta },
  ];
  return restore([content('first reply', 'old'), ...second], { blockIds: ['old'], activeVariantId: 'second', variants });
}

describe('version and parallel message controls', () => {
  it('can copy the previous answer immediately after copying the selected version', async () => {
    const store = versions([content('second reply')]);
    render(item(store));
    const user = userEvent.setup();
    await user.click(copy());
    await user.click(screen.getByTestId('message-version-prev'));
    expect(store.getState().getDisplayBlockIds(id)).toEqual(['old']);
    await user.click(copy());
    expect(clipboard.mock.calls.map(([text]) => text)).toEqual(['second reply', 'first reply']);
  });

  it.each([360, 1024])('omits message-level copy with a non-text active parallel answer at %dpx', width => {
    render(item(versions(internal, true), width));
    expect(screen.getByRole('button', { name: /复制.*Alpha/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
  });

  it('does not mark another version as copied when a previous request settles late', async () => {
    let finish!: () => void;
    clipboard.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    render(item(versions([content('second reply')])));
    fireEvent.click(copy());
    expect(copy()).toHaveAttribute('aria-busy', 'true');
    expect(copy()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(copy());
    fireEvent.click(screen.getByTestId('message-version-prev'));
    await act(async () => { finish(); });
    expect(copy().querySelector('.t-icon-swap')).toHaveAttribute('data-state', 'a');
    expect(clipboard).toHaveBeenCalledOnce();
  });
});

function speechEngine() {
  class Utterance {
    lang = '';
    onend: (() => void) | null = null;
    onerror: ((event: { error: string }) => void) | null = null;
    constructor(public text: string) {}
  }
  // Some browsers do not dispatch an end event on cancel, or dispatch it late.
  const engine = { speak: vi.fn<(utterance: Utterance) => void>(), cancel: vi.fn() };
  vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
  vi.stubGlobal('speechSynthesis', engine);
  return engine;
}

describe('message read-aloud with the Web Speech adapter', () => {
  it('reads only public blocks, releases Stop immediately and ignores a late end from the old request', async () => {
    const engine = speechEngine();
    render(item(restore([content('你好'), ...internal, content('世界', 'tail')]), 360));
    await menuAction('朗读');
    expect(engine.speak.mock.calls[0]?.[0]).toMatchObject({ text: '你好\n世界', lang: 'zh-CN' });
    engine.cancel.mockClear();
    await menuAction('停止朗读');
    expect(engine.cancel).toHaveBeenCalledOnce();
    await menuAction('朗读');
    expect(engine.speak).toHaveBeenCalledTimes(2);
    await act(async () => { engine.speak.mock.calls[0]![0].onend?.(); });
    await menuAction('停止朗读');
    expect(engine.cancel).toHaveBeenCalledTimes(3);
  });

  it('stops the old version before reading its replacement and stops again on unmount', async () => {
    const engine = speechEngine();
    const view = render(item(versions([content('second answer')])));
    await menuAction('朗读');
    expect(engine.speak.mock.calls[0]?.[0]).toMatchObject({ text: 'second answer', lang: 'en-US' });
    engine.cancel.mockClear();
    fireEvent.click(screen.getByTestId('message-version-prev'));
    expect(engine.cancel).toHaveBeenCalledOnce();
    await menuAction('朗读');
    expect(engine.speak.mock.calls[1]?.[0].text).toBe('first reply');
    engine.cancel.mockClear();
    view.unmount();
    expect(engine.cancel).toHaveBeenCalledOnce();
  });

  it('resets after a failure and allows a second attempt', async () => {
    const engine = speechEngine();
    render(item(restore([content('retry speech')])));
    await menuAction('朗读');
    await act(async () => { engine.speak.mock.calls[0]![0].onerror?.({ error: 'synthesis-failed' }); });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('error', expect.any(String), expect.any(String));
    await menuAction('朗读');
    expect(engine.speak).toHaveBeenCalledTimes(2);
    await act(async () => { engine.speak.mock.calls[1]![0].onend?.(); });
  });
});

describe('delivery, failures and retries', () => {
  it('reports a denied clipboard once, keeps keyboard focus and retries', async () => {
    const user = userEvent.setup();
    const webWrite = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    const fallback = document.execCommand;
    document.execCommand = vi.fn(() => false);
    try {
      render(item(restore([content('retry copy')])));
      clipboard.mockRejectedValueOnce(new Error('denied'));
      ipc.mockRejectedValueOnce(new Error('denied'));
      copy().focus();
      await user.keyboard('{Enter}');
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('error', '复制失败，请重试');
      expect(copy().querySelector('.t-icon-swap')).toHaveAttribute('data-state', 'a');
      expect(copy()).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(clipboard).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenLastCalledWith('success', '已复制到剪贴板');
    } finally {
      webWrite.mockRestore();
      document.execCommand = fallback;
    }
  });

  it.each(['web', 'ios'])('only promises a download request on %s', async platform => {
    if (platform === 'web') vi.stubGlobal('__DS_WEBUI__', true);
    else vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'ios' });
    const create = vi.fn(() => 'blob:local');
    vi.stubGlobal('URL', class extends URL { static createObjectURL = create; });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      render(item(restore([content('# 文件\n\n内容')])));
      await menuAction('导出为 Markdown');
      expect(click).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledWith('info', '已请求下载 文件.md，请在下载列表中确认。');
    } finally {
      click.mockRestore();
    }
  });

  it.each([
    ['.hidden', 'hidden.md'],
    ['con', '_con.md'],
    ['a\u202eb', 'a_b.md'],
    ['x'.repeat(79) + '🙂', 'x'.repeat(79) + '🙂.md'],
  ])('uses a valid non-hidden Markdown file name for %s', async (title, expected) => {
    dialog.mockResolvedValue(null);
    render(item(restore([content('# ' + title)])));
    await menuAction('导出为 Markdown');
    expect(dialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: expected }));
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('live changes while message actions are mounted', () => {
  it('keeps a failed textless version navigable without publishing the internal progress', async () => {
    const store = versions([...internal, { ...content(''), status: 'error', error: 'offline' }]);
    render(item(store));
    expect(screen.getByText('offline')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    fireEvent.click(screen.getByTestId('message-version-prev'));
    await userEvent.setup().click(copy());
    expect(clipboard).toHaveBeenCalledWith('first reply');
  });

  it('tracks a selected answer that rolls back after a rejected persistence request', async () => {
    const store = versions([content('persisted')]);
    const sync = vi.fn(async () => { throw new Error('offline'); });
    store.getState().setSwitchVariantCallback(sync);
    render(item(store, 360));
    fireEvent.click(screen.getByTestId('message-version-prev'));
    await userEvent.setup().click(copy());
    await waitFor(() => expect(store.getState().getDisplayBlockIds(id)).toEqual(['answer']));
    expect(sync).toHaveBeenCalledOnce();
    await userEvent.setup().click(copy());
    expect(clipboard.mock.calls.map(([text]) => text)).toEqual(['first reply', 'persisted']);
  });

  it('lifts the bar on a partially visible message and closes it when a wheel scroll moves the row away', () => {
    const { container } = render(
      <div data-slot="message-list">
        <div role="region">{item(restore([content('Short answer')]), 480)}</div>
      </div>
    );
    const list = container.querySelector<HTMLElement>('[data-slot="message-list"]')!;
    list.style.setProperty('--chat-input-overlap', '96px');
    list.getBoundingClientRect = () => new DOMRect(0, 160, 480, 490);
    const bar = container.querySelector<HTMLElement>('[data-slot="message-touch-action-bar"]')!;
    let top = 544;
    bar.parentElement!.getBoundingClientRect = () => new DOMRect(0, top, 480, 140);
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(container.querySelector('.message')!, { pointerType: 'pen', isPrimary: true });
      act(() => { vi.advanceTimersByTime(610); });
      expect(bar.dataset.open).toBe('true');
      expect(bar.style.getPropertyValue('--chat-action-space')).toBe('10px');
      top = 800;
      fireEvent.scroll(screen.getByRole('region'));
      expect(bar.dataset.open).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a pen hold on the inner code scrollbar but still allows a hold on code text', () => {
    const { container } = render(item(restore([content('Long response')]), 480));
    const slot = document.createElement('div');
    container.querySelector('.message-content')!.appendChild(slot);
    render(<FlowTokenDefaultCodeStub className="language-text">{'x'.repeat(160)}</FlowTokenDefaultCodeStub>, { container: slot });
    const pre = slot.querySelector('pre')!;
    Object.defineProperties(pre, { clientWidth: { value: 442 }, scrollWidth: { value: 900 } });
    const toolbar = () => screen.queryByRole('toolbar', { name: '消息快捷操作' });
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(pre, { pointerType: 'pen', isPrimary: true });
      act(() => { vi.advanceTimersByTime(610); });
      expect(toolbar()).toBeNull();
      fireEvent.pointerUp(pre);
      fireEvent.pointerDown(pre.querySelector('code')!, { pointerType: 'pen', isPrimary: true });
      act(() => { vi.advanceTimersByTime(610); });
      expect(toolbar()).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['markdown', 'tool output'])('keeps the narrow message toolbar closed during %s horizontal scrolling', (kind) => {
    const { container } = render(item(restore([content('| First | Second |\n|---|---|\n| One | Two |')]), 480));
    const scroller = container.querySelector('.table-scroll-area')!;
    if (kind === 'tool output') {
      // ToolOutputView renders a plain overflow wrapper without markdown attributes.
      scroller.removeAttribute('data-native-scrollbars');
      scroller.removeAttribute('data-orientation');
      scroller.className = 'overflow-x-auto';
      Object.defineProperties(scroller, { clientWidth: { value: 448 }, scrollWidth: { value: 773 } });
    }
    const cell = within(scroller as HTMLElement).getByText('One');
    const toolbar = () => screen.queryByRole('toolbar', { name: '消息快捷操作' });
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(scroller, { pointerType: 'pen' });
      act(() => { vi.advanceTimersByTime(610); });
      expect(toolbar()).toBeNull();
      fireEvent.pointerDown(cell, { pointerType: 'touch' });
      fireEvent.scroll(scroller);
      act(() => { vi.advanceTimersByTime(610); });
      expect(toolbar()).toBeNull();
      fireEvent.pointerDown(cell, { pointerType: 'touch' });
      act(() => { vi.advanceTimersByTime(610); });
      expect(toolbar()).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides a still running answer in the long-press toolbar and permits copying the stopped partial', async () => {
    const store = restore([content('first chunk')]);
    store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: id, activeBlockIds: new Set(['answer']) });
    const { container } = render(item(store, 360));
    const row = container.querySelector('.message.assistant')!;
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(row, { pointerType: 'touch', clientX: 40, clientY: 30 });
      act(() => { vi.advanceTimersByTime(610); });
      expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
      expect(screen.queryByRole('button', { name: '保存为笔记' })).toBeNull();
      fireEvent.keyDown(document, { key: 'Escape' });
      act(() => {
        store.setState(state => ({
          sessionStatus: 'idle', activeBlockIds: new Set(), currentStreamingMessageId: null,
          blocks: new Map(state.blocks).set('answer', {
            ...state.blocks.get('answer')!, content: 'newest partial  ', aborted: true,
          }),
        }));
      });
      expect(screen.getByTestId('chat-continue-generation')).toBeEnabled();
      fireEvent.pointerDown(row, { pointerType: 'touch', clientX: 40, clientY: 30 });
      act(() => { vi.advanceTimersByTime(610); });
      const bar = screen.getByRole('toolbar', { name: '消息快捷操作' });
      await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: '复制' })); });
      expect(clipboard).toHaveBeenCalledWith('newest partial  ');
      act(() => { vi.advanceTimersByTime(905); });
      expect(screen.queryByRole('toolbar', { name: '消息快捷操作' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps historical actions available during the next turn and re-reads changed content on invocation', async () => {
    const store = restore([...internal, content('')]);
    store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: 'next' });
    render(item(store, 740, false));
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    function update(text: string) {
      act(() => {
        store.setState(state => ({
          blocks: new Map(state.blocks).set('answer', { ...state.blocks.get('answer')!, content: text }),
        }));
      });
    }
    update('visible');
    expect(copy()).toBeEnabled();
    update('replacement');
    await userEvent.setup().click(copy());
    expect(clipboard).toHaveBeenCalledWith('replacement');
    update(' ');
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
  });

  it('does not hide the previous answer behind the loading state of an unrelated turn', () => {
    const store = versions([]);
    store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: 'next' });
    render(item(store, 430, false));
    fireEvent.click(screen.getByTestId('message-version-prev'));
    expect(screen.getByText('first reply')).toBeInTheDocument();
    expect(copy()).toBeEnabled();
  });

  it('respects the display-only mask on user messages without altering their stored or copied text', async () => {
    const text = '示例 sk-' + 'a'.repeat(24);
    const store = restore([content(text)], { role: 'user' });
    render(item(store));
    expect(screen.getByRole('button', { name: '显示原文' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText(text)).toBeNull();
    await userEvent.setup().click(copy());
    expect(clipboard).toHaveBeenCalledWith(text);
    expect(store.getState().blocks.get('answer')?.content).toBe(text);
    expect(screen.queryByText(text)).toBeNull();
  });

  it('does not cancel the newer message when a different reader unmounts', async () => {
    const engine = speechEngine();
    const a = render(item(restore([content('A')])));
    await menuAction('朗读');
    const b = render(item(restore([content('B')])));
    const user = userEvent.setup();
    await user.click(within(b.container).getByRole('button', { name: '更多' }));
    await user.click(await screen.findByRole('menuitem', { name: '朗读' }));
    expect(engine.speak.mock.calls[1]?.[0].text).toBe('B');
    engine.cancel.mockClear();
    a.unmount();
    await act(async () => { engine.speak.mock.calls[0]![0].onend?.(); });
    expect(engine.cancel).not.toHaveBeenCalled();
    await menuAction('停止朗读');
    expect(engine.cancel).toHaveBeenCalledOnce();
  });
});

describe('message delivery across platforms', () => {
  it('keeps the selected parallel answer through Android cancel, denial and a successful retry', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    const answer = '# 版本二\n\n' + '较长的一段中文与 English 🙂'.repeat(80) + '  ';
    const store = versions([...internal, content(answer)], true);
    render(item(store, 430));
    const writes: string[] = [];
    ipc.mockImplementation(async (command, args) => {
      if (command !== 'mobile_save_document') return;
      writes.push(new TextDecoder().decode(args as Uint8Array));
      if (writes.length === 1) return null;
      if (writes.length === 2) throw new Error('permission denied');
      return { method: 'saf', path: 'content://sample/document/2' };
    });
    await menuAction('导出为 Markdown');
    expect(notify).not.toHaveBeenCalled();
    await menuAction('导出为 Markdown');
    expect(notify).toHaveBeenCalledWith('error', 'permission denied', '导出失败');
    await menuAction('导出为 Markdown');
    expect(notify).toHaveBeenLastCalledWith('success', '已导出 Markdown 文件');
    expect(writes).toEqual([answer, answer, answer]);
    expect(dialog).not.toHaveBeenCalled();
  });

  it('pins the export to the answer chosen at click time even when the user navigates away', async () => {
    let finish!: (path: string) => void;
    dialog.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
    const view = render(item(versions([content('second reply')])));
    await menuAction('导出为 Markdown');
    fireEvent.click(screen.getByTestId('message-version-prev'));
    expect(screen.getByText('first reply')).toBeInTheDocument();
    view.unmount();
    await act(async () => { finish('/sample/second.md'); });
    expect(ipc).toHaveBeenCalledWith('save_text_to_file', { path: '/sample/second.md', content: 'second reply' });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('reports a missing save location as an error', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    render(item(restore([content('text')])));
    ipc.mockImplementation(async command => command === 'mobile_save_document' ? { path: '  ' } : null);
    await menuAction('导出为 Markdown');
    expect(notify).toHaveBeenCalledWith('error', '未能确认文件保存位置。', '导出失败');
  });

  it('can copy the same row again after another message replaced the clipboard', async () => {
    const user = userEvent.setup();
    const a = render(item(restore([content('A')])));
    const b = render(item(restore([content('B')])));
    for (const view of [a, b, a]) {
      await user.click(within(view.container).getByRole('button', { name: '复制' }));
    }
    expect(clipboard.mock.calls.map(([text]) => text)).toEqual(['A', 'B', 'A']);
  });
});
