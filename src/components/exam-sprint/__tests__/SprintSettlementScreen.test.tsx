import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { APP_EVENTS } from '@/events';
import zhReview from '../../../locales/zh-CN/review.json';
import enReview from '../../../locales/en-US/review.json';
import { SprintSettlementScreen } from '../SprintSettlementScreen';
import type { SprintSessionSettlement } from '../sprintContracts';

const EMOJI_RE = /[\p{Extended_Pictographic}]/u;

function buildSettlementFixture(
  overrides: Partial<SprintSessionSettlement> = {},
): SprintSessionSettlement {
  return {
    planSessionId: 'sprint_settle_1',
    readinessBefore: {
      spaceId: 'space_math',
      examDate: '2026-11-29',
      daysUntilExam: 18,
      phase: 'reinforce',
      effectiveTargetRetention: 0.92,
      dailyNewCardQuota: 15,
      newIntakeFrozen: false,
      predictedExamRetrievability: 0.864,
      currentRetrievability: 0.88,
      totalActiveItems: 120,
      selectedSprintCount: 28,
      estimatedSprintMinutes: 14,
      estimatedSprintSeconds: 840,
      deferredBacklogCount: 16,
      breakdown: {
        fsrsDueCount: 14,
        fsrsNewCount: 4,
        mistakeDueCount: 6,
        mindmapWeakCount: 4,
      },
      computedAtMs: 1_762_000_000_000,
    },
    readinessAfter: {
      spaceId: 'space_math',
      examDate: '2026-11-29',
      daysUntilExam: 18,
      phase: 'reinforce',
      effectiveTargetRetention: 0.92,
      dailyNewCardQuota: 15,
      newIntakeFrozen: false,
      predictedExamRetrievability: 0.891,
      currentRetrievability: 0.915,
      totalActiveItems: 120,
      selectedSprintCount: 0,
      estimatedSprintMinutes: 0,
      estimatedSprintSeconds: 0,
      deferredBacklogCount: 16,
      breakdown: {
        fsrsDueCount: 0,
        fsrsNewCount: 0,
        mistakeDueCount: 0,
        mindmapWeakCount: 0,
      },
      computedAtMs: 1_762_000_840_000,
    },
    readinessDeltaPctPoints: 2.7,
    totalCompleted: 28,
    passedCount: 24,
    firstRatingPassedCount: 24,
    againCount: 4,
    totalElapsedSeconds: 840,
    studyTimeRecordedSeconds: 840,
    masteryEventsWritten: 28,
    byKind: {
      fsrsCards: 18,
      mistakes: 6,
      variantsSolved: 3,
      mindmapNodes: 4,
    },
    conceptDeltas: [
      { concept: '定积分换元法', scoreAfter: 0.78, outcome: 'improved' },
      { concept: '泰勒展开余项', scoreAfter: 0.52, outcome: 'needs_reinforce' },
    ],
    ...overrides,
  };
}

function collectAllStrings(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') {
    out.push(node);
  } else if (Array.isArray(node)) {
    for (const item of node) collectAllStrings(item, out);
  } else if (node && typeof node === 'object') {
    for (const val of Object.values(node)) collectAllStrings(val, out);
  }
  return out;
}

describe('SprintSettlementScreen', () => {
  it('renders verified before/after Exam Readiness, tabular-nums metrics, modality breakdown, and concept mastery deltas with zero emojis', () => {
    const onFinish = vi.fn();
    const onExtraSprint = vi.fn();
    const settlement = buildSettlementFixture();

    const { container } = render(
      <SprintSettlementScreen
        settlement={settlement}
        deferredBacklogCount={16}
        onFinish={onFinish}
        onExtraSprint={onExtraSprint}
      />,
    );

    const beforeEl = screen.getByTestId('settlement-readiness-before');
    const afterEl = screen.getByTestId('settlement-readiness-after');
    const deltaEl = screen.getByTestId('settlement-readiness-delta');
    const durationEl = screen.getByTestId('settlement-duration-value');
    const totalEl = screen.getByTestId('settlement-completed-total');
    const firstPassEl = screen.getByTestId('settlement-first-pass-rate');

    expect(beforeEl.textContent).toBe('86.4%');
    expect(afterEl.textContent).toBe('89.1%');
    expect(deltaEl.textContent).toBe('+2.7%');
    expect(durationEl.textContent).toBe('14 分钟');
    expect(totalEl.textContent).toBe('28');
    expect(firstPassEl.textContent).toBe('85.7%');

    for (const el of [beforeEl, afterEl, deltaEl, durationEl, totalEl, firstPassEl]) {
      expect(el.className).toContain('font-mono');
      expect(el.className).toContain('tabular-nums');
    }

    expect(container.textContent).toContain('闪卡 18 · 题库 6 · 导图节点 4');
    expect(container.textContent).not.toContain('错题 6');
    expect(container.textContent).toContain('含 3 道 AI 变式');
    expect(container.textContent).toContain('一次通过 24 / 28');
    expect(screen.getByTestId('settlement-encouragement').textContent).toBe(
      zhReview.examSprint.settlement.encourageStrong,
    );
    expect(container.textContent).toContain('定积分换元法');
    expect(container.textContent).toContain('78%');
    expect(screen.getByTestId('settlement-deferred-note').textContent).toContain('16');

    expect(EMOJI_RE.test(container.textContent ?? '')).toBe(false);

    fireEvent.click(screen.getByTestId('settlement-extra-sprint'));
    expect(onExtraSprint).toHaveBeenCalledWith(10);

    fireEvent.click(screen.getByTestId('settlement-finish-button'));
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('distinguishes retries, opened AI prompts, and old receipts without a first-rating breakdown', () => {
    const settlement = buildSettlementFixture({
      totalCompleted: 2, passedCount: 2, firstRatingPassedCount: 1,
      aiHelpOpenedCount: 2, firstRatingWithoutAiCount: 0, againCount: 1,
    });
    const view = render(<SprintSettlementScreen settlement={settlement} onFinish={vi.fn()} />);
    expect(screen.getByTestId('settlement-first-pass-rate')).toHaveTextContent('50.0%');
    expect(screen.getByTestId('settlement-ai-help')).toHaveTextContent('2 项打开过 AI 讲解');
    expect(screen.getByTestId('settlement-no-ai-pass')).toHaveTextContent('0 项');
    expect(screen.getByTestId('settlement-encouragement')).toHaveTextContent(zhReview.examSprint.settlement.encouragePractice);

    const legacy = buildSettlementFixture({ firstRatingPassedCount: undefined, unconfirmedCount: 2 });
    view.rerender(<SprintSettlementScreen settlement={legacy} onFinish={vi.fn()} />);
    expect(screen.getByText(zhReview.examSprint.settlement.metricFinalPass)).toBeInTheDocument();
    expect(screen.queryByText(zhReview.examSprint.settlement.metricFirstPass)).toBeNull();
    expect(screen.queryByTestId('settlement-ai-help')).toBeNull();
    expect(screen.queryByTestId('settlement-no-ai-pass')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('2 项评分未获确认');
  });

  it('handles cold-start null retrievability without NaN and enforces zero emojis across both zh-CN and en-US examSprint bundles', () => {
    const base = buildSettlementFixture();
    const coldSettlement = buildSettlementFixture({
      readinessBefore: {
        ...base.readinessBefore,
        examDate: null,
        daysUntilExam: null,
        phase: 'unscheduled',
        predictedExamRetrievability: null,
        totalActiveItems: 0,
      },
      readinessAfter: {
        ...base.readinessAfter,
        examDate: null,
        daysUntilExam: null,
        phase: 'unscheduled',
        predictedExamRetrievability: null,
        totalActiveItems: 0,
      },
      readinessDeltaPctPoints: null,
      totalCompleted: 0,
      passedCount: 0,
      totalElapsedSeconds: 25,
    });

    const { container } = render(
      <SprintSettlementScreen settlement={coldSettlement} onFinish={() => {}} />,
    );

    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Infinity');
    expect(EMOJI_RE.test(container.textContent ?? '')).toBe(false);

    const zhStrings = collectAllStrings((zhReview as Record<string, unknown>).examSprint);
    const enStrings = collectAllStrings((enReview as Record<string, unknown>).examSprint);
    expect(zhStrings.length).toBeGreaterThan(20);
    expect(enStrings.length).toBe(zhStrings.length);
    for (const s of [...zhStrings, ...enStrings]) {
      expect(EMOJI_RE.test(s)).toBe(false);
    }
  });

  it('makes concept mastery rows clickable to launch AI reinforcement chat and closes settlement', () => {
    const onFinish = vi.fn();
    const received: Array<{ content?: string; newSession?: boolean; autoSend?: boolean }> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(APP_EVENTS.PREFILL_CHAT_INPUT, listener);

    try {
      const settlement = buildSettlementFixture();
      render(<SprintSettlementScreen settlement={settlement} onFinish={onFinish} />);

      const conceptButtons = screen.getAllByTestId('settlement-concept-button');
      expect(conceptButtons).toHaveLength(2);
      const weakBtn = conceptButtons.find((btn) => btn.getAttribute('data-outcome') === 'needs_reinforce');
      expect(weakBtn).toBeTruthy();
      expect(weakBtn!.getAttribute('data-concept')).toBe('泰勒展开余项');

      fireEvent.click(weakBtn!);
      expect(received).toHaveLength(1);
      expect(received[0]?.content).toContain('泰勒展开余项');
      expect(received[0]?.newSession).toBe(true);
      expect(received[0]?.autoSend).toBe(false);
      expect(onFinish).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(APP_EVENTS.PREFILL_CHAT_INPUT, listener);
    }
  });
});
