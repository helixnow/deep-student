import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { formatQbankGenerationError, isUnconfiguredModelError } from '@/hooks/useQbankAiGeneration';
import { formatAnswerMathMarkdown } from '../practiceAnswerText';
import { QuestionExplanation } from '../QuestionExplanation';
import { classifyAttemptResult } from '../BatchPracticeWorkspace';
import { truncatePreservingMath } from '@/components/ReviewPlanView';
import { filterLearnerVisibleConceptTags } from '@/components/exam-sprint/cards/SprintFsrsCardStage';
import { summarizeWeakMindmapCandidates } from '@/features/study-space/scheduler/examHorizonScheduler';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => null),
}));

describe('QBank / Practice / Exam-Sprint regression fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('extracts structured error objects without [object Object] and detects unconfigured model errors', () => {
    const rawObj = { code: 'NO_ACTIVE_MODEL', message: 'No model configured' };
    const formatted = formatQbankGenerationError(rawObj);
    expect(formatted).not.toContain('[object Object]');
    expect(isUnconfiguredModelError(rawObj.message)).toBe(true);
    expect(isUnconfiguredModelError(formatted)).toBe(true);

    const genericObj = { code: 'TIMEOUT', message: 'Gateway timeout' };
    expect(formatQbankGenerationError(genericObj)).toBe('Gateway timeout');
    expect(isUnconfiguredModelError('Gateway timeout')).toBe(false);
  });

  it('normalizes LaTeX delimiters and bare LaTeX commands in answers without altering plain answers', () => {
    expect(formatAnswerMathMarkdown('1. x / X\n2. 2')).toBe('1. x / X\n2. 2');
    expect(formatAnswerMathMarkdown('1. \\frac{1}{2} / 0.5\n2. \\sqrt{2}')).toBe(
      '1. $\\frac{1}{2}$ / 0.5\n2. $\\sqrt{2}$',
    );
    expect(formatAnswerMathMarkdown('\\(a^2 + b^2 = c^2\\)')).toBe('$a^2 + b^2 = c^2$');
  });

  it('truncates review queue preview text without splitting $...$ math formulas', () => {
    const text = '已知函数满足极限条件 $\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1$ 且连续可导';
    const truncated = truncatePreservingMath(text, 24);
    const dollarCount = (truncated.match(/\$/g) ?? []).length;
    expect(dollarCount % 2).toBe(0);
    expect(truncated.endsWith('…')).toBe(true);
  });

  it('renders [媒体 @file_id:mm:ss] (with or without space) as clickable media timestamp chips', () => {
    render(
      <QuestionExplanation
        questionId="q-media-1"
        defaultExpanded
        explanation="详细推导见课堂讲解 [媒体 @file_lec01:01:15] 与补充 [媒体@file_lec01:1:02:05]。"
      />,
    );

    const badges = document.querySelectorAll('[data-media-ref-badge="true"]');
    expect(badges.length).toBe(2);
    expect(screen.queryByText(/\[媒体\s*@file_lec01/)).toBeNull();
    expect(badges[0]?.textContent).toContain('01:15');
    expect(badges[1]?.textContent).toContain('1:02:05');
  });

  it('classifies partial-credit results distinctly from wrong results', () => {
    expect(classifyAttemptResult({ status: 'partial', is_correct: false })).toBe('partial');
    expect(classifyAttemptResult({ status: 'incorrect', is_correct: false })).toBe('wrong');
    expect(classifyAttemptResult({ status: 'unanswered', is_correct: false })).toBe('unanswered');
    expect(classifyAttemptResult({ status: 'correct', is_correct: true })).toBe('correct');
    expect(classifyAttemptResult({ status: 'pending', is_correct: null })).toBe('pending');
  });

  it('filters technical internal tags like mindmap-card from sprint cards', () => {
    expect(filterLearnerVisibleConceptTags(['mindmap-card', '拉格朗日中值定理', '_sys', 'MINDMAP-CARD'])).toEqual([
      '拉格朗日中值定理',
    ]);
  });

  it('distinguishes distinct mindmap count from weak cloze node count', () => {
    const makeNode = (idx: number) => ({
      kind: 'mindmap_cloze' as const,
      mindmapId: 'mm_single_map',
      mindmapTitle: '数据结构总览',
      nodeId: `n_${idx}`,
      ancestorPath: ['数据结构'],
      siblingHints: [],
      fullText: `节点 ${idx}`,
      maskedText: `节点 [___]`,
      blankedRanges: [{ start: 3, end: 5 }],
      noteExcerpt: null,
      attempts: 0,
      misses: 0,
      daysSinceLastReview: 1,
      conceptTags: ['数据结构'],
      sourceAnchor: {
        anchorUri: `ds-anchor://v1/mindmap/mm_single_map?node=n_${idx}`,
        kind: 'mindmap' as const,
        resourceId: 'mm_single_map',
        label: '数据结构总览',
        page: null,
        startMs: null,
        blockId: null,
        nodeId: `n_${idx}`,
        questionId: null,
        quote: null,
      },
    });
    const summary = summarizeWeakMindmapCandidates(Array.from({ length: 6 }, (_, i) => makeNode(i)));
    expect(summary).toEqual({ distinctMindmapCount: 1, weakNodeCount: 6 });
  });
});
