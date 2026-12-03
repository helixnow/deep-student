import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TokenUsageDisplay, formatTokenCount } from '../TokenUsageDisplay';
import { aggregateVariantUsage } from '../message/messageItemUtils';
import { MessageActions } from '../message/MessageActions';

vi.mock('../ActivityTimeline', () => ({
  isTimelineBlockType: () => false,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, defaultValue?: string) => {
      const labels: Record<string, string> = {
        'tokenUsage.title': 'Token 统计',
        'tokenUsage.prompt': '输入',
        'tokenUsage.completion': '输出',
        'tokenUsage.total': '总计',
        'tokenUsage.reasoning': '思维链',
        'tokenUsage.cached': '缓存命中',
        'tokenUsage.cacheWrite': '缓存写入',
        'tokenUsage.contextWindow': '上下文窗口',
        'tokenUsage.source.api': 'API 精确值',
        'common:more': '更多',
        'messageItem.actions.copy': '复制',
        'messageItem.actions.delete': '删除',
      };
      return labels[key] ?? defaultValue ?? key;
    },
    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
  }),
}));

vi.mock('@/components/ui/shad/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TooltipTrigger: ({ children }: { children: React.ReactNode; asChild?: boolean }) => <div>{children}</div>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="token-usage-tooltip">{children}</div>
  ),
}));

describe('TokenUsageDisplay', () => {
  it('stays hidden by default for regular learners unless forceShow or developer diagnostics is enabled', () => {
    const { container } = render(
      <TokenUsageDisplay
        usage={{
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
          source: 'api',
        }}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('displays cacheWriteTokens when positive and hides it when zero or absent', () => {
    const { rerender } = render(
      <TokenUsageDisplay
        forceShow
        usage={{
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
          source: 'api',
          cachedTokens: 600,
          cacheWriteTokens: 250,
        }}
      />,
    );

    const tooltip = screen.getByTestId('token-usage-tooltip');
    expect(tooltip).toHaveTextContent('缓存命中');
    expect(tooltip).toHaveTextContent('600');
    expect(tooltip).toHaveTextContent('(60.0%)');
    expect(tooltip).toHaveTextContent('缓存写入');
    expect(tooltip).toHaveTextContent('250');

    rerender(
      <TokenUsageDisplay
        forceShow
        usage={{
          promptTokens: 1000,
          completionTokens: 200,
          totalTokens: 1200,
          source: 'api',
          cachedTokens: 600,
          cacheWriteTokens: 0,
        }}
      />,
    );
    expect(screen.getByTestId('token-usage-tooltip')).not.toHaveTextContent('缓存写入');
  });

  it('clamps cache hit rate to [0%, 100%] and handles raw Anthropic promptTokens < cachedTokens safely', () => {
    render(
      <TokenUsageDisplay
        forceShow
        usage={{
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
          source: 'api',
          cachedTokens: 800,
          cacheWriteTokens: 100,
        }}
      />,
    );

    const tooltip = screen.getByTestId('token-usage-tooltip');
    expect(tooltip).toHaveTextContent('(80.0%)');
    expect(tooltip).not.toHaveTextContent('800.0%');
  });

  it('renders keyboard-focusable trigger with accessible label in both compact and full modes and formats millions', () => {
    expect(formatTokenCount(950)).toBe('950');
    expect(formatTokenCount(1_250)).toBe('1.3K');
    expect(formatTokenCount(1_500_000)).toBe('1.5M');

    const { rerender } = render(
      <TokenUsageDisplay
        forceShow
        compact
        usage={{
          promptTokens: 1_200_000,
          completionTokens: 300_000,
          totalTokens: 1_500_000,
          source: 'api',
        }}
      />,
    );

    const compactTrigger = screen.getByRole('button', { name: 'Token 统计' });
    expect(compactTrigger).toHaveAttribute('tabindex', '0');
    expect(compactTrigger).toHaveTextContent('1.5M');
    expect(compactTrigger.className).toContain('relative');
    expect(compactTrigger.className).toContain('after:-inset-3.5');
    const compactSpaceEvent = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    compactTrigger.dispatchEvent(compactSpaceEvent);
    expect(compactSpaceEvent.defaultPrevented).toBe(true);

    rerender(
      <TokenUsageDisplay
        forceShow
        usage={{
          promptTokens: 1_200_000,
          completionTokens: 300_000,
          totalTokens: 1_500_000,
          source: 'api',
        }}
      />,
    );

    const fullTrigger = screen.getByRole('button', { name: 'Token 统计' });
    expect(fullTrigger).toHaveAttribute('tabindex', '0');
    expect(fullTrigger).toHaveTextContent('1.5M');
    expect(fullTrigger.className).toContain('after:-inset-2.5');
    const fullSpaceEvent = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    fullTrigger.dispatchEvent(fullSpaceEvent);
    expect(fullSpaceEvent.defaultPrevented).toBe(true);
  });

  it('aggregates cacheWriteTokens across multiple variants alongside cachedTokens', () => {
    const merged = aggregateVariantUsage([
      {
        usage: {
          promptTokens: 500,
          completionTokens: 100,
          totalTokens: 600,
          cachedTokens: 300,
          cacheWriteTokens: 120,
          source: 'api',
        },
      },
      {
        usage: {
          promptTokens: 400,
          completionTokens: 150,
          totalTokens: 550,
          cachedTokens: 200,
          cacheWriteTokens: 80,
          source: 'api',
        },
      },
    ]);

    expect(merged).toEqual({
      promptTokens: 900,
      completionTokens: 250,
      totalTokens: 1150,
      reasoningTokens: undefined,
      cachedTokens: 500,
      cacheWriteTokens: 200,
      source: 'mixed',
    });

    const withoutCacheWrite = aggregateVariantUsage([
      {
        usage: {
          promptTokens: 500,
          completionTokens: 100,
          totalTokens: 600,
          source: 'api',
        },
      },
    ]);
    expect(withoutCacheWrite?.cacheWriteTokens).toBeUndefined();
  });

  it('renders mobile overflow menu cache hit rate and cache write tokens in MessageActions', () => {
    render(
      <MessageActions
        messageId="msg-1"
        isUser={false}
        isLocked={false}
        canEdit={false}
        canDelete
        compactMobile
        onCopy={vi.fn(async () => {})}
        onDelete={vi.fn(async () => {})}
        tokenUsage={{
          promptTokens: 1000,
          completionTokens: 250,
          totalTokens: 1250,
          cachedTokens: 600,
          cacheWriteTokens: 200,
          source: 'api',
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    const mobileUsage = screen.getByLabelText('Token 统计');
    expect(mobileUsage).toHaveTextContent('1.3K');
    expect(mobileUsage).toHaveTextContent('↑1.0K');
    expect(mobileUsage).toHaveTextContent('↓250');
    expect(mobileUsage).toHaveTextContent('缓存命中 600 (60%)');
    expect(mobileUsage).toHaveTextContent('缓存写入 200');
    expect(mobileUsage.textContent).not.toContain(' · ');
  });

  it('hides mobile overflow menu cachedTokens when zero on Turn 1', () => {
    render(
      <MessageActions
        messageId="msg-2"
        isUser={false}
        isLocked={false}
        canEdit={false}
        canDelete
        compactMobile
        onCopy={vi.fn(async () => {})}
        onDelete={vi.fn(async () => {})}
        tokenUsage={{
          promptTokens: 1000,
          completionTokens: 250,
          totalTokens: 1250,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          source: 'api',
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    const mobileUsage = screen.getByLabelText('Token 统计');
    expect(mobileUsage).toHaveTextContent('1.3K');
    expect(mobileUsage).not.toHaveTextContent('缓存命中');
    expect(mobileUsage).not.toHaveTextContent('缓存写入');
  });
});
