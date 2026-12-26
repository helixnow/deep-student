import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetExamSheetSessionDetail, mockResumeQuestionImport, mockInvoke } = vi.hoisted(() => ({
  mockGetExamSheetSessionDetail: vi.fn(),
  mockResumeQuestionImport: vi.fn(),
  mockInvoke: vi.fn(),
}));

const storeState = vi.hoisted(() => ({
  focusMode: false,
  mockExamSession: null,
  timedSession: null,
  dailyPractice: null,
  generatedPaper: null,
  practiceSessions: {} as Record<string, unknown>,
  setFocusMode: vi.fn(),
  setMockExamSession: vi.fn(),
}));

const hookState = vi.hoisted(() => ({
  examUpdate: null as { id: string; name: string; updatedAt: number } | null,
  practiceSessionOwner: {
    examId: 'exam-1',
    viewInstanceId: 'entries-test-view',
  },
  questions: [
    {
      id: 'q_1',
      cardId: 'card_q_1',
      questionLabel: 'Q1',
      content: 'Question 1',
      ocrText: 'Question 1',
      questionType: 'single_choice',
      options: [],
      answer: 'A',
      explanation: 'Explanation 1',
      difficulty: 'easy',
      tags: ['tag-1'],
      status: 'new',
      userAnswer: '',
      isCorrect: null,
      userNote: '',
      attemptCount: 0,
      correctCount: 0,
      lastAttemptAt: undefined,
      isFavorite: true,
      images: [],
    },
  ],
  currentIndex: 0,
  stats: {
    total: 1,
    mastered: 0,
    review: 0,
    inProgress: 0,
    newCount: 1,
    correctRate: 0,
  },
  isLoading: false,
  error: null,
  loadQuestions: vi.fn(),
  setDrillDraftDirty: vi.fn(),
  submitAnswer: vi.fn(),
  markCorrect: vi.fn(),
  navigate: vi.fn(),
  setPracticeMode: vi.fn(),
  practiceMode: 'sequential',
  refreshStats: vi.fn(),
  refreshQuestion: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) => {
      if (key === 'editor.discardDraftTitle') return '放弃未提交的内容？';
      if (key === 'editor.discardDraftDescription') return '离开当前视图会清除尚未提交或保存的内容。';
      if (key === 'common:actions.discard') return '放弃';
      return typeof fallback === 'string' ? fallback : key;
    },
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mockInvoke,
}));

vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    getExamSheetSessionDetail: mockGetExamSheetSessionDetail,
    resumeQuestionImport: mockResumeQuestionImport,
  },
}));

vi.mock('@/hooks/useQuestionBankSession', () => ({
  useQuestionBankSession: () => hookState,
}));

vi.mock('@/stores/questionBankStore', () => ({
  // zustand store 形态：可调用（selector）且带 .getState()
  useQuestionBankStore: Object.assign(
    (selector: (state: typeof storeState) => unknown) => selector(storeState),
    { getState: () => storeState },
  ),
  // 真实签名: (value: unknown, expectedExamId: string) => QbankPracticeHandoff | PracticeHandoffHydrationFailure
  // ExamContentView 顶层具名导入并在 hydratePracticeSession 分支调用；mock 默认返回校验失败
  validateQbankPracticeHandoff: vi.fn((_value: unknown, _expectedExamId: string) => ({
    ok: false as const,
    code: 'INVALID_PRACTICE_HANDOFF' as const,
    hint: 'mocked validator',
  })),
  // 真实实现：owner.examId + owner.viewInstanceId 齐全时返回 JSON 元组键，否则 null
  getPracticeSessionKey: (owner: { examId?: string; viewInstanceId?: string } | null) =>
    owner?.examId && owner?.viewInstanceId
      ? JSON.stringify([owner.examId, owner.viewInstanceId])
      : null,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: {
    log: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/debug-panel/plugins/ExamSheetProcessingDebugPlugin', () => ({
  emitExamSheetDebug: vi.fn(),
}));

vi.mock('@/components/QuestionBankEditor', () => ({
  default: ({ onDraftDirtyChange, onModeChange, settingsPanelOpen, browseMode, onPracticeQuestion }: {
    onDraftDirtyChange?: (dirty: boolean) => void;
    onModeChange?: (mode: 'timed' | 'random') => void;
    settingsPanelOpen?: boolean;
    browseMode?: boolean;
    onPracticeQuestion?: (questionId: string) => void;
  }) => (
    <div data-testid="question-bank-editor" data-settings-open={String(settingsPanelOpen)} data-browse={String(Boolean(browseMode))}>
      {onPracticeQuestion && (
        <button type="button" onClick={() => onPracticeQuestion('q_1')}>practice this question</button>
      )}
      <button type="button" onClick={() => onModeChange?.('timed')}>configure timed practice</button>
      <button type="button" onClick={() => onModeChange?.('random')}>switch to random practice</button>
      <button type="button" onClick={() => onDraftDirtyChange?.(true)}>
        mark answer draft
      </button>
      <button type="button" onClick={() => onDraftDirtyChange?.(false)}>
        clear answer draft
      </button>
    </div>
  ),
}));

vi.mock('@/components/QuestionBankListView', () => ({
  default: ({ onViewAnswer, onQuestionClick, onStartGroupPractice }: {
    onViewAnswer?: (index: number) => void;
    onQuestionClick?: (index: number) => void;
    onStartGroupPractice?: (ids: string[], startId?: string) => void;
  }) => (
    <div data-testid="question-bank-list-view">
      <button type="button" onClick={() => onViewAnswer?.(0)}>view answer of first question</button>
      <button type="button" onClick={() => onQuestionClick?.(0)}>practice first question</button>
      <button type="button" onClick={() => onStartGroupPractice?.(['q_2', 'q_3'], 'q_3')}>practice filtered row</button>
    </div>
  ),
}));

vi.mock('@/components/ReviewQuestionsView', () => ({
  default: () => <div data-testid="review-questions-view" />,
}));

vi.mock('@/components/TagNavigationView', () => ({
  default: () => <div data-testid="tag-navigation-view" />,
}));

vi.mock('@/components/practice/PracticeLauncher', () => ({
  default: ({ onStartPractice, onStartDrill, onResumeDrill, onOpenPractice, requestedMode }: {
    onStartPractice?: (mode: string) => void;
    onStartDrill?: (mode: string) => void;
    onResumeDrill?: (saved: unknown) => void;
    onOpenPractice?: (id: string, submitted: boolean) => void;
    requestedMode?: string;
  }) => (
    <div data-testid="practice-launcher" data-requested-mode={requestedMode}>
      <button type="button" onClick={() => onStartPractice?.('sequential')}>
        start sequential practice
      </button>
      <button type="button" onClick={() => onOpenPractice?.('saved', false)}>resume paper</button>
      <button type="button" onClick={() => onStartDrill?.('sequential')}>start sequential drill</button>
      <button type="button" onClick={() => onResumeDrill?.({
        id: 'old', revision: 1, elapsed_seconds: 9, current_index: 1,
        questions: [{ id: 'q_3' }, { id: 'q_2' }, { id: 'q_1' }],
        immediate_results: [{ question_id: 'q_3', is_correct: true }],
      })}>resume drill</button>
    </div>
  ),
}));

vi.mock('@/components/practice/PracticeRecords', () => ({
  default: ({ onOpen }: { onOpen: (id: string, submitted: boolean) => void }) =>
    <button type="button" onClick={() => onOpen('archived', true)}>open saved results</button>,
}));

vi.mock('@/components/practice/BatchPracticeWorkspace', () => ({
  default: ({ request, practiceId }: { request?: { title: string; mode: string; start_question_id?: string; question_ids: string[] }; practiceId?: string }) => (
    <div data-testid="batch-practice-workspace" data-practice-id={practiceId} data-mode={request?.mode} data-start={request?.start_question_id}
      data-title={request?.title} data-questions={request?.question_ids.join(',')} />
  ),
}));
vi.mock('@/components/practice/PaperLibrary', () => ({
  default: ({ onStartPaper }: { onStartPaper: (paper: { id: string; title: string }) => void }) => (
    <button type="button" onClick={() => onStartPaper({ id: 'paper_1', title: 'Midterm' })}>start named paper</button>
  ),
}));

vi.mock('@/components/QuestionBankStatsView', () => ({
  default: () => <div data-testid="question-bank-stats-view" />,
}));

vi.mock('@/components/QuestionFavoritesView', () => ({
  default: () => <div data-testid="question-favorites-view" />,
}));

vi.mock('@/components/QuestionBankManageView', () => ({
  default: ({ onCsvImport, onCsvExport }: { onCsvImport?: () => void; onCsvExport?: () => void }) => (
    <div data-testid="question-bank-manage-view">
      <button type="button" title="CSV 导入" onClick={() => onCsvImport?.()}>
        import
      </button>
      <button type="button" title="导出" onClick={() => onCsvExport?.()}>
        export
      </button>
    </div>
  ),
}));

vi.mock('@/components/CsvImportDialog', () => ({
  default: () => null,
  // CSV 导入已从模态框改为内嵌面板（viewMode = 'csvImport'）
  CsvImportPanel: () => <div data-testid="csv-import-panel" />,
}));

vi.mock('@/components/QuestionBankExportDialog', () => ({
  default: ({ open }: { open: boolean }) => (open ? <div data-testid="question-bank-export-dialog" /> : null),
}));

import { useQbankAgentDiffStore } from '@/stores/qbankAgentDiffStore';
import ExamContentView from '@/features/learning-hub/apps/views/ExamContentView';

const findButton = (patterns: RegExp[]) => {
  const buttons = screen.queryAllByRole('button');
  return buttons.find((button) => {
    const text = [button.textContent, button.getAttribute('title'), button.getAttribute('aria-label')]
      .filter(Boolean)
      .join(' ');
    return patterns.some((pattern) => pattern.test(text));
  });
};

// 二级视图（管理/统计/收藏等）已收纳进 Tab 栏的「更多」菜单：
// 先点开菜单触发器，再点击对应的 menuitem
const openSecondaryMenuItem = async (patterns: RegExp[]) => {
  const moreTrigger = findButton([/更多/i, /learningHub:exam\.tab\.more/i]);
  expect(moreTrigger).toBeTruthy();
  fireEvent.click(moreTrigger!);
  const items = await screen.findAllByRole('menuitem');
  const item = items.find((el) => patterns.some((pattern) => pattern.test(el.textContent ?? '')));
  expect(item).toBeTruthy();
  fireEvent.click(item!);
};

describe('ExamContentView secondary entry points', () => {
  beforeEach(() => {
    hookState.examUpdate = null;
    storeState.focusMode = false;
    storeState.practiceSessions = {};
    hookState.practiceMode = 'sequential';
    storeState.mockExamSession = null;
    storeState.timedSession = null;
    storeState.dailyPractice = null;
    storeState.generatedPaper = null;
    storeState.setFocusMode.mockReset();
    storeState.setMockExamSession.mockReset();

    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_list_authoring_drafts') return [];
      return null;
    });
    mockGetExamSheetSessionDetail.mockReset();
    mockResumeQuestionImport.mockReset();
    hookState.loadQuestions.mockReset();
    hookState.submitAnswer.mockReset();
    hookState.markCorrect.mockReset();
    hookState.navigate.mockReset();
    hookState.setPracticeMode.mockReset();
    hookState.refreshStats.mockReset();
    hookState.refreshQuestion.mockReset();

    mockGetExamSheetSessionDetail.mockResolvedValue({
      summary: { id: 'exam_1', status: 'ready', exam_name: 'Exam 1', updated_at: new Date(1000).toISOString() },
      preview: { pages: [] },
    });
  });

  it('exposes management entry and opens CSV import/export dialogs from the manage view', async () => {
    const view = (
      <ExamContentView
        node={{
          id: 'exam_1',
          name: 'Exam 1',
          type: 'exam',
          path: '/exam_1',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as any}
      />
    );
    const { rerender } = render(view);

    await waitFor(() => {
      expect(mockGetExamSheetSessionDetail).toHaveBeenCalled();
    }, { timeout: 5000 });

    await openSecondaryMenuItem([/管理/i, /manage/i, /learningHub:exam\.tab\.manage/i]);

    const manageView = await screen.findByTestId('question-bank-manage-view');
    await waitFor(() => {
      expect(within(manageView).getByTitle(/CSV 导入|import/i)).toBeInTheDocument();
      expect(within(manageView).getByTitle(/导出|export/i)).toBeInTheDocument();
    }, { timeout: 5000 });

    fireEvent.click(within(manageView).getByTitle(/CSV 导入|import/i));
    // CSV 导入已改为内嵌面板视图（不再弹出模态框），管理视图随之卸载
    await waitFor(() => {
      expect(screen.getByTestId('csv-import-panel')).toBeInTheDocument();
    }, { timeout: 5000 });

    // 导入空题库后刷新题目时，面板实例也必须保留，否则会丢失结果页。
    const panel = screen.getByTestId('csv-import-panel');
    const questions = hookState.questions;
    try {
      hookState.questions = [];
      hookState.isLoading = true;
      rerender(React.cloneElement(view));
      expect(screen.getByTestId('csv-import-panel')).toBe(panel);
    } finally {
      hookState.questions = questions;
      hookState.isLoading = false;
    }
    rerender(React.cloneElement(view));
    expect(screen.getByTestId('csv-import-panel')).toBe(panel);

    // 导出对话框仍挂载在背景层，先从内嵌 CSV 视图返回管理视图
    await openSecondaryMenuItem([/管理/i, /manage/i, /learningHub:exam\.tab\.manage/i]);
    const restoredManageView = await screen.findByTestId('question-bank-manage-view');
    fireEvent.click(within(restoredManageView).getByTitle(/导出|export/i));
    await waitFor(() => {
      expect(screen.getByTestId('question-bank-export-dialog')).toBeInTheDocument();
    }, { timeout: 5000 });
  });

  it('opens a read-only answer view from the list without touching practice progress (#466)', async () => {
    render(
      <ExamContentView
        node={{
          id: 'exam_1',
          name: 'Exam 1',
          type: 'exam',
          path: '/exam_1',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as any}
      />,
    );

    await waitFor(() => expect(mockGetExamSheetSessionDetail).toHaveBeenCalled(), { timeout: 5000 });

    fireEvent.click(await screen.findByRole('button', { name: /view answer of first question/i }));
    const editor = await screen.findByTestId('question-bank-editor');
    expect(editor).toHaveAttribute('data-browse', 'true');
    // 浏览不挪动做题位置
    expect(hookState.navigate).not.toHaveBeenCalled();

    // 从浏览进入做这道题
    fireEvent.click(screen.getByRole('button', { name: /practice this question/i }));
    await waitFor(() => {
      expect(screen.getByTestId('batch-practice-workspace')).toBeInTheDocument();
    });
    expect(hookState.navigate).toHaveBeenCalledWith(0);
  });

  it.each([['start sequential drill', 0], ['resume drill', 1]] as const)(
    '%s navigates by the new or saved round order after finishing on the last question',
    async (button, index) => {
      const original = hookState.questions;
      hookState.questions = ['q_1', 'q_2', 'q_3'].map(id => ({ ...original[0]!, id, attemptCount: 1 }));
      hookState.currentIndex = 2;
      try {
        render(<ExamContentView node={{ id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1' } as any} />);
        fireEvent.click(await screen.findByRole('button', { name: 'learningHub:exam.tab.practice' }));
        fireEvent.click(await screen.findByRole('button', { name: button }));
        await screen.findByTestId('question-bank-editor');
        expect(hookState.navigate).toHaveBeenLastCalledWith(index);
      } finally {
        hookState.questions = original;
        hookState.currentIndex = 0;
      }
    },
  );

  it('resumes at the next live unanswered question when a drill source has been removed', async () => {
    const original = hookState.questions;
    hookState.questions = [original[0]!];
    try {
      render(<ExamContentView node={{ id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1' } as any} />);
      fireEvent.click(await screen.findByRole('button', { name: 'learningHub:exam.tab.practice' }));
      fireEvent.click(await screen.findByRole('button', { name: 'resume drill' }));
      await screen.findByTestId('question-bank-editor');
      expect(hookState.navigate).toHaveBeenLastCalledWith(0);
    } finally { hookState.questions = original; }
  });

  it('keeps saved results accessible after every live question is deleted', async () => {
    const original = hookState.questions;
    hookState.questions = [];
    try {
      render(<ExamContentView node={{ id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1' } as any} />);
      fireEvent.click(await screen.findByRole('button', { name: 'open saved results' }));
      expect(await screen.findByTestId('batch-practice-workspace')).toHaveAttribute('data-practice-id', 'archived');
    } finally { hookState.questions = original; }
  });

  it('starts a sequential paper at Q1 after a previous drill ended at Q4', async () => {
    const original = hookState.questions;
    const ids = ['q_1', 'q_2', 'q_3', 'q_4', 'q_5', 'q_6'];
    hookState.questions = ids.map(id => ({ ...original[0]!, id, attemptCount: 1 }));
    hookState.currentIndex = 3;
    hookState.navigate.mockImplementation(index => { hookState.currentIndex = index; });
    try {
      render(<ExamContentView node={{ id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1' } as any} />);
      fireEvent.click(await screen.findByRole('button', { name: 'learningHub:exam.tab.practice' }));
      fireEvent.click(await screen.findByRole('button', { name: 'start sequential practice' }));
      const workspace = await screen.findByTestId('batch-practice-workspace');
      expect(workspace).toHaveAttribute('data-start', 'q_1');
      expect(workspace).toHaveAttribute('data-questions', ids.join(','));
      expect(workspace).toHaveAttribute('data-title', 'Exam 1');
      expect(workspace).not.toHaveAttribute('data-practice-id');
    } finally {
      hookState.questions = original;
      hookState.currentIndex = 0;
    }
  });

  it.each([
    ['practice filtered row', 'group', 'q_2,q_3', 'q_3'],
    ['practice first question', 'sequential', 'q_1,q_2,q_3', 'q_1'],
  ])('uses a committed rename at launch and freezes the title thereafter (%s)', async (entry, mode, ids, start) => {
    const original = hookState.questions;
    hookState.questions = ['q_1', 'q_2', 'q_3'].map(id => ({ ...original[0]!, id }));
    const node = { id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1', createdAt: 1, updatedAt: 1000 } as const;
    try {
      const { rerender } = render(<ExamContentView node={node} />);
      await screen.findByRole('button', { name: entry });
      hookState.examUpdate = { id: node.id, name: 'Geometry', updatedAt: 2000 };
      rerender(<ExamContentView node={node} />);
      fireEvent.click(screen.getByRole('button', { name: entry }));
      const practice = await screen.findByTestId('batch-practice-workspace');
      expect(practice).toHaveAttribute('data-title', 'Geometry');
      expect(practice).toHaveAttribute('data-mode', mode);
      expect(practice).toHaveAttribute('data-questions', ids);
      expect(practice).toHaveAttribute('data-start', start);

      hookState.examUpdate = { id: node.id, name: 'Algebra', updatedAt: 3000 };
      rerender(<ExamContentView node={node} />);
      expect(screen.getByTestId('batch-practice-workspace')).toBe(practice);
      expect(practice).toHaveAttribute('data-title', 'Geometry');
      expect(mockGetExamSheetSessionDetail).toHaveBeenCalledTimes(1);
    } finally {
      hookState.questions = original;
    }
  });

  it('prefers a newer session detail over an earlier exam event', async () => {
    hookState.examUpdate = { id: 'exam_1', name: 'Earlier', updatedAt: 500 };
    render(<ExamContentView node={{ id: 'exam_1', name: 'Earlier', type: 'exam', path: '/exam_1', createdAt: 1, updatedAt: 500 }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'practice first question' }));
    expect(await screen.findByTestId('batch-practice-workspace')).toHaveAttribute('data-title', 'Exam 1');
  });

  it('keeps the paper title when its bank has been renamed', async () => {
    hookState.examUpdate = { id: 'exam_1', name: 'Geometry', updatedAt: 2000 };
    render(<ExamContentView node={{ id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1', createdAt: 1, updatedAt: 1000 }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'practice:batch.papers' }));
    fireEvent.click(await screen.findByRole('button', { name: 'start named paper' }));
    expect(await screen.findByTestId('batch-practice-workspace')).toHaveAttribute('data-title', 'Midterm');
  });

  it('continues the saved paper by id without overriding its position', async () => {
    render(<ExamContentView node={{ id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1' } as any} />);
    fireEvent.click(await screen.findByRole('button', { name: 'learningHub:exam.tab.practice' }));
    fireEvent.click(await screen.findByRole('button', { name: 'resume paper' }));
    const workspace = await screen.findByTestId('batch-practice-workspace');
    expect(workspace).toHaveAttribute('data-practice-id', 'saved');
    expect(workspace).not.toHaveAttribute('data-title');
    expect(workspace).not.toHaveAttribute('data-start');
    expect(hookState.navigate).not.toHaveBeenCalled();
  });

  it('keeps the filtered question range and entry point when leaving an earlier timed practice', async () => {
    const original = hookState.questions;
    hookState.questions = ['q_1', 'q_2', 'q_3'].map(id => ({ ...original[0]!, id }));
    hookState.practiceMode = 'timed';
    hookState.setPracticeMode.mockImplementation(next => { hookState.practiceMode = next; });
    try {
      render(<ExamContentView node={{ id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1' } as any} />);
      fireEvent.click(await screen.findByRole('button', { name: 'practice filtered row' }));
      const workspace = await screen.findByTestId('batch-practice-workspace');
      expect(workspace).toHaveAttribute('data-mode', 'group');
      expect(workspace).toHaveAttribute('data-start', 'q_3');
      expect(workspace).toHaveAttribute('data-questions', 'q_2,q_3');
      expect(hookState.navigate).toHaveBeenCalledWith(2);
    } finally {
      hookState.questions = original;
    }
  });

  it.each(['timed', 'by_tag', 'review_only', 'random'])(
    'opens the clicked question from the list after leaving %s practice',
    async mode => {
      hookState.practiceMode = mode;
      hookState.setPracticeMode.mockImplementation(next => { hookState.practiceMode = next; });
      render(<ExamContentView node={{ id: 'exam_1', name: 'Exam 1', type: 'exam', path: '/exam_1' } as any} />);
      fireEvent.click(await screen.findByRole('button', { name: 'practice first question' }));
      const workspace = await screen.findByTestId('batch-practice-workspace');
      expect(workspace).toHaveAttribute('data-mode', 'sequential');
      expect(workspace).toHaveAttribute('data-start', 'q_1');
    },
  );

  it('confirms before a dirty practice draft can leave the editor', async () => {
    render(
      <ExamContentView
        node={{
          id: 'exam_1',
          name: 'Exam 1',
          type: 'exam',
          path: '/exam_1',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as any}
      />,
    );

    await waitFor(() => expect(mockGetExamSheetSessionDetail).toHaveBeenCalled(), { timeout: 5000 });

    const practiceButton = screen.getByRole('button', { name: 'learningHub:exam.tab.practice', exact: true });
    expect(practiceButton).toBeTruthy();
    fireEvent.click(practiceButton!);
    fireEvent.click(await screen.findByRole('button', { name: /start sequential drill/i }));
    fireEvent.click(await screen.findByRole('button', { name: /mark answer draft/i }));

    await openSecondaryMenuItem([/管理/i, /manage/i, /learningHub:exam\.tab\.manage/i]);

    expect(await screen.findByText('放弃未提交的内容？')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /放弃/i }));

    await waitFor(() => {
      expect(screen.getByTestId('question-bank-manage-view')).toBeInTheDocument();
    });
  });

  it('defers a qbank refresh until an unfocused draft is clean', async () => {
    render(
      <ExamContentView
        node={{
          id: 'exam_1',
          name: 'Exam 1',
          type: 'exam',
          path: '/exam_1',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as any}
      />,
    );

    await waitFor(() => expect(mockGetExamSheetSessionDetail).toHaveBeenCalled(), { timeout: 5000 });
    const practiceButton = screen.getByRole('button', { name: 'learningHub:exam.tab.practice', exact: true });
    fireEvent.click(practiceButton!);
    fireEvent.click(await screen.findByRole('button', { name: /start sequential drill/i }));
    fireEvent.click(await screen.findByRole('button', { name: /mark answer draft/i }));

    hookState.loadQuestions.mockClear();
    hookState.refreshStats.mockClear();
    window.dispatchEvent(new CustomEvent('qbank:refresh', {
      detail: { source: 'agent', action: 'update', entityIds: ['q_1'] },
    }));

    await Promise.resolve();
    expect(hookState.loadQuestions).not.toHaveBeenCalled();
    expect(hookState.refreshStats).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /clear answer draft/i }));
    await waitFor(() => {
      expect(hookState.loadQuestions).toHaveBeenCalledTimes(1);
      expect(hookState.refreshStats).toHaveBeenCalledTimes(1);
    });
  });

  const examView = (id: string) => (
    <ExamContentView node={{ id, sourceId: id, name: 'Exam 1', type: 'exam', path: '/' + id, createdAt: 0, updatedAt: 0 }} />
  );
  const flushRefresh = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });

  it('retains the agent run and merged targets through a mixed refresh burst and draft deferral', async () => {
    render(examView('exam_1'));
    fireEvent.click(await screen.findByRole('button', { name: 'learningHub:exam.tab.practice' }));
    fireEvent.click(await screen.findByRole('button', { name: 'start sequential drill' }));
    fireEvent.click(await screen.findByRole('button', { name: 'mark answer draft' }));
    hookState.loadQuestions.mockClear();
    const stage = vi.spyOn(useQbankAgentDiffStore.getState(), 'stageBeforeRefresh').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      fireEvent(window, new CustomEvent('qbank:refresh', {
        detail: { source: 'agent', action: 'update', entity_ids: ['q_1'], runId: 'agent-run' },
      }));
      fireEvent(window, new CustomEvent('qbank:refresh', {
        detail: { source: 'user', entityIds: ['q_2', 'q_1'], runId: 'other' },
      }));
      fireEvent(window, new CustomEvent('qbank:refresh'));
      await flushRefresh();
      expect(stage).toHaveBeenCalledExactlyOnceWith('exam_1', hookState.questions, ['q_1'], 'agent-run');
      expect(hookState.loadQuestions).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'clear answer draft' })); });
      expect(hookState.loadQuestions).toHaveBeenCalledTimes(1);
      expect(stage).toHaveBeenLastCalledWith('exam_1', hookState.questions, ['q_1', 'q_2'], 'agent-run');
    } finally {
      stage.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cancels pending refreshes on session change and unmount, including events without a payload', async () => {
    const { rerender, unmount } = render(examView('exam_1'));
    await screen.findByTestId('question-bank-list-view');
    hookState.loadQuestions.mockClear();
    vi.useFakeTimers();
    try {
      fireEvent(window, new CustomEvent('qbank:refresh'));
      rerender(examView('exam_2'));
      await flushRefresh();
      expect(hookState.loadQuestions).not.toHaveBeenCalled();
      fireEvent(window, new CustomEvent('qbank:refresh'));
      await flushRefresh();
      expect(hookState.loadQuestions).toHaveBeenCalledTimes(1);
      fireEvent(window, new CustomEvent('qbank:refresh'));
      unmount();
      await vi.advanceTimersByTimeAsync(200);
      expect(hookState.loadQuestions).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  const enterActivePractice = async () => {
    render(examView('exam_1'));
    await waitFor(() => expect(mockGetExamSheetSessionDetail).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'learningHub:exam.tab.practice' }));
    fireEvent.click(await screen.findByRole('button', { name: 'start sequential drill' }));
    await screen.findByTestId('question-bank-editor');
    storeState.practiceSessions[JSON.stringify(['exam-1', 'entries-test-view'])] = {
      questionIds: ['q_1', 'q_2'], answeredIds: ['q_1'],
    };
    hookState.setPracticeMode.mockClear();
  };

  it.each([false, true])('preserves the requested launcher mode after confirmations (dirty=%s)', async (dirty) => {
    await enterActivePractice();
    if (dirty) fireEvent.click(screen.getByRole('button', { name: 'mark answer draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'configure timed practice' }));
    if (dirty) fireEvent.click(await screen.findByRole('button', { name: '放弃', exact: true }));

    const confirmation = await screen.findByRole('alertdialog', { name: 'practice:session.exitTitle' });
    expect(screen.queryByTestId('practice-launcher')).not.toBeInTheDocument();
    fireEvent.click(within(confirmation).getByRole('button', { name: 'practice:session.exitConfirm' }));
    expect(await screen.findByTestId('practice-launcher')).toHaveAttribute('data-requested-mode', 'timed');
  });

  it('guards an in-place practice mode change and applies it only after confirmation', async () => {
    await enterActivePractice();
    fireEvent.click(screen.getByRole('button', { name: 'switch to random practice' }));
    let confirmation = await screen.findByRole('alertdialog', { name: 'practice:session.exitTitle' });
    expect(hookState.setPracticeMode).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole('button', { name: 'common:cancel' }));
    expect(hookState.setPracticeMode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'switch to random practice' }));
    confirmation = await screen.findByRole('alertdialog', { name: 'practice:session.exitTitle' });
    fireEvent.click(within(confirmation).getByRole('button', { name: 'practice:session.exitConfirm' }));
    expect(hookState.setPracticeMode).toHaveBeenCalledTimes(1);
    expect(hookState.setPracticeMode).toHaveBeenCalledWith('random');
    expect(screen.getByTestId('question-bank-editor')).toBeInTheDocument();
  });

  it('keeps the active drill until a workbench mode change is confirmed, then uses the new order', async () => {
    const original = hookState.questions;
    hookState.questions = [original[0]!, { ...original[0]!, id: 'q_2', status: 'review' }];
    try {
      await enterActivePractice();
      const acknowledge = vi.fn();
      const changeMode = (mode: string) => fireEvent(window, new CustomEvent('qbank:control', {
        detail: { action: 'setPracticeMode', payload: { mode }, acknowledge },
      }));
      const editor = screen.getByTestId('question-bank-editor');
      changeMode('sequential');
      expect(acknowledge).toHaveBeenCalledWith({ handled: true, currentQuestionId: 'q_1' });
      expect(screen.getByTestId('question-bank-editor')).toBe(editor);
      changeMode('review_first');
      expect(acknowledge).toHaveBeenLastCalledWith(expect.objectContaining({ handled: false, code: 'CONFIRMATION_REQUIRED' }));
      const confirmation = await screen.findByRole('alertdialog', { name: 'practice:session.exitTitle' });
      fireEvent.click(within(confirmation).getByRole('button', { name: 'common:cancel' }));
      expect(hookState.setPracticeMode).not.toHaveBeenCalled();
      expect(screen.getByTestId('question-bank-editor')).toBe(editor);
      changeMode('review_first');
      fireEvent.click(await screen.findByRole('button', { name: 'practice:session.exitConfirm' }));
      expect(hookState.setPracticeMode).toHaveBeenCalledWith('review_first');
      expect(hookState.navigate).toHaveBeenLastCalledWith(1);
      expect(screen.getByTestId('question-bank-editor')).not.toBe(editor);
    } finally {
      hookState.questions = original;
    }
  });

  it('enables focus mode in the current practice view without discarding a draft', async () => {
    await enterActivePractice();
    fireEvent.click(screen.getByRole('button', { name: 'mark answer draft' }));
    fireEvent(window, new CustomEvent('exam:setFocusMode', {
      detail: { targetResourceId: 'exam_1', enabled: true },
    }));
    expect(storeState.setFocusMode).toHaveBeenCalledWith(true);
    expect(screen.queryByRole('alertdialog', { name: '放弃未提交的内容？' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alertdialog', { name: 'practice:session.exitTitle' })).not.toBeInTheDocument();
  });
});
