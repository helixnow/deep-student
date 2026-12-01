/**
 * Small pure helpers used while constructing backend requests / reconciling Anki state.
 * Heavy send-option assembly stays on the adapter façade.
 */

import { BREAKPOINTS } from '@/config/breakpoints';
import {
  deriveCanvasNoteIdFromCompanion,
  hasActiveCompanionSurfaceProvider,
  normalizeCompanionDescriptor,
  resolveCompanionForSend,
  type CompanionAmbiguousChoice,
  type CompanionDescriptor,
} from '@/shared/study-space/companionContext';

/** Session load / history backfill knobs (behavior-preserving constants). */
/**
 * 首屏尾窗条数上限。后端还会按载荷体量（LOAD_SESSION_TAIL_BYTE_BUDGET）进一步
 * 截短尾窗（#469）：「消息不多但每条都很重」的会话同样只回最近一段，
 * totalMessageCount > 已加载条数时由下方回填机制补齐。
 */
export const LOAD_SESSION_TAIL_LIMIT = 80;
export const FULL_HISTORY_IDLE_TIMEOUT_MS = 1_000;
export const FULL_HISTORY_MAX_RETRIES = 2;
export const FULL_HISTORY_RETRY_BASE_MS = 500;
/**
 * History backfill page size: aligned with backend chat_v2_load_messages_page default limit.
 */
export const HISTORY_BACKFILL_PAGE_SIZE = 100;
/**
 * Max backfill pages per session open (🚀 2026-09-25 长会话内存窗口化：由 100
 * 收紧到 5 = 500 条）。回填方向为从尾窗起点向更早历史倒序推进；触顶后停止
 * 自动回填（fullHistoryLoadComplete 不置位），更早历史由滚动向上补页按既有
 * 机制续拉。≤500 条消息的会话行为与全量回填完全一致。
 */
export const HISTORY_BACKFILL_MAX_PAGES = 5;

export interface NormalizedChatModelSelection {
  /** Stable/base chat model, usually the session default assignment. */
  modelId: string;
  /** Runtime override picked in the current conversation, when present. */
  model2OverrideId?: string;
  /** The model that should be used for this backend request. */
  effectiveModelId: string;
  modelDisplayName?: string;
  /** 用户固定的模型已被删除 / 停用，本次回退到了别的模型（issue #44） */
  pinnedModelUnavailable?: boolean;
}

export function isRetryableTerminalAnkiBlock(
  status: unknown,
  output: Record<string, unknown>,
): boolean {
  const finalStatus = String(output.finalStatus ?? '').trim().toLowerCase();
  const progress = output.progress as Record<string, unknown> | undefined;
  const progressStage = String(progress?.stage ?? '').trim().toLowerCase();
  return (
    status === 'error' ||
    ['error', 'failed', 'completed_with_errors'].includes(finalStatus) ||
    progressStage === 'completed_with_errors'
  );
}

export function getCanvasNoteIdFromModeState(
  modeState: Record<string, unknown> | null,
): string | undefined {
  if (!modeState || typeof modeState !== 'object') {
    return undefined;
  }
  const raw = modeState['canvasNoteId'];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

export function isSinglePaneMobileRuntime(): boolean {
  if (typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0) {
    return window.innerWidth < BREAKPOINTS.md;
  }
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent.toLowerCase();
    return ua.includes('android') || ua.includes('iphone');
  }
  return false;
}

export interface ValidatedSendCompanionResult {
  companion?: CompanionDescriptor;
  canvasNoteId?: string;
  ambiguousCandidates?: CompanionAmbiguousChoice[];
}

export async function resolveValidatedCompanionState(params: {
  sessionId: string;
  spaceId?: string | null;
  modeState: Record<string, unknown> | null;
  isMobile?: boolean;
  resolveOpenDesktopNoteFallback?: () => Promise<string | undefined>;
}): Promise<ValidatedSendCompanionResult> {
  const isMobile = params.isMobile ?? isSinglePaneMobileRuntime();
  const modeStateCanvasNoteId = getCanvasNoteIdFromModeState(params.modeState);
  const resolution = resolveCompanionForSend({
    sessionId: params.sessionId,
    spaceId: params.spaceId,
    isMobile,
    modeStateCanvasNoteId,
  });

  if (resolution.status === 'resolved') {
    return {
      companion: resolution.companion,
      canvasNoteId: deriveCanvasNoteIdFromCompanion(resolution.companion),
    };
  }

  if (resolution.status === 'ambiguous') {
    return {
      ambiguousCandidates: resolution.candidates,
    };
  }

  // When a live Workbench or Classic surface provider is active, `status === 'none'`
  // authoritatively means no companion is open beside Chat (any leftover modeState ID is stale).
  if (!isMobile && !hasActiveCompanionSurfaceProvider() && params.resolveOpenDesktopNoteFallback) {
    const fallbackNoteId = await params.resolveOpenDesktopNoteFallback();
    const fallbackCompanion = normalizeCompanionDescriptor(
      fallbackNoteId ? { kind: 'note', id: fallbackNoteId } : null,
    );
    if (fallbackCompanion) {
      return {
        companion: fallbackCompanion,
        canvasNoteId: deriveCanvasNoteIdFromCompanion(fallbackCompanion),
      };
    }
  }

  return {};
}
