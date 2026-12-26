/**
 * 作文批改 → 错题本：把批改标记里的「改写 / 错误」整理成改错题写入「作文错题」题目集。
 * 错误点从此可以练习、进复习计划、按错误类型计入掌握度（标签 = 错误类型），
 * 而不是只停留在一次性的批改文本里。
 */
import i18next from 'i18next';
import { invoke } from '@tauri-apps/api/core';
import type { QuestionListResult } from '@/stores/questionBankStore';
import { ensureNamedExam } from '@/utils/ensureNamedExam';
import { refreshTodayLearning } from '@/features/learning-today';
import {
  buildEssayMistakeDrafts,
  classifyEssayMistakeItems,
  type BuildEssayMistakeOptions,
  type ClassifiedEssayMistakeItem,
  type EssayMistakeCategory,
  type EssayMistakeDraft,
} from '../components/essay-grading/essayMistakeClassifier';

export {
  buildEssayMistakeDrafts,
  classifyEssayMistakeItems,
  type BuildEssayMistakeOptions,
  type ClassifiedEssayMistakeItem,
  type EssayMistakeCategory,
  type EssayMistakeDraft,
};

export interface SaveEssayMistakesResult {
  count: number;
  examId: string | null;
  examName: string;
  savedTitles: string[];
}

const LIST_PAGE_SIZE = 100;
const FALLBACK_PAGE_LIMIT = 50;

const inFlightSaves = new Map<string, Promise<SaveEssayMistakesResult>>();

async function findNewItems(
  examId: string,
  items: ClassifiedEssayMistakeItem[],
): Promise<ClassifiedEssayMistakeItem[]> {
  const pending = new Set(items.map((item) => item.draft.content.trim()));
  let pageLimit = FALLBACK_PAGE_LIMIT;
  let expectedTotal: number | undefined;
  let checked = 0;
  for (let page = 1; page <= pageLimit; page += 1) {
    const result = await invoke<QuestionListResult | null | undefined>('qbank_list_questions', {
      request: { exam_id: examId, filters: {}, page, page_size: LIST_PAGE_SIZE },
    });
    if (page > 1 && !Array.isArray(result?.questions)) break;
    // 用首页的实际分页信息限定本次扫描，避免题库持续增长时一直追页。
    if (page === 1 && result && Number.isSafeInteger(result.total) && result.total >= 0) {
      expectedTotal = result.total;
      if (Number.isSafeInteger(result.page_size) && result.page_size > 0) {
        pageLimit = Math.ceil(expectedTotal / result.page_size);
      }
    }
    const questions = Array.isArray(result?.questions) ? result.questions : [];
    for (const q of questions) {
      if (typeof q?.content === 'string') {
        checked += 1;
        pending.delete(q.content.trim());
      }
    }
    if (pending.size === 0) return [];
    // 后端可能压小每页条数或跳过异常行，短页和空页都不能代替 has_more。
    if (!result?.has_more) {
      if (expectedTotal !== undefined && checked !== expectedTotal) break;
      return items.filter((item) => pending.has(item.draft.content.trim()));
    }
  }
  throw new Error('Incomplete essay mistake duplicate check');
}

async function doSaveEssayMistakes(
  rawGrading: string,
  options: BuildEssayMistakeOptions = {},
): Promise<SaveEssayMistakesResult> {
  const includeSuggestions = options.includeSuggestions ?? true;
  const classified = classifyEssayMistakeItems(rawGrading, options.originalText);
  const items = includeSuggestions ? classified.all : classified.errors;
  const examName = i18next.t('essay_grading:mistakes.set_name', {
    defaultValue: '作文错题',
  }) as string;
  if (items.length === 0) {
    return { count: 0, examId: null, examName, savedTitles: [] };
  }
  const examId = await ensureNamedExam(examName, 'essayGrading.mistakeExamId');
  const newItems = await findNewItems(examId, items);
  if (newItems.length === 0) {
    return { count: 0, examId, examName, savedTitles: [] };
  }

  const created = await invoke<Array<{ id?: string }> | null>('qbank_batch_create_questions', {
    paramsList: newItems.map((item) => ({
      exam_id: examId,
      content: item.draft.content,
      answer: item.draft.answer ?? null,
      explanation: item.draft.explanation ?? null,
      question_type: 'short_answer',
      tags: item.draft.tags,
      source_type: 'manual',
    })),
  });
  const questionIds = Array.isArray(created)
    ? created.map((item) => item?.id).filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (questionIds.length > 0) {
    await invoke('qbank_batch_update_questions', {
      request: {
        question_ids: questionIds,
        params: { status: 'review' },
      },
    });
    await Promise.allSettled(
      questionIds.map((questionId) =>
        invoke('review_plan_create', { questionId, examId }),
      ),
    );
    void refreshTodayLearning();
  }
  return {
    count: newItems.length,
    examId,
    examName,
    savedTitles: newItems.map((item) => item.title).filter(Boolean),
  };
}

/** 写入「作文错题」题目集（去重 + 并发守卫），返回写入条数、题目集名称及条目摘要列表 */
export async function saveEssayMistakesWithDetails(
  rawGrading: string,
  options: BuildEssayMistakeOptions = {},
): Promise<SaveEssayMistakesResult> {
  const includeSuggestions = options.includeSuggestions ?? true;
  const cacheKey = JSON.stringify([includeSuggestions, options.originalText, rawGrading]);
  const pending = inFlightSaves.get(cacheKey);
  if (pending) return pending;
  const promise = doSaveEssayMistakes(rawGrading, options).finally(() => {
    if (inFlightSaves.get(cacheKey) === promise) {
      inFlightSaves.delete(cacheKey);
    }
  });
  inFlightSaves.set(cacheKey, promise);
  return promise;
}

/** 写入「作文错题」题目集（去重 + 并发守卫），同步置 status='review' 并加入 FSRS 复习队列；返回写入题数与题目集 id */
export async function saveEssayMistakes(rawGrading: string): Promise<{ count: number; examId: string | null }> {
  const result = await saveEssayMistakesWithDetails(rawGrading, { includeSuggestions: true });
  return { count: result.count, examId: result.examId };
}
