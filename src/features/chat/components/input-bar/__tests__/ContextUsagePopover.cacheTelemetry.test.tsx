import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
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
});
