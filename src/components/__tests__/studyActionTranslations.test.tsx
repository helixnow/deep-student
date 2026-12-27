import path from 'node:path';
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, expect, it, vi } from 'vitest';
import enExam from '@/locales/en-US/exam_sheet.json';
import zhExam from '@/locales/zh-CN/exam_sheet.json';
import enCanvas from '@/locales/en-US/generativeUi.json';
import zhCanvas from '@/locales/zh-CN/generativeUi.json';
import enSettings from '@/locales/en-US/settings.json';
import zhSettings from '@/locales/zh-CN/settings.json';
import { InteractiveHtmlCanvas } from '../previews/InteractiveHtmlCanvas';
import { extractAuthoringDraftAttribution } from '@/types/qbankGeneration';
import { QuestionBankListView } from '../QuestionBankListView';
import { OcrEngineTestPanel } from '@/features/settings/components/OcrEngineTestPanel';

vi.mock('react-i18next', () =>
  vi.importActual<typeof import('react-i18next')>(path.resolve(process.cwd(), 'node_modules/react-i18next/dist/es/index.js')),
);

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: 'en-US',
    fallbackLng: false,
    interpolation: { escapeValue: false },
    resources: {
      'en-US': { exam_sheet: enExam, generativeUi: enCanvas, settings: enSettings },
      'zh-CN': { exam_sheet: zhExam, generativeUi: zhCanvas, settings: zhSettings },
    },
  });
});

it.each(['en-US', 'zh-CN'])('attributes mixed batches with singular and plural question counts in %s', async locale => {
  await i18n.changeLanguage(locale);
  const zh = locale === 'zh-CN';
  render(
    <I18nextProvider i18n={i18n}>
      <QuestionBankListView questions={[]} pendingDrafts={[
        { job_id: 'ai', version: 1, question_count: 2, status: 'ready', ...extractAuthoringDraftAttribution({
          source: 'ai_generation', request: { topic_hint: 'Algebra' },
        }) },
        { job_id: 'file', version: 1, question_count: 1, status: 'ready', ...extractAuthoringDraftAttribution(null) },
        { job_id: 'chat', version: 1, question_count: 1, status: 'ready', ...extractAuthoringDraftAttribution({
          chat_session_id: 'session',
        }) },
      ]} />
    </I18nextProvider>,
  );
  const card = screen.getByTestId('qbank-pending-drafts-card');
  expect(card).toHaveTextContent(zh ? '有 1 道待确认题目（来源：文档/试卷识别导入）' : '1 question awaiting confirmation (source: Document / Exam Import)');
  expect(card).toHaveTextContent(zh ? '有 2 道 AI 生成待确认题目（来源：主题：Algebra）' : '2 AI-generated questions awaiting confirmation (source: Topic: Algebra)');
  expect(card).toHaveTextContent(zh ? '有 1 道待确认题目（来源：对话导入）' : '1 question awaiting confirmation (source: Chat Import)');
});

it.each(['en-US', 'zh-CN'])('shows the configured upload limit in %s', async locale => {
  await i18n.changeLanguage(locale);
  render(<I18nextProvider i18n={i18n}><OcrEngineTestPanel availableModels={[]} /></I18nextProvider>);
  expect(screen.getByRole('button', { name: /JPG .* HEIC .* ≤ 22\.5 MB/ })).toHaveTextContent(
    locale === 'zh-CN' ? '点击或拖拽上传图片' : 'Click or drag to upload image',
  );
});

it.each(['en-US', 'zh-CN'])('keeps pending and review distinct from graded answers in %s', async locale => {
  await i18n.changeLanguage(locale);
  const { container } = render(
    <I18nextProvider i18n={i18n}><InteractiveHtmlCanvas html="<div>Quiz</div>" /></I18nextProvider>,
  );
  const frame = container.querySelector('iframe')!;
  const labels = [
    ['pending', 'Awaiting review', '待核验'], ['review', 'Awaiting review', '待核验'],
    ['partial', 'Partly correct', '部分正确'], ['incorrect', 'Incorrect', '回答错误'], ['correct', 'Correct', '回答正确'],
  ];
  for (const [updatedAt, [status, en, zh]] of labels.entries()) {
    const authoritative = status !== 'pending' && status !== 'review';
    const data = {
      version: 1, attemptId: 'quiz', answer: 'A', status, authoritative,
      grading: authoritative ? 'host' : 'ai', updatedAt,
    };
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow, data: { type: 'ds-canvas-answer-feedback', data },
      }));
    });
    const badge = screen.getByTestId('canvas-answer-feedback-badge');
    expect(badge).toHaveAttribute('data-feedback-status', status);
    expect(badge.textContent).toBe(locale === 'zh-CN' ? zh : en);
  }
});
