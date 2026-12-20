import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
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
