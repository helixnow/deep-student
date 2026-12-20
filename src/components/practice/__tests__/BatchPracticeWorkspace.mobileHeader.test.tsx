import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PracticeDraft } from '@/api/practiceApi';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: true }),
  useIsMobile: () => true,
}));

import {
  MobileHeaderActiveViewSync,
  MobileHeaderProvider,
  useMobileHeader,
  useMobileHeaderContext,
} from '@/components/layout/MobileHeaderContext';
import {
  MobileSubviewChromeProvider,
  useMobileSubviewChromeHost,
} from '@/components/layout/MobileSubviewChromeContext';
import BatchPracticeWorkspace from '../BatchPracticeWorkspace';

function makeDraft(): PracticeDraft {
  return {
    id: 'draft-mobile-1',
    scope_id: 'exam-1',
    paper_id: null,
    title: '顺序',
    mode: 'sequential',
    questions: [
      {
        id: 'q1',
        exam_id: 'exam-1',
        content: 'What is 1 + 1?',
        question_type: 'single_choice',
        options: [
          { key: 'A', content: '2' },
          { key: 'B', content: '3' },
        ],
        answer: 'A',
        explanation: '1 + 1 = 2',
        status: 'unattempted',
        user_answer: '',
        is_correct: null,
        attempt_count: 0,
        correct_count: 0,
        tags: [],
        is_favorite: false,
        is_bookmarked: false,
        source_type: 'manual',
        created_at: '',
        updated_at: '',
        images: [],
      },
    ],
    answers: {},
    marked_ids: [],
    current_index: 0,
    elapsed_seconds: 0,
    duration_seconds: null,
    deadline: null,
    revision: 1,
    created_at: '',
    updated_at: '',
  };
}

function MobileHeaderInspector() {
  const { config } = useMobileHeaderContext();
  return (
    <header data-testid="unified-mobile-header">
      <h1 data-testid="mobile-header-title">{config.title ?? ''}</h1>
      <span data-testid="mobile-header-subtitle">{config.subtitle ?? ''}</span>
      {config.onMenuClick && (
        <button type="button" data-testid="mobile-header-back" onClick={config.onMenuClick}>
          Back
        </button>
      )}
      <div data-testid="mobile-header-actions">{config.rightActions}</div>
    </header>
  );
}

function LearningHubMobileShell({
  showPractice,
  onBack,
}: {
  showPractice: boolean;
  onBack: () => void;
}) {
  const { activeSubviewChrome, subviewChromeHost } = useMobileSubviewChromeHost();

  useMobileHeader(
    'learning-hub',
    {
      title: activeSubviewChrome ? activeSubviewChrome.title : '新题目集',
      subtitle: activeSubviewChrome?.subtitle,
      showBackArrow: true,
      onMenuClick: activeSubviewChrome ? activeSubviewChrome.onBack : undefined,
      rightActions: activeSubviewChrome ? activeSubviewChrome.rightActions : undefined,
    },
    [activeSubviewChrome],
  );

  return (
    <MobileSubviewChromeProvider value={subviewChromeHost}>
      <MobileHeaderInspector />
      {showPractice && (
        <BatchPracticeWorkspace practiceId="draft-mobile-1" onBack={onBack} isActive={true} />
      )}
    </MobileSubviewChromeProvider>
  );
}

describe('BatchPracticeWorkspace mobile header integration', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.notify.mockReset();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'qbank_get_practice') return makeDraft();
      if (cmd === 'qbank_resume_practice_grading') return null;
      if (cmd === 'qbank_get_question') return { is_favorite: false, ai_feedback: null };
      if (cmd === 'qbank_save_practice') {
        return { ...makeDraft(), revision: 2, updated_at: '2026-11-30T00:00:00Z' };
      }
      return null;
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('mounts on mobile without infinite re-render loop and cleans up header on unmount', async () => {
    const onBack = vi.fn();
    const { rerender } = render(
      <MobileHeaderProvider>
        <MobileHeaderActiveViewSync activeView="learning-hub" />
        <LearningHubMobileShell showPractice={true} onBack={onBack} />
      </MobileHeaderProvider>,
    );

    await screen.findByText('What is 1 + 1?');

    await waitFor(() => {
      expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('顺序');
      expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('00:00');
    });

    // Right actions (answer sheet + submit) are projected into the unified header
    const actionsContainer = screen.getByTestId('mobile-header-actions');
    expect(actionsContainer.querySelectorAll('button').length).toBe(2);

    // Clicking the unified header back button invokes leave -> onBack
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-header-back'));
    });
    await waitFor(() => {
      expect(onBack).toHaveBeenCalledTimes(1);
    });

    // Unmounting BatchPracticeWorkspace restores the host tab header cleanly
    rerender(
      <MobileHeaderProvider>
        <MobileHeaderActiveViewSync activeView="learning-hub" />
        <LearningHubMobileShell showPractice={false} onBack={onBack} />
      </MobileHeaderProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('新题目集');
      expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('');
      expect(screen.getByTestId('mobile-header-actions').querySelectorAll('button').length).toBe(0);
    });
  });

  it('keeps actions inside a mistake redo dialog even with a page header behind it', async () => {
    function RedoHost() {
      const { activeSubviewChrome, subviewChromeHost } = useMobileSubviewChromeHost();
      return (
        <MobileSubviewChromeProvider value={subviewChromeHost}>
          <div data-testid="outside-chrome">{activeSubviewChrome?.rightActions}</div>
          <div role="dialog" aria-modal="true">
            <BatchPracticeWorkspace practiceId="draft-mobile-1" onBack={vi.fn()} hideBackButton />
          </div>
        </MobileSubviewChromeProvider>
      );
    }
    render(<RedoHost />);
    await screen.findByText('What is 1 + 1?');
    expect(screen.getByTestId('outside-chrome')).toBeEmptyDOMElement();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toContainElement(screen.getByRole('button', { name: '交卷' }));
    const sheet = screen.getByRole('button', { name: '答题卡' });
    expect(dialog).toContainElement(sheet);
    fireEvent.click(sheet);
    expect(screen.getByTestId('batch-answer-sheet-drawer')).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByTestId('batch-answer-sheet-drawer')).toBeNull();
  });

  it('resets active mobile header config to default when a direct writer unmounts (clearConfig defense-in-depth)', () => {
    function DirectWriter() {
      useMobileHeader('learning-hub', { title: 'Stale Title', subtitle: '01:23' }, [], true);
      return <div>writer</div>;
    }

    function Harness() {
      const [mounted, setMounted] = useState(true);
      return (
        <MobileHeaderProvider>
          <MobileHeaderActiveViewSync activeView="learning-hub" />
          <MobileHeaderInspector />
          <button type="button" onClick={() => setMounted(false)}>
            Unmount
          </button>
          {mounted && <DirectWriter />}
        </MobileHeaderProvider>
      );
    }

    render(<Harness />);
    expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('Stale Title');
    expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('01:23');

    fireEvent.click(screen.getByRole('button', { name: 'Unmount' }));
    expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('');
    expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('');
  });

  it('compresses submitted mobile result header into a single compact h-9 bar omitting zero unanswered/pending noise', async () => {
    const base = makeDraft();
    const q2 = { ...base.questions[0]!, id: 'q2', content: 'What is 2 + 2?' };
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'qbank_get_practice') {
        return {
          id: 'attempt-mobile-1',
          scope_id: 'exam-1',
          paper_id: null,
          title: '第 1 轮阶段诊断练习',
          mode: 'sequential',
          questions: [base.questions[0]!, q2],
          answers: { q1: 'A', q2: 'B' },
          marked_ids: [],
          results: [
            { question_id: 'q1', status: 'correct', is_correct: true, score: 100, feedback: null, error: null, source_available: true, submission_id: 's1' },
            { question_id: 'q2', status: 'incorrect', is_correct: false, score: 0, feedback: null, error: null, source_available: true, submission_id: 's2' },
          ],
          elapsed_seconds: 280,
          duration_seconds: null,
          status: 'completed',
          origin_device_id: 'dev-1',
          created_at: '',
          submitted_at: '2026-11-30T00:05:00Z',
        };
      }
      if (cmd === 'qbank_resume_practice_grading') return null;
      if (cmd === 'qbank_get_question') return { is_favorite: false, ai_feedback: null };
      if (cmd === 'qbank_get_history') return [];
      return null;
    });

    function SubmittedMobileHarness() {
      const { activeSubviewChrome, subviewChromeHost } = useMobileSubviewChromeHost();
      useMobileHeader(
        'learning-hub',
        {
          title: activeSubviewChrome?.title ?? '',
          subtitle: activeSubviewChrome?.subtitle,
          showBackArrow: true,
          onMenuClick: activeSubviewChrome?.onBack,
          rightActions: activeSubviewChrome?.rightActions,
        },
        [activeSubviewChrome],
      );
      return (
        <MobileSubviewChromeProvider value={subviewChromeHost}>
          <MobileHeaderInspector />
          <BatchPracticeWorkspace practiceId="attempt-mobile-1" submitted onBack={vi.fn()} isActive />
        </MobileSubviewChromeProvider>
      );
    }

    render(
      <MobileHeaderProvider>
        <MobileHeaderActiveViewSync activeView="learning-hub" />
        <SubmittedMobileHarness />
      </MobileHeaderProvider>,
    );

    await screen.findByText('What is 1 + 1?');

    const bar = screen.getByTestId('batch-mobile-result-bar');
    expect(bar.className).toContain('h-9');
    expect(bar.className).toContain('flex-nowrap');
    expect(bar.textContent).not.toContain('0 题');
    expect(bar.textContent).not.toContain('未答0');
    expect(bar.textContent).not.toContain('待批0');
    expect(bar.querySelector('[data-testid="batch-result-filter-select"]')).not.toBeNull();
    expect(screen.queryByTestId('batch-desktop-toolbar')).toBeNull();
  });

  it('clears active result filter when external navigation targets a question excluded by the filter', async () => {
    const base = makeDraft();
    const q2 = { ...base.questions[0]!, id: 'q2', content: 'What is 2 + 2?' };
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'qbank_get_practice') {
        return {
          id: 'attempt-filter-nav-1',
          scope_id: 'exam-1',
          paper_id: null,
          title: '筛选外跳测试',
          mode: 'sequential',
          questions: [base.questions[0]!, q2],
          answers: { q1: 'B', q2: 'A' },
          marked_ids: [],
          results: [
            { question_id: 'q1', status: 'incorrect', is_correct: false, score: 0, feedback: null, error: null, source_available: true, submission_id: 's1' },
            { question_id: 'q2', status: 'correct', is_correct: true, score: 100, feedback: null, error: null, source_available: true, submission_id: 's2' },
          ],
          elapsed_seconds: 120,
          duration_seconds: null,
          status: 'completed',
          origin_device_id: 'dev-1',
          created_at: '',
          submitted_at: '2026-11-30T00:05:00Z',
        };
      }
      if (cmd === 'qbank_resume_practice_grading') return null;
      if (cmd === 'qbank_get_question') return { is_favorite: false, ai_feedback: null };
      if (cmd === 'qbank_get_history') return [];
      return null;
    });

    let externalNavigate: ((target: number | string) => Promise<void>) | null = null;

    render(
      <MobileHeaderProvider>
        <MobileHeaderActiveViewSync activeView="learning-hub" />
        <BatchPracticeWorkspace
          practiceId="attempt-filter-nav-1"
          submitted
          onBack={vi.fn()}
          isActive
          onNavigateReady={(fn) => {
            externalNavigate = fn;
          }}
        />
      </MobileHeaderProvider>,
    );

    await screen.findByText('What is 1 + 1?');
    const filterTrigger = screen.getByTestId('batch-result-filter-select');
    fireEvent.click(filterTrigger);
    const wrongOption = await screen.findByRole('menuitem', { name: '错题' });
    fireEvent.click(wrongOption);
    expect(filterTrigger).toHaveAttribute('data-value', 'wrong');
    expect(screen.getByText('1 / 1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看全部题目' })).toBeEnabled();

    await waitFor(() => {
      expect(externalNavigate).not.toBeNull();
    });
    await externalNavigate!('q2');

    expect(await screen.findByText('What is 2 + 2?')).toBeInTheDocument();
    expect(screen.getByTestId('batch-result-filter-select')).toHaveAttribute('data-value', 'all');
  });
});
