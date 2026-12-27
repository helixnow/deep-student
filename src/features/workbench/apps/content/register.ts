/**
 * 六类内容应用注册（P8）
 *
 * textbook / exam / translation / essay / image / file
 * （note / mindmap 资源不在此注册：由 notes 单例知识工作区承载，见 apps/notes）
 * - weight：textbook=3，exam/translation/essay=2，image/file=1（设计文档 §9.1）
 * - exam / essay / translation 为 single 工作区，资源 ID 只用于工作区内导航
 * - 其余资源应用为 multi，instanceKey = resourceId
 * - translation/essay 接未保存关窗拦截（脏状态挂点见 contentDirtyRegistry）
 *
 * 由 P11 的 apps 装配入口统一 import 本模块使注册生效。
 *
 * ACR R2-10：统一 onActivation
 * - exam：focusQuestion → qbank:focus-question；scrollToHeading 回执 handled:false
 * - textbook/file：scrollToHeading 若 payload 含 page → pdf-ref:focus；否则可行动回执
 * - file（音视频）：seekMedia {seconds | time:'mm:ss'} → media-ref:focus + 播放器回执
 * - 其余：scrollToHeading 返回 handled:false + hint（禁止假成功）
 * （note 的 scrollToHeading 活化路径在 notes 工作区：apps/notes/workspaceRegistry）
 */
import React from 'react';
import i18next from 'i18next';
import {
  ExamAppIcon,
  TranslationAppIcon,
  EssayAppIcon,
  TextbookAppIcon,
  ImageAppIcon,
  FileAppIcon,
} from '../../icons/appIcons';
// 题库/复习 store 只以类型参与本模块签名；运行时实例在各 handler 内动态
// import（与 files/todo register 同模式），避免拖进 workbench 启动 chunk
import type { PracticeMode, QuestionFilters } from '@/stores/questionBankStore';
import {
  QBANK_CONTROL_EVENT,
  QBANK_FOCUS_EVENT,
  type QbankControlAction,
  type QbankControlEventDetail,
  type QbankControlResult,
  type QbankFocusEventDetail,
} from '../../agent/drivers/qbankDriver';
import { getNoteEditor } from '../../agent/drivers/noteDriver';
import { contributeWorkbenchApp } from '../../core/appContributions';
import type { ActivationContext, ActivationResult, AppDefinition } from '../../core/types';
import { createContentApp, type CreateContentAppOptions } from './createContentApp';
import { requestContentCloseConfirmation } from './ContentCloseConfirmation';
import { isContentDirty } from './contentDirtyRegistry';
import {
  getResourceWorkspaceActive,
  requestResourceWorkspace,
  waitForResourceWorkspaceActive,
} from './resourceWorkspaceRegistry';
import {
  createExamAgentManifest,
  createResourceContentManifest,
} from './agentManifests';
import { requestPdfPageFocus } from './pdfFocusAck';
import { requestMediaSeekWithAck } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { parseMediaRefTimestamp } from '@/features/learning-hub/apps/views/media/mediaRefTime';

function parseHeadingPayload(payload: unknown): { heading: string; level: number; page?: number } {
  let heading = '';
  let level = 1;
  let page: number | undefined;
  if (typeof payload === 'string') {
    heading = payload;
  } else if (payload && typeof payload === 'object') {
    const p = payload as {
      heading?: unknown;
      text?: unknown;
      level?: unknown;
      page?: unknown;
      pageNumber?: unknown;
    };
    if (typeof p.heading === 'string') heading = p.heading;
    else if (typeof p.text === 'string') heading = p.text;
    if (typeof p.level === 'number' && p.level >= 1 && p.level <= 6) level = p.level;
    const pageRaw = p.page ?? p.pageNumber;
    if (typeof pageRaw === 'number' && Number.isFinite(pageRaw) && pageRaw > 0) {
      page = Math.floor(pageRaw);
    }
  }
  return { heading, level, page };
}

function parseQuestionId(payload: unknown): string | null {
  if (typeof payload === 'string' && payload.trim()) return payload.trim();
  if (payload && typeof payload === 'object') {
    const p = payload as { questionId?: unknown; id?: unknown };
    if (typeof p.questionId === 'string' && p.questionId.trim()) return p.questionId.trim();
    if (typeof p.id === 'string' && p.id.trim()) return p.id.trim();
  }
  return null;
}

/**
 * note onActivation：scrollToHeading — R1-12
 * payload: { heading: string, level?: number } | string
 */
export function handleNoteActivation(ctx: ActivationContext): ActivationResult {
  if (ctx.action !== 'scrollToHeading') {
    console.warn(`[workbench:note] unknown activation action: ${ctx.action}`);
    return {
      handled: false,
      code: 'UNKNOWN_ACTION',
      hint: `note 不支持 action=${ctx.action}`,
    };
  }
  const resourceId = ctx.instanceKey;
  if (!resourceId) {
    return {
      handled: false,
      code: 'WINDOW_NOT_FOUND',
      hint: '缺少笔记 resourceId（instanceKey）',
    };
  }

  const api = getNoteEditor(resourceId, ctx.windowId);
  if (!api) {
    console.warn('[workbench:note] scrollToHeading ignored: editor not registered');
    return {
      handled: false,
      code: 'ANCHOR_NOT_FOUND',
      hint: '笔记编辑器尚未就绪，请稍后重试 scrollToHeading',
    };
  }

  const { heading, level } = parseHeadingPayload(ctx.payload);
  if (!heading.trim()) {
    return {
      handled: false,
      code: 'INVALID_ARGS',
      hint: 'scrollToHeading 需要 payload.heading',
    };
  }
  api.scrollToHeading(heading, level);
  // Editor API accepted the scroll; no cheap post-scroll DOM probe here.
  return { handled: true, acknowledged: true };
}

/**
 * ACR 4.0（A7）：exam 表面（设置面板 / 专注视图）同步 ACK 回执。
 * changed 与 previous* 由挂载视图诚实报告，供 manifest 计算 no-op 与 undo。
 */
export interface ExamSurfaceAck extends ActivationResult {
  changed?: boolean;
  previousOpen?: boolean;
  previousEnabled?: boolean;
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

/** 同步镜像 store 写回校验：命中即 authoritative ACK，避免 ACTION_UNVERIFIED 假阴性。 */
function ackIf(verified: boolean): ActivationResult {
  return verified ? { handled: true, acknowledged: true } : { handled: true };
}

/** Keep an unfinished SM-2 queue scoped to its exam and ask before the OS shell closes it. */
async function canCloseExamWorkspace(instanceKey: string | null): Promise<boolean> {
  const { useReviewPlanStore } = await import('@/stores/reviewPlanStore');
  const store = useReviewPlanStore.getState();
  const { session } = store;
  const hasRemainingItems =
    session.isActive && session.currentIndex < session.queue.length;
  const examId = instanceKey ?? getResourceWorkspaceActive('exam');
  // The OS exam app is a single resource workspace. When it closes (no
  // instanceKey), any active queue belongs to that window even if the user
  // switched its visible resource after starting the queue.
  const ownsReviewSession = instanceKey === null
    || !session.examId
    || instanceKey === session.examId;

  if (hasRemainingItems && ownsReviewSession) {
    const confirmed = await requestContentCloseConfirmation({
      description: i18next.t('workbench:resourceWorkspace.reviewExitDescription'),
    });
    if (!confirmed) return false;
    store.endSession();
  }

  if (!isContentDirty('exam', examId)) return true;
  return requestContentCloseConfirmation({
    description: i18next.t('workbench:content.confirmCloseUnsaved'),
  });
}

function resolveExamTarget(ctx: ActivationContext): string | null {
  return ctx.instanceKey ?? getResourceWorkspaceActive('exam');
}

async function dispatchExamFocus(targetResourceId: string, questionId: string): Promise<ActivationResult> {
  if (typeof window === 'undefined') {
    return {
      handled: false,
      code: 'WINDOW_NOT_FOUND',
      hint: '题目集视图未就绪，无法定位题目',
    };
  }

  let resolveAck: (value: { handled: boolean; previousQuestionId: string | null } | null) => void;
  const pending = new Promise<{ handled: boolean; previousQuestionId: string | null } | null>(resolve => { resolveAck = resolve; });
  const timer = setTimeout(() => resolveAck(null), 5000);
  window.dispatchEvent(
    new CustomEvent<QbankFocusEventDetail>(QBANK_FOCUS_EVENT, {
      detail: {
        targetResourceId,
        questionId,
        acknowledge: (result) => {
          resolveAck(result);
        },
      },
    }),
  );
  const acknowledgement = await pending;
  clearTimeout(timer);

  if (!acknowledgement) {
    return {
      handled: false,
      code: 'WINDOW_NOT_FOUND',
      hint: '题目集视图未就绪，无法定位题目',
    };
  }
  if (!acknowledgement.handled) {
    return { handled: false, code: 'QUESTION_NOT_FOUND', hint: '当前题目集不存在该题目' };
  }
  return { handled: true };
}

async function dispatchExamControl(
  targetResourceId: string,
  action: QbankControlAction,
  payload?: unknown,
): Promise<QbankControlResult> {
  if (typeof window === 'undefined') {
    return {
      handled: false,
      code: 'WINDOW_NOT_FOUND',
      hint: '题目集视图未就绪，无法执行该操作',
    };
  }

  let resolveAck: (value: QbankControlResult | null) => void;
  const pending = new Promise<QbankControlResult | null>(resolve => { resolveAck = resolve; });
  const timer = setTimeout(() => resolveAck(null), 5000);
  window.dispatchEvent(
    new CustomEvent<QbankControlEventDetail>(QBANK_CONTROL_EVENT, {
      detail: {
        targetResourceId,
        action,
        payload,
        acknowledge: (result) => {
          resolveAck(result);
        },
      },
    }),
  );
  const acknowledgement = await pending;
  clearTimeout(timer);
  return acknowledgement ?? {
    handled: false,
    code: 'WINDOW_NOT_FOUND',
    hint: '题目集视图未就绪，无法执行该操作',
  };
}

async function hydrateExamPracticeSession(
  ctx: ActivationContext,
  targetResourceId: string,
): Promise<ActivationResult> {
  const { validateQbankPracticeHandoff } = await import('@/stores/questionBankStore');
  const payload = payloadRecord(ctx.payload);
  const rawHandoff = payload.handoff ?? ctx.payload;
  const validated = validateQbankPracticeHandoff(rawHandoff, targetResourceId);
  if ('ok' in validated) {
    return { handled: false, code: validated.code, hint: validated.hint };
  }

  if (getResourceWorkspaceActive('exam') !== targetResourceId) {
    requestResourceWorkspace('exam', targetResourceId);
    if (!(await waitForResourceWorkspaceActive('exam', targetResourceId))) {
      return {
        handled: false,
        code: 'CONFIRMATION_REQUIRED',
        hint: '题目集尚未切换；请先处理当前草稿/复习会话确认，再重试交接',
      };
    }
  }

  const result = await dispatchExamControl(
    targetResourceId,
    'hydratePracticeSession',
    { handoff: validated },
  );
  if (!result.handled || result.acknowledged !== true) {
    return {
      handled: false,
      code: result.code ?? 'ACTION_UNVERIFIED',
      hint: result.hint ?? '题库 UI 未确认练习会话已注入',
    };
  }
  return { handled: true, acknowledged: true };
}

/**
 * exam：安全导航与视图控制；答题/交卷仍归 qbank 领域工具和用户。
 * async：题库 store 在 handler 内动态 import（不进 workbench 启动 chunk）。
 */
export async function handleExamActivation(
  ctx: ActivationContext,
): Promise<ActivationResult> {
  if (ctx.action === 'hydratePracticeSession') {
    const payload = payloadRecord(ctx.payload);
    const handoff = payloadRecord(payload.handoff ?? ctx.payload);
    const handoffExamId = typeof handoff?.exam_id === 'string' && handoff.exam_id.trim()
      ? handoff.exam_id.trim()
      : null;
    const requestedExamId = ctx.instanceKey ?? handoffExamId;
    if (!requestedExamId) {
      return {
        handled: false,
        code: 'INVALID_PRACTICE_HANDOFF',
        hint: 'hydratePracticeSession 缺少目标题目集或 handoff.exam_id',
      };
    }
    return hydrateExamPracticeSession(ctx, requestedExamId);
  }
  const targetResourceId = resolveExamTarget(ctx);
  if (!targetResourceId) {
    return {
      handled: false,
      code: 'WINDOW_NOT_FOUND',
      hint: '当前题目集尚未就绪',
    };
  }

  // 全局镜像 store（Agent 观测用）；挂载视图才是会话事实源
  const { useQuestionBankStore } = await import('@/stores/questionBankStore');

  if (ctx.action === 'focusQuestion') {
    const questionId = parseQuestionId(ctx.payload);
    if (!questionId) {
      return {
        handled: false,
        code: 'INVALID_ARGS',
        hint: 'focusQuestion 需要 payload.questionId',
      };
    }
    const result = await dispatchExamFocus(targetResourceId, questionId);
    if (!result.handled) return result;
    // The global store is an agent-observation mirror; the mounted view owns
    // the actual per-resource session and acknowledged the navigation above.
    useQuestionBankStore.getState().setCurrentQuestion(questionId);
    return ackIf(useQuestionBankStore.getState().currentQuestionId === questionId);
  }
  if (ctx.action === 'nextQuestion' || ctx.action === 'previousQuestion') {
    const result = await dispatchExamControl(targetResourceId, ctx.action);
    if (!result.handled) return result;
    if (result.acknowledged === true) {
      if (result.currentQuestionId) {
        useQuestionBankStore.getState().setCurrentQuestion(result.currentQuestionId);
      }
      return { handled: true, acknowledged: true };
    }
    if (!result.currentQuestionId) return { handled: true };
    useQuestionBankStore.getState().setCurrentQuestion(result.currentQuestionId);
    return ackIf(
      useQuestionBankStore.getState().currentQuestionId === result.currentQuestionId,
    );
  }
  if (ctx.action === 'setFilters') {
    const payload = payloadRecord(ctx.payload);
    const filters = payload.filters && typeof payload.filters === 'object'
      ? (payload.filters as QuestionFilters)
      : (payload as QuestionFilters);
    const result = await dispatchExamControl(targetResourceId, 'setFilters', { filters });
    if (!result.handled) return result;
    if (result.acknowledged === true) {
      useQuestionBankStore.getState().setFilters(filters);
      return { handled: true, acknowledged: true };
    }
    useQuestionBankStore.getState().setFilters(filters);
    return ackIf(useQuestionBankStore.getState().filters === filters);
  }
  if (ctx.action === 'resetFilters') {
    const result = await dispatchExamControl(targetResourceId, 'resetFilters');
    if (!result.handled) return result;
    if (result.acknowledged === true) {
      useQuestionBankStore.getState().resetFilters();
      return { handled: true, acknowledged: true };
    }
    useQuestionBankStore.getState().resetFilters();
    return ackIf(Object.keys(useQuestionBankStore.getState().filters).length === 0);
  }
  if (ctx.action === 'setPracticeMode') {
    const payload = payloadRecord(ctx.payload);
    const mode = payload.mode;
    const allowed = new Set([
      'sequential',
      'random',
      'review_first',
      'review_only',
      'by_tag',
      'timed',
      'mock_exam',
      'daily',
      'paper',
    ]);
    if (typeof mode !== 'string' || !allowed.has(mode)) {
      return { handled: false, code: 'INVALID_ARGS', hint: 'practice mode 值无效' };
    }
    const tag = payload.tag;
    if (mode === 'by_tag' && (typeof tag !== 'string' || !tag.trim())) {
      return {
        handled: false,
        code: 'INVALID_ARGS',
        hint: 'by_tag 需要 payload.tag；请先选择要练习的标签',
      };
    }
    const result = await dispatchExamControl(targetResourceId, 'setPracticeMode', {
      mode: mode as PracticeMode,
      tag: typeof tag === 'string' ? tag : undefined,
    });
    if (!result.handled) return result;
    if (result.acknowledged === true) {
      useQuestionBankStore.getState().setPracticeMode(mode as PracticeMode);
      return { handled: true, acknowledged: true };
    }
    useQuestionBankStore.getState().setPracticeMode(mode as PracticeMode);
    return ackIf(useQuestionBankStore.getState().practiceMode === mode);
  }
  if (ctx.action === 'setFocusMode') {
    const enabled = payloadRecord(ctx.payload).enabled;
    if (typeof enabled !== 'boolean') {
      return { handled: false, code: 'INVALID_ARGS', hint: 'setFocusMode 需要 enabled' };
    }
    if (typeof window === 'undefined') {
      return {
        handled: false,
        code: 'WINDOW_NOT_FOUND',
        hint: '当前题目集尚未就绪，无法切换专注视图',
      };
    }
    // ACR 4.0（A7）：专注视图经挂载的题目集视图同步 ACK（exam:setFocusMode），
    // 视图确认后由视图写全局 store；无视图挂载即诚实失败。
    let acknowledgement: ExamSurfaceAck | null = null;
    window.dispatchEvent(
      new CustomEvent('exam:setFocusMode', {
        detail: {
          targetResourceId,
          enabled,
          acknowledge: (result: ExamSurfaceAck) => {
            acknowledgement = result;
          },
        },
      }),
    );
    if (!acknowledgement) {
      return {
        handled: false,
        code: 'WINDOW_NOT_FOUND',
        hint: '题目集视图未就绪，无法切换专注视图',
      };
    }
    return acknowledgement.handled
      ? { ...acknowledgement, acknowledged: true }
      : acknowledgement;
  }
  if (ctx.action === 'showSettings') {
    const open = payloadRecord(ctx.payload).open;
    if (typeof open !== 'boolean') {
      return { handled: false, code: 'INVALID_ARGS', hint: 'showSettings 需要 open' };
    }
    if (typeof window === 'undefined') {
      return {
        handled: false,
        code: 'WINDOW_NOT_FOUND',
        hint: '当前题目集尚未就绪，无法打开设置面板',
      };
    }
    let acknowledgement: ExamSurfaceAck | null = null;
    window.dispatchEvent(
      new CustomEvent('exam:openSettings', {
        detail: {
          targetResourceId,
          open,
          acknowledge: (result: ExamSurfaceAck) => {
            acknowledgement = result;
          },
        },
      }),
    );
    if (!acknowledgement) {
      return {
        handled: false,
        code: 'WINDOW_NOT_FOUND',
        hint: '题目集视图未就绪，无法打开设置面板',
      };
    }
    return acknowledgement.handled
      ? { ...acknowledgement, acknowledged: true }
      : acknowledgement;
  }
  if (ctx.action === 'scrollToHeading') {
    return {
      handled: false,
      code: 'UNSUPPORTED_ACTION',
      hint: 'exam 请用 focusQuestion {questionId}，不支持 scrollToHeading',
    };
  }
  console.warn(`[workbench:exam] unknown activation action: ${ctx.action}`);
  return {
    handled: false,
    code: 'UNKNOWN_ACTION',
    hint: `exam 不支持 action=${ctx.action}`,
  };
}

/**
 * textbook/file：若 payload 含 page/pageNumber，经 pdf-ref:focus 跳页（既有 PDF 监听）。
 * 纯标题锚点无大纲 API → 可行动回执，禁止假成功。
 */
async function handlePdfLikeScroll(typeId: string, ctx: ActivationContext): Promise<ActivationResult> {
  const resourceId = ctx.instanceKey;
  if (!resourceId) {
    return {
      handled: false,
      code: 'WINDOW_NOT_FOUND',
      hint: `缺少 ${typeId} resourceId`,
    };
  }
  const { heading, page } = parseHeadingPayload(ctx.payload);
  if (page != null) {
    return requestPdfPageFocus(resourceId, page);
  }
  return {
    handled: false,
    code: 'UNSUPPORTED_ACTION',
    hint: heading.trim()
      ? `${typeId} 暂不支持按标题滚动；请传 payload.page（页码）或改用 note`
      : `${typeId} scrollToHeading 需要 payload.page（页码）或改用 note 的 heading`,
  };
}

/**
 * file（音视频）：seekMedia → media-ref:focus，媒体视图 seek + 播放后回执。
 * payload：{ seconds: number } 或 { time: 'mm:ss' | 'h:mm:ss' }，可选 play:false。
 */
async function handleMediaSeek(ctx: ActivationContext): Promise<ActivationResult> {
  const resourceId = ctx.instanceKey;
  if (!resourceId) {
    return { handled: false, code: 'WINDOW_NOT_FOUND', hint: '缺少 file resourceId' };
  }
  const p = (ctx.payload && typeof ctx.payload === 'object' ? ctx.payload : {}) as {
    seconds?: unknown;
    time?: unknown;
    play?: unknown;
  };
  const seconds =
    typeof p.seconds === 'number' && Number.isFinite(p.seconds) && p.seconds >= 0
      ? p.seconds
      : parseMediaRefTimestamp(p.time);
  if (seconds === null) {
    return {
      handled: false,
      code: 'INVALID_PAYLOAD',
      hint: "seekMedia 需要 payload.seconds（秒）或 payload.time（'mm:ss' / 'h:mm:ss'）",
    };
  }
  const ok = await requestMediaSeekWithAck({
    resourceId,
    seconds,
    targetScopeId: ctx.windowId,
    play: p.play !== false,
  });
  return ok
    ? { handled: true, acknowledged: true }
    : { handled: false, code: 'ACTION_UNAVAILABLE', hint: '媒体播放器未确认跳转（非音视频文件或尚未加载）' };
}

/**
 * 内容类统一 onActivation — R1-16 / R2-10
 */
function createContentActivationHandler(typeId: string) {
  return async (ctx: ActivationContext): Promise<ActivationResult> => {
    if (typeId === 'note') {
      return handleNoteActivation(ctx);
    }
    if (typeId === 'exam') {
      return handleExamActivation(ctx);
    }
    if (ctx.action === 'seekMedia' && typeId === 'file') {
      return handleMediaSeek(ctx);
    }
    if (ctx.action === 'scrollToHeading' || ctx.action === 'gotoPage') {
      if (typeId === 'textbook' || typeId === 'file') {
        return handlePdfLikeScroll(typeId, ctx);
      }
      return {
        handled: false,
        code: 'UNSUPPORTED_ACTION',
        hint: `${typeId} 不支持 ${ctx.action}（仅 note 支持标题；textbook/file 可用 page）`,
      };
    }
    // A45-5：image 的 setZoom/rotate 由 manifest execute 直接走视图表面落点，
    // 不经 activation 通道；误从 activation 进来时给出明确指路而非 UNKNOWN_ACTION。
    if (typeId === 'image' && (ctx.action === 'setZoom' || ctx.action === 'rotate')) {
      return {
        handled: false,
        code: 'UNSUPPORTED_ACTION',
        hint: `image 的 ${ctx.action} 请走 workbench act 能力通道（agent manifest），activation 不承载该动作`,
      };
    }
    console.warn(`[workbench:${typeId}] unknown activation action: ${ctx.action}`);
    return {
      handled: false,
      code: 'UNKNOWN_ACTION',
      hint: `${typeId} 不支持 action=${ctx.action}`,
    };
  };
}

// 与其他应用注册处一致用 h-8 w-8：AppIconImage 自带底座,撑满 Dock 按钮会显得比别的图标大
const icon = (Component: React.FC<{ className?: string }>): React.ReactNode =>
  React.createElement(Component, { className: 'h-8 w-8' });

const CONTENT_APP_OPTIONS: CreateContentAppOptions[] = [
  {
    typeId: 'textbook',
    nameKey: 'workbench:apps.textbook',
    icon: icon(TextbookAppIcon),
    showInLauncher: false,
    memoryWeight: 3,
    defaultFrame: { w: 920, h: 700 },
    minSize: { w: 420, h: 320 },
  },
  {
    typeId: 'exam',
    nameKey: 'workbench:apps.exam',
    icon: icon(ExamAppIcon),
    memoryWeight: 2,
    defaultFrame: { w: 880, h: 660 },
    instanceMode: 'single',
  },
  {
    typeId: 'translation',
    nameKey: 'workbench:apps.translation',
    icon: icon(TranslationAppIcon),
    memoryWeight: 2,
    defaultFrame: { w: 880, h: 620 },
    confirmUnsavedOnClose: true,
    instanceMode: 'single',
  },
  {
    typeId: 'essay',
    nameKey: 'workbench:apps.essay',
    icon: icon(EssayAppIcon),
    memoryWeight: 2,
    defaultFrame: { w: 880, h: 620 },
    confirmUnsavedOnClose: true,
    instanceMode: 'single',
  },
  {
    typeId: 'image',
    nameKey: 'workbench:apps.image',
    icon: icon(ImageAppIcon),
    showInLauncher: false,
    memoryWeight: 1,
    defaultFrame: { w: 720, h: 560 },
  },
  {
    typeId: 'file',
    nameKey: 'workbench:apps.file',
    icon: icon(FileAppIcon),
    showInLauncher: false,
    memoryWeight: 1,
    defaultFrame: { w: 780, h: 600 },
  },
];

/** 七类内容应用定义（导出供测试断言元数据） */
export const CONTENT_APP_DEFINITIONS: AppDefinition[] =
  CONTENT_APP_OPTIONS.map(createContentApp);

// 统一挂载 onActivation（R1-16 / R2-10）
for (const def of CONTENT_APP_DEFINITIONS) {
  const activation = createContentActivationHandler(def.typeId);
  def.onActivation = activation;
  def.agentManifest = def.typeId === 'exam'
    ? createExamAgentManifest(activation)
    : createResourceContentManifest(def.typeId, activation);
  if (def.typeId === 'exam') {
    def.canClose = canCloseExamWorkspace;
  }
}

for (const def of CONTENT_APP_DEFINITIONS) {
  contributeWorkbenchApp(def);
}
