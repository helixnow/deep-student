import type {
  CreateQuestionParams, QuestionFilters, QuestionSearchFilters, SubmitAnswerRequest, UpdateQuestionParams,
} from '../api.ts';
import type { MistakeListFilters } from '../repository/questions.ts';
import {
  assertNonEmptyString,
  assertPlainObject,
  assertString,
  assertStringList,
  invalidArgumentError,
  validateCommandArgs,
} from '../../../platform/errors/api.ts';
import * as questions from './question-service.ts';
import { updateLinkedMaterial, type LinkedMaterialEdit } from './authoring-service.ts';
import { serviceCall, serviceCallAsync, type QbankPluginDeps } from './plugin-deps.ts';
import { submitImmediateAnswer } from './practice-service.ts';

interface ListQuestionsRequest { exam_id: string; filters?: QuestionFilters | null; page?: number; page_size?: number }
interface ListMistakesRequest { filters?: MistakeListFilters; page?: number; page_size?: number }
interface SearchQuestionsRequest {
  keyword: string; exam_id?: string | null; filters?: QuestionSearchFilters | null; page?: number; page_size?: number;
}
interface UpdateQuestionRequest {
  question_id: string;
  params: questions.QuestionEditParams;
  record_history?: boolean;
  material_edit?: LinkedMaterialEdit;
}
interface BatchUpdateQuestionsRequest { question_ids: string[]; params: UpdateQuestionParams }

/** Question CRUD, answer submission, stats and progress commands. */
export function registerQuestions(deps: QbankPluginDeps): void {
  const { ctx, qbank, log } = deps;
  ctx.commands.register<{ request: ListQuestionsRequest }>('qbank_list_questions', ({ request }) => serviceCall(() =>
    qbank.listQuestions(request.exam_id, request.filters ?? {}, request.page ?? 1, request.page_size ?? 50)));
  ctx.commands.register<{ request: ListMistakesRequest }>('qbank_list_mistakes', ({ request }) => serviceCall(() =>
    qbank.listMistakes(request.filters ?? {}, request.page ?? 1, request.page_size ?? 50)));
  ctx.commands.register<{ request: SearchQuestionsRequest }>('qbank_search_questions', ({ request }) => serviceCall(() =>
    qbank.searchQuestions(request.keyword, request.exam_id ?? null, request.filters ?? {},
      request.page ?? 1, request.page_size ?? 50)));
  ctx.commands.register('qbank_rebuild_fts_index', () => serviceCall(() => qbank.rebuildFtsIndex()));
  ctx.commands.register<{ questionId: string }>('qbank_get_question', ({ questionId }) =>
    serviceCall(() => qbank.getQuestion(questionId)));
  ctx.commands.register<{ examId: string; cardId: string }>('qbank_get_question_by_card_id', ({ examId, cardId }) =>
    serviceCall(() => qbank.getQuestionByCardId(examId, cardId)));
  ctx.commands.register<{ params: CreateQuestionParams }>('qbank_create_question', (rawArgs, call) => {
    validateCommandArgs('qbank_create_question', rawArgs, (a) => {
      assertPlainObject('qbank_create_question', a.params, 'params');
    });
    return serviceCall(() => questions.createQuestion(deps.questionHost(call), rawArgs.params));
  });
  ctx.commands.register<{ paramsList: CreateQuestionParams[] }>('qbank_batch_create_questions', (rawArgs) => {
    validateCommandArgs('qbank_batch_create_questions', rawArgs, (a) => {
      if (!Array.isArray(a.paramsList)) {
        throw invalidArgumentError('qbank_batch_create_questions', "'paramsList' must be an array");
      }
    });
    return serviceCall(() => qbank.batchCreateQuestions(rawArgs.paramsList));
  });
  ctx.commands.register<{ request: UpdateQuestionRequest }>('qbank_update_question', (rawArgs) => {
    validateCommandArgs('qbank_update_question', rawArgs, (a) => {
      const req = assertPlainObject('qbank_update_question', a.request, 'request');
      assertNonEmptyString('qbank_update_question', req.question_id, 'request.question_id');
      const params = assertPlainObject('qbank_update_question', req.params, 'request.params');
      if (req.material_edit !== undefined) {
        const edit = assertPlainObject('qbank_update_question', req.material_edit, 'request.material_edit');
        assertNonEmptyString('qbank_update_question', params.expected_updated_at, 'request.params.expected_updated_at');
        assertNonEmptyString('qbank_update_question', edit.id, 'request.material_edit.id');
        assertNonEmptyString('qbank_update_question', edit.content, 'request.material_edit.content');
        if (!Number.isSafeInteger(edit.expected_version) || Object.keys(params).some(key => key !== 'expected_updated_at')) {
          throw invalidArgumentError('qbank_update_question', 'a material edit requires its own version and no question changes');
        }
      }
    });
    const { request } = rawArgs;
    // The standalone material command only accepts materialId/content/expectedVersion.
    // Question-scoped edits need the same question ID and revision check as other edits.
    const edit = request.material_edit;
    if (edit) return serviceCall(() => {
      const question = updateLinkedMaterial(deps.authoringHost(), request.question_id, request.params.expected_updated_at, edit);
      ctx.backendEvents.emit('qbank://changed', { exam_id: question.exam_id, reason: 'material_updated', material_id: edit.id });
      return question;
    });
    return serviceCall(() => qbank.updateQuestion(request.question_id, request.params, request.record_history ?? false));
  });
  ctx.commands.register<{ request: BatchUpdateQuestionsRequest }>('qbank_batch_update_questions', (rawArgs) => {
    validateCommandArgs('qbank_batch_update_questions', rawArgs, (a) => {
      const req = assertPlainObject('qbank_batch_update_questions', a.request, 'request');
      assertStringList('qbank_batch_update_questions', req.question_ids, 'request.question_ids');
      assertPlainObject('qbank_batch_update_questions', req.params, 'request.params');
    });
    const { request } = rawArgs;
    return serviceCall(() => qbank.batchUpdateQuestions(request.question_ids, request.params));
  });
  ctx.commands.register<{ questionId: string }>('qbank_delete_question', (rawArgs) => {
    validateCommandArgs('qbank_delete_question', rawArgs, (a) => {
      assertNonEmptyString('qbank_delete_question', a.questionId, 'questionId');
    });
    return serviceCall(() => { qbank.deleteQuestion(rawArgs.questionId); return null; });
  });
  ctx.commands.register<{ questionIds: string[] }>('qbank_batch_delete_questions', (rawArgs) => {
    validateCommandArgs('qbank_batch_delete_questions', rawArgs, (a) => {
      assertStringList('qbank_batch_delete_questions', a.questionIds, 'questionIds');
    });
    return serviceCall(() => qbank.batchDeleteQuestions(rawArgs.questionIds));
  });
  ctx.commands.register<{ request: SubmitAnswerRequest }>('qbank_submit_answer', (rawArgs) => {
    validateCommandArgs('qbank_submit_answer', rawArgs, (a) => {
      const req = assertPlainObject('qbank_submit_answer', a.request, 'request');
      assertNonEmptyString('qbank_submit_answer', req.question_id, 'request.question_id');
      assertString('qbank_submit_answer', req.user_answer, 'request.user_answer');
      if (req.client_request_id != null) assertString('qbank_submit_answer', req.client_request_id, 'request.client_request_id');
      if (req.regrade_submission_id != null) {
        assertNonEmptyString('qbank_submit_answer', req.regrade_submission_id, 'request.regrade_submission_id');
        if (req.is_correct_override == null) {
          throw invalidArgumentError('qbank_submit_answer', 'regrading requires a verdict');
        }
      }
      if (req.is_correct_override != null && typeof req.is_correct_override !== 'boolean') {
        throw invalidArgumentError('qbank_submit_answer', 'request.is_correct_override must be a boolean');
      }
    });
    const { request } = rawArgs;
    const round = request.immediate_practice;
    if (round) return serviceCallAsync(async () => {
      const host = await deps.practiceHost();
      const { result, completed } = submitImmediateAnswer(host, request.question_id, request.user_answer, round);
      if (completed) ctx.backendEvents.emit('qbank://changed', { exam_id: round.scope_id, reason: 'practice_submitted' });
      return result;
    });
    return serviceCall(() => {
      const submissionId = request.regrade_submission_id?.trim();
      if (submissionId && request.is_correct_override != null) {
        if (request.client_request_id?.trim()) {
          return questions.submitAnswer(deps.questionHost(), request.question_id, request.user_answer,
            request.is_correct_override, request.client_request_id, undefined, undefined, submissionId);
        }
        return qbank.regradeSubmission(request.question_id, submissionId, request.is_correct_override);
      }
      if (request.is_correct_override != null) {
        log.warn(`[qbank_submit_answer] Received is_correct_override for question_id=${request.question_id}`);
      }
      return qbank.submitAnswer(request.question_id, request.user_answer,
        request.is_correct_override ?? null, request.client_request_id ?? null);
    });
  });
  ctx.commands.register<{ questionId: string }>('qbank_toggle_favorite', (rawArgs) => {
    validateCommandArgs('qbank_toggle_favorite', rawArgs, (a) => {
      assertNonEmptyString('qbank_toggle_favorite', a.questionId, 'questionId');
    });
    return serviceCall(() => qbank.toggleFavorite(rawArgs.questionId));
  });
  ctx.commands.register<{ examId: string }>('qbank_get_stats', ({ examId }) =>
    serviceCall(() => qbank.getStats(examId)));
  ctx.commands.register<{ examId: string }>('qbank_count_by_type', ({ examId }) =>
    serviceCall(() => qbank.countByType(examId)));
  ctx.commands.register<{ examId: string }>('qbank_refresh_stats', ({ examId }) =>
    serviceCall(() => qbank.refreshStats(examId)));
  ctx.commands.register<{ questionId: string; limit: number | null }>('qbank_get_history', ({ questionId, limit }) =>
    serviceCall(() => qbank.getHistory(questionId, limit)));
  ctx.commands.register<{ questionId: string; limit: number | null }>('qbank_get_submissions', ({ questionId, limit }) =>
    serviceCall(() => qbank.getSubmissions(questionId, limit ?? 20)));
  ctx.commands.register<{ examId: string }>('qbank_reset_progress', (rawArgs) => {
    validateCommandArgs('qbank_reset_progress', rawArgs, (a) => {
      assertNonEmptyString('qbank_reset_progress', a.examId, 'examId');
    });
    return serviceCall(() => qbank.resetProgress(rawArgs.examId));
  });
  ctx.commands.register<{ questionIds: string[] }>('qbank_reset_questions_progress', (rawArgs) => {
    validateCommandArgs('qbank_reset_questions_progress', rawArgs, (a) => {
      assertStringList('qbank_reset_questions_progress', a.questionIds, 'questionIds');
    });
    return serviceCall(() => qbank.resetQuestionsProgress(rawArgs.questionIds));
  });
  ctx.commands.register<{ questionId: string; imageId: string }>('qbank_remove_question_image',
    (rawArgs) => {
      validateCommandArgs('qbank_remove_question_image', rawArgs, (a) => {
        assertNonEmptyString('qbank_remove_question_image', a.questionId, 'questionId');
        assertNonEmptyString('qbank_remove_question_image', a.imageId, 'imageId');
      });
      return serviceCall(() => {
        questions.removeQuestionImage(deps.questionHost(), rawArgs.questionId, rawArgs.imageId);
        return null;
      });
    });
}
