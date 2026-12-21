import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { SessionBrowser } from '@/features/chat/components/session-browser/SessionBrowser';
import { exportSessionToFile } from '@/features/chat/components/session-browser/sessionExport';
import zh from '@/locales/zh-CN/chatV2.json';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn(), open: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/tauriApi', async () => ({
  TauriAPI: { saveTextToFile: (await import('@/utils/settingsApi')).saveTextToFile },
}));

const ipc = vi.mocked(invoke);
const notification = vi.mocked(showGlobalNotification);
const dialogSave = vi.mocked(save);
const content = '# 数学\n\n$$\\frac{a}{b}$$\n\n' + '    return "🙂";\n'.repeat(1000);
const exported = { sessionId: 'chosen', messageCount: 5, content, format: 'markdown' };
const request = { sessionId: 'chosen', title: '数学' };

beforeEach(async () => {
  vi.clearAllMocks();
  ipc.mockReset();
  dialogSave.mockReset();
  await i18n.changeLanguage('en-US');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('session export through the real session browser API and file manager', () => {
  it.each([[360, 740], [430, 910], [740, 360], [620, 800]])(
    'keeps the original workspace selection across navigation at %d × %d',
    async (width, height) => {
      vi.stubGlobal('innerWidth', width);
      vi.stubGlobal('innerHeight', height);
      const touch = width !== 620;
      const media = window.matchMedia;
      vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
        ...media(query), matches: touch && query === '(pointer: coarse)',
      }));
      const user = userEvent.setup();
      const row = { title: '相同标题', mode: 'chat', createdAt: '2026-11-01', updatedAt: '2026-11-01' };
      const selected = { ...row, id: 'chosen', workspaceKey: 'Workspace A' };
      const other = { ...row, id: 'other', workspaceKey: 'Workspace B' };
      const props = { onSelectSession: vi.fn(), onDeleteSession: vi.fn(), onCreateSession: vi.fn() };
      let finish!: (response: typeof exported) => void;
      const pending = new Promise<typeof exported>(resolve => { finish = resolve; });
      ipc.mockImplementation(async command => command === 'chat_v2_export_session' ? pending : []);
      dialogSave.mockResolvedValue('/tmp/mock/confirmed.md');
      const view = render(<SessionBrowser sessions={[other, selected]} {...props} />);
      await user.click(screen.getByRole('button', { name: zh.browser.groupByWorkspace }));
      const section = screen.getByText('Workspace A').closest('section')!;
      const button = within(section).getByRole('button', { name: zh.browser.exportSession });
      expect(button).toHaveClass(touch ? '!h-11' : '!h-7');
      button.focus();
      await user.keyboard('{Enter}');
      expect(ipc).toHaveBeenCalledWith('chat_v2_export_session',
        expect.objectContaining({ sessionId: selected.id, format: 'markdown' }));
      expect(button).toBeDisabled();
      expect(props.onSelectSession).not.toHaveBeenCalled();
      view.rerender(<SessionBrowser sessions={[other]} {...props} />);
      await act(async () => { finish(exported); });
      await waitFor(() => expect(dialogSave).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '相同标题.md' })));
      expect(ipc).toHaveBeenCalledWith('save_text_to_file', { path: '/tmp/mock/confirmed.md', content });
      expect(notification).toHaveBeenCalledWith('success', 'Exported 5 messages to /tmp/mock/confirmed.md');
      expect(screen.getByRole('button', { name: zh.browser.exportSession })).toBeEnabled();
    },
  );

  it('honors native cancel, a write conflict and a later save with a different name', async () => {
    await i18n.changeLanguage('zh-CN');
    dialogSave.mockResolvedValueOnce(null).mockResolvedValueOnce('/mock/existing.md').mockResolvedValueOnce('/mock/other.md');
    ipc.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_export_session') return exported;
      if (command === 'save_text_to_file' && (args as { path: string }).path === '/mock/existing.md') {
        throw new Error('EEXIST');
      }
    });
    await exportSessionToFile(request);
    expect(notification).not.toHaveBeenCalled();
    expect(ipc).toHaveBeenCalledTimes(1);
    await exportSessionToFile(request);
    expect(notification).toHaveBeenLastCalledWith('error', '导出失败：EEXIST');
    await exportSessionToFile(request);
    expect(notification).toHaveBeenLastCalledWith('success', '已导出 5 条消息到 /mock/other.md');
  });

  it('sends UTF-8 to Android SAF and does not treat rejection or cancellation as success', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    ipc.mockResolvedValueOnce(exported).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(exported).mockRejectedValueOnce(new Error('permission denied'));
    await exportSessionToFile(request);
    expect(notification).not.toHaveBeenCalled();
    const [command, data, options] = ipc.mock.calls[1]!;
    expect(command).toBe('mobile_save_document');
    expect(new TextDecoder().decode(data as Uint8Array)).toBe(content);
    expect(options?.headers).toMatchObject({ 'x-file-name': encodeURIComponent('数学.md') });
    await exportSessionToFile(request);
    expect(notification).toHaveBeenCalledWith('error', 'Export failed: permission denied');
    expect(dialogSave).not.toHaveBeenCalled();
  });

  it.each(['web', 'ios'])('only confirms the download request in %s', async platform => {
    if (platform === 'web') vi.stubGlobal('__DS_WEBUI__', true);
    else vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'ios' });
    ipc.mockResolvedValueOnce(exported);
    const create = vi.fn(() => 'blob:local-test');
    vi.stubGlobal('URL', class extends URL { static createObjectURL = create; });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await exportSessionToFile(request);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ size: new TextEncoder().encode(content).length }));
    expect(click).toHaveBeenCalledOnce();
    expect(notification).toHaveBeenCalledWith('info', expect.stringContaining('数学.md'));
    expect(dialogSave).not.toHaveBeenCalled();
  });
});
