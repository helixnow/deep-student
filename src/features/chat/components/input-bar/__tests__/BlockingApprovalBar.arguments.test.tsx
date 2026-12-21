import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { describe, expect, it, vi } from 'vitest';
import type { ToolApprovalBlockingInteraction } from '../../../core/types/store';
import { BlockingApprovalBar } from '../BlockingApprovalBar';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const request: ToolApprovalBlockingInteraction = {
  kind: 'tool_approval',
  toolCallId: 'delete',
  toolName: 'builtin-workspace_file_delete',
  arguments: { path: '线代复习提纲-旧版.md', expected_current_hash: 'opaque' },
  description: 'workspace_file_delete',
  sensitivity: 'high',
  timeoutSeconds: 60,
};

describe('tool approval summaries', () => {
  it('keeps a scope decision bound to the reviewed provider and arguments', async () => {
    vi.mocked(invoke).mockClear();
    const first: ToolApprovalBlockingInteraction = {
      ...request, toolName: 'mcp_preview', sensitivity: 'medium', permissionPreset: 'relaxed',
      arguments: { _serverId: 'first', command: 'demoPreview A' },
      runtimeScope: {
        kind: 'shell', toolSource: 'mcp:first', executionLocation: 'external_mcp',
        rootId: '-', cwd: '-', commandPrefix: 'demoPreview', commandHash: '11111111',
      },
    };
    const { rerender } = render(<BlockingApprovalBar interaction={first} sessionId="s1" />);
    const old = screen.getByRole('button', { name: '允许此范围' });
    const next: ToolApprovalBlockingInteraction = {
      ...first, arguments: { _serverId: 'second', command: 'demoPreview B' },
      runtimeScope: { ...first.runtimeScope!, toolSource: 'mcp:second' },
    };
    rerender(<BlockingApprovalBar interaction={next} sessionId="s1" />);
    fireEvent.click(old);
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '允许此范围' })); });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_v2_tool_approval_respond', expect.objectContaining({
      approved: true, rememberSession: true, remember: false, arguments: next.arguments,
    }));
  });

  it('keeps provider, target and command distinct even when the path also occurs in the command', () => {
    const path = '讲义/' + 'long-name'.repeat(40) + '/样例-B.md';
    const command = 'demoPreview  ' + path + '\n  sample=2';
    const provider = 'mock-reader-' + 'same-prefix-'.repeat(15) + 'blue';
    const interaction: ToolApprovalBlockingInteraction = {
      ...request, toolName: 'mcp_preview',
      arguments: { path, command, selection: [0, 2], text: '正文'.repeat(400) + '最后一行' },
      runtimeScope: {
        kind: 'shell', toolSource: 'mcp:' + provider, executionLocation: 'external_mcp',
        rootId: '-', cwd: '-', commandPrefix: 'demoPreview', commandHash: '1234567890abcdef',
      },
    };
    const { container } = render(<BlockingApprovalBar interaction={interaction} sessionId="s1" />);
    expect(screen.getByText(provider + ' · Preview')).toBeInTheDocument();
    expect(screen.getByText(path, { selector: 'dd' })).toBeInTheDocument();
    expect(container.textContent).toContain(command);
    expect(container.querySelector('pre')).toBeNull();
    const toggle = screen.getByRole('button', { name: '查看参数' });
    fireEvent.click(toggle);
    const args = screen.getByRole('region', { name: '参数' });
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toContainElement(args);
    expect(JSON.parse(args.textContent!)).toEqual(interaction.arguments);
    expect(args.tabIndex).toBe(0);
    expect(screen.getByRole('group', { name: '操作描述' })).not.toContainElement(
      screen.getByRole('button', { name: '本次允许' }),
    );
  });

  it('focuses reject on a destructive action and only renders the raw arguments when requested', () => {
    const { container, rerender } = render(<BlockingApprovalBar interaction={request} sessionId="s1" />);
    expect(screen.getByText('要删除文件「线代复习提纲-旧版.md」吗？')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '本次拒绝' })).toHaveFocus();
    expect(screen.getByRole('button', { name: '删除文件' })).not.toHaveFocus();
    expect(container.querySelector('pre')).toBeNull();

    const showArgs = screen.getByRole('button', { name: '查看参数' });
    expect(showArgs).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(showArgs);
    expect(container.querySelector('pre')).toHaveTextContent('expected_current_hash');
    expect(showArgs).toHaveAttribute('aria-expanded', 'true');

    const edit = {
      ...request, toolCallId: 'edit', toolName: 'builtin-workspace_file_edit',
      arguments: { path: '笔记.md', edits: [{ old_string: 'a'.repeat(240), new_string: 'b' }] },
    };
    rerender(<BlockingApprovalBar interaction={edit} sessionId="s1" />);
    expect(screen.getByText('将编辑文件「笔记.md」')).toBeInTheDocument();
    expect(container.querySelector('pre')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看参数' }));
    expect(container.querySelector('pre')).toHaveTextContent('new_string');
    fireEvent.click(screen.getByRole('button', { name: '收起参数' }));
    expect(container.querySelector('pre')).toBeNull();
  });

  it('keeps a whole command visible and omits the disclosure for empty arguments', () => {
    const command = 'git status --short\ngit  diff --stat';
    const shell = { ...request, toolName: 'builtin-local_shell_execute', arguments: { command } };
    const { container, rerender } = render(<BlockingApprovalBar interaction={shell} sessionId="s1" />);
    expect(container.textContent).toContain('将执行命令：' + command);
    expect(container.querySelector('pre')).toBeNull();
    rerender(<BlockingApprovalBar interaction={{ ...request, toolName: 'backup_create', arguments: {} }} sessionId="s1" />);
    expect(screen.queryByRole('button', { name: '查看参数' })).toBeNull();
  });
});
