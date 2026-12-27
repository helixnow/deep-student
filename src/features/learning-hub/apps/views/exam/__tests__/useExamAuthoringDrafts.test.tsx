import path from 'node:path';
import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import enExam from '@/locales/en-US/exam_sheet.json';
import zhExam from '@/locales/zh-CN/exam_sheet.json';
import { extractAuthoringDraftAttribution } from '@/types/qbankGeneration';
import { AiQuestionGenerationPanel } from '@/components/AiQuestionGenerationPanel';
import { QuestionBankListView } from '@/components/QuestionBankListView';
import { useExamAuthoringDrafts } from '../useExamAuthoringDrafts';

const { invoke, notify, switchViewMode } = vi.hoisted(() => ({
  invoke: vi.fn(), notify: vi.fn(), switchViewMode: vi.fn(),
}));
vi.mock('react-i18next', () =>
  vi.importActual<typeof import('react-i18next')>(path.resolve(process.cwd(), 'node_modules/react-i18next/dist/es/index.js')),
);
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    getApiConfigurations: async () => [],
    getExamSheetSessionDetail: async () => ({ summary: { status: 'ready' } }),
  },
}));

const language = createInstance();
const options = {
  sessionId: 'exam', sessionDetail: null, setSessionDetail: vi.fn(), latestSessionIdRef: { current: 'exam' },
  questionsLength: 0, loadQuestions: vi.fn(), refreshQuestionsAndStats: vi.fn(), switchViewMode,
};
const summary = { job_id: 'job', version: 1, question_count: 1, status: 'ready' };
const question = { local_id: 'q1', question_type: 'short_answer', content: 'Solve', answer: '42' };
const wrapper = ({ children }: React.PropsWithChildren) => (
  <I18nextProvider i18n={language}>{children}</I18nextProvider>
);
const mount = () => renderHook(() => useExamAuthoringDrafts(options), { wrapper });
beforeAll(async () => {
  await language.init({
    lng: 'en-US', fallbackLng: false, interpolation: { escapeValue: false },
    resources: { 'en-US': { exam_sheet: enExam }, 'zh-CN': { exam_sheet: zhExam } },
  });
});
beforeEach(async () => {
  vi.clearAllMocks();
  invoke.mockResolvedValue([]);
  await language.changeLanguage('en-US');
});

it('updates cached drafts and the already open review dialog on locale change without reloading user content', async () => {
  const metadata = {
    source: 'ai_generation', sources: [{ name: 'A&B.pdf' }, { name: '附录.pdf' }],
    request: { topic_hint: '主题：Algebra', knowledge_points: ['x', 'y'], reference_files_base64: [{ name: 'A&B.pdf' }, { name: 'C.pdf' }] },
  };
  invoke.mockImplementation(async command => {
    if (command === 'qbank_list_authoring_drafts') return [summary];
    if (command === 'qbank_get_authoring_draft') return { ...summary, metadata, document: { questions: [question] } };
    return [];
  });
  function View() {
    const state = useExamAuthoringDrafts(options);
    return (
      <>
        <QuestionBankListView questions={[]} pendingDrafts={state.pendingAuthoringDrafts} onReviewPendingDraft={state.handleReviewPendingDraft} />
        {state.showAiGenerationPanel && (
          <AiQuestionGenerationPanel open onOpenChange={state.setShowAiGenerationPanel}
            examId="exam" examName="Algebra" initialDraftJobId={state.aiGenerationTarget?.jobId} onImportComplete={vi.fn()} />
        )}
      </>
    );
  }
  render(<View />, { wrapper });
  const card = await screen.findByTestId('qbank-pending-drafts-card');
  fireEvent.click(screen.getByTestId('qbank-review-pending-draft'));
  const panel = await screen.findByTestId('ai-generation-draft-attribution');
  const checkbox = screen.getByRole('checkbox', { name: /Solve/ });
  expect(checkbox).toBeChecked();
  fireEvent.click(checkbox);
  const calls = invoke.mock.calls.length;
  const en = 'Topic: 主题：Algebra · Sources: A&B.pdf, 附录.pdf (3 total) · Knowledge points: x, y';
  const zh = '主题：主题：Algebra · 资料：A&B.pdf、附录.pdf 等 3 份资料 · 知识点：x、y';
  for (const [locale, expected] of [['en-US', en], ['zh-CN', zh], ['en-US', en]]) {
    await act(async () => { await language.changeLanguage(locale); });
    expect(card).toHaveTextContent(expected);
    expect(panel).toHaveTextContent(expected);
    expect(checkbox).not.toBeChecked();
  }
  expect(invoke.mock.calls).toHaveLength(calls);
});

it.each(['Draft expired', 'Permission denied'])('does not announce a review panel after a failed read (%s)', async reason => {
  invoke.mockImplementation(async command => {
    if (command === 'qbank_commit_authoring_draft') throw new Error('Version conflict');
    if (command === 'qbank_get_authoring_draft') throw new Error(reason);
    return [];
  });
  const { result } = mount();
  await act(() => result.current.handleConfirmPendingDraft({
    ...summary, ...extractAuthoringDraftAttribution(null), localIds: ['q1'],
  }));
  expect(notify).toHaveBeenCalledWith('error', reason);
  expect(notify.mock.calls.flat().join(' ')).not.toContain('Opened the review panel');
  expect(switchViewMode).not.toHaveBeenCalled();
  expect(result.current.resumedImportDraft).toBeNull();
  expect(result.current.showAiGenerationPanel).toBe(false);
});

it.each([
  [2, ['q2']],
  [1, ['q1', 'q2']],
])('requires review instead of committing a changed draft at version %s', async (version, ids) => {
  invoke.mockImplementation(async command => {
    if (command === 'qbank_get_authoring_draft') return {
      ...summary, version, document: { questions: ids.map(local_id => ({ ...question, local_id })) },
    };
    if (command === 'qbank_commit_authoring_draft') return { committed: true, imported_count: ids.length };
    return [];
  });
  const { result } = mount();
  await act(() => result.current.handleConfirmPendingDraft({ ...summary, ...extractAuthoringDraftAttribution(null) }));
  expect(invoke).not.toHaveBeenCalledWith('qbank_commit_authoring_draft', expect.anything());
  expect(switchViewMode).toHaveBeenCalledWith('upload');
  expect(result.current.resumedImportDraft?.draft_version).toBe(version);
});

it('announces a file review only after loading it and switching to the uploader', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  invoke.mockImplementation(async command => {
    if (command === 'qbank_commit_authoring_draft') throw new Error('Version conflict');
    if (command === 'qbank_get_authoring_draft') {
      await pending;
      return { ...summary, document: { questions: [question] } };
    }
    return [];
  });
  const { result } = mount();
  let confirm!: Promise<void>;
  await act(async () => {
    confirm = result.current.handleConfirmPendingDraft({
      ...summary, ...extractAuthoringDraftAttribution(null), localIds: ['q1'],
    });
  });
  expect(switchViewMode).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  await act(async () => { release(); await confirm; });
  expect(switchViewMode).toHaveBeenCalledWith('upload');
  expect(result.current.resumedImportDraft?.draft_job_id).toBe('job');
  expect(notify).toHaveBeenCalledWith('warning', 'Version conflict — Opened the review panel.');
});

it('honors an explicit selection and the original revision even when more questions are available', async () => {
  invoke.mockImplementation(async command => command === 'qbank_commit_authoring_draft'
    ? { committed: true, imported_count: 1 } : []);
  const { result } = mount();
  await act(() => result.current.handleConfirmPendingDraft({
    ...summary, ...extractAuthoringDraftAttribution(null), question_count: 2, localIds: ['q1'],
  }));
  expect(invoke).toHaveBeenCalledWith('qbank_commit_authoring_draft', {
    jobId: summary.job_id, expectedVersion: 1, selectedLocalIds: ['q1'],
  });
  expect(invoke).not.toHaveBeenCalledWith('qbank_get_authoring_draft', expect.anything());
});
