import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityTimeline } from '../ActivityTimeline';
import type { Block } from '../../core/types/block';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../renderers', () => ({
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const partial = '{"tool":"builtin-chatanki_start","args":{"content":"漏检率的分母是什么？';
function tool(overrides: Partial<Block> = {}): Block {
  return {
    id: 'prepare', messageId: 'msg', type: 'mcp_tool', status: 'running', startedAt: Date.now(),
    toolName: 'builtin-invoke_tool', content: partial, isPreparing: true, ...overrides,
  } as Block;
}

describe('tool activity disclosure', () => {
  it('shows the task name during preparation and only opens the unmodified stream on demand', () => {
    vi.useFakeTimers();
    const { container } = render(<ActivityTimeline blocks={[tool()]} isStreaming />);
    act(() => { vi.advanceTimersByTime(2_000); });
    const button = screen.getByRole('button', { name: /timeline.tool.createCards/ });
    expect(button.textContent).toContain('timeline.tool.preparing');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('builtin-chatanki_start');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('pre')?.textContent).toBe(partial);
  });

  it('does not infer a task from nested arguments or an unfinished name', () => {
    for (const content of ['{"tool":"builtin-chatanki_sta', '{"args":{"tool":"builtin-chatanki_start"}}']) {
      const { unmount } = render(<ActivityTimeline blocks={[tool({ content })]} isStreaming />);
      expect(screen.getByText('timeline.tool.request')).toBeTruthy();
      expect(screen.queryByText('timeline.tool.createCards')).toBeNull();
      unmount();
    }
  });

  it('distinguishes starting a background job from completing it, and keeps execution details accessible', () => {
    const block = tool({
      toolName: 'builtin-chatanki_start', content: '', isPreparing: false,
      toolInput: { deckName: '概率复习' }, toolOutput: { result: { status: 'started' } }, status: 'success',
    });
    const { container } = render(<ActivityTimeline blocks={[block]} />);
    const button = screen.getByRole('button', { name: /timeline.tool.createCards/ });
    expect(button.textContent).toContain('timeline.tool.started');
    expect(container.textContent).not.toContain('概率复习');
    fireEvent.click(button);
    expect(container.textContent).toContain('概率复习');
  });

  it('surfaces the error without disclosing the associated input', () => {
    const block = tool({ content: '', toolInput: { content: '详细资料' }, isPreparing: false, toolName: 'builtin-chatanki_start' });
    const { rerender, container } = render(<ActivityTimeline blocks={[block]} isStreaming />);
    rerender(<ActivityTimeline blocks={[{ ...block, status: 'error', error: '模板不可用' }]} isStreaming />);
    expect(container.textContent).toContain('模板不可用');
    expect(container.textContent).not.toContain('详细资料');
    fireEvent.click(screen.getByRole('button', { name: /timeline.tool.createCards/ }));
    expect(container.textContent).toContain('详细资料');
  });

  it('uses the same task titles for consecutive direct and wrapped calls', () => {
    const first = tool({
      id: 'list', toolName: 'builtin-chatanki_list_templates', content: '', isPreparing: false, status: 'success',
    });
    const second = tool({ toolInput: { name: 'builtin-chatanki_add_cards' }, content: '' });
    render(<ActivityTimeline blocks={[first, second]} isStreaming />);
    expect(screen.getByText('timeline.tool.cardTemplates')).toBeTruthy();
    expect(screen.getByText('timeline.tool.addCards')).toBeTruthy();
    expect(screen.getByText('timeline.tool.preparing')).toBeTruthy();
  });
});

describe('card query results', () => {
  function query(name: string, result: Record<string, unknown>) {
    return tool({
      id: name, toolName: 'builtin-' + name, status: 'success', isPreparing: false, content: '',
      toolInput: { documentId: 'd' }, toolOutput: { result },
    });
  }

  it('keeps failed and recovered jobs distinct when both queries succeeded', () => {
    const failure = query('chatanki_wait', {
      status: 'error', workflowStatus: 'failed', availableCards: 0,
      finalError: 'blocks.ankiCards.errors.startFailed: generation could not start',
    });
    const recovery = query('chatanki_status', {
      status: 'completed_with_errors', workflowStatus: 'completed_with_warnings', generationStatus: 'failed',
      deliveryStatus: 'ready', availableCards: 2, issues: [{ detail: 'original generation error' }],
    });
    const { container } = render(<ActivityTimeline blocks={[failure, recovery]} />);
    const wait = screen.getByRole('button', { name: /timeline.tool.waitForCards/ });
    const status = screen.getByRole('button', { name: /timeline.tool.cardProgress/ });
    expect(wait.textContent).toContain('timeline.tool.failed');
    expect(status.textContent).toContain('timeline.tool.cardsAvailable');
    expect(container.textContent).not.toContain('timeline.tool.success');
    expect(container.textContent).not.toContain('generation could not start');
    expect(container.textContent).not.toContain('original generation error');
    fireEvent.click(wait);
    fireEvent.click(status);
    expect(container.textContent).toContain('generation could not start');
    expect(container.textContent).toContain('original generation error');
  });

  it.each([
    ['timeout', 'cardWaitTimeout'],
    ['paused', 'cardPaused'],
    ['cancelled', 'cardCancelled'],
    ['generating', 'running'],
    ['completed', 'success'],
  ])('reports the explicit %s state of a status query', (status, key) => {
    render(<ActivityTimeline blocks={[query('chatanki_status', { status })]} />);
    expect(screen.getByText('timeline.tool.' + key)).toBeTruthy();
  });

  it('keeps unrelated tools independent of card status fields', () => {
    render(<ActivityTimeline blocks={[query('chatanki_list_templates', { status: 'error', workflowStatus: 'failed' })]} />);
    expect(screen.getByText('timeline.tool.success')).toBeTruthy();
    expect(screen.queryByText('timeline.tool.failed')).toBeNull();
  });
});

describe('batch card receipts', () => {
  function update(id: string, toolOutput: unknown): Block {
    return tool({
      id, toolName: 'builtin-chatanki_batch_update_cards', content: '', isPreparing: false,
      status: 'success', toolOutput,
    });
  }

  it('keeps a partial attempt visible next to a successful retry, including after reopening history', () => {
    const first = { status: 'partial', total: 2, updated: 1, conflicts: 1, blocked: 0 };
    const retry = { status: 'ok', total: 1, updated: 1 };
    const blocks = [update('first', { result: first, durationMs: 10 }), update('retry', retry)];
    const { unmount } = render(<ActivityTimeline blocks={blocks} isStreaming />);
    const partial = screen.getByText('blocks.workbenchOps.status.partial 1/2');
    expect(partial.classList.contains('text-warning')).toBe(true);
    expect(screen.getAllByText('timeline.tool.success')).toHaveLength(1);
    expect(screen.queryByText('timeline.tool.groupSummary')).toBeNull();
    fireEvent.click(partial);
    expect(screen.getByText('timeline.tool.cardConflictDetail')).toBeTruthy();
    expect(screen.getByText(/"conflicts":1/)).toBeTruthy();
    fireEvent.click(partial);
    expect(partial.closest('button')?.getAttribute('aria-expanded')).toBe('false');
    expect(blocks[0].toolOutput).toEqual({ result: first, durationMs: 10 });
    unmount();
    render(<ActivityTimeline blocks={[update('first', first), update('retry', retry)]} />);
    expect(screen.getByText('blocks.workbenchOps.status.partial 1/2')).toBeTruthy();
    expect(screen.getAllByText('timeline.tool.success')).toHaveLength(1);
  });

  it.each(['updated', 'deleted'])('distinguishes a partial batch from failed preview sync for %s cards', field => {
    const name = field === 'deleted' ? 'builtin-chatanki_delete_cards' : 'builtin-chatanki_batch_update_cards';
    const batch = (n: number) => ({
      ...update('batch', { status: 'partial', total: 3, [field]: n, uiSync: { status: 'failed' } }),
      toolName: 'builtin-invoke_tool', toolInput: { tool: name },
    });
    const { rerender } = render(<ActivityTimeline blocks={[batch(2)]} />);
    expect(screen.getByText('blocks.workbenchOps.status.partial 2/3')).toBeTruthy();
    rerender(<ActivityTimeline blocks={[batch(3)]} />);
    fireEvent.click(screen.getByText('timeline.tool.cardsSavedPreviewFailed'));
    expect(screen.getByText('timeline.tool.cardPreviewNotUpdated')).toBeTruthy();
    expect(screen.queryByText('timeline.tool.success')).toBeNull();
  });

  it.each(['blocked', 'conflict', 'rejected', 'failed'])('does not claim a %s batch succeeded', status => {
    render(<ActivityTimeline blocks={[update('failed', { status, total: 2, updated: 0 })]} />);
    expect(screen.getByText('blocks.workbenchOps.status.error')).toBeTruthy();
    expect(screen.queryByText('timeline.tool.success')).toBeNull();
  });

  it.each(['update_card', 'delete_card'])('keeps %s conflicts distinct from a completed edit', action => {
    const block = { ...update('conflict', { status: 'conflict', mutationApplied: false }), toolName: 'builtin-chatanki_' + action };
    render(<ActivityTimeline blocks={[block]} />);
    fireEvent.click(screen.getByText('blocks.workbenchOps.status.error'));
    expect(screen.getByText('timeline.tool.cardConflictDetail')).toBeTruthy();
    expect(screen.queryByText('timeline.tool.success')).toBeNull();
  });

  it.each(['update_card', 'delete_card', 'add_cards'])('shows a saved %s result when only the preview failed', action => {
    const result = { status: 'partial', mutationApplied: true, uiSync: { status: 'failed' } };
    const block = { ...update('saved', result), toolName: 'builtin-chatanki_' + action };
    render(<ActivityTimeline blocks={[block]} />);
    expect(screen.getByText('timeline.tool.cardsSavedPreviewFailed')).toBeTruthy();
    expect(screen.queryByText('blocks.workbenchOps.status.error')).toBeNull();
  });

  it('uses only an explicit batch outcome, not input text or unrelated tools', () => {
    const result = { status: 'partial' };
    const { rerender } = render(<ActivityTimeline blocks={[update('missing-counts', result)]} />);
    expect(screen.getByText('blocks.workbenchOps.status.partial')).toBeTruthy();
    rerender(<ActivityTimeline blocks={[{ ...update('other', result), toolName: 'builtin-chatanki_get_cards' }]} />);
    expect(screen.getByText('timeline.tool.success')).toBeTruthy();
  });
});
