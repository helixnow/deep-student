import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCtInvokeHandlers, setCtInvokeHandlers } from '../../../../tests/ct/mocks/tauri-core-mock';
import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import { APP_EVENTS } from '@/events';
import { useCrossFeatureHandoffs } from '@/app/hooks/useCrossFeatureHandoffs';
import {
  awaitChatPrefillRender,
  confirmChatPrefillRender,
  peekPendingChatNavigation,
  resetChatNavigationHandshakeForTest,
  takeNewSessionPrefill,
} from '@/shared/pendingChatNavigation';
import { UnifiedDailySprintPlayer } from '../UnifiedDailySprintPlayer';
import { buildFallbackSettlement } from '../sprintBridge';
import { getSprintCheckpointStorageKey, loadSprintCheckpoint } from '../sprintCheckpointStorage';
import type {
  DailySprintPlan,
  ExamReadinessSnapshot,
  SettleSprintSessionRequest,
} from '../sprintContracts';

const ttsMocks = vi.hoisted(() => ({
  speak: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
}));

vi.mock('@/utils/tts', () => ({
  speak: ttsMocks.speak,
  stop: ttsMocks.stop,
}));

function buildReadinessFixture(): ExamReadinessSnapshot {
  return {
    spaceId: 'space_resilience',
    examDate: '2026-11-29',
    daysUntilExam: 10,
    phase: 'reinforce',
    effectiveTargetRetention: 0.91,
    dailyNewCardQuota: 10,
    newIntakeFrozen: false,
    predictedExamRetrievability: 0.85,
    currentRetrievability: 0.88,
    totalActiveItems: 20,
    selectedSprintCount: 2,
    estimatedSprintMinutes: 5,
    estimatedSprintSeconds: 300,
    deferredBacklogCount: 0,
    breakdown: {
      fsrsDueCount: 1,
      fsrsNewCount: 0,
      mistakeDueCount: 1,
      mindmapWeakCount: 0,
    },
    computedAtMs: 1_762_000_000_000,
  };
}

function buildResiliencePlan(): DailySprintPlan {
  return {
    planSessionId: 'sprint_resilience_1',
    config: {
      spaceId: 'space_resilience',
      rootFolderId: 'fld_res',
      examDate: '2026-11-29',
      sprintBudgetMinutes: 15,
      baseTargetRetention: 0.88,
      defaultDeckId: null,
      dayRolloverHour: 4,
    },
    readinessBefore: buildReadinessFixture(),
    deferredBacklogCount: 0,
    generatedVariantsCount: 0,
    createdAtMs: 1_762_000_000_000,
    items: [
      {
        kind: 'fsrs_card',
        sprintItemId: 'fsrs:latex_cloze_1',
        cardStateId: 'state_latex_1',
        ankiCardId: 'card_latex_1',
        deckName: '大学物理::相对论',
        cardFormat: 'cloze',
        front: '质能方程 $E = {{c1::mc^2}}$，以及 $\\int_a^b f(x)dx = $ {{c2::$F(b)-F(a)$}}。',
        back: '质能等价与微积分基本定理',
        fields: {
          Text: '质能方程 $E = {{c1::mc^2}}$，以及 $\\int_a^b f(x)dx = $ {{c2::$F(b)-F(a)$}}。',
          Back: '质能等价与微积分基本定理',
        },
        templateId: null,
        state: 2,
        lapses: 0,
        reps: 2,
        stability: 4,
        difficulty: 5,
        sourceAnchor: {
          anchorUri: 'ds-anchor://v1/pdf/doc_physics?page=12',
          kind: 'pdf',
          resourceId: 'doc_physics',
          label: '大学物理.pdf',
          page: 12,
          startMs: null,
          blockId: null,
          nodeId: null,
          questionId: null,
          quote: null,
        },
        triage: {
          utilityScore: 0.09,
          currentRetrievability: 0.78,
          examRetrievabilityBefore: 0.72,
          importance: 1.4,
          estimatedSeconds: 18,
          conceptTags: ['质能方程'],
        },
      },
      {
        kind: 'mistake_question',
        sprintItemId: 'mistake:plan_img_1',
        planId: 'plan_img_1',
        examId: 'exam_circuit',
        examName: '电路分析期中卷',
        questionId: 'q_circuit_1',
        originalQuestionId: 'q_circuit_1',
        originalUpdatedAt: 'circuit-v1',
        planUpdatedAt: 'plan-circuit-v1',
        isVariant: false,
        variantBadgeReason: null,
        questionType: 'single_choice',
        content: '根据阅读材料和电路图，求节点电压 $U_a$。',
        options: [
          { key: 'A', content: '2V' },
          { key: 'B', content: '4V' },
        ],
        images: [
          {
            id: 'att_circuit_fig1',
            name: 'circuit_fig1.png',
            mime: 'image/png',
            hash: 'hash_fig1',
            role: 'question',
          },
        ],
        materials: [
          {
            id: 'mat_shared_1',
            content: '已知理想电源 $U_s = 12\\text{V}$，电阻 $R_1 = 2\\Omega, R_2 = 4\\Omega$。',
            images: [],
            version: 1,
          },
        ],
        answer: 'B',
        explanation: '分压公式 $U_a = 12 \\times \\frac{2}{6} = 4\\text{V}$。',
        structuredData: null,
        originalPromptPreview: null,
        originalAnswerPreview: null,
        lapsesCount: 2,
        repetitions: 1,
        intervalDays: 2,
        sourceAnchor: null,
        triage: {
          utilityScore: 0.08,
          currentRetrievability: 0.65,
          examRetrievabilityBefore: 0.6,
          importance: 1.5,
          estimatedSeconds: 35,
          conceptTags: ['节点电压法'],
        },
      },
    ],
  };
}

describe('UnifiedDailySprintPlayer resilience, mobile UX, rescue tools, images & Cloze LaTeX', () => {
  beforeEach(() => {
    resetCtInvokeHandlers();
    localStorage.clear();
    ttsMocks.speak.mockClear();
    ttsMocks.stop.mockClear();
  });

  afterEach(() => {
    resetChatNavigationHandshakeForTest();
    vi.restoreAllMocks();
  });

  it('waits for the correct composer, cancels on Back, retries, and retains help across undo and restart', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(max-width: 767px)', media: query,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }) as unknown as MediaQueryList);
    const plan = buildResiliencePlan();
    const setView = vi.fn();
    const onClose = vi.fn();
    const space = 'space_resilience';
    const requests: SettleSprintSessionRequest[] = [];
    setCtInvokeHandlers({
      'plugin:host|call': async (_cmd, payload) => {
        if (payload?.method !== 'settleSprintSession') return null;
        const req = (payload.args as SettleSprintSessionRequest[])[0]!;
        requests.push(req);
        return buildFallbackSettlement(req);
      },
    });
    renderHook(() => useCrossFeatureHandoffs(vi.fn(), setView, false));
    const first = render(
      <UnifiedDailySprintPlayer spaceId={space} initialPlan={plan} usePortal={false} onClose={onClose} />,
    );
    const click = (id: string) => fireEvent.click(screen.getByTestId(id));
    click('sprint-ask-ai');
    expect(setView).toHaveBeenCalledWith('chat-v2');
    expect(peekPendingChatNavigation()?.kind).toBe('new-session');
    expect(screen.getByTestId('sprint-return-from-source')).toHaveTextContent('正在带入第 1 题');
    act(() => { handleAndroidBack(); });
    expect(peekPendingChatNavigation()).toBeNull();
    expect(takeNewSessionPrefill()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    click('sprint-ask-ai');
    const failed = takeNewSessionPrefill()!;
    act(() => { failed.onPrefillResult?.(false); });
    expect(loadSprintCheckpoint(space)).toBeNull();
    expect(screen.getByTestId('sprint-return-from-source')).toHaveTextContent('未能带入题目');
    click('sprint-retry-ai');
    const request = takeNewSessionPrefill()!;
    expect(request.content).toContain('质能方程');
    act(() => {
      awaitChatPrefillRender('target', request);
      confirmChatPrefillRender('previous', request.content);
      confirmChatPrefillRender('target', '');
    });
    expect(loadSprintCheckpoint(space)).toBeNull();
    act(() => { confirmChatPrefillRender('target', request.content); });
    expect(screen.getByTestId('sprint-return-from-source')).toHaveTextContent('返回冲刺');
    expect(loadSprintCheckpoint(space)?.aiHelpItemIds).toEqual([plan.items[0].sprintItemId]);
    click('sprint-return-from-source');
    click('sprint-reveal-button');
    click('sprint-rate-3');
    click('sprint-undo-last');
    expect(loadSprintCheckpoint(space)?.completedRecords).toHaveLength(0);
    first.unmount();

    render(<UnifiedDailySprintPlayer spaceId={space} usePortal={false} onClose={onClose} />);
    expect(screen.getByTestId('sprint-resumed-badge')).toBeTruthy();
    click('sprint-reveal-button');
    click('sprint-rate-3');
    click('sprint-ask-ai');
    const second = takeNewSessionPrefill()!;
    expect(second.content).toContain('节点电压');
    expect(second.content).not.toContain('质能方程');
    click('sprint-return-from-source');
    expect(second.signal?.aborted).toBe(true);
    click('sprint-option-B');
    click('sprint-reveal-button');
    click('sprint-rate-3');
    await screen.findByTestId('sprint-settlement-screen');
    expect(requests[0].aiHelpItemIds).toEqual([plan.items[0].sprintItemId]);
    expect(screen.getByTestId('settlement-first-pass-rate')).toHaveTextContent('100.0%');
    expect(screen.getByTestId('settlement-no-ai-pass')).toHaveTextContent('1 项');
    expect(screen.getByTestId('settlement-ai-help')).toHaveTextContent('1 项');
  });

  it('keeps the requested plan when settling an interrupted sprint needs a retry', async () => {
    const old = buildResiliencePlan();
    const next = {
      ...old,
      planSessionId: 'next',
      config: { ...old.config, defaultDeckId: 'other', sprintBudgetMinutes: 5 },
      items: old.items.slice(0, 1),
    };
    const requests: SettleSprintSessionRequest[] = [];
    setCtInvokeHandlers({ 'plugin:host|call': async (_cmd, payload) => {
      if (payload?.method !== 'settleSprintSession') return null;
      requests.push((payload.args as SettleSprintSessionRequest[])[0]!);
      if (requests.length === 1) throw new Error('old receipt unavailable');
      return buildFallbackSettlement(requests[0]);
    } });
    const initial = render(<UnifiedDailySprintPlayer initialPlan={old} usePortal={false} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('sprint-reveal-button'));
    fireEvent.click(screen.getByTestId('sprint-rate-3'));
    initial.unmount();

    render(
      <UnifiedDailySprintPlayer initialPlan={next} usePortal={false} onClose={vi.fn()}
        defaultDeckIdOverride="other" sprintBudgetMinutesOverride={5} />,
    );
    await screen.findByText('old receipt unavailable');
    const pending = loadSprintCheckpoint(null);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByTestId('sprint-progress-ordinal')).toHaveTextContent('1 / 1');
    expect(pending?.settlementPending).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      planSessionId: old.planSessionId,
      defaultDeckIdOverride: old.config.defaultDeckId,
      sprintBudgetMinutesOverride: old.config.sprintBudgetMinutes,
      examDateOverride: old.config.examDate,
    });
    expect(requests[1]).toEqual(requests[0]);
    expect(loadSprintCheckpoint(null)).toBeNull();
  });

  it('replays an early settlement after a lost reply instead of appending ratings to an already used session ID', async () => {
    const plan = buildResiliencePlan();
    const requests: SettleSprintSessionRequest[] = [];
    setCtInvokeHandlers({ 'plugin:host|call': async (_cmd, payload) => {
      if (payload?.method !== 'settleSprintSession') return null;
      const req = (payload.args as SettleSprintSessionRequest[])[0]!;
      requests.push(req);
      if (requests.length === 1) throw new Error('reply lost after commit');
      return buildFallbackSettlement(requests[0]);
    } });
    const initial = render(<UnifiedDailySprintPlayer initialPlan={plan} usePortal={false} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('sprint-reveal-button'));
    fireEvent.click(screen.getByTestId('sprint-rate-3'));
    fireEvent.click(screen.getByTestId('sprint-player-exit'));
    await screen.findByText('reply lost after commit');
    expect(loadSprintCheckpoint(null)?.settlementPending).toBe(true);
    initial.unmount();
    render(<UnifiedDailySprintPlayer usePortal={false} onClose={vi.fn()} />);
    await screen.findByTestId('sprint-settlement-screen');
    expect(screen.queryByTestId('sprint-mistake-stage')).toBeNull();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(loadSprintCheckpoint(null)).toBeNull();
  });

  function rejectCheckpointWrites() {
    const write = localStorage.setItem;
    return vi.spyOn(localStorage, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === getSprintCheckpointStorageKey(null)) throw new DOMException('Full', 'QuotaExceededError');
      write.call(this, key, value);
    });
  }

  it('retries an AI-only checkpoint without losing the help marker or changing the question', () => {
    const plan = buildResiliencePlan();
    renderHook(() => useCrossFeatureHandoffs(vi.fn(), vi.fn(), false));
    render(<UnifiedDailySprintPlayer initialPlan={plan} usePortal={false} onClose={vi.fn()} />);
    const failure = rejectCheckpointWrites();
    fireEvent.click(screen.getByTestId('sprint-ask-ai'));
    const request = takeNewSessionPrefill()!;
    act(() => {
      awaitChatPrefillRender('sprint-help', request);
      confirmChatPrefillRender('sprint-help', request.content);
    });
    expect(screen.getByTestId('sprint-checkpoint-status')).toHaveTextContent('本机未能保存进度');
    expect(loadSprintCheckpoint(null)).toBeNull();
    failure.mockRestore();
    fireEvent.click(screen.getByTestId('sprint-retry-save'));
    expect(loadSprintCheckpoint(null)).toMatchObject({
      cursor: 0, aiHelpItemIds: [plan.items[0].sprintItemId], completedRecords: [],
    });
    expect(screen.getByTestId('sprint-progress-ordinal')).toHaveTextContent('1 / 2');
  });

  it('keeps the receipt and retries only cleanup if removal fails after settlement', async () => {
    const onSettled = vi.fn();
    setCtInvokeHandlers({ 'plugin:host|call': async (_cmd, payload) => {
      if (payload?.method !== 'settleSprintSession') return null;
      return buildFallbackSettlement((payload.args as SettleSprintSessionRequest[])[0]!);
    } });
    render(<UnifiedDailySprintPlayer initialPlan={buildResiliencePlan()} usePortal={false}
      onSettled={onSettled} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('sprint-reveal-button'));
    fireEvent.click(screen.getByTestId('sprint-rate-3'));
    const failure = vi.spyOn(localStorage, 'removeItem').mockImplementation(() => { throw new Error('denied'); });
    fireEvent.click(screen.getByTestId('sprint-player-exit'));
    await screen.findByTestId('sprint-settlement-screen');
    expect(screen.getByTestId('sprint-checkpoint-status')).toHaveTextContent('未能清除旧进度');
    expect(loadSprintCheckpoint(null)?.settlementPending).toBe(true);
    failure.mockRestore();
    fireEvent.click(screen.getByTestId('sprint-retry-save'));
    expect(loadSprintCheckpoint(null)).toBeNull();
    expect(onSettled).toHaveBeenCalledOnce();
    expect(screen.getByTestId('sprint-settlement-screen')).toBeInTheDocument();
  });

  it('keeps the active question and focus through a pagehide failure, retry and undo cleanup', () => {
    const plan = buildResiliencePlan();
    render(<UnifiedDailySprintPlayer initialPlan={plan} usePortal={false} onClose={vi.fn()} />);
    const click = (id: string) => fireEvent.click(screen.getByTestId(id));
    click('sprint-reveal-button');
    click('sprint-rate-3');
    const option = screen.getByTestId('sprint-option-B');
    option.focus();
    const failure = rejectCheckpointWrites();
    fireEvent(window, new Event('pagehide'));
    const status = screen.getByTestId('sprint-checkpoint-status').querySelector('[aria-live="polite"]')!;
    expect(status).toHaveTextContent('本机未能保存进度');
    expect(option).toHaveFocus();
    expect(screen.getByTestId('sprint-option-B')).toBe(option);
    failure.mockRestore();
    click('sprint-retry-save');
    expect(status).toBeEmptyDOMElement();
    expect(loadSprintCheckpoint(null)?.cursor).toBe(1);
    vi.spyOn(localStorage, 'removeItem').mockImplementationOnce(() => { throw new Error('denied'); });
    click('sprint-undo-last');
    expect(status).toHaveTextContent('未能清除旧进度');
    click('sprint-retry-save');
    expect(loadSprintCheckpoint(null)).toBeNull();
    expect(status).toBeEmptyDOMElement();
  });

  it('settles on exit even if both the ordinary save and pending marker hit quota', async () => {
    const settled = vi.fn();
    setCtInvokeHandlers({ 'plugin:host|call': async (_cmd, payload) => {
      if (payload?.method !== 'settleSprintSession') return null;
      const req = (payload.args as SettleSprintSessionRequest[])[0]!;
      settled(req);
      return buildFallbackSettlement(req);
    } });
    rejectCheckpointWrites();
    render(<UnifiedDailySprintPlayer initialPlan={buildResiliencePlan()} usePortal={false} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('sprint-reveal-button'));
    fireEvent.click(screen.getByTestId('sprint-rate-3'));
    expect(screen.getByTestId('sprint-retry-save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('sprint-player-exit'));
    await screen.findByTestId('sprint-settlement-screen');
    expect(settled).toHaveBeenCalledOnce();
    expect(settled.mock.calls[0][0].completedItems).toHaveLength(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('sprint-checkpoint-status').querySelector('[aria-live]')).toBeEmptyDOMElement();
    expect(loadSprintCheckpoint(null)).toBeNull();
  });

  it('invalidates an older editable copy before a failed final save and lost settlement reply', async () => {
    const requests: SettleSprintSessionRequest[] = [];
    setCtInvokeHandlers({ 'plugin:host|call': async (_cmd, payload) => {
      if (payload?.method !== 'settleSprintSession') return null;
      const req = (payload.args as SettleSprintSessionRequest[])[0]!;
      requests.push(req);
      if (requests.length === 1) throw new Error('reply lost');
      return buildFallbackSettlement(req);
    } });
    const onClose = vi.fn();
    const initial = render(<UnifiedDailySprintPlayer initialPlan={buildResiliencePlan()} usePortal={false} onClose={onClose} />);
    const click = (id: string) => fireEvent.click(screen.getByTestId(id));
    click('sprint-reveal-button');
    click('sprint-rate-3');
    expect(loadSprintCheckpoint(null)?.cursor).toBe(1);
    rejectCheckpointWrites();
    click('sprint-option-B');
    click('sprint-reveal-button');
    click('sprint-rate-3');
    await screen.findByText('reply lost');
    expect(localStorage.getItem(getSprintCheckpointStorageKey(null))).toBeNull();
    expect(loadSprintCheckpoint(null)?.settlementPending).toBe(true);
    click('sprint-player-exit');
    expect(onClose).not.toHaveBeenCalled();
    expect(await screen.findByText('仍然退出')).toBeInTheDocument();
    initial.unmount();
    render(<UnifiedDailySprintPlayer usePortal={false} onClose={onClose} />);
    await screen.findByTestId('sprint-settlement-screen');
    expect(requests[0].completedItems).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(loadSprintCheckpoint(null)).toBeNull();
  });

  it('counts an unanswered choice as a miss, and a correct retry as a final pass only', async () => {
    const plan = buildResiliencePlan();
    plan.items = [plan.items[1]];
    const requests: SettleSprintSessionRequest[] = [];
    setCtInvokeHandlers({ 'plugin:host|call': async (_cmd, payload) => {
      if (payload?.method !== 'settleSprintSession') return null;
      const req = (payload.args as SettleSprintSessionRequest[])[0]!;
      requests.push(req);
      return buildFallbackSettlement(req);
    } });
    render(<UnifiedDailySprintPlayer initialPlan={plan} usePortal={false} onClose={vi.fn()} />);
    fireEvent.keyDown(window, { key: ' ' });
    expect(screen.getByTestId('sprint-mistake-feedback')).toHaveTextContent('还没作答');
    fireEvent.keyDown(window, { key: ' ' });
    fireEvent.click(screen.getByTestId('sprint-option-B'));
    fireEvent.click(screen.getByTestId('sprint-reveal-button'));
    fireEvent.click(screen.getByTestId('sprint-rate-3'));
    await screen.findByTestId('sprint-settlement-screen');
    expect(requests[0].completedItems.map(({ rating, passed }) => [rating, passed])).toEqual([[1, false], [3, true]]);
    expect(screen.getByTestId('settlement-first-pass-rate').textContent).toBe('0.0%');
    expect(screen.getByTestId('settlement-no-ai-pass')).toHaveTextContent('0 项');
    fireEvent.click(screen.getByRole('button', { name: '回看本轮作答（1 题）' }));
    expect(screen.getByText('未选择').closest('li')).toHaveTextContent(
      /第 1 次.*未选择.*自评 重来.*第 2 次.*你的选择 B · 4V.*自评 良好.*参考答案 B · 4V/,
    );
  });

  it('persists progress checkpoint to localStorage, auto-resumes after remount, and clears checkpoint after settlement', async () => {
    const plan = buildResiliencePlan();
    const settledRequests: SettleSprintSessionRequest[] = [];
    setCtInvokeHandlers({
      'plugin:host|call': async (_cmd, payload) => {
        if (payload?.method === 'settleSprintSession') {
          const req = (payload.args as SettleSprintSessionRequest[])[0]!;
          settledRequests.push(req);
          return buildFallbackSettlement(req);
        }
        return null;
      },
    });

    const first = render(
      <UnifiedDailySprintPlayer
        spaceId="space_resilience"
        initialPlan={plan}
        usePortal={false}
        onClose={vi.fn()}
      />,
    );

    // Rate card 1 via keyboard
    await act(async () => {
      fireEvent.keyDown(window, { key: ' ' });
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: '3' });
    });

    await waitFor(() => {
      expect(screen.getByTestId('sprint-progress-ordinal').textContent).toBe('2 / 2');
    });

    const saved = loadSprintCheckpoint('space_resilience');
    expect(saved).not.toBeNull();
    expect(saved?.planSessionId).toBe('sprint_resilience_1');
    expect(saved?.cursor).toBe(1);
    expect(saved?.completedRecords).toHaveLength(1);

    // Simulate OS killing the app / remounting fresh without initialPlan
    first.unmount();

    render(
      <UnifiedDailySprintPlayer
        spaceId="space_resilience"
        usePortal={false}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('sprint-progress-ordinal').textContent).toBe('2 / 2');
    });
    expect(screen.getByTestId('sprint-resumed-badge')).toBeTruthy();

    // Finish card 2 -> settles with BOTH completed records and clears checkpoint
    await act(async () => {
      fireEvent.keyDown(window, { key: ' ' });
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: '3' });
    });

    await screen.findByTestId('sprint-settlement-screen');
    expect(settledRequests).toHaveLength(1);
    expect(settledRequests[0]?.completedItems).toHaveLength(2);
    expect(loadSprintCheckpoint('space_resilience')).toBeNull();
  });

  it('collapses to a compact bottom return bar on <640px mobile when viewing source and restores sprint via button or Android back', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(max-width: 639px)' || query === '(max-width: 767px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList);

    const plan = buildResiliencePlan();
    const anchorRevealer = vi.fn(async () => ({ ok: true, outcome: 'revealed', elapsedMs: 5 }));
    const onClose = vi.fn();

    render(
      <UnifiedDailySprintPlayer
        initialPlan={plan}
        anchorRevealer={anchorRevealer}
        usePortal={false}
        onClose={onClose}
      />,
    );

    await act(async () => {
      fireEvent.keyDown(window, { key: ' ' });
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('sprint-fsrs-reveal-source'));
    });

    // Mobile docked state: collapsed compact return bar, not fullscreen dialog
    const docked = screen.getByTestId('unified-daily-sprint-player');
    expect(docked.getAttribute('data-mobile-docked')).toBe('true');
    expect(docked.classList.contains('fixed')).toBe(false);
    expect(screen.getByTestId('sprint-return-from-source').textContent).toContain('正在查看来源 · 回到冲刺');

    // Android back first returns from source view back into the sprint without closing
    act(() => {
      expect(handleAndroidBack()).toBe(true);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('sprint-return-from-source')).toBeNull();
    expect(screen.getByTestId('sprint-rating-bar')).toBeTruthy();

    // Android back again closes when 0 items completed
    act(() => {
      expect(handleAndroidBack()).toBe(true);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows restore-fullscreen button on desktop splitDocked and hides keyboard badges on mobile viewports', async () => {
    const plan = buildResiliencePlan();
    const anchorRevealer = vi.fn(async () => ({ ok: true, outcome: 'revealed', elapsedMs: 5 }));

    render(
      <UnifiedDailySprintPlayer
        initialPlan={plan}
        anchorRevealer={anchorRevealer}
        usePortal={false}
        onClose={vi.fn()}
      />,
    );

    await act(async () => {
      fireEvent.keyDown(window, { key: ' ' });
    });

    // Rating button kbd and provenance O kbd both carry mobile-hiding classes
    const rate1Kbd = screen.getByTestId('sprint-rate-1').querySelector('kbd');
    expect(rate1Kbd?.className).toContain('hidden');
    expect(rate1Kbd?.className).toContain('sm:inline');

    const sourceKbd = screen.getByTestId('sprint-fsrs-reveal-source').querySelector('kbd');
    expect(sourceKbd?.className).toContain('hidden');
    expect(sourceKbd?.className).toContain('sm:inline-block');

    await act(async () => {
      fireEvent.click(screen.getByTestId('sprint-fsrs-reveal-source'));
    });
    const restoreBtn = screen.getByTestId('sprint-restore-fullscreen');
    fireEvent.click(restoreBtn);
    expect(screen.queryByTestId('sprint-restore-fullscreen')).toBeNull();
  });

  it('enforces 280ms pointer anti-misclick guard after reveal, supports Undo, Ask AI rescue, and TTS read-aloud', async () => {
    const plan = buildResiliencePlan();
    const prefillEvents: Array<{ content?: string; newSession?: boolean }> = [];
    const listener = (event: Event) => prefillEvents.push((event as CustomEvent).detail);
    window.addEventListener(APP_EVENTS.PREFILL_CHAT_INPUT, listener);

    try {
      render(
        <UnifiedDailySprintPlayer
          initialPlan={plan}
          usePortal={false}
          onClose={vi.fn()}
        />,
      );

      // TTS toggle speaks current card
      fireEvent.click(screen.getByTestId('sprint-tts-toggle'));
      expect(ttsMocks.speak).toHaveBeenCalledTimes(1);

      // Reveal card 1 and immediately fire a real pointer click (detail: 1) within 280ms -> ignored!
      fireEvent.click(screen.getByTestId('sprint-reveal-button'));
      fireEvent.click(screen.getByTestId('sprint-rate-3'), { detail: 1 });
      expect(screen.getByTestId('sprint-progress-ordinal').textContent).toBe('1 / 2');

      // Keyboard rating (or click after >280ms) advances to card 2
      await act(async () => {
        fireEvent.keyDown(window, { key: '3' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('sprint-progress-ordinal').textContent).toBe('2 / 2');
      });

      // Undo button restores card 1 in revealed state
      fireEvent.click(screen.getByTestId('sprint-undo-last'));
      await waitFor(() => {
        expect(screen.getByTestId('sprint-progress-ordinal').textContent).toBe('1 / 2');
      });
      expect(screen.getByTestId('sprint-rating-bar')).toBeTruthy();

      // Ask AI dispatches PREFILL_CHAT_INPUT with card context and docks player
      fireEvent.click(screen.getByTestId('sprint-ask-ai'));
      expect(prefillEvents).toHaveLength(1);
      expect(prefillEvents[0]?.content).toContain('质能方程');
      expect(prefillEvents[0]?.newSession).toBe(true);
      expect(screen.getByTestId('unified-daily-sprint-player').getAttribute('data-split-docked')).toBe('true');
    } finally {
      window.removeEventListener(APP_EVENTS.PREFILL_CHAT_INPUT, listener);
    }
  });

  it('does not offer to retry the previous item after grading in desktop split view', () => {
    renderHook(() => useCrossFeatureHandoffs(vi.fn(), vi.fn(), false));
    render(<UnifiedDailySprintPlayer initialPlan={buildResiliencePlan()} usePortal={false} onClose={vi.fn()} />);
    const click = (id: string) => fireEvent.click(screen.getByTestId(id));
    click('sprint-ask-ai');
    const request = takeNewSessionPrefill()!;
    act(() => { request.onPrefillResult?.(false); });
    expect(screen.getByTestId('sprint-ask-ai')).toHaveTextContent('重试');
    click('sprint-reveal-button');
    click('sprint-rate-3');
    expect(screen.getByTestId('sprint-progress-ordinal')).toHaveTextContent('2 / 2');
    expect(screen.getByTestId('sprint-ask-ai')).toHaveTextContent('问 AI 讲透');
  });

  it('renders plain-text Cloze LaTeX with KaTeX and renders mistake card images and shared reading materials', async () => {
    const plan = buildResiliencePlan();
    setCtInvokeHandlers({
      vfs_get_attachment_content: async (_cmd, payload) => {
        if (payload?.attachmentId === 'att_circuit_fig1') {
          return {
            found: true,
            content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          };
        }
        return { found: false, content: null };
      },
    });

    const { container } = render(
      <UnifiedDailySprintPlayer
        initialPlan={plan}
        usePortal={false}
        onClose={vi.fn()}
      />,
    );

    // Card 1: plain Cloze with LaTeX renders KaTeX spans instead of leaking raw `$` delimiters
    await act(async () => {
      fireEvent.keyDown(window, { key: ' ' });
    });
    const katexNodes = container.querySelectorAll('.katex');
    expect(katexNodes.length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId('sprint-fsrs-stage').textContent).not.toContain('$E =');
    expect(screen.getByTestId('sprint-fsrs-stage').textContent).not.toContain('$F(b)-F(a)$');

    // Advance to Card 2: mistake card with shared reading material and question image
    await act(async () => {
      fireEvent.keyDown(window, { key: '3' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('sprint-mistake-stage')).toBeTruthy();
    });
    expect(screen.getByTestId('sprint-mistake-materials').textContent).toContain('12');
    const mistakeImg = await screen.findByTestId('sprint-mistake-image');
    expect(mistakeImg.getAttribute('src')).toContain('data:image/png;base64,');
  });
});
