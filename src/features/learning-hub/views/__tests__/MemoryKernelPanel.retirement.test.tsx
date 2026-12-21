import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import * as memory from '@/api/memoryApi';
import { MemoryKernelPanel } from '../MemoryKernelPanel';

afterEach(() => vi.restoreAllMocks());

it('only offers retirement for a dated suggestion matching the current profile and guards the submitted mutation', async () => {
  const key = { subject: '物理', knowledge_point: '受力' };
  const point = { ...key, last_seen: '2020-01-01', evidence_count: 1, error_pattern: '旧证据' };
  const view: memory.MemoryInspectionView = {
    providerId: 'dstu.memory.local', privacyMode: false,
    hardRules: { version: 0, updated_at: '', rules: [] },
    learnerProfile: { version: 3, updated_at: '', weak_points: [point], preferences: { others: [] }, goals: [] },
    profileHistory: [], renderedKernelPreview: '',
    budgets: { rulesChars: 0, rulesMaxChars: 1500, profileChars: 0, profileMaxChars: 2500 },
  };
  vi.spyOn(memory, 'inspectMemoryKernel').mockResolvedValue(view);
  vi.spyOn(memory, 'getMemoryAuditLogs').mockResolvedValue([]);
  vi.spyOn(memory, 'listStudySpaceBindingChoices').mockResolvedValue([]);
  const current = { ...key, last_seen: point.last_seen, profileVersion: 3 };
  const suggestions = [key, { ...current, profileVersion: 2 }, { ...current, last_seen: '2019-01-01' }, current];
  vi.spyOn(memory, 'reflectMemoryKernel').mockResolvedValue({
    generatedAt: '2026-12-20', rulesBudgetRatio: 0, profileBudgetRatio: 0, activeWeakPointCount: 1, summary: '反思',
    proposals: suggestions.map((suggestedPayload, i) => ({
      kind: 'retire_stale_weak_point', id: String(i), severity: 'info', title: '建议' + i, rationale: '原因', suggestedPayload,
    })),
  });
  const mutate = vi.spyOn(memory, 'mutateMemoryKernel').mockResolvedValue({
    ...view, learnerProfile: { ...view.learnerProfile, weak_points: [], version: 4 },
  });
  render(<MemoryKernelPanel defaultExpanded />);
  fireEvent.click(await screen.findByTestId('memory-kernel-reflect-btn'));
  const drawer = within(await screen.findByTestId('memory-kernel-reflection-drawer'));
  const button = drawer.getByRole('button', { name: '标记已掌握' });
  expect(button.parentElement).toHaveTextContent('建议3');
  button.focus();
  fireEvent.click(button);
  expect(await screen.findByText('薄弱环节 (0)')).toHaveFocus();
  expect(mutate).toHaveBeenCalledWith(expect.objectContaining({
    expectedRetirement: { profileVersion: 3, lastSeen: point.last_seen },
    update: expect.objectContaining({ weak_points_remove: [key] }),
  }));
  expect(screen.queryByRole('button', { name: '标记已掌握' })).toBeNull();
});
