/**
 * `review_*` agent tools — Rust `src-tauri/src/chat_v2/tools/review_executor.rs`.
 *
 * All business logic goes through `ReviewPlanService` (SM-2); card_id → question_id
 * resolution reuses the qbank service, as in Rust. Successful mutations broadcast
 * `review://changed` with the same payloads and timing as Rust.
 */
import {
  getSessionWithConn,
  type ChatRetrievalScope,
  type ExecutionContext, type StudyContextResolution, type TurnStudyContext, type ToolCall, type ToolConcurrency, type ToolExecutor, type ToolResultInfo, type ToolSensitivity,
} from '../../chat/api.ts';
import { get_string_array_arg, strip_tool_namespace, with_localized_message, type JsonValue } from '../../../platform/errors/api.ts';
import { rustTrim, takeChars } from '../../../platform/util/portable.ts';
import type { Question } from '../../vfs-repos/api.ts';
import { NoteReviewDateConflictError, type SetNoteReviewDateArgs, type SetNoteReviewDateResult } from '../../vfs/api.ts';
import type {
  BuildDailySprintRequest, DailySprintPlan, ExamHorizonConfig, ExamReadinessSnapshot, GetExamReadinessRequest, SprintQueueItem,
} from './examHorizonScheduler.ts';
import type { RemoteCallMeta } from './dailySprintService.ts';
import type { ReviewPlanService } from './review-plan.ts';
import type { DueReviewsFilter, ReviewPlan, ReviewPlanStatus } from './review-plan-types.ts';
import {
  argsObject, asBool, asI64, asStr, asU64, compareRustStrings, runToolWithEvents, toolErrorText, toolResultInfo,
  u64AsU32, type ToolLog,
} from './tool-execution.ts';

export const REVIEW_CHANGED_EVENT = 'review://changed';
const PRE_BUDGET_OUTPUT_SYMBOL = Symbol.for('dstu.agent.preBudgetOutput');

/** review_executor.rs:47 — 到期查询单页上限。 */
const MAX_DUE_LIMIT = 100;
/** review_executor.rs:51 — 批量安排复习计划的单次题目数上限。 */
const MAX_SCHEDULE_BATCH = 500;
const MAX_SPRINT_PREVIEW_ITEMS = 12;

export const REVIEW_TOOL_NAMES = [
  'review_get_due', 'review_schedule', 'review_plan_generate', 'review_submit',
  'review_stats', 'review_suspend', 'review_resume', 'review_delete',
  'daily_sprint_get', 'daily_sprint_build', 'note_set_review_date',
] as const;

export interface ReviewToolQuestionBank {
  getQuestionByCardId(examId: string, cardId: string): Pick<Question, 'id'> | null;
}

export interface ReviewToolSprintPort {
  getExamHorizonConfig(spaceId?: string | null, call?: RemoteCallMeta): ExamHorizonConfig;
  getExamReadiness(
    spaceIdOrRequest?: string | null | GetExamReadinessRequest,
    call?: RemoteCallMeta,
  ): ExamReadinessSnapshot;
  buildDailySprintPlan(
    request: BuildDailySprintRequest,
    call?: RemoteCallMeta,
  ): Promise<DailySprintPlan>;
}

export interface ReviewToolDeps {
  /** `ReviewPlanService::new(ctx.vfs_db)`; `null` ⇔ Rust `ctx.vfs_db == None`. */
  service(): ReviewPlanService | null;
  /** `VfsQuestionRepo::get_question(vfs_db, id)`; `null` when the VFS database is unavailable. */
  getQuestion(questionId: string): Question | null;
  /** `ctx.services.get::<QuestionBankService>()`. */
  questionBank(): ReviewToolQuestionBank | null;
  /** Unified Daily Sprint & Exam-Horizon readiness service (`review@1`). */
  dailySprint?(): ReviewToolSprintPort | null;
  /** Allowed `exam_sheets.id` set when `study_context.kbRestricted === true`. */
  listAllowedExamIds?(folderIds: readonly string[], mountedResourceIds: readonly string[]): Set<string>;
  /** Owner-backed note review date setter (`setNoteReviewDateCommand`). */
  setNoteReviewDate?(args: SetNoteReviewDateArgs, ctx: ExecutionContext): SetNoteReviewDateResult;
  /** Tauri `Emitter::emit` (broadcast to every webview). */
  emit(event: string, payload: unknown): void;
  log: ToolLog;
}

type Args = Record<string, unknown>;

/** review_executor.rs:67 `validate_date`. */
export function validateReviewDate(value: string, field: string): void {
  const message = `参数 '${field}' 日期格式无效: ${value}（应为 YYYY-MM-DD）`;
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) throw new Error(message);
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(message);
  }
}

/** `ReviewPlanStatus::from_str` (case-sensitive): unknown strings fall back to `New`. */
function reviewPlanStatusFromStr(value: string): ReviewPlanStatus {
  switch (value) {
    case 'learning': return 'learning';
    case 'reviewing': return 'reviewing';
    case 'graduated': return 'graduated';
    case 'suspended': return 'suspended';
    default: return 'new';
  }
}

/** review_executor.rs:135 `parse_status_filter` (accepts JSON-stringified arrays). */
export function parseReviewStatusFilter(args: unknown): ReviewPlanStatus[] | null {
  return get_string_array_arg(args as JsonValue, 'status')?.map(reviewPlanStatusFromStr) ?? null;
}

function trimmedRequired(args: Args, snake: string, camel: string): string | null {
  const value = asStr(args[snake] ?? args[camel]);
  if (value === null) return null;
  const trimmed = rustTrim(value);
  return trimmed === '' ? null : trimmed;
}

/** review_executor.rs:140 `required_plan_id`. */
export function requiredPlanId(args: Args): string {
  const value = trimmedRequired(args, 'plan_id', 'planId');
  if (value === null) throw new Error('Missing required parameter: plan_id (from review_get_due)');
  return value;
}

/** review_executor.rs:149 `required_expected_updated_at`. */
export function requiredExpectedUpdatedAt(args: Args): string {
  const value = trimmedRequired(args, 'expected_updated_at', 'expectedUpdatedAt');
  if (value === null) {
    throw new Error('Missing required parameter: expected_updated_at (use updatedAt from review_get_due)');
  }
  return value;
}

/** review_executor.rs:94 `plan_state_to_json`. */
export function planStateToJson(plan: ReviewPlan): Record<string, unknown> {
  return {
    plan_id: plan.id, question_id: plan.question_id, exam_id: plan.exam_id, status: plan.status,
    next_review_date: plan.next_review_date, last_review_date: plan.last_review_date,
    interval_days: plan.interval_days, repetitions: plan.repetitions, ease_factor: plan.ease_factor,
    total_reviews: plan.total_reviews, total_correct: plan.total_correct, is_difficult: plan.is_difficult,
    updatedAt: plan.updated_at,
  };
}

/** review_executor.rs:196 `review_changed_payload` (suspend/resume/delete). */
export function reviewChangedPayload(action: string, planId: string, runId: string): Record<string, unknown> {
  return {
    source: 'agent', action, operation: `review_${action}`, planId, plan_id: planId,
    entityIds: [planId], runId,
  };
}

/** review_executor.rs:208 `after_successful_mutation`: emit only after the mutation succeeded. */
export function afterSuccessfulMutation<T>(run: () => T, action: string, planId: string, runId: string,
  emit: (payload: Record<string, unknown>) => void): T {
  const value = run();
  emit(reviewChangedPayload(action, planId, runId));
  return value;
}

const READ_ONLY_REVIEW_TOOLS = new Set(['review_get_due', 'review_stats', 'daily_sprint_get']);

function sprintItemPreview(item: SprintQueueItem): Record<string, unknown> {
  const base = {
    sprintItemId: item.sprintItemId,
    kind: item.kind,
    estimatedSeconds: item.triage.estimatedSeconds,
    conceptTags: item.triage.conceptTags.slice(0, 5),
    sourceKind: item.sourceAnchor?.kind ?? null,
    sourceResourceId: item.sourceAnchor?.resourceId ?? null,
  };
  switch (item.kind) {
    case 'fsrs_card':
      return {
        ...base,
        ankiCardId: item.ankiCardId,
        deckName: item.deckName,
        preview: takeChars(item.front, 120),
      };
    case 'mistake_question':
      return {
        ...base,
        planId: item.planId,
        examId: item.examId,
        questionId: item.questionId,
        isVariant: item.isVariant,
        preview: takeChars(item.content, 120),
      };
    case 'mindmap_cloze':
      return {
        ...base,
        mindmapId: item.mindmapId,
        mindmapTitle: item.mindmapTitle,
        nodeId: item.nodeId,
        preview: takeChars(item.maskedText, 120),
      };
  }
}

export class ReviewToolExecutor implements ToolExecutor {
  private readonly deps: ReviewToolDeps;
  constructor(deps: ReviewToolDeps) { this.deps = deps; }

  name(): string { return 'ReviewToolExecutor'; }

  canHandle(toolName: string): boolean {
    return (REVIEW_TOOL_NAMES as readonly string[]).includes(strip_tool_namespace(toolName));
  }

  sensitivityLevel(toolName: string): ToolSensitivity {
    switch (strip_tool_namespace(toolName)) {
      case 'review_delete': return 'high';
      case 'review_schedule': case 'review_plan_generate': case 'review_submit':
      case 'review_suspend': case 'review_resume': case 'note_set_review_date': return 'medium';
      default: return 'low';
    }
  }

  hasDynamicSensitivity(toolName: string): boolean {
    return strip_tool_namespace(toolName) === 'daily_sprint_build';
  }

  sensitivityLevelForCall(toolName: string, args: unknown): ToolSensitivity {
    if (strip_tool_namespace(toolName) === 'daily_sprint_build') {
      const obj = argsObject(args);
      return (asBool(obj.enable_ai_variants ?? obj.enableAiVariants) ?? false) ? 'medium' : 'low';
    }
    return this.sensitivityLevel(toolName);
  }

  concurrencyClass(toolName: string): ToolConcurrency {
    return READ_ONLY_REVIEW_TOOLS.has(strip_tool_namespace(toolName)) ? 'read_only' : 'serial';
  }

  async execute(call: ToolCall, ctx: ExecutionContext): Promise<ToolResultInfo> {
    const toolName = strip_tool_namespace(call.name);
    if (toolName === 'daily_sprint_build') {
      return this.executeDailySprintBuild(call, ctx);
    }
    return runToolWithEvents(this.name(), toolName, call, ctx, this.deps.log, async () => {
      const args = argsObject(call.arguments);
      switch (toolName) {
        case 'review_get_due': return this.getDue(args, ctx);
        case 'review_schedule': return this.schedule(args, ctx);
        case 'review_plan_generate': return this.planGenerate(args, ctx);
        case 'review_submit': return this.submit(args, ctx);
        case 'review_stats': return this.stats(args, ctx);
        case 'review_suspend': return this.mutate(args, ctx, 'suspend');
        case 'review_resume': return this.mutate(args, ctx, 'resume');
        case 'review_delete': return this.mutate(args, ctx, 'delete');
        case 'daily_sprint_get': return this.dailySprintGet(args, ctx);
        case 'note_set_review_date': return this.noteSetReviewDate(args, ctx);
        default: throw new Error(`Unknown review tool: ${toolName}`);
      }
    });
  }

  private sprintService(): ReviewToolSprintPort {
    const sprint = this.deps.dailySprint?.() ?? null;
    if (sprint === null) throw new Error('Daily Sprint service not available');
    return sprint;
  }

  private resolveReviewTurnScope(
    ctx: ExecutionContext,
    actionLabel: string,
  ): {
    study: TurnStudyContext | null;
    kbRestricted: boolean;
    allowedExams: Set<string> | null;
  } {
    let study: TurnStudyContext | null = null;
    const resolution: StudyContextResolution | null | undefined = ctx.study_context_resolution;
    if (resolution !== undefined && resolution !== null) {
      if (resolution.kind === 'unavailable') {
        throw new Error(`学习空间上下文当前不可用（${resolution.reason}），已拒绝${actionLabel}`);
      }
      study = resolution.value;
    } else if (ctx.study_context !== undefined && ctx.study_context !== null) {
      study = ctx.study_context;
    } else if (
      ctx.chat_v2_db != null
      && typeof ctx.session_id === 'string'
      && rustTrim(ctx.session_id) !== ''
    ) {
      const scopePort = ctx.services?.get('chatRetrievalScope') as ChatRetrievalScope | undefined;
      if (typeof scopePort?.resolveTurnStudyContext === 'function') {
        const resolved = scopePort.resolveTurnStudyContext(ctx.chat_v2_db, rustTrim(ctx.session_id));
        if (resolved.kind === 'unavailable' && resolved.reason !== 'session_not_found') {
          throw new Error(`学习空间上下文当前不可用（${resolved.reason}），已拒绝${actionLabel}`);
        }
        if (resolved.kind === 'resolved') {
          study = resolved.value;
        }
      }
    }

    const kbRestricted =
      study !== null && (study.kbRestricted ?? (study.spaceId !== null || study.folderIds.length > 0));
    const allowedExams =
      kbRestricted && typeof this.deps.listAllowedExamIds === 'function'
        ? this.deps.listAllowedExamIds(study!.folderIds, study!.mountedResourceIds ?? [])
        : null;

    return { study, kbRestricted, allowedExams };
  }

  private assertExamAllowedInScope(examId: string, allowedExams: Set<string> | null): void {
    if (allowedExams !== null && !allowedExams.has(examId)) {
      throw new Error(`题目集 '${examId}' 不在当前学习空间范围内`);
    }
  }

  private resolveSprintScope(
    args: Args,
    ctx: ExecutionContext,
  ): {
    spaceId: string | null;
    rootFolderId: string | null;
    examDateOverride: string | null;
    sprintBudgetMinutesOverride: number | null;
    defaultDeckIdOverride: string | null;
  } {
    const { study, kbRestricted } = this.resolveReviewTurnScope(ctx, '执行冲刺计划操作');
    const hasExplicitSpace = Object.hasOwn(args, 'space_id') || Object.hasOwn(args, 'spaceId');
    let spaceId: string | null = null;
    if (hasExplicitSpace) {
      const raw = args.space_id !== undefined ? args.space_id : args.spaceId;
      if (raw === null) {
        spaceId = null;
      } else if (typeof raw === 'string') {
        const trimmed = rustTrim(raw);
        spaceId = trimmed === '' || trimmed === '__all__' || trimmed === '__inbox__' ? null : trimmed;
      } else {
        throw new Error("参数 'space_id' 必须是字符串或 null");
      }
      if (kbRestricted && spaceId !== (study?.spaceId ?? null)) {
        throw new Error('当前对话处于独立隔离学习空间，禁止跨空间读取或构建其他空间的冲刺计划');
      }
    } else if (kbRestricted) {
      spaceId = study?.spaceId ?? null;
    } else {
      const turnSpace = study?.spaceId ? rustTrim(study.spaceId) : '';
      if (turnSpace !== '') {
        spaceId = turnSpace;
      } else if (ctx.chat_v2_db !== null && ctx.chat_v2_db !== undefined) {
        try {
          const sess = getSessionWithConn(ctx.chat_v2_db.getConnSafe(), ctx.session_id);
          const groupId = sess?.groupId ? rustTrim(sess.groupId) : '';
          spaceId = groupId !== '' ? groupId : null;
        } catch {
          spaceId = null;
        }
      }
    }

    const explicitRoot = trimmedRequired(args, 'root_folder_id', 'rootFolderId');
    if (kbRestricted && explicitRoot !== null && !(study?.folderIds.includes(explicitRoot) ?? false)) {
      throw new Error(`目标文件夹 '${explicitRoot}' 不在当前学习空间范围内`);
    }
    const rootFolderId =
      explicitRoot
      ?? (kbRestricted
        ? (study?.rootFolderId ?? null)
        : (spaceId !== null && study?.spaceId === spaceId ? (study.rootFolderId ?? null) : null));
    if (kbRestricted && rootFolderId === null) {
      throw new Error('当前隔离学习空间尚未绑定资源文件夹，已拒绝回退读取全局冲刺队列');
    }

    const examDateOverride = trimmedRequired(args, 'exam_date', 'examDate');
    if (examDateOverride !== null) validateReviewDate(examDateOverride, 'exam_date');

    let sprintBudgetMinutesOverride: number | null = null;
    const rawBudget = args.sprint_budget_minutes ?? args.sprintBudgetMinutes ?? args.daily_budget_minutes;
    if (rawBudget !== undefined && rawBudget !== null) {
      const parsed = asU64(rawBudget);
      if (parsed === null || parsed < 5 || parsed > 120) {
        throw new Error("参数 'sprint_budget_minutes' 必须是 5 到 120 之间的整数");
      }
      sprintBudgetMinutesOverride = parsed;
    }

    const defaultDeckIdOverride = trimmedRequired(args, 'default_deck_id', 'defaultDeckId');
    return {
      spaceId,
      rootFolderId,
      examDateOverride,
      sprintBudgetMinutesOverride,
      defaultDeckIdOverride,
    };
  }

  private dailySprintGet(args: Args, ctx: ExecutionContext): unknown {
    const sprint = this.sprintService();
    const scope = this.resolveSprintScope(args, ctx);
    let config: ExamHorizonConfig;
    let readiness: ExamReadinessSnapshot;
    try {
      config = sprint.getExamHorizonConfig(scope.spaceId);
      readiness = sprint.getExamReadiness({
        spaceId: scope.spaceId,
        rootFolderId: scope.rootFolderId ?? config.rootFolderId,
        examDateOverride: scope.examDateOverride,
        sprintBudgetMinutesOverride: scope.sprintBudgetMinutesOverride,
        defaultDeckIdOverride: scope.defaultDeckIdOverride,
      });
    } catch (error) {
      throw new Error(`查询今日冲刺就绪度失败: ${toolErrorText(error)}`);
    }
    return {
      success: true,
      spaceId: config.spaceId,
      rootFolderId: scope.rootFolderId ?? config.rootFolderId,
      config,
      readiness,
    };
  }

  private async executeDailySprintBuild(call: ToolCall, ctx: ExecutionContext): Promise<ToolResultInfo> {
    const started = performance.now();
    this.deps.log.debug(`[${this.name()}] Executing tool: daily_sprint_build`);
    ctx.emitToolCallStart(call.name, call.arguments, call.id);
    let modelOutput: Record<string, unknown> | null = null;
    let uiOutput: Record<string, unknown> | null = null;
    let failure: string | null = null;
    try {
      const args = argsObject(call.arguments);
      const sprint = this.sprintService();
      const scope = this.resolveSprintScope(args, ctx);
      const enableAiVariants = asBool(args.enable_ai_variants ?? args.enableAiVariants) ?? false;
      const rawMaxVariants = asU64(args.max_live_variants ?? args.maxLiveVariants);
      const plan = await sprint.buildDailySprintPlan(
        {
          spaceId: scope.spaceId,
          rootFolderId: scope.rootFolderId,
          examDateOverride: scope.examDateOverride,
          sprintBudgetMinutesOverride: scope.sprintBudgetMinutesOverride,
          defaultDeckIdOverride: scope.defaultDeckIdOverride,
          enableAiVariants,
          ...(rawMaxVariants !== null ? { maxLiveVariants: Math.min(rawMaxVariants, 10) } : {}),
        },
        { signal: ctx.cancellation_token ?? undefined },
      );

      const totalEstimatedSeconds = plan.items.reduce(
        (sum, item) => sum + (item.triage?.estimatedSeconds ?? 0),
        0,
      );
      const totalEstimatedMinutes =
        plan.items.length === 0 ? 0 : Math.max(1, Math.round(totalEstimatedSeconds / 60));
      const modalityBreakdown = {
        fsrsCardCount: plan.items.filter((item) => item.kind === 'fsrs_card').length,
        mistakeQuestionCount: plan.items.filter((item) => item.kind === 'mistake_question').length,
        mindmapClozeCount: plan.items.filter((item) => item.kind === 'mindmap_cloze').length,
      };
      const itemsPreview = plan.items.slice(0, MAX_SPRINT_PREVIEW_ITEMS).map(sprintItemPreview);

      modelOutput = {
        success: true,
        planSessionId: plan.planSessionId,
        createdAtMs: plan.createdAtMs,
        empty: plan.items.length === 0,
        selectedCount: plan.items.length,
        deferredCount: plan.deferredBacklogCount,
        generatedVariantsCount: plan.generatedVariantsCount,
        totalEstimatedMinutes,
        totalEstimatedSeconds,
        modalityBreakdown,
        config: plan.config,
        readinessBefore: plan.readinessBefore,
        itemsPreview,
        hasMorePreview: plan.items.length > itemsPreview.length,
        launchableInUi: plan.items.length > 0,
      };
      uiOutput = {
        ...modelOutput,
        preloadedPlan: plan,
      };
    } catch (error) {
      failure = `构建今日冲刺队列失败: ${toolErrorText(error)}`;
    }

    const durationMs = Math.floor(performance.now() - started);
    if (failure === null && uiOutput !== null && modelOutput !== null) {
      ctx.emitToolCallEnd({ result: uiOutput, durationMs });
      const persistedBlock = toolResultInfo(call, ctx, durationMs, uiOutput, null);
      try { ctx.saveToolBlock(persistedBlock); }
      catch (error) { this.deps.log.warn(`[${this.name()}] Failed to save tool block: ${toolErrorText(error)}`); }
      const modelResult = toolResultInfo(call, ctx, durationMs, modelOutput, null) as ToolResultInfo & {
        [PRE_BUDGET_OUTPUT_SYMBOL]?: unknown;
      };
      modelResult[PRE_BUDGET_OUTPUT_SYMBOL] = uiOutput;
      return modelResult;
    }

    const errorMessage = failure ?? '构建今日冲刺队列失败';
    this.deps.log.error(`[${this.name()}] Tool daily_sprint_build failed: ${errorMessage}`);
    ctx.emitToolCallError(errorMessage);
    const failedResult = toolResultInfo(call, ctx, durationMs, null, errorMessage);
    try { ctx.saveToolBlock(failedResult); }
    catch (error) { this.deps.log.warn(`[${this.name()}] Failed to save tool block: ${toolErrorText(error)}`); }
    return failedResult;
  }

  private noteSetReviewDate(args: Args, ctx: ExecutionContext): unknown {
    if (this.deps.setNoteReviewDate === undefined) {
      throw new Error('VFS database not available');
    }
    let effectiveResolution: StudyContextResolution | null | undefined = ctx.study_context_resolution;
    if (effectiveResolution?.kind === 'unavailable') {
      throw new Error(
        `学习空间上下文当前不可用（${effectiveResolution.reason}），已拒绝设置笔记复习日期`,
      );
    }
    if (
      (effectiveResolution === undefined || effectiveResolution === null)
      && (ctx.study_context === undefined || ctx.study_context === null)
      && ctx.chat_v2_db != null
      && typeof ctx.session_id === 'string'
      && rustTrim(ctx.session_id) !== ''
    ) {
      const scopePort = ctx.services?.get('chatRetrievalScope') as ChatRetrievalScope | undefined;
      if (typeof scopePort?.resolveTurnStudyContext === 'function') {
        const resolved = scopePort.resolveTurnStudyContext(ctx.chat_v2_db, rustTrim(ctx.session_id));
        if (resolved.kind === 'unavailable' && resolved.reason !== 'session_not_found') {
          throw new Error(
            `学习空间上下文当前不可用（${resolved.reason}），已拒绝设置笔记复习日期`,
          );
        }
        if (resolved.kind === 'resolved') {
          effectiveResolution = resolved;
        }
      }
    }

    const noteId = trimmedRequired(args, 'note_id', 'noteId');
    if (noteId === null) throw new Error('Missing required parameter: note_id');
    const expectedUpdatedAt = requiredExpectedUpdatedAt(args);

    const hasDateKey = Object.hasOwn(args, 'date') || Object.hasOwn(args, 'review_date') || Object.hasOwn(args, 'reviewDate');
    if (!hasDateKey) throw new Error('Missing required parameter: date (YYYY-MM-DD or null)');
    const rawDate = Object.hasOwn(args, 'date')
      ? args.date
      : (Object.hasOwn(args, 'review_date') ? args.review_date : args.reviewDate);
    let reviewDate: string | null;
    if (rawDate === null) {
      reviewDate = null;
    } else if (typeof rawDate === 'string') {
      const trimmed = rustTrim(rawDate);
      validateReviewDate(trimmed, 'date');
      reviewDate = trimmed;
    } else {
      throw new Error("参数 'date' 必须是 YYYY-MM-DD 字符串或 null");
    }

    try {
      const result = this.deps.setNoteReviewDate(
        {
          noteId,
          reviewDate,
          expectedUpdatedAt,
          studyContext: ctx.study_context ?? null,
          studyContextResolution: effectiveResolution ?? null,
          canvasNoteId: ctx.canvas_note_id ?? null,
        },
        ctx,
      );
      return {
        success: true,
        note_id: result.note.id,
        title: result.note.title,
        review_date: result.reviewDate,
        previous_review_date: result.previousReviewDate,
        updated_at: result.updatedAt,
        updatedAt: result.updatedAt,
        props: result.note.props ?? {},
        reversible: true,
        message: result.reviewDate === null
          ? `已清除笔记「${result.note.title}」的到期复习日期`
          : `已将笔记「${result.note.title}」的下次复习日期设为 ${result.reviewDate}`,
      };
    } catch (error) {
      if (error instanceof NoteReviewDateConflictError) {
        throw new Error(JSON.stringify(with_localized_message({
          code: 'NOTE_REVIEW_DATE_CONFLICT',
          note_id: noteId,
          expected_updated_at: expectedUpdatedAt,
          current_updated_at: error.currentUpdatedAt,
          retryable: false,
          hint: '笔记已被其他操作更新，请先用 note_read 或 dstu_get 重新读取最新 updatedAt 后再决定是否更新。',
        }, 'chat.tools.review.note_conflict', { note_id: noteId },
        '笔记已被其他操作修改，请重新读取最新版本后再设置复习日期。',
        'The note changed elsewhere. Read the latest note version before setting its review date.')));
      }
      throw new Error(`设置笔记复习日期失败: ${toolErrorText(error)}`);
    }
  }

  private service(): ReviewPlanService {
    const service = this.deps.service();
    if (service === null) throw new Error('VFS database not available');
    return service;
  }

  /**
   * Rust emits through `ctx.window_ref()`, which panics in windowless (headless)
   * contexts after the write has committed; here a missing window skips the
   * notification instead, matching `emit_qbank_changed`.
   */
  private emitChanged(ctx: ExecutionContext, payload: Record<string, unknown>): void {
    if (ctx.tryWindow() === null) return;
    try { this.deps.emit(REVIEW_CHANGED_EVENT, payload); }
    catch (error) {
      this.deps.log.debug(`[ReviewToolExecutor] Failed to emit review://changed: ${toolErrorText(error)}`);
    }
  }

  private planToJson(plan: ReviewPlan, withQuestion: boolean): Record<string, unknown> {
    const item = planStateToJson(plan);
    if (!withQuestion) return item;
    let question: Question | null = null;
    try { question = this.deps.getQuestion(plan.question_id); }
    catch { question = null; } // Rust `if let Ok(Some(q))`: read failures omit the preview.
    if (question !== null) {
      item.question = {
        card_id: question.card_id ?? question.id,
        label: question.question_label,
        content_preview: takeChars(question.content, 120),
        question_type: question.question_type,
        tags: question.tags,
      };
    }
    return item;
  }

  /**
   * `*_if_unchanged` wraps the repo conflict in anyhow `with_context`, and
   * review_executor.rs matches on `to_string()` (outer context only). The whole
   * cause chain is checked here so the agent gets the structured, non-retryable
   * conflict with the current plan.
   */
  private mutationError(service: ReviewPlanService, action: string, planId: string,
    expectedUpdatedAt: string, error: unknown): Error {
    const text = toolErrorText(error);
    // RUST-FIX(RF-W03-review-conflict-context-chain): Rust 只看最外层 context，suspend/resume/delete 的冲突永远落不到 REVIEW_CONFLICT 分支
    if (errorChain(error).some(entry => toolErrorText(entry).includes('REVIEW_CONFLICT'))) {
      let current: unknown = null;
      try {
        const plan = service.getPlan(planId);
        current = plan === null ? null : planStateToJson(plan);
      } catch { current = null; }
      return new Error(JSON.stringify(with_localized_message({
        code: 'REVIEW_CONFLICT', action, plan_id: planId, expected_updated_at: expectedUpdatedAt,
        current: current as JsonValue, retryable: false,
        hint: '重新读取计划，使用返回的 updatedAt 再决定是否重试；不要用过期版本重复提交。',
      }, 'chat.tools.review.conflict', { action, plan_id: planId },
      '复习计划已被其他操作更新，请读取当前计划后再决定下一步。',
      'The review plan changed elsewhere. Read the current plan before deciding the next step.')));
    }
    return new Error(`复习计划${action}失败: ${text}`);
  }

  private getDue(args: Args, ctx: ExecutionContext): unknown {
    const { allowedExams } = this.resolveReviewTurnScope(ctx, '查询到期复习');
    const service = this.service();
    const examId = asStr(args.exam_id);
    if (examId !== null) this.assertExamAllowedInScope(examId, allowedExams);
    const untilDate = asStr(args.until_date);
    if (untilDate !== null) validateReviewDate(untilDate, 'until_date');
    const difficultOnly = asBool(args.difficult_only);
    const rawLimit = asU64(args.limit);
    const limit = rawLimit === null ? 20 : Math.min(MAX_DUE_LIMIT, Math.max(1, u64AsU32(rawLimit)));
    const rawOffset = asU64(args.offset);
    const offset = rawOffset === null ? 0 : u64AsU32(rawOffset);
    if (examId === null && allowedExams !== null) {
      if (allowedExams.size === 0) {
        return {
          total: 0,
          has_more: false,
          due_reviews: [],
          limit,
          offset,
          hint: '当前学习空间暂无到期复习题目。',
        };
      }
      const allScopedPlans: ReviewPlan[] = [];
      for (const scopedExamId of allowedExams) {
        let sub;
        try {
          sub = service.getDueReviewsWithFilter({
            exam_id: scopedExamId,
            until_date: untilDate,
            status: parseReviewStatusFilter(args),
            difficult_only: difficultOnly,
            limit: 1000,
            offset: 0,
          });
        } catch (error) {
          throw new Error(`查询到期复习失败: ${toolErrorText(error)}`);
        }
        allScopedPlans.push(...sub.plans);
      }
      allScopedPlans.sort((a, b) => compareRustStrings(a.next_review_date, b.next_review_date) || compareRustStrings(a.id, b.id));
      const paged = allScopedPlans.slice(offset, offset + limit);
      return {
        total: allScopedPlans.length,
        has_more: offset + paged.length < allScopedPlans.length,
        due_reviews: paged.map(plan => this.planToJson(plan, true)),
        limit,
        offset,
        hint: '可用 qbank_get_question 取题目完整内容出题给用户练习；用户作答后调用 review_submit 提交 0-5 质量评分，FSRS 会根据回忆表现自动计算下次复习时间。',
      };
    }
    const filter: DueReviewsFilter = {
      exam_id: examId, until_date: untilDate, status: parseReviewStatusFilter(args),
      difficult_only: difficultOnly, limit, offset,
    };
    let result;
    try { result = service.getDueReviewsWithFilter(filter); }
    catch (error) { throw new Error(`查询到期复习失败: ${toolErrorText(error)}`); }
    return {
      total: result.total,
      has_more: result.has_more,
      due_reviews: result.plans.map(plan => this.planToJson(plan, true)),
      limit,
      offset,
      hint: '可用 qbank_get_question 取题目完整内容出题给用户练习；用户作答后调用 review_submit 提交 0-5 质量评分，FSRS 会根据回忆表现自动计算下次复习时间。',
    };
  }

  private schedule(args: Args, ctx: ExecutionContext): unknown {
    const { allowedExams } = this.resolveReviewTurnScope(ctx, '安排复习计划');
    const service = this.service();
    const examId = asStr(args.exam_id);
    if (examId === null) throw new Error("Missing 'exam_id' parameter（题目集 ID，即 qbank 工具返回的 session_id）");
    this.assertExamAllowedInScope(examId, allowedExams);
    const questionIds = get_string_array_arg(args as JsonValue, 'question_ids') ?? [];
    const cardIds = get_string_array_arg(args as JsonValue, 'card_ids') ?? [];
    if (questionIds.length === 0 && cardIds.length === 0) {
      throw new Error('必须提供 question_ids 或 card_ids 至少一项。若想为整个题目集生成计划，请改用 review_plan_generate。');
    }
    const unresolvedCardIds: string[] = [];
    if (cardIds.length > 0) {
      const questionBank = this.deps.questionBank();
      if (questionBank === null) {
        throw new Error('QuestionBank service not available（card_ids 映射需要该服务，可改传 question_ids）');
      }
      for (const cardId of cardIds) {
        let question: Pick<Question, 'id'> | null = null;
        try { question = questionBank.getQuestionByCardId(examId, cardId); }
        catch { question = null; }
        if (question === null) unresolvedCardIds.push(cardId);
        else questionIds.push(question.id);
      }
    }
    const ids = [...new Set(questionIds.sort(compareRustStrings))];
    if (ids.length === 0) {
      throw new Error(`所有 card_ids 都无法解析为题目: ${rustDebugStrings(unresolvedCardIds)}（请确认 exam_id 与 card_id 是否匹配）`);
    }
    if (ids.length > MAX_SCHEDULE_BATCH) {
      throw new Error(`单次最多为 ${MAX_SCHEDULE_BATCH} 道题目安排复习（当前 ${ids.length} 道）`);
    }
    let result;
    try { result = service.batchCreateFromQuestions(ids, examId); }
    catch (error) { throw new Error(`安排复习计划失败: ${toolErrorText(error)}`); }
    const payload: Record<string, unknown> = {
      success: true,
      exam_id: examId,
      created: result.created,
      skipped: result.skipped,
      failed: result.failed,
      plans_preview: result.plans.slice(0, 20).map(plan => ({
        plan_id: plan.id, question_id: plan.question_id, next_review_date: plan.next_review_date,
        updatedAt: plan.updated_at,
      })),
      message: `已为 ${result.created} 道题目创建复习计划（${result.skipped} 道已有计划跳过，${result.failed} 道失败）`,
      hint: '到期后可用 review_get_due 查询并组织复习；复习后用 review_submit 提交评分。',
    };
    if (unresolvedCardIds.length > 0) payload.unresolved_card_ids = unresolvedCardIds;
    this.emitChanged(ctx, { action: 'schedule', examId, runId: ctx.runId() });
    return payload;
  }

  private planGenerate(args: Args, ctx: ExecutionContext): unknown {
    const { allowedExams } = this.resolveReviewTurnScope(ctx, '生成复习计划');
    const service = this.service();
    const examId = asStr(args.exam_id);
    if (examId === null) throw new Error("Missing 'exam_id' parameter（题目集 ID，即 qbank 工具返回的 session_id）");
    this.assertExamAllowedInScope(examId, allowedExams);
    let result;
    try { result = service.createPlansForExam(examId); }
    catch (error) { throw new Error(`生成复习计划失败: ${toolErrorText(error)}`); }
    let stats = null;
    try { stats = service.refreshReviewStats(examId); }
    catch { stats = null; } // Rust `.ok()`
    const payload: Record<string, unknown> = {
      success: true,
      exam_id: examId,
      created: result.created,
      skipped: result.skipped,
      failed: result.failed,
      message: `已为题目集生成复习计划：新建 ${result.created} 个，已存在跳过 ${result.skipped} 个，失败 ${result.failed} 个`,
      hint: '已按 FSRS 建立复习计划，具体到期日以各计划记录为准。每天用 review_get_due 查询到期项即可开始复习。',
    };
    if (stats !== null) {
      payload.stats = { total_plans: stats.total_plans, due_today: stats.due_today, overdue: stats.overdue_count };
    }
    this.emitChanged(ctx, { action: 'plan_generate', examId, runId: ctx.runId() });
    return payload;
  }

  private submit(args: Args, ctx: ExecutionContext): unknown {
    const { allowedExams } = this.resolveReviewTurnScope(ctx, '提交复习评分');
    const service = this.service();
    const qualityRaw = asI64(args.quality);
    if (qualityRaw === null) throw new Error("Missing 'quality' parameter（0-5 整数评分）");
    if (qualityRaw < 0 || qualityRaw > 5) {
      throw new Error(`quality 必须在 0-5 之间（当前: ${qualityRaw}）。0=完全不记得, 3=勉强正确, 5=完美回忆`);
    }
    const expectedUpdatedAt = requiredExpectedUpdatedAt(args);
    let planId = asStr(args.plan_id);
    if (planId === null) {
      const questionId = asStr(args.question_id);
      if (questionId === null) throw new Error('必须提供 plan_id 或 question_id 之一（plan_id 来自 review_get_due 返回）');
      let plan;
      try { plan = service.getPlanByQuestion(questionId); }
      catch (error) { throw new Error(`查询复习计划失败: ${toolErrorText(error)}`); }
      if (plan === null) throw new Error(`题目 ${questionId} 尚无复习计划，请先用 review_schedule 创建`);
      this.assertExamAllowedInScope(plan.exam_id, allowedExams);
      planId = plan.id;
    } else if (allowedExams !== null) {
      const targetPlan = service.getPlan(planId);
      if (targetPlan === null || !allowedExams.has(targetPlan.exam_id)) {
        throw new Error(`Review plan '${planId}' not found in current Study Space`);
      }
    }
    const userAnswer = asStr(args.user_answer);
    const rawSeconds = asU64(args.time_spent_seconds);
    const timeSpentSeconds = rawSeconds === null ? null : Math.min(rawSeconds, 86_400);
    let result;
    try {
      result = service.processReviewWithExpected(planId, qualityRaw, userAnswer, timeSpentSeconds, expectedUpdatedAt);
    } catch (error) {
      throw this.mutationError(service, 'submit', planId, expectedUpdatedAt, error);
    }
    const payload = {
      success: true,
      plan_id: result.plan.id,
      question_id: result.plan.question_id,
      passed: result.passed,
      new_interval_days: result.new_interval,
      next_review_date: result.next_review_date,
      status: result.plan.status,
      repetitions: result.plan.repetitions,
      ease_factor: result.plan.ease_factor,
      is_difficult: result.plan.is_difficult,
      updatedAt: result.plan.updated_at,
      message: result.passed
        ? `复习通过，下次复习: ${result.next_review_date}（间隔 ${result.new_interval} 天）`
        : `本次未通过，计划已重置，明天（${result.next_review_date}）重新复习`,
    };
    this.emitChanged(ctx, { action: 'submit', planId, runId: ctx.runId() });
    return payload;
  }

  private stats(args: Args, ctx: ExecutionContext): unknown {
    const { allowedExams } = this.resolveReviewTurnScope(ctx, '查询复习统计');
    const service = this.service();
    const examId = asStr(args.exam_id);
    if (examId !== null) this.assertExamAllowedInScope(examId, allowedExams);
    if (examId === null && allowedExams !== null) {
      const aggregated = {
        total_plans: 0,
        new_count: 0,
        learning_count: 0,
        reviewing_count: 0,
        graduated_count: 0,
        suspended_count: 0,
        due_today: 0,
        overdue_count: 0,
        difficult_count: 0,
        total_reviews: 0,
        total_correct: 0,
        ease_sum: 0,
        ease_weight: 0,
        updated_at: '',
      };
      for (const scopedExamId of allowedExams) {
        let sub;
        try { sub = service.getReviewStats(scopedExamId); }
        catch (error) { throw new Error(`获取复习统计失败: ${toolErrorText(error)}`); }
        aggregated.total_plans += sub.total_plans;
        aggregated.new_count += sub.new_count;
        aggregated.learning_count += sub.learning_count;
        aggregated.reviewing_count += sub.reviewing_count;
        aggregated.graduated_count += sub.graduated_count;
        aggregated.suspended_count += sub.suspended_count;
        aggregated.due_today += sub.due_today;
        aggregated.overdue_count += sub.overdue_count;
        aggregated.difficult_count += sub.difficult_count;
        aggregated.total_reviews += sub.total_reviews;
        aggregated.total_correct += sub.total_correct;
        if (sub.total_plans > 0) {
          aggregated.ease_sum += sub.avg_ease_factor * sub.total_plans;
          aggregated.ease_weight += sub.total_plans;
        }
        if (sub.updated_at > aggregated.updated_at) aggregated.updated_at = sub.updated_at;
      }
      const payload: Record<string, unknown> = {
        exam_id: null,
        total_plans: aggregated.total_plans,
        by_status: {
          new: aggregated.new_count,
          learning: aggregated.learning_count,
          reviewing: aggregated.reviewing_count,
          graduated: aggregated.graduated_count,
          suspended: aggregated.suspended_count,
        },
        due_today: aggregated.due_today,
        overdue: aggregated.overdue_count,
        difficult: aggregated.difficult_count,
        total_reviews: aggregated.total_reviews,
        total_correct: aggregated.total_correct,
        avg_correct_rate: aggregated.total_reviews > 0 ? aggregated.total_correct / aggregated.total_reviews : 0,
        avg_ease_factor: aggregated.ease_weight > 0 ? aggregated.ease_sum / aggregated.ease_weight : 2.5,
        updated_at: aggregated.updated_at,
      };
      if (asBool(args.include_calendar) ?? false) {
        const startDate = asStr(args.start_date);
        const endDate = asStr(args.end_date);
        if (startDate !== null) validateReviewDate(startDate, 'start_date');
        if (endDate !== null) validateReviewDate(endDate, 'end_date');
        const byDate = new Map<string, number>();
        for (const scopedExamId of allowedExams) {
          let subCal;
          try { subCal = service.getCalendarData(startDate, endDate, scopedExamId); }
          catch (error) { throw new Error(`获取日历数据失败: ${toolErrorText(error)}`); }
          for (const entry of subCal) {
            byDate.set(entry.date, (byDate.get(entry.date) ?? 0) + entry.count);
          }
        }
        payload.calendar = [...byDate.entries()]
          .sort(([a], [b]) => compareRustStrings(a, b))
          .map(([date, count]) => ({ date, count }));
      }
      return payload;
    }
    let stats;
    try { stats = service.getReviewStats(examId); }
    catch (error) { throw new Error(`获取复习统计失败: ${toolErrorText(error)}`); }
    const payload: Record<string, unknown> = {
      exam_id: stats.exam_id,
      total_plans: stats.total_plans,
      by_status: {
        new: stats.new_count, learning: stats.learning_count, reviewing: stats.reviewing_count,
        graduated: stats.graduated_count, suspended: stats.suspended_count,
      },
      due_today: stats.due_today,
      overdue: stats.overdue_count,
      difficult: stats.difficult_count,
      total_reviews: stats.total_reviews,
      total_correct: stats.total_correct,
      avg_correct_rate: stats.avg_correct_rate,
      avg_ease_factor: stats.avg_ease_factor,
      updated_at: stats.updated_at,
    };
    if (asBool(args.include_calendar) ?? false) {
      const startDate = asStr(args.start_date);
      const endDate = asStr(args.end_date);
      if (startDate !== null) validateReviewDate(startDate, 'start_date');
      if (endDate !== null) validateReviewDate(endDate, 'end_date');
      let calendar;
      try { calendar = service.getCalendarData(startDate, endDate, examId); }
      catch (error) { throw new Error(`获取日历数据失败: ${toolErrorText(error)}`); }
      payload.calendar = calendar.map(entry => ({ date: entry.date, count: entry.count }));
    }
    return payload;
  }

  private mutate(args: Args, ctx: ExecutionContext, action: 'suspend' | 'resume' | 'delete'): unknown {
    const { allowedExams } = this.resolveReviewTurnScope(ctx, '更新复习计划');
    const service = this.service();
    const planId = requiredPlanId(args);
    const expectedUpdatedAt = requiredExpectedUpdatedAt(args);
    if (allowedExams !== null) {
      const targetPlan = service.getPlan(planId);
      if (targetPlan === null || !allowedExams.has(targetPlan.exam_id)) {
        throw new Error(`Review plan '${planId}' not found in current Study Space`);
      }
    }
    const run = () => {
      switch (action) {
        case 'suspend': return this.suspendPlan(service, planId, expectedUpdatedAt);
        case 'resume': return this.resumePlan(service, planId, expectedUpdatedAt);
        case 'delete': return this.deletePlan(service, planId, expectedUpdatedAt);
      }
    };
    return afterSuccessfulMutation(run, action, planId, ctx.runId(), payload => this.emitChanged(ctx, payload));
  }

  private suspendPlan(service: ReviewPlanService, planId: string, expectedUpdatedAt: string): unknown {
    let plan;
    try { plan = service.suspendPlanIfUnchanged(planId, expectedUpdatedAt); }
    catch (error) { throw this.mutationError(service, 'suspend', planId, expectedUpdatedAt, error); }
    return {
      success: true, plan: planStateToJson(plan), message_key: 'review.plan_suspended',
      message_params: { plan_id: plan.id }, reversible: true,
    };
  }

  private resumePlan(service: ReviewPlanService, planId: string, expectedUpdatedAt: string): unknown {
    let plan;
    try { plan = service.resumePlanIfUnchanged(planId, expectedUpdatedAt); }
    catch (error) { throw this.mutationError(service, 'resume', planId, expectedUpdatedAt, error); }
    return {
      success: true, plan: planStateToJson(plan), message_key: 'review.plan_resumed',
      message_params: { plan_id: plan.id }, reversible: true,
    };
  }

  private deletePlan(service: ReviewPlanService, planId: string, expectedUpdatedAt: string): unknown {
    let plan;
    try { plan = service.getPlan(planId); }
    catch (error) { throw new Error(`Failed to load review plan before deletion: ${toolErrorText(error)}`); }
    if (plan === null) throw new Error(`Review plan not found: ${planId}`);
    try { service.deletePlanIfUnchanged(planId, expectedUpdatedAt); }
    catch (error) { throw this.mutationError(service, 'delete', planId, expectedUpdatedAt, error); }
    return {
      success: true, deleted: true, plan_id: plan.id, question_id: plan.question_id, exam_id: plan.exam_id,
      previous_status: plan.status, message_key: 'review.plan_deleted', message_params: { plan_id: plan.id },
      reversible: false,
    };
  }
}

/** Rust `{:?}` of `Vec<String>`. */
function rustDebugStrings(values: readonly string[]): string {
  return `[${values.map(value => JSON.stringify(value)).join(', ')}]`;
}

/** The error followed by its `cause` links (anyhow's chain), cycle-safe. */
function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let entry: unknown = error; entry !== undefined && !chain.includes(entry);
    entry = entry instanceof Error ? entry.cause : undefined) {
    chain.push(entry);
  }
  return chain;
}
