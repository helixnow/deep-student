/**
 * 媒体处理进度监听 Hook（PDF + 图片）
 * 
 * 监听后端发送的媒体处理进度事件，更新全局状态。
 * 同时支持新的统一事件（media-processing-*）和旧的 PDF 事件（pdf-processing-*）
 * 
 * @version 2.0 扩展支持图片处理
 */

import { useEffect } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getPdfProcessingStatus as readStatus } from '@/api/vfsPdfProcessingApi';
import { usePdfProcessingStore, TERMINAL_STAGES, type MediaType, type PdfProcessingStatus, type ProcessingStage } from '@/features/pdf/stores/pdfProcessingStore';
import { invalidateResourceCache } from '@/features/chat/context/vfsRefApiEnhancements';
import { debugLog } from '../debug-panel/debugMasterSwitch';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

/**
 * 媒体处理进度事件 payload
 * 注意：后端使用 #[serde(rename_all = "camelCase")]，所以字段名为 camelCase
 */
interface MediaProcessingProgressPayload {
  fileId: string;
  status: {
    stage: ProcessingStage;
    currentPage?: number;
    totalPages?: number;
    percent: number;
    readyModes: string[];
    mediaType?: MediaType;
  };
  mediaType: MediaType;
}

/**
 * 媒体处理完成事件 payload
 * 注意：后端使用 #[serde(rename_all = "camelCase")]，所以字段名为 camelCase
 */
interface MediaProcessingCompletedPayload {
  fileId: string;
  readyModes: Array<'text' | 'image' | 'ocr'>;
  stage?: 'completed' | 'completed_with_issues';
  error?: string;
  mediaType: MediaType;
}

/**
 * 媒体处理错误事件 payload
 * 注意：后端使用 #[serde(rename_all = "camelCase")]，所以字段名为 camelCase
 */
interface MediaProcessingErrorPayload {
  fileId: string;
  error: string;
  stage: string;
  mediaType: MediaType;
}

// 兼容旧类型别名
type PdfProcessingProgressPayload = MediaProcessingProgressPayload;
type PdfProcessingCompletedPayload = MediaProcessingCompletedPayload;
type PdfProcessingErrorPayload = MediaProcessingErrorPayload;

/** Reconcile a stored snapshot without letting a late read replace a retry or a newer event. */
export async function refreshPdfProcessingStatus(
  fileId: string,
  isCurrent: () => boolean,
  fallback?: Partial<PdfProcessingStatus>,
): Promise<void> {
  const store = usePdfProcessingStore.getState();
  const previous = store.get(fileId);
  const canApply = () => isCurrent() && store.get(fileId) === previous;
  try {
    const status = await readStatus(fileId);
    if (!canApply()) return;
    const snapshot: PdfProcessingStatus = {
      ...status,
      mediaType: 'pdf',
      readyModes: status.readyModes.filter((mode): mode is 'text' | 'ocr' | 'image' =>
        mode === 'text' || mode === 'ocr' || mode === 'image'),
    };
    if (previous && TERMINAL_STAGES.has(previous.stage) && snapshot.stage !== previous.stage) {
      // A fresh host query can observe a restart missed while the viewer was closed.
      if (snapshot.stage !== 'pending') store.setFullStatus(fileId, snapshot);
    } else if (snapshot.stage !== 'pending' || !fallback) {
      store.update(fileId, snapshot);
    } else {
      store.update(fileId, fallback);
    }
  } catch {
    if (fallback && canApply()) store.update(fileId, fallback);
  }
  const next = store.get(fileId);
  if (next && previous !== next && (TERMINAL_STAGES.has(next.stage)
    || next.readyModes.some(mode => !previous?.readyModes.includes(mode)))) {
    invalidateResourceCache(fileId);
  }
}

// Several chat windows and an independent viewer can share the same event bridge.
let subscribers = 0;
let stopListening: (() => void) | undefined;
export function usePdfProcessingProgress(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    if (subscribers++ === 0) stopListening = listenForProcessing();
    return () => {
      if (--subscribers === 0) {
        stopListening?.();
        stopListening = undefined;
      }
    };
  }, [enabled]);
}

function listenForProcessing() {
    const unlisteners: UnlistenFn[] = [];
    let disposed = false;
    // PDF completion events carry no failedStages. Read the persisted result
    // once for each pair of media-* and pdf-* events, including after retries.
    const reads = new Map<string, { stage: ProcessingStage; previous?: PdfProcessingStatus }>();
    const confirmTerminal = (fileId: string, status: PdfProcessingStatus) => {
      const previous = usePdfProcessingStore.getState().get(fileId);
      const active = reads.get(fileId);
      if (active && active.stage === status.stage && active.previous === previous) return;
      const request = { stage: status.stage, previous };
      reads.set(fileId, request);
      const current = () => !disposed && reads.get(fileId) === request;
      void refreshPdfProcessingStatus(fileId, current, status).finally(() => {
        if (current()) reads.delete(fileId);
      });
    };

    const registerListener = async <T,>(
      eventName: Parameters<typeof listen<T>>[0],
      handler: Parameters<typeof listen<T>>[1],
    ) => {
      try {
        const unlisten = await listen<T>(eventName, event => { if (!disposed) handler(event); });
        if (disposed) {
          unlisten();
          return;
        }
        unlisteners.push(unlisten);
      } catch (error) {
        console.error(`[MediaProcessing] Failed to register ${eventName} listener:`, error);
      }
    };
    
    console.log('[MediaProcessing] Hook 初始化，开始监听事件...');
    
    // 处理进度事件的通用处理器
    const handleProgress = (payload: MediaProcessingProgressPayload, source: 'unified' | 'legacy') => {
      const { fileId, status, mediaType } = payload;
      
      // ★ 详细日志：方便调试 key 匹配问题
      console.log(`[MediaProcessing] 📥 Progress (${source}):`, {
        fileId,
        mediaType,
        stage: status.stage,
        percent: Math.round(status.percent),
        readyModes: status.readyModes,
        page: status.currentPage && status.totalPages ? `${status.currentPage}/${status.totalPages}` : undefined,
      });
      
      // ★ 检查 Store 更新前后状态
      const beforeState = usePdfProcessingStore.getState().get(fileId);
      // The terminal read already covers this progress. Replacing its snapshot
      // with a delayed page event would make the newer result look stale.
      const confirming = reads.get(fileId);
      if (confirming && confirming.previous === beforeState && !TERMINAL_STAGES.has(status.stage)) return;
      
      // ★ N1 修复：当 readyModes 新增时，失效旧的 resolveCache
      const prevModes = new Set(beforeState?.readyModes || []);
      const nextModes = (status.readyModes || []) as Array<'text' | 'ocr' | 'image'>;
      const hasNewModes = nextModes.some(m => !prevModes.has(m));

      // ★ P1-1 修复（二轮审阅）：先更新 Store，再失效缓存
      // 避免竞态窗口：invalidation 和 store.update 之间若有 resolveVfsRefs 调用，
      // 会用旧的 readyModes 重新缓存过期结果。
      usePdfProcessingStore.getState().update(fileId, {
        stage: status.stage,
        currentPage: status.currentPage,
        totalPages: status.totalPages,
        percent: status.percent,
        readyModes: nextModes,
        mediaType: mediaType || status.mediaType,
      });

      if (hasNewModes && beforeState !== usePdfProcessingStore.getState().get(fileId)) {
        const invalidated = invalidateResourceCache(fileId);
        console.log(`[MediaProcessing] 🗑️ New readyModes detected, cache invalidated for ${fileId}: ${invalidated} entries (new: ${nextModes.join(',')})`);
      }
      
      const afterState = usePdfProcessingStore.getState().get(fileId);
      console.log(`[MediaProcessing] 📊 Store 更新:`, {
        fileId,
        before: beforeState?.stage,
        after: afterState?.stage,
        storeSize: usePdfProcessingStore.getState().statusMap.size,
      });
    };
    
    // 处理完成事件的通用处理器
    const handleCompleted = (payload: MediaProcessingCompletedPayload, source: 'unified' | 'legacy') => {
      const { fileId, readyModes, mediaType, stage } = payload;
      
      console.log(`[MediaProcessing] ✅ Completed (${source}):`, {
        fileId,
        mediaType,
        stage,
        readyModes,
      });
      
      if (mediaType === 'pdf') {
        confirmTerminal(fileId, { stage: stage ?? 'completed', readyModes, mediaType, percent: 100, error: payload.error });
        return;
      }
      usePdfProcessingStore.getState().setCompleted(fileId, readyModes, stage);

      // ★ N1 修复：处理完成时失效 resolveCache，防止后续发送使用旧的无 OCR/text 缓存
      const invalidated = invalidateResourceCache(fileId);
      console.log(`[MediaProcessing] 🗑️ Cache invalidated for ${fileId}: ${invalidated} entries`);
      
      console.log(`[MediaProcessing] 📊 Store 完成状态:`, {
        fileId,
        state: usePdfProcessingStore.getState().get(fileId),
      });
    };
    
    // 处理错误事件的通用处理器
    const handleError = (payload: MediaProcessingErrorPayload, source: 'unified' | 'legacy') => {
      const { fileId, error, stage, mediaType } = payload;
      
      console.error(`[MediaProcessing] ❌ Error (${source}):`, {
        fileId,
        mediaType,
        stage,
        error,
      });
      
      if (mediaType === 'pdf') {
        confirmTerminal(fileId, { stage: 'error', readyModes: [], mediaType, percent: 0, error });
        return;
      }
      usePdfProcessingStore.getState().setError(fileId, error, stage);
    };
    
    // 监听新的统一事件
    void registerListener<MediaProcessingProgressPayload>('media-processing-progress', (event) => {
      handleProgress(event.payload, 'unified');
    });
    
    void registerListener<MediaProcessingCompletedPayload>('media-processing-completed', (event) => {
      handleCompleted(event.payload, 'unified');
    });
    
    void registerListener<MediaProcessingErrorPayload>('media-processing-error', (event) => {
      handleError(event.payload, 'unified');
    });
    
    // 监听旧的 PDF 事件（兼容）
    void registerListener<PdfProcessingProgressPayload>('pdf-processing-progress', (event) => {
      handleProgress({ ...event.payload, mediaType: 'pdf' }, 'legacy');
    });
    
    void registerListener<PdfProcessingCompletedPayload>('pdf-processing-completed', (event) => {
      handleCompleted({ ...event.payload, mediaType: 'pdf' }, 'legacy');
    });
    
    void registerListener<PdfProcessingErrorPayload>('pdf-processing-error', (event) => {
      handleError({ ...event.payload, mediaType: 'pdf' }, 'legacy');
    });
    
    console.log('[MediaProcessing] Hook 初始化完成，已注册 6 个事件监听器');
    
    // 清理
    return () => {
      disposed = true;
      console.log('[MediaProcessing] Hook 清理，移除事件监听器...');
      unlisteners.forEach(unlisten => unlisten());
    };
}

// 兼容旧 Hook 名称
export const useMediaProcessingProgress = usePdfProcessingProgress;

/**
 * 获取指定文件的处理状态（非响应式）
 */
export function getPdfProcessingStatus(fileId: string) {
  return usePdfProcessingStore.getState().get(fileId);
}
