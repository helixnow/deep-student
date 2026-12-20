import React from 'react';
import { expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18n from '@/i18n';
import zhChatV2 from '@/locales/zh-CN/chatV2.json';
import type { Block } from '@/features/chat/core/types';
import { McpToolBlockComponent } from '../mcpTool';

it('keeps streamed inputs closed and lets users inspect even a single nested argument in full', async () => {
  i18n.addResourceBundle('zh-CN', 'chatV2', zhChatV2, true, true);
  await i18n.changeLanguage('zh-CN');
  const block: Block = {
    id: 'call-1',
    type: 'mcp_tool',
    status: 'running',
    messageId: 'msg-1',
    toolName: 'mcp_custom_patch',
    toolInput: {},
  };
  const { container, rerender } = render(<McpToolBlockComponent block={block} />);
  expect(screen.queryByText('输入参数')).toBeNull();

  const toolInput = { edits: [{ path: 'notes.md', text: '长文本'.repeat(120) + '末尾' }] };
  const call = { ...block, toolInput };
  rerender(<McpToolBlockComponent block={call} />);
  const toggle = screen.getByRole('button', { name: /输入参数/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(toggle);
  expect(container.querySelector('.tool-input-view pre')).toBeNull();
  fireEvent.click(screen.getByText('显示完整 JSON'));
  await waitFor(() => {
    expect(container.querySelector('.tool-input-view pre')?.textContent).toBe(JSON.stringify(toolInput, null, 2));
  });

  rerender(<McpToolBlockComponent block={{ ...call, status: 'error', error: 'error' }} />);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  rerender(<McpToolBlockComponent block={{ ...call, id: 'call-2' }} />);
  expect(screen.getByRole('button', { name: /输入参数/ })).toHaveAttribute('aria-expanded', 'false');
  expect(container.querySelector('.tool-input-view pre')).toBeNull();
});
