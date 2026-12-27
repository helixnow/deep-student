import React from 'react';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import zhChatV2 from '@/locales/zh-CN/chatV2.json';
import { ContextUsagePopover } from '../ContextUsagePopover';

function lookupLocale(root: unknown, pathStr: string, opts?: Record<string, unknown>): string | null {
  const path = pathStr.split('.');
  let cur: unknown = root;
  for (const seg of path) {
    cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[seg] : undefined;
  }
  if (typeof cur === 'string') {
    return cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts?.[k] ?? ''));
  }
  return null;
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const stripped = key.startsWith('chatV2:') ? key.slice('chatV2:'.length) : key;
      return lookupLocale(zhChatV2, stripped, opts) ?? key;
    },
    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
  }),
}));

describe('ContextUsagePopover prompt cache telemetry', () => {
  const baseUsage = {
    usedTokens: 12_000,
    limitTokens: 128_000,
    remainingTokens: 116_000,
    usedPercent: 9,
    remainingPercent: 91,
    usedLabel: '12K',
    remainingLabel: '116K',
    source: 'api' as const,
  };

  it('displays session cache hit rate and cache write tokens when available', () => {
    render(
      <ContextUsagePopover
        usage={baseUsage}
        sessionUsage={
          {
            sessionId: 'sess-1',
            requestCount: 3,
            promptTokens: 10_000,
            completionTokens: 2_000,
            totalTokens: 12_000,
            cachedTokens: 7_500,
            cacheWriteTokens: 1_500,
            estimatedCostUsd: 0.042,
          } as never
        }
      >
        <span>ring</span>
      </ContextUsagePopover>,
    );

    fireEvent.click(screen.getByTestId('context-usage-popover-trigger'));
    const popover = screen.getByTestId('context-usage-popover');

    expect(popover).toHaveTextContent('缓存命中率');
    expect(popover).toHaveTextContent('75% (7.5k)');
    expect(popover).toHaveTextContent('缓存写入');
    expect(popover).toHaveTextContent('1.5k');
  });

  it('handles raw Anthropic promptTokens < cachedTokens safely and omits cache write when zero', () => {
    render(
      <ContextUsagePopover
        usage={baseUsage}
        sessionUsage={
          {
            sessionId: 'sess-2',
            requestCount: 2,
            promptTokens: 200,
            completionTokens: 100,
            totalTokens: 300,
            cachedTokens: 800,
            cacheWriteTokens: 0,
          } as never
        }
      >
        <span>ring</span>
      </ContextUsagePopover>,
    );

    fireEvent.click(screen.getByTestId('context-usage-popover-trigger'));
    const popover = screen.getByTestId('context-usage-popover');

    expect(popover).toHaveTextContent('缓存命中率');
    expect(popover).toHaveTextContent('80% (800)');
    expect(popover).not.toHaveTextContent('缓存写入');
  });

  it('omits cache hit row on non-caching sessions where cachedTokens and cacheWriteTokens are both zero', () => {
    render(
      <ContextUsagePopover
        usage={baseUsage}
        sessionUsage={{
          sessionId: 'sess-3',
          requestCount: 1,
          promptTokens: 4_000,
          completionTokens: 500,
          totalTokens: 4_500,
          cachedTokens: 0,
          cacheWriteTokens: 0,
        }}
      >
        <span>ring</span>
      </ContextUsagePopover>,
    );

    fireEvent.click(screen.getByTestId('context-usage-popover-trigger'));
    const popover = screen.getByTestId('context-usage-popover');

    expect(popover).toHaveTextContent('本会话累计');
    expect(popover).not.toHaveTextContent('缓存命中率');
    expect(popover).not.toHaveTextContent('缓存写入');
  });

  it('renders 0% cache hit alongside positive cache write tokens and handles promptTokens === 0 with positive cachedTokens', () => {
    const { rerender } = render(
      <ContextUsagePopover
        usage={baseUsage}
        sessionUsage={{
          sessionId: 'sess-4',
          requestCount: 1,
          promptTokens: 4_000,
          completionTokens: 500,
          totalTokens: 4_500,
          cachedTokens: 0,
          cacheWriteTokens: 1_200,
        }}
      >
        <span>ring</span>
      </ContextUsagePopover>,
    );

    fireEvent.click(screen.getByTestId('context-usage-popover-trigger'));
    const popover = screen.getByTestId('context-usage-popover');

    expect(popover).toHaveTextContent('缓存命中率');
    expect(popover).toHaveTextContent('0% (0)');
    expect(popover).toHaveTextContent('缓存写入');
    expect(popover).toHaveTextContent('1.2k');

    rerender(
      <ContextUsagePopover
        usage={baseUsage}
        sessionUsage={{
          sessionId: 'sess-5',
          requestCount: 1,
          promptTokens: 0,
          completionTokens: 100,
          totalTokens: 900,
          cachedTokens: 800,
          cacheWriteTokens: 0,
        }}
      >
        <span>ring</span>
      </ContextUsagePopover>,
    );

    const updatedPopover = screen.getByTestId('context-usage-popover');
    expect(updatedPopover).toHaveTextContent('缓存命中率');
    expect(updatedPopover).toHaveTextContent('100% (800)');
    expect(updatedPopover).not.toHaveTextContent('缓存写入');
  });

  it('supports keyboard compaction and refreshes the saved summary without reopening', async () => {
    const user = userEvent.setup();
    const run = vi.fn();
    const info = vi.fn(() => ({ isActive: true, tokensBefore: 54_000, tokensAfter: 23_000 }));
    const control = (busy: boolean) => (
      <ContextUsagePopover
        usage={baseUsage}
        onCompactContext={run}
        isCompactingContext={busy}
        getCompactionInfo={info}
      >
        <span>ring</span>
      </ContextUsagePopover>
    );
    const view = render(control(false));
    expect(info).not.toHaveBeenCalled();
    const trigger = screen.getByTestId('context-usage-popover-trigger');
    trigger.focus();
    await user.keyboard('{ArrowUp}');
    const item = await screen.findByRole('menuitem', { name: '压缩上下文' });
    await waitFor(() => expect(item).toHaveFocus());
    expect(screen.getByRole('menu')).toHaveTextContent('54k → 23k');
    await user.keyboard('{Enter}');
    expect(run).toHaveBeenCalledOnce();
    view.rerender(control(true));
    await waitFor(() => expect(screen.getByRole('menu')).toHaveFocus());
    expect(item).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('正在压缩上下文');
    expect(info).toHaveBeenCalledOnce();
    info.mockReturnValue({ isActive: true, tokensBefore: 92_000, tokensAfter: 42_000 });
    view.rerender(control(false));
    expect(screen.getByRole('menu')).toHaveTextContent('92k → 42k');
    expect(info).toHaveBeenCalledTimes(2);
    await user.keyboard('{ArrowDown}');
    expect(item).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('waits for this request if another session clears the parent busy flag early', async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    const request = new Promise<void>(resolve => { finish = resolve; });
    const run = vi.fn(() => request);
    const viewOf = (busy: boolean) => (
      <ContextUsagePopover usage={baseUsage} onCompactContext={run} isCompactingContext={busy}>
        <span>ring</span>
      </ContextUsagePopover>
    );
    const view = render(viewOf(false));
    await user.click(screen.getByTestId('context-usage-popover-trigger'));
    const item = await screen.findByRole('menuitem');
    await user.click(item);
    view.rerender(viewOf(true));
    view.rerender(viewOf(false));
    expect(item).toBeDisabled();
    expect(item).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(item);
    expect(run).toHaveBeenCalledOnce();
    await act(async () => { finish(); await request; });
    expect(item).toBeEnabled();
    expect(item).not.toHaveAttribute('aria-busy');
  });

  it('explains why compaction is blocked and leaves another pane focused on updates', async () => {
    const run = vi.fn();
    const dock = (blocked: boolean) => (
      <>
        <button type="button">Other pane</button>
        <ContextUsagePopover usage={baseUsage} onCompactContext={run} compactDisabled={blocked}>
          <span>ring</span>
        </ContextUsagePopover>
      </>
    );
    const view = render(dock(true));
    const trigger = screen.getByTestId('context-usage-popover-trigger');
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(menu).toHaveFocus());
    const item = screen.getByRole('menuitem', { name: '压缩上下文' });
    expect(item).toBeDisabled();
    expect(item).toHaveAccessibleDescription('生成中不可压缩');
    expect(menu).toHaveAccessibleDescription('生成中不可压缩');
    expect(screen.getByRole('status')).toHaveTextContent('生成中不可压缩');
    fireEvent.click(item);
    expect(run).not.toHaveBeenCalled();
    const other = screen.getByText('Other pane');
    other.focus();
    view.rerender(dock(false));
    expect(other).toHaveFocus();
    expect(item).toBeEnabled();
    expect(menu).not.toHaveAttribute('aria-describedby');
  });
});
