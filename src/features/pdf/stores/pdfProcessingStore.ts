/**
 * 媒体处理状态 Store（PDF + 图片）
 * 
 * 用于跟踪媒体文件（PDF/图片）预处理流水线的进度状态。
 * 使用 Zustand 管理全局状态，支持多个文件同时处理。
 * 
 * @version 2.0 扩展支持图片处理
 */

import { create } from 'zustand';
import i18n from '@/i18n';
import { pdfProcessingIssueHint } from '@/utils/pdfProcessingIssue';

/** 媒体类型 */
export type MediaType = 'pdf' | 'image';

/** 处理阶段 */
export type ProcessingStage = 
  | 'pending'
  | 'text_extraction'     // PDF 专用
  | 'page_rendering'      // PDF 专用
  | 'page_compression'    // PDF 专用
  | 'image_compression'   // 图片专用
  | 'ocr_processing'      // 共享
  | 'vector_indexing'     // 共享
  | 'completed'
  | 'completed_with_issues'
  | 'cancelled'
  | 'error';

/**
 * 媒体处理状态（兼容 PDF 和图片）
 */
export interface PdfProcessingStatus {
  /** 当前处理阶段 */
  stage: ProcessingStage;
  /** 当前处理的页码（PDF 渲染/OCR 时使用，图片始终为 1） */
  currentPage?: number;
  /** 总页数（PDF 专用，图片始终为 1） */
  totalPages?: number;
  /** 总进度百分比 (0-100) */
  percent: number;
  /** 已就绪的注入模式 */
  readyModes: Array<'text' | 'ocr' | 'image'>;
  /** 处理失败或部分完成时的详情 */
  error?: string;
  /** 媒体类型（v2.0 新增） */
  mediaType?: MediaType;
}

// 类型别名，用于兼容
export type MediaProcessingStatus = PdfProcessingStatus;

interface PdfProcessingStoreState {
  /** 文件 ID -> 处理状态 的映射 */
  statusMap: Map<string, PdfProcessingStatus>;
}

interface PdfProcessingStoreActions {
  /**
   * 更新文件的处理状态
   * @param fileId 文件 ID（resourceId）
   * @param status 部分状态更新
   */
  update: (fileId: string, status: Partial<PdfProcessingStatus>) => void;
  
  /**
   * 设置文件处理完成
   * @param fileId 文件 ID
   * @param readyModes 就绪的注入模式
   */
  setCompleted: (fileId: string, readyModes: Array<'text' | 'ocr' | 'image'>, stage?: 'completed' | 'completed_with_issues') => void;
  
  /**
   * 设置文件处理错误
   * @param fileId 文件 ID
   * @param error 错误信息
   * @param stage 出错的阶段
   */
  setError: (fileId: string, error: string, stage?: string) => void;
  setFullStatus: (fileId: string, status: PdfProcessingStatus) => void;
  
  /**
   * 移除文件的处理状态
   * @param fileId 文件 ID
   */
  remove: (fileId: string) => void;
  
  /**
   * 清空所有状态
   */
  clear: () => void;
  
  /**
   * 获取文件的处理状态
   * @param fileId 文件 ID
   */
  get: (fileId: string) => PdfProcessingStatus | undefined;
}

type PdfProcessingStore = PdfProcessingStoreState & PdfProcessingStoreActions;

/** Maximum number of entries allowed in the statusMap before eviction kicks in */
const MAX_ENTRIES = 100;

/** Successful results expire. Keep unresolved issues available for retry, subject to MAX_ENTRIES. */
const AUTO_CLEANUP_DELAY = 60_000;

export const TERMINAL_STAGES: ReadonlySet<ProcessingStage> = new Set(['completed', 'completed_with_issues', 'cancelled', 'error']);

const STAGE_ORDER: Record<ProcessingStage, number> = {
  pending: 0,
  text_extraction: 1,
  page_rendering: 2,
  page_compression: 3,
  image_compression: 3,
  ocr_processing: 4,
  vector_indexing: 5,
  completed: 6,
  completed_with_issues: 6,
  cancelled: 6,
  error: 7,
};

function sameStatus(a: PdfProcessingStatus, b: PdfProcessingStatus): boolean {
  return a.stage === b.stage && a.percent === b.percent && a.currentPage === b.currentPage
    && a.totalPages === b.totalPages && a.mediaType === b.mediaType && a.error === b.error
    && a.readyModes.length === b.readyModes.length && a.readyModes.every(mode => b.readyModes.includes(mode));
}

/**
 * Evict oldest completed/error entries when the map exceeds MAX_ENTRIES.
 * Entries inserted first in the Map iteration order are considered "oldest".
 */
function enforceMaxEntries(map: Map<string, PdfProcessingStatus>): void {
  if (map.size <= MAX_ENTRIES) return;

  const toRemove: string[] = [];
  // First pass: collect completed/error entries (oldest first via Map insertion order)
  for (const [id, entry] of map) {
    if (TERMINAL_STAGES.has(entry.stage)) {
      toRemove.push(id);
    }
    if (map.size - toRemove.length <= MAX_ENTRIES) break;
  }
  for (const id of toRemove) {
    map.delete(id);
  }
}

/**
 * PDF 处理状态 Store
 */
export const usePdfProcessingStore = create<PdfProcessingStore>((set, get) => ({
  statusMap: new Map(),
  
  update: (fileId, status) => {
    const existing = get().get(fileId);
    const stage = status.stage ?? existing?.stage ?? 'pending';
    // Both media-* and pdf-* carry the same events. Only an explicit restart
    // or a fresh host snapshot may replace a terminal result.
    if (existing && stage !== existing.stage
      && (TERMINAL_STAGES.has(existing.stage) || STAGE_ORDER[stage] < STAGE_ORDER[existing.stage])) return;

    const sameStage = existing?.stage === stage;
    const currentPage = sameStage && existing.currentPage !== undefined
      ? Math.max(existing.currentPage, status.currentPage ?? 0)
      : status.currentPage ?? (stage === 'cancelled' ? existing?.currentPage : undefined);
    const completed = stage === 'completed' || stage === 'completed_with_issues';
    const updated: PdfProcessingStatus = {
      stage,
      percent: completed ? 100 : Math.max(status.percent ?? 0, existing?.percent ?? 0),
      // Progress can omit modes that were already available, notably during a retry.
      readyModes: Array.from(new Set([...(existing?.readyModes ?? []), ...(status.readyModes ?? [])])),
      currentPage,
      totalPages: status.totalPages ?? existing?.totalPages,
      error: stage === 'error' || stage === 'completed_with_issues' ? status.error ?? existing?.error : undefined,
      mediaType: status.mediaType ?? existing?.mediaType,
    };
    if (existing && sameStatus(existing, updated)) return;
    get().setFullStatus(fileId, updated);
  },

  setCompleted: (fileId, readyModes, stage = 'completed') => {
    get().update(fileId, { stage, readyModes });
  },

  setError: (fileId, error) => {
    get().update(fileId, { stage: 'error', error });
  },

  setFullStatus: (fileId, status) => {
    set(state => {
      const statusMap = new Map(state.statusMap);
      statusMap.set(fileId, status);
      enforceMaxEntries(statusMap);
      return { statusMap };
    });
    if (status.stage === 'completed') {
      setTimeout(() => {
        if (get().get(fileId) === status) get().remove(fileId);
      }, AUTO_CLEANUP_DELAY);
    }
  },
  
  remove: (fileId) => {
    set(state => {
      const newMap = new Map(state.statusMap);
      newMap.delete(fileId);
      return { statusMap: newMap };
    });
  },
  
  clear: () => {
    set({ statusMap: new Map() });
  },
  
  get: (fileId) => {
    return get().statusMap.get(fileId);
  },
}));

/**
 * 获取处理中的提示文本
 */
export function getProcessingHint(status: PdfProcessingStatus | undefined): string {
  const t = i18n.t.bind(i18n);
  if (!status) return t('learningHub:processing.inProgress');
  
  const isImage = status.mediaType === 'image';
  
  switch (status.stage) {
    case 'text_extraction':
      return t('learningHub:processing.extractingText');
    case 'page_rendering':
      return status.currentPage && status.totalPages
        ? t('learningHub:processing.renderingPageProgress', { current: status.currentPage, total: status.totalPages })
        : t('learningHub:processing.renderingPage');
    case 'page_compression':
      return status.currentPage && status.totalPages
        ? t('learningHub:processing.compressingPageProgress', { current: status.currentPage, total: status.totalPages })
        : t('learningHub:processing.compressingPage');
    case 'image_compression':
      return t('learningHub:processing.compressingImage');
    case 'ocr_processing':
      if (isImage) {
        return t('learningHub:processing.ocrRecognizing');
      }
      return status.currentPage && status.totalPages
        ? t('learningHub:processing.ocrRecognizingProgress', { current: status.currentPage, total: status.totalPages })
        : t('learningHub:processing.ocrRecognizing');
    case 'vector_indexing':
      return t('learningHub:processing.buildingIndex');
    case 'completed':
      return t('learningHub:processing.completed');
    case 'cancelled':
      return t('pdf:toolbar.processing_cancelled');
    case 'completed_with_issues':
    case 'error':
      return (isImage ? status.error : pdfProcessingIssueHint(t, status)) || t('learningHub:processing.failed');
    default:
      return isImage ? t('learningHub:processing.imageProcessing') : t('learningHub:processing.pdfProcessing');
  }
}
