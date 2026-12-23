import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetCtInvokeHandlers, setCtInvokeHandlers } from '../../../../tests/ct/mocks/tauri-core-mock';
import zhReview from '../../../locales/zh-CN/review.json';
import enReview from '../../../locales/en-US/review.json';
import { ExamReadinessHud } from '../ExamReadinessHud';
import {
  getSprintLauncherSnapshot,
  refreshSprintReadiness,
  resetSprintLauncherStoreForTest,
  setSprintReadinessForTest,
} from '../sprintLauncherStore';
import { getLocalSprintDateKey, getSprintCheckpointStorageKey } from '../sprintCheckpointStorage';
import { sanitizeExamReadinessSnapshot } from '../sprintBridge';
import type { ExamReadinessSnapshot } from '../sprintContracts';

const EMOJI_RE = /[\p{Extended_Pictographic}]/u;

function buildHudReadiness(
  overrides: Partial<ExamReadinessSnapshot> = {},
): ExamReadinessSnapshot {
  return {
    spaceId: 'space_physics',
    examDate: '2026-11-29',
    daysUntilExam: 18,
    phase: 'reinforce',
    effectiveTargetRetention: 0.91,
    dailyNewCardQuota: 14,
    newIntakeFrozen: false,
    predictedExamRetrievability: 0.864,
    currentRetrievability: 0.89,
    totalActiveItems: 64,
    selectedSprintCount: 22,
    estimatedSprintMinutes: 12,
    estimatedSprintSeconds: 720,
    deferredBacklogCount: 18,
    breakdown: {
      fsrsDueCount: 12,
      fsrsNewCount: 4,
      mistakeDueCount: 4,
      mindmapWeakCount: 2,
    },
    computedAtMs: 1_762_000_000_000,
    ...overrides,
  };
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

describe('ExamReadinessHud', () => {
  beforeEach(() => {
    resetCtInvokeHandlers();
    resetSprintLauncherStoreForTest();
  });

  it('renders study-space-header, agenda-strip, and mobile-banner variants with D-18, 86.4%, and 12-minute CTA, triggering openDailySprint on click', () => {
    setSprintReadinessForTest(buildHudReadiness());

    const headerView = render(<ExamReadinessHud variant="study-space-header" />);
    const headerEl = screen.getByTestId('exam-readiness-hud-header');
    expect(headerEl.textContent).toContain('D-18');
    expect(headerEl.textContent).toContain('预测提取率 86.4%');
    expect(headerEl.textContent).toContain('开始今日冲刺 · 预计 12 分钟');
    expect(EMOJI_RE.test(headerEl.textContent ?? '')).toBe(false);

    fireEvent.click(screen.getByTestId('hud-header-sprint-cta'));
    expect(getSprintLauncherSnapshot().isOpen).toBe(true);
    expect(getSprintLauncherSnapshot().launchOptions?.source).toBe('study-space-header');
    headerView.unmount();

    resetSprintLauncherStoreForTest();
    setSprintReadinessForTest(buildHudReadiness());

    const agendaView = render(<ExamReadinessHud variant="agenda-strip" />);
    const agendaEl = screen.getByTestId('exam-readiness-hud-agenda');
    expect(agendaEl.textContent).toContain('D-18');
    expect(agendaEl.textContent).toContain('86.4%');
    expect(agendaEl.textContent).toContain('开始今日冲刺 · 预计 12 分钟');
    expect(EMOJI_RE.test(agendaEl.textContent ?? '')).toBe(false);

    fireEvent.click(screen.getByTestId('wb-agenda-sprint-cta'));
    expect(getSprintLauncherSnapshot().isOpen).toBe(true);
    expect(getSprintLauncherSnapshot().launchOptions?.source).toBe('desktop-agenda');
    agendaView.unmount();

    resetSprintLauncherStoreForTest();
    setSprintReadinessForTest(buildHudReadiness());

    render(<ExamReadinessHud variant="mobile-banner" />);
    const mobileEl = screen.getByTestId('exam-readiness-hud-mobile');
    expect(mobileEl.textContent).toContain('D-18');
    expect(mobileEl.textContent).toContain('预测提取率 86.4%');
    expect(screen.getByTestId('hud-mobile-breakdown').textContent).toContain('闪卡 16 · 题库 4 · 导图节点 2');
    expect(screen.getByTestId('hud-mobile-deferred').textContent).toContain('18');
    const mobileCta = screen.getByTestId('hud-mobile-sprint-cta');
    expect(mobileCta.textContent).toContain('开始今日冲刺 · 预计 12 分钟');
    expect(mobileCta.className).toContain('min-h-[48px]');
    expect(EMOJI_RE.test(mobileEl.textContent ?? '')).toBe(false);

    fireEvent.click(mobileCta);
    expect(getSprintLauncherSnapshot().isOpen).toBe(true);
    expect(getSprintLauncherSnapshot().launchOptions?.source).toBe('mobile-banner');
  });

  it('handles D-Day (D=0), post-exam maintenance (D=-3), and unscheduled [设置考期] action cleanly', () => {
    setSprintReadinessForTest(
      buildHudReadiness({
        daysUntilExam: 0,
        phase: 'sprint',
        effectiveTargetRetention: 0.94,
      }),
    );
    const ddayView = render(<ExamReadinessHud variant="study-space-header" />);
    expect(screen.getByTestId('exam-readiness-hud-header').textContent).toContain('D-Day');
    ddayView.unmount();

    setSprintReadinessForTest(
      buildHudReadiness({
        daysUntilExam: -3,
        phase: 'maintenance',
        effectiveTargetRetention: 0.88,
      }),
    );
    const postView = render(<ExamReadinessHud variant="study-space-header" />);
    expect(screen.getByTestId('exam-readiness-hud-header').textContent).toContain('D+3 · 考后维持');
    postView.unmount();

    setSprintReadinessForTest(
      buildHudReadiness({
        examDate: null,
        daysUntilExam: null,
        phase: 'unscheduled',
      }),
    );
    render(<ExamReadinessHud variant="mobile-banner" />);
    expect(screen.getByTestId('hud-mobile-set-exam').textContent).toContain('设置考期');
    expect(screen.getByTestId('exam-readiness-hud-mobile').textContent).toContain('7 日预测提取率 86.4%');
  });

  it('launches global sprint when active space has 0 items but global due items exist, and disables caught-up CTA when global is also 0 (DEFECT-4)', async () => {
    setCtInvokeHandlers({
      'plugin:host|call': async (_cmd, payload) => {
        if (payload?.method === 'getExamReadiness') {
          return buildHudReadiness({
            spaceId: null,
            selectedSprintCount: 5,
            estimatedSprintMinutes: 3,
            estimatedSprintSeconds: 180,
          });
        }
        return null;
      },
    });
    setSprintReadinessForTest(
      buildHudReadiness({
        spaceId: 'space_empty',
        selectedSprintCount: 0,
        estimatedSprintMinutes: 0,
        estimatedSprintSeconds: 0,
      }),
    );

    const view = render(<ExamReadinessHud variant="agenda-strip" />);
    const cta = screen.getByTestId('wb-agenda-sprint-cta');
    await waitFor(() => {
      expect(cta.textContent).toContain('冲刺全部待复习');
      expect(cta).not.toBeDisabled();
    });

    fireEvent.click(cta);
    expect(getSprintLauncherSnapshot().isOpen).toBe(true);
    expect(getSprintLauncherSnapshot().launchOptions).toMatchObject({
      source: 'desktop-agenda',
      spaceId: null,
      rootFolderId: null,
      defaultDeckIdOverride: null,
    });
    view.unmount();

    resetSprintLauncherStoreForTest();
    setCtInvokeHandlers({
      'plugin:host|call': async (_cmd, payload) => {
        if (payload?.method === 'getExamReadiness') {
          return buildHudReadiness({
            spaceId: null,
            selectedSprintCount: 0,
            estimatedSprintMinutes: 0,
            estimatedSprintSeconds: 0,
          });
        }
        return null;
      },
    });
    setSprintReadinessForTest(
      buildHudReadiness({
        spaceId: 'space_empty',
        selectedSprintCount: 0,
        estimatedSprintMinutes: 0,
        estimatedSprintSeconds: 0,
      }),
    );

    render(<ExamReadinessHud variant="agenda-strip" />);
    const idleCta = screen.getByTestId('wb-agenda-sprint-cta');
    await waitFor(() => {
      expect(idleCta.textContent).toContain('今日已清零');
      expect(idleCta).toBeDisabled();
    });
    fireEvent.click(idleCta);
    expect(getSprintLauncherSnapshot().isOpen).toBe(false);
  });

  const exam = buildHudReadiness({
    daysUntilExam: 1,
    newIntakeFrozen: true,
    selectedSprintCount: 47,
    selectedByKind: { cards: 37, mistakes: 10, mindmap: 0 },
    deferredBacklogCount: 13,
    estimatedSprintMinutes: 15,
    breakdown: { fsrsDueCount: 50, fsrsNewCount: 0, mistakeDueCount: 10, mindmapWeakCount: 0 },
  });
  const config = {
    spaceId: exam.spaceId, rootFolderId: null, defaultDeckId: null, examDate: exam.examDate,
    sprintBudgetMinutes: 15, baseTargetRetention: 0.88, dayRolloverHour: 4,
  };
  const shorter = {
    ...exam,
    selectedSprintCount: 29,
    selectedByKind: { cards: 21, mistakes: 8, mindmap: 0 },
    deferredBacklogCount: 31,
    estimatedSprintMinutes: 10,
  };

  it('keeps the due backlog visible during the freeze and previews only the selected round', async () => {
    const calls: unknown[] = [];
    setCtInvokeHandlers({
      'plugin:host|call': async (_cmd, payload) => {
        calls.push(payload);
        return shorter;
      },
    });
    setSprintReadinessForTest(exam, config);
    render(<ExamReadinessHud variant="mobile-banner" />);
    expect(screen.getByTestId('hud-mobile-breakdown')).toHaveTextContent('暂停普通新卡');
    expect(screen.getByTestId('hud-mobile-deferred')).toHaveTextContent('13');
    fireEvent.click(screen.getByRole('button', { name: '10 分钟' }));
    await waitFor(() => expect(screen.getByTestId('hud-mobile-deferred')).toHaveTextContent('31'));
    expect(screen.getByTestId('sprint-selection')).toHaveTextContent('21 / 50');
    expect(calls).toEqual([expect.objectContaining({
      method: 'getExamReadiness',
      args: [expect.objectContaining({ spaceId: exam.spaceId, sprintBudgetMinutesOverride: 10 })],
    })]);
    fireEvent.click(screen.getByTestId('hud-mobile-sprint-cta'));
    expect(getSprintLauncherSnapshot().launchOptions?.sprintBudgetMinutesOverride).toBe(10);
    expect(getSprintLauncherSnapshot().config?.sprintBudgetMinutes).toBe(15);
  });

  it('ignores a stale preview after returning to the original budget', async () => {
    let resolve!: (value: ExamReadinessSnapshot) => void;
    const response = new Promise<ExamReadinessSnapshot>((done) => { resolve = done; });
    setCtInvokeHandlers({ 'plugin:host|call': async () => response });
    setSprintReadinessForTest(exam, config);
    render(<ExamReadinessHud variant="mobile-banner" />);
    fireEvent.click(screen.getByRole('button', { name: '10 分钟' }));
    expect(screen.getByTestId('hud-mobile-sprint-cta')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '15 分钟' }));
    await act(async () => { resolve(shorter); await response; });
    expect(screen.getByTestId('hud-mobile-deferred')).toHaveTextContent('13');
    fireEvent.click(screen.getByTestId('hud-mobile-sprint-cta'));
    expect(getSprintLauncherSnapshot().launchOptions?.sprintBudgetMinutesOverride).toBeNull();
  });

  it('falls back to totals when the host omits a selection or returns inconsistent counts', () => {
    for (const selectedByKind of [undefined, { cards: 38, mistakes: 10, mindmap: 0 },
      { cards: 37.1, mistakes: 10, mindmap: 0 }, { cards: 38, mistakes: 10, mindmap: -1 }]) {
      const parsed = sanitizeExamReadinessSnapshot({ ...exam, selectedByKind });
      expect(parsed?.selectedByKind).toBeUndefined();
      expect(parsed?.selectedSprintCount).toBe(47);
    }
    setSprintReadinessForTest({ ...exam, selectedByKind: undefined }, { ...config, sprintBudgetMinutes: 5 });
    render(<ExamReadinessHud variant="mobile-banner" />);
    expect(screen.queryByTestId('sprint-selection')).toBeNull();
    expect(screen.queryByRole('group', { name: '本轮时长' })).toBeNull();
    expect(screen.getByTestId('hud-mobile-deferred')).toHaveTextContent('47');
    expect(screen.getByTestId('hud-mobile-breakdown')).toHaveTextContent('暂停普通新卡');
  });

  it('preserves the chosen budget across same-scope snapshots but requests fresh counts', async () => {
    let calls = 0;
    setCtInvokeHandlers({
      'plugin:host|call': async () => {
        calls += 1;
        return calls === 1 ? shorter : { ...shorter, deferredBacklogCount: 27 };
      },
    });
    setSprintReadinessForTest(exam, config);
    render(<ExamReadinessHud variant="mobile-banner" />);
    fireEvent.click(screen.getByRole('button', { name: '10 分钟' }));
    await waitFor(() => expect(screen.getByTestId('hud-mobile-deferred')).toHaveTextContent('31'));
    act(() => setSprintReadinessForTest({ ...exam, computedAtMs: Date.now() }, { ...config }));
    await waitFor(() => expect(screen.getByTestId('hud-mobile-deferred')).toHaveTextContent('27'));
    expect(calls).toBe(2);
    expect(screen.getByRole('button', { name: '10 分钟' })).toHaveAttribute('aria-pressed', 'true');
    act(() => setSprintReadinessForTest({ ...exam, examDate: null }, { ...config, examDate: null }));
    expect(screen.getByRole('button', { name: '15 分钟' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('does not invent a 15-minute config when the plan is available but configuration fails', async () => {
    const methods: string[] = [];
    setCtInvokeHandlers({
      'plugin:host|call': async (_cmd, payload) => {
        methods.push(String(payload?.method));
        if (payload?.method === 'getExamHorizonConfig') throw new Error('offline');
        return { ...exam, selectedByKind: undefined, selectedSprintCount: 14, estimatedSprintMinutes: 5 };
      },
    });
    await refreshSprintReadiness({ spaceId: exam.spaceId });
    render(<ExamReadinessHud variant="mobile-banner" />);
    expect(screen.queryByRole('group', { name: '本轮时长' })).toBeNull();
    expect(screen.getByTestId('hud-mobile-set-exam')).toBeDisabled();
    expect(screen.getByTestId('hud-mobile-sprint-cta')).toHaveTextContent('预计 5 分钟');
    fireEvent.click(screen.getByTestId('hud-mobile-sprint-cta'));
    expect(getSprintLauncherSnapshot().launchOptions?.sprintBudgetMinutesOverride).toBeNull();
    expect(methods).not.toContain('updateExamHorizonConfig');
  });

  it.each([false, true])('reflects an existing round without changing its checkpoint (settling=%s)', (settlementPending) => {
    const key = getSprintCheckpointStorageKey(exam.spaceId);
    const checkpoint = JSON.stringify({
      version: 1, dateKey: getLocalSprintDateKey(), planSessionId: 'saved', plan: { items: [] },
      queue: Array(47).fill({}), completedRecords: [{}], cursor: 1, settlementPending,
    });
    localStorage.setItem(key, checkpoint);
    try {
      setSprintReadinessForTest(exam, config);
      render(<ExamReadinessHud variant="mobile-banner" />);
      expect(screen.queryByTestId('sprint-plan')).toBeNull();
      expect(screen.getByTestId('hud-mobile-sprint-cta')).toHaveTextContent(
        settlementPending ? '继续结算 · 已作答 1 次' : '继续上轮 · 第 2 / 47 项',
      );
      expect(localStorage.getItem(key)).toBe(checkpoint);
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('excludes unadmitted new cards from a frozen round and its due deferrals', () => {
    setSprintReadinessForTest({
      ...exam,
      selectedSprintCount: 2, deferredBacklogCount: 0, selectedNewCardCount: 0,
      selectedByKind: { cards: 2, mistakes: 0, mindmap: 0 },
      breakdown: { fsrsDueCount: 2, fsrsNewCount: 300, mistakeDueCount: 0, mindmapWeakCount: 0 },
    }, config);
    render(<ExamReadinessHud variant="mobile-banner" />);
    expect(screen.getByTestId('sprint-selection')).toHaveTextContent('2 / 2');
    expect(screen.getByTestId('sprint-plan')).toHaveTextContent('300 张新卡未加入');
    expect(screen.getByTestId('hud-mobile-deferred')).toHaveTextContent('到期顺延 0');
  });

  it('maintains 100% examSprint key tree parity between zh-CN/review.json and en-US/review.json', () => {
    const zhExamSprint = (zhReview as Record<string, unknown>).examSprint as Record<string, unknown>;
    const enExamSprint = (enReview as Record<string, unknown>).examSprint as Record<string, unknown>;
    expect(zhExamSprint).toBeDefined();
    expect(enExamSprint).toBeDefined();
    expect(collectKeyPaths(zhExamSprint)).toEqual(collectKeyPaths(enExamSprint));
  });
});
