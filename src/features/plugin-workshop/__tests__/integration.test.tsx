import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UiKernel, defineUiPlugin } from '@/ui-kernel/kernel';
import { UiKernelProvider } from '@/ui-kernel/react';
import { McpToolBlockComponent } from '@/features/chat/plugins/blocks/mcpTool';
import type { Block } from '@/features/chat/core/types/block';
import { createWorkshopIntegration } from '../integration';
import type { WorkshopAdapter, WorkshopItem } from '../types';

vi.mock('react-i18next', async () => (await import('../../plugin-manager/__tests__/i18nMock')).i18nMock());

const item: WorkshopItem = { id: 'workshop.one', proposalId: 'work-1', revision: 5, name: '真实状态标题', version: '1', capabilities: ['在插件自己的数据目录里保存数据'], changes: ['增加复习入口'], trust: 'full', phase: 'ready', sessionId: 'chat-a' };
function fixture(items: WorkshopItem[] = [item]) {
  const unsubscribe = vi.fn();
  const adapter: WorkshopAdapter = { list: vi.fn().mockResolvedValue(items), get: vi.fn(), act: vi.fn().mockResolvedValue({ item: { ...item, phase: 'installed' } }), subscribe: vi.fn(() => unsubscribe) };
  const sessions = {
    bindSession: vi.fn().mockResolvedValue(undefined), create: vi.fn().mockResolvedValue({ id: 'new-session' }), activateSkill: vi.fn().mockResolvedValue(true),
    navigate: vi.fn(), prefill: vi.fn(), focus: vi.fn(), exists: vi.fn().mockResolvedValue(true), setEditing: vi.fn(),
  };
  const reportError = vi.fn();
  return { adapter, sessions, reportError, unsubscribe, integration: createWorkshopIntegration({ adapter, sessions, reportError }) };
}

async function mountCard(f: ReturnType<typeof fixture>, sessionId = 'chat-a', extra: Record<string, unknown> = {}) {
  const kernel = new UiKernel();
  await kernel.install(defineUiPlugin({ meta: { id: 'example.workshop-ui' }, apply(ctx) {
    ctx.ui.contribute('chat.toolResults', { id: 'confirmation', key: 'dstu_plugin_propose_install', value: f.integration.toolResult });
  } }));
  const block = { id: 'b1', type: 'mcp_tool', status: 'success', messageId: 'm1', toolName: 'builtin-dstu_plugin_propose_install', toolInput: {}, toolOutput: { result: { kind: 'dstu-plugin-workshop', id: 'work-1', title: '过期工具输出', state: 'pending-confirmation', ...extra } }, startedAt: 1, endedAt: 701 } as Block;
  const store = { getState: () => ({ sessionId }) } as never;
  const view = render(<UiKernelProvider kernel={kernel}><McpToolBlockComponent block={block} store={store} /></UiKernelProvider>);
  return { kernel, view };
}

describe('workshop composition (real UI slot, adapter doubles)', () => {
  it('keeps a failed binding visible and only prefills the target conversation after a successful retry', async () => {
    const f = fixture([{ ...item, phase: 'installed' }]);
    vi.mocked(f.adapter.act).mockRejectedValueOnce(new Error('WORKSHOP_CONFLICT: outdated binding'));
    const { kernel, view } = await mountCard(f, 'chat-b', { bindRequired: true });
    const bind = await screen.findByTestId('workshop-bind-here');
    await act(async () => { fireEvent.click(bind); });
    expect(f.sessions.prefill).not.toHaveBeenCalled();
    expect(f.sessions.focus).not.toHaveBeenCalled();
    expect(screen.getByTestId('workshop-error')).toHaveAttribute('data-error-key', 'conflict');
    fireEvent.click(bind);
    await waitFor(() => expect(f.sessions.prefill).toHaveBeenCalledTimes(1));
    expect(f.sessions.focus).toHaveBeenCalledWith('chat-b');
    expect(screen.queryByTestId('workshop-error')).toBeNull();
    view.unmount();
    await act(async () => { await kernel.dispose(); });
  });

  it('F19: a work of another conversation shows 「在这个对话里修改『X』」; the click binds it here and prefills the composer', async () => {
    const f = fixture([{ ...item, phase: 'installed', sessionId: 'chat-a' }]);
    const { kernel } = await mountCard(f, 'chat-b', { bindRequired: { sessionId: 'chat-b' } });
    fireEvent.click(await screen.findByRole('button', { name: '在这个对话里修改『真实状态标题』' }));
    await waitFor(() => expect(f.adapter.act).toHaveBeenCalledWith('bind', expect.objectContaining({ proposalId: 'work-1' }), { sessionId: 'chat-b' }));
    await waitFor(() => expect(f.sessions.prefill).toHaveBeenCalledWith('chat-b', '把『真实状态标题』改成：'));
    expect(screen.queryByRole('button', { name: '安装' })).toBeNull();
    await act(async () => { await kernel.dispose(); });
  });

  it('renders through the tool result slot, shows the workshop stage in the header, reconciles persisted output', async () => {
    const f = fixture();
    const { kernel, view } = await mountCard(f);
    await screen.findByText('真实状态标题');
    expect(screen.queryByText('过期工具输出')).toBeNull();
    // The header says what the card waits for, not "done + 700ms".
    expect(screen.getByTestId('workshop-tool-stage').textContent).toBe('等你确认');
    expect(screen.queryByText('700ms')).toBeNull();
    expect(screen.queryByText('0.7s')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '安装' }));
    await waitFor(() => expect(f.adapter.act).toHaveBeenCalledWith('confirm', item));
    await waitFor(() => expect(screen.getByTestId('workshop-tool-stage').textContent).toBe('已安装'));
    view.unmount();
    expect(f.unsubscribe).toHaveBeenCalled();
    await act(async () => { await kernel.dispose(); });
  });

  it('「让 AI 改」 on the chat card stays in this conversation: prefill 把『<名>』改成： and focus', async () => {
    const f = fixture([{ ...item, phase: 'installed' }]);
    const { kernel } = await mountCard(f, 'chat-a');
    fireEvent.click(await screen.findByRole('button', { name: '让 AI 改' }));
    await waitFor(() => expect(f.sessions.prefill).toHaveBeenCalledWith('chat-a', '把『真实状态标题』改成：'));
    await waitFor(() => expect(f.sessions.focus).toHaveBeenCalledWith('chat-a'));
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.sessions.navigate).not.toHaveBeenCalled();
    await act(async () => { await kernel.dispose(); });
  });

  it('manager 「让 AI 改」 reopens the owning conversation with the sentence and a 正在修改 strip', async () => {
    const f = fixture([{ ...item, phase: 'installed' }]);
    f.integration.workshop.onModify('workshop.one');
    await waitFor(() => expect(f.sessions.navigate).toHaveBeenCalledWith('chat-a'));
    expect(f.sessions.setEditing).toHaveBeenCalledWith('chat-a', '正在修改：真实状态标题 v1');
    expect(f.sessions.prefill).toHaveBeenCalledWith('chat-a', '把『真实状态标题』改成：');
    expect(f.sessions.create).not.toHaveBeenCalled();
  });

  it('manager 「让 AI 改」 opens a new bound conversation when the owner is gone', async () => {
    const f = fixture([{ ...item, phase: 'installed' }]);
    f.sessions.exists.mockResolvedValue(false);
    f.integration.workshop.onModify('workshop.one');
    await waitFor(() => expect(f.sessions.navigate).toHaveBeenCalledWith('new-session'));
    expect(f.sessions.bindSession).toHaveBeenCalledWith('work-1', 5, 'new-session');
    expect(f.sessions.prefill).toHaveBeenCalledWith('new-session', '把『真实状态标题』改成：');
    expect(f.sessions.setEditing).toHaveBeenCalledWith('new-session', '正在修改：真实状态标题 v1');
  });

  it('manager callbacks create fresh sessions without generating; rejects modifying non-managed packages', async () => {
    const f = fixture();
    f.integration.workshop.onCreate();
    await waitFor(() => expect(f.sessions.navigate).toHaveBeenCalledWith('new-session'));
    expect(f.adapter.act).not.toHaveBeenCalled();
    f.integration.workshop.onModify('outside-package');
    await waitFor(() => expect(f.reportError).toHaveBeenCalledWith(expect.stringContaining('WORKSHOP_ONLY_MANAGED')));
    expect(f.sessions.create).toHaveBeenCalledTimes(1);
  });

  it('the manager uninstalls workshop works through the workshop and sees what waits for the user', async () => {
    const f = fixture([{ ...item, phase: 'installed' }, { ...item, id: 'workshop.two', proposalId: 'work-2', name: '等确认', phase: 'ready' }]);
    await f.integration.workshop.onUninstall('workshop.one');
    expect(f.adapter.act).toHaveBeenCalledWith('undo', expect.objectContaining({ id: 'workshop.one' }));
    await expect(f.integration.workshop.pending()).resolves.toEqual([{ pluginId: 'workshop.two', name: '等确认', phase: 'ready' }]);
  });

  it('my creations exposes an installation confirmation after leaving the chat', async () => {
    const f = fixture();
    render(f.integration.workshop.creations);
    const confirm = await screen.findByRole('button', { name: '安装' });
    fireEvent.click(confirm);
    await waitFor(() => expect(f.adapter.act).toHaveBeenCalledWith('confirm', item));
  });
});

describe('工坊创作记录 reads as one thing', () => {
  it('explanation first, each work once: waiting as a card, uninstalled as a row, installed not repeated', async () => {
    const f = fixture([
      { ...item, name: '每日单词', phase: 'ready' },
      { ...item, id: 'workshop.two', proposalId: 'work-2', name: '公式速查', phase: 'installed' },
      { ...item, id: 'workshop.three', proposalId: 'work-3', name: '旧口诀', phase: 'undone' },
    ]);
    const view = render(f.integration.workshop.creations);
    await screen.findByRole('button', { name: '安装' });
    const section = view.getByTestId('workshop-creations-section');
    const text = section.textContent ?? '';
    expect(text.indexOf('等你确认、正在做的作品会在这里')).toBe(0);
    expect(text.match(/每日单词/g)).toHaveLength(1);
    expect(text).not.toContain('公式速查');
    expect(screen.getByRole('button', { name: '恢复' })).toBeInTheDocument();
    expect(text).toContain('旧口诀');
  });
});


describe('standalone workshop creations', () => {
  it('offers a retry instead of an empty list if the initial read fails', async () => {
    const f = fixture();
    vi.mocked(f.adapter.list).mockRejectedValueOnce(new Error('offline'));
    render(f.integration.workshop.allCreations);
    await screen.findByTestId('workshop-error');
    expect(screen.queryByText(/在上方输入框描述你想增加或修改的功能/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(item.name)).toBeVisible();
    expect(screen.queryByTestId('workshop-error')).toBeNull();
  });

  it('keeps a failed action on its own card across polls until the user refreshes', async () => {
    const f = fixture([item, { ...item, id: 'other', proposalId: 'work-2', name: '乙' }]);
    vi.mocked(f.adapter.act).mockRejectedValueOnce(new Error('WORKSHOP_CONFLICT: outdated card'));
    render(f.integration.workshop.allCreations);
    const [first, second] = await screen.findAllByTestId('workshop-card');
    await act(async () => { fireEvent.click(within(second!).getByTestId('workshop-action-install')); });
    const poll = vi.mocked(f.adapter.subscribe).mock.calls[0]![0];
    await act(async () => { poll(); });
    expect(within(first!).queryByTestId('workshop-error')).toBeNull();
    expect(within(second!).getByTestId('workshop-error')).toHaveAttribute('data-error-key', 'conflict');
    await act(async () => { fireEvent.click(within(second!).getByRole('button', { name: '刷新' })); });
    expect(screen.queryByTestId('workshop-error')).toBeNull();
  });

  it('shows an export path and lets the user reveal it on the exported work only', async () => {
    const installed: WorkshopItem = { ...item, phase: 'installed' };
    const other: WorkshopItem = { ...installed, id: 'other', proposalId: 'work-2', name: '乙' };
    const f = fixture([installed, other]);
    const reveal = vi.fn().mockResolvedValue(undefined);
    const adapter = { ...f.adapter, reveal };
    const path = 'mock/export.dstuplugin';
    vi.mocked(adapter.act).mockResolvedValueOnce({ item: other, exportPath: path });
    render(createWorkshopIntegration({ adapter, sessions: f.sessions, reportError: f.reportError }).workshop.allCreations);
    const buttons = await screen.findAllByTestId('workshop-more');
    fireEvent.click(buttons[1]!);
    await act(async () => { fireEvent.click(await screen.findByTestId('workshop-menu-export')); });
    expect(adapter.act).toHaveBeenCalledWith('export', other);
    expect(screen.getByTestId('workshop-exported')).toHaveTextContent(path);
    expect(screen.getByTestId('workshop-exported').parentElement).toContainElement(screen.getByText('乙'));
    fireEvent.click(screen.getByTestId('workshop-reveal'));
    expect(reveal).toHaveBeenCalledWith(path);
    reveal.mockRejectedValueOnce(new Error('folder unavailable'));
    fireEvent.click(screen.getByTestId('workshop-reveal'));
    await waitFor(() => expect(f.reportError).toHaveBeenCalledWith('folder unavailable'));
  });

  it('keeps unavailable actions disabled while the list is processing another work', async () => {
    const f = fixture([item, { ...item, id: 'other', proposalId: 'work-2', phase: 'undone' }]);
    let finish!: () => void;
    vi.mocked(f.adapter.act).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ item: { ...item, phase: 'installed' } });
    }));
    render(f.integration.workshop.allCreations);
    fireEvent.click(await screen.findByTestId('workshop-action-install'));
    const restore = screen.getByRole('button', { name: '恢复' });
    expect(restore).toBeDisabled();
    await act(async () => { finish(); });
    expect(restore).toBeEnabled();
  });

  it('stops clearing old failures on the first error and can resume from the refreshed list', async () => {
    const old: WorkshopItem = { ...item, phase: 'failed', updatedAt: '2001-01-01T00:00:00Z' };
    const f = fixture([old, { ...old, id: 'other', proposalId: 'work-2' }]);
    vi.mocked(f.adapter.act).mockResolvedValue({ removed: true }).mockRejectedValueOnce(new Error('WORKSHOP_CONFLICT: stale'));
    render(f.integration.workshop.allCreations);
    const clear = await screen.findByTestId('workshop-old-failures-clear');
    expect(screen.queryByText(/在上方输入框描述你想增加或修改的功能/)).toBeNull();
    await act(async () => { fireEvent.click(clear); });
    expect(f.adapter.act).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('workshop-error')).toHaveAttribute('data-error-key', 'conflict');
    await act(async () => { fireEvent.click(clear); });
    expect(f.adapter.act).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId('workshop-error')).toBeNull();
    expect(screen.queryByTestId('workshop-old-failures')).toBeNull();
  });

  it('retains installed and disabled works with modify actions after creation completes', async () => {
    const f = fixture([
      { ...item, name: '已完成公式表', phase: 'installed', installed: { phase: 'installed', version: '1' } },
      { ...item, id: 'workshop.two', proposalId: 'work-2', name: '已停用单词表', phase: 'disabled', installed: { phase: 'disabled', version: '1' } },
    ]);
    render(f.integration.workshop.allCreations);
    await screen.findByText('已完成公式表');
    expect(screen.getByText('已停用单词表')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '打开已完成公式表' })).toBeInTheDocument();
    expect(screen.queryByText('还没有作品')).toBeNull();
    const modify = screen.getAllByRole('button', { name: '让 AI 改' });
    expect(modify).toHaveLength(2);
    fireEvent.click(modify[0]!);
    await waitFor(() => expect(f.sessions.navigate).toHaveBeenCalledWith('chat-a'));
    expect(f.sessions.prefill).toHaveBeenCalledWith('chat-a', '把『已完成公式表』改成：');
  });
});
