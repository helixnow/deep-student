import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as memoryApi from '@/api/memoryApi';
import { formatMemoryDisplayTitle, sanitizeMemoryDisplayText } from '../MemoryView';
import { MemoryKernelPanel } from '../MemoryKernelPanel';

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

describe('Memory audit log & title sanitization (no __learner_profile__ / __memory_hard_rules__ leakage)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('sanitizes exact, heading-prefixed, and embedded internal tokens in zh-CN and en-US', () => {
    expect(formatMemoryDisplayTitle('__learner_profile__', 'zh-CN')).toBe('学习者画像');
    expect(formatMemoryDisplayTitle('# __learner_profile__', 'zh-CN')).toBe('学习者画像');
    expect(formatMemoryDisplayTitle('更新 __learner_profile__ 摘要', 'zh-CN')).toBe('更新 学习者画像 摘要');
    expect(formatMemoryDisplayTitle('__memory_hard_rules__', 'zh-CN')).toBe('显式学习规则');
    expect(formatMemoryDisplayTitle('## __memory_hard_rules__', 'en-US')).toBe('Explicit Learning Rules');
    expect(
      sanitizeMemoryDisplayText('自动同步 __learner_profile__ 与 __memory_hard_rules__', 'zh-CN'),
    ).toBe('自动同步 学习者画像 与 显式学习规则');
    expect(
      sanitizeMemoryDisplayText('Updated __learner_profile__ and __memory_hard_rules__', 'en-US'),
    ).toBe('Updated Learner Profile and Explicit Learning Rules');
  });

  it('masks __learner_profile__ and __memory_hard_rules__ inside MemoryKernelPanel audit drawer', async () => {
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue({
      providerId: 'dstu.memory.local',
      privacyMode: false,
      hardRules: { version: 1, updated_at: '2026-11-29T00:00:00Z', rules: [] },
      learnerProfile: {
        version: 1,
        updated_at: '2026-11-29T00:00:00Z',
        weak_points: [],
        preferences: { others: [] },
        goals: [],
      },
      profileHistory: [],
      renderedKernelPreview: '# __learner_profile__\n内容',
      budgets: { rulesChars: 0, rulesMaxChars: 1500, profileChars: 0, profileMaxChars: 2500 },
    });
    vi.spyOn(memoryApi, 'getMemoryAuditLogs').mockResolvedValue([
      {
        id: 'audit_1',
        timestamp: '2026-11-29T01:23:00Z',
        source: 'evolution',
        operation: 'update___learner_profile__',
        event: 'UPDATE',
        title: '# __learner_profile__',
        contentPreview: '更新了 __learner_profile__ 与 __memory_hard_rules__',
        success: true,
      },
    ]);

    const { container } = render(<MemoryKernelPanel />);
    const historyBtn = await screen.findByRole('button', { name: /历史 \(1\)/ });
    fireEvent.click(historyBtn);

    const drawer = await screen.findByTestId('memory-kernel-history-drawer');
    expect(drawer.textContent).not.toContain('__learner_profile__');
    expect(drawer.textContent).not.toContain('__memory_hard_rules__');
    expect(drawer.textContent).toContain('学习者画像');
    expect(drawer.textContent).toContain('显式学习规则');
    expect(container.textContent).not.toContain('__learner_profile__');
  });
});
