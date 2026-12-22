/**
 * usePdfPageRefs - PDF 页码引用 Hook
 *
 * 监听 PDF Viewer 广播的 `pdf-page-refs:update` 事件，
 * 维护当前选中的页码引用状态，供 InputBar 展示 Chips 及发送时附加引用标签。
 *
 * 事件协议：
 * - pdf-page-refs:update  ← PDF Viewer 广播选中页码变化
 * - pdf-page-refs:clear   → 通知 PDF Viewer 清除选择（发送后）
 * - pdf-page-refs:remove  → 通知 PDF Viewer 移除单页（用户在 Chips 中移除）
 */

import { useState, useCallback, useLayoutEffect, useRef } from 'react';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import { formatPageList, type SelectedPdfPagesContextSnapshot } from '@/shared/selection/selectionRefData';
import {
  matchesPdfPageRefTarget,
  registerPdfPageRefSession,
  type PdfPageRefContent,
  type PdfPageRefRemove,
  type PdfPageRefTarget,
  type PdfPageRefUpdate,
} from './pdfPageRefRouting';

// ============================================================================
// 类型定义
// ============================================================================

export interface PdfPageRefsState {
  /** Extracted text for the open composer only. Never included in the page routing events. */
  pageTexts?: ReadonlyMap<number, string>;
  /** 资源 sourceId（用于构建 [PDF@sourceId:page] 标签） */
  sourceId: string;
  /** 资源显示名称 */
  sourceName: string;
  /** 选中的页码列表（已排序，1-indexed） */
  pages: number[];
}

export type { SelectedPdfPagesContextSnapshot } from '@/shared/selection/selectionRefData';

export interface UsePdfPageRefsReturn {
  /** 当前页码引用状态（无选择时为 null） */
  pageRefs: PdfPageRefsState | null;
  /** 清除所有页码引用（同步通知 PDF Viewer） */
  clearPageRefs: () => void;
  /** 移除单个页码引用（同步通知 PDF Viewer） */
  removePageRef: (page: number) => void;
  /** 构建引用标签字符串，如 [PDF@sourceId:1][PDF@sourceId:3] */
  buildRefTags: () => string;
  /** 构建所选页面的正文快照（供发送时自动作为 <selection> 上下文喂给模型） */
  getSelectedPagesContext?: (external?: boolean) => SelectedPdfPagesContextSnapshot | null;
  /** 是否有选中的页码 */
  hasPageRefs: boolean;
}

// ============================================================================
// Hook 实现
// ============================================================================

// Responsive layouts replace the composer in one React commit. Only the same
// chat store may take its in-flight selection before the unmount is finalized.
const remountDrafts = new WeakMap<object, {
  selection: PdfPageRefUpdate;
  texts: Map<number, string>;
  numPages: number;
}>();

export function usePdfPageRefs(sessionId: string, owner?: object): UsePdfPageRefsReturn {
  const [selection, setSelection] = useState<(PdfPageRefUpdate & PdfPageRefsState) | null>(null);
  if (selection && selection.targetSessionId !== sessionId) setSelection(null);
  const pageRefs = selection?.targetSessionId === sessionId ? selection : null;
  const pageRefsRef = useRef<PdfPageRefUpdate | null>(null);
  const pageTextsMapRef = useRef(new Map<number, string>());
  const numPagesRef = useRef(0);

  const commit = useCallback((next: PdfPageRefUpdate | null) => {
    pageRefsRef.current = next;
    setSelection(next && { ...next, pageTexts: new Map(pageTextsMapRef.current) });
  }, []);
  const resetText = useCallback(() => {
    pageTextsMapRef.current.clear();
    numPagesRef.current = 0;
  }, []);

  useLayoutEffect(() => {
    pageRefsRef.current = null;
    resetText();
    const draft = owner && remountDrafts.get(owner);
    if (owner && draft) {
      remountDrafts.delete(owner);
      if (draft.selection.targetSessionId === sessionId) {
        pageTextsMapRef.current = draft.texts;
        numPagesRef.current = draft.numPages;
        commit(draft.selection);
      } else {
        dispatchTypedEvent('pdf-page-refs:clear', draft.selection, 'document');
      }
    }
    if (!sessionId) return;
    const unregister = registerPdfPageRefSession(sessionId);
    const update = addTypedEventListener<PdfPageRefUpdate>('pdf-page-refs:update', (detail) => {
      if (detail?.targetSessionId !== sessionId || !detail.selectionId) return;
      const current = pageRefsRef.current;
      const isCurrent = current && matchesPdfPageRefTarget(current, detail);
      if (!detail.pages.length) {
        if (isCurrent) {
          resetText();
          commit(null);
        }
        return;
      }

      if (!isCurrent) {
        resetText();
        if (current) dispatchTypedEvent('pdf-page-refs:clear', current, 'document');
      } else {
        for (const page of pageTextsMapRef.current.keys()) {
          if (!detail.pages.includes(page)) pageTextsMapRef.current.delete(page);
        }
      }
      commit(detail);
    }, undefined, 'document');

    const content = addTypedEventListener<PdfPageRefContent>('pdf-page-refs:content', (detail) => {
      const current = pageRefsRef.current;
      if (!current || !detail || !matchesPdfPageRefTarget(current, detail)) return;
      numPagesRef.current = detail.numPages;
      for (const { page, text } of detail.pageTexts) {
        if (current.pages.includes(page) && text.trim()) pageTextsMapRef.current.set(page, text.trim());
      }
      commit(current);
    }, undefined, 'document');

    const clear = addTypedEventListener<PdfPageRefTarget>('pdf-page-refs:clear', (detail) => {
      const current = pageRefsRef.current;
      if (!current || !detail || !matchesPdfPageRefTarget(current, detail)) return;
      resetText();
      commit(null);
    }, undefined, 'document');

    const remove = addTypedEventListener<PdfPageRefRemove>('pdf-page-refs:remove', (detail) => {
      const current = pageRefsRef.current;
      if (!current || !detail || !matchesPdfPageRefTarget(current, detail)) return;
      pageTextsMapRef.current.delete(detail.page);
      commit({ ...current, pages: current.pages.filter((page) => page !== detail.page) });
    }, undefined, 'document');

    return () => {
      update();
      content();
      clear();
      remove();
      const lastComposer = unregister();
      const current = pageRefsRef.current;
      pageRefsRef.current = null;
      if (!lastComposer || !current) return;
      if (!owner) {
        dispatchTypedEvent('pdf-page-refs:clear', current, 'document');
        return;
      }
      const draft = { selection: current, texts: pageTextsMapRef.current, numPages: numPagesRef.current };
      pageTextsMapRef.current = new Map();
      remountDrafts.set(owner, draft);
      queueMicrotask(() => {
        if (remountDrafts.get(owner) !== draft) return;
        remountDrafts.delete(owner);
        dispatchTypedEvent('pdf-page-refs:clear', current, 'document');
      });
    };
  }, [sessionId, owner, commit, resetText]);

  const clearPageRefs = useCallback(() => {
    const current = pageRefsRef.current;
    if (current?.targetSessionId !== sessionId) return;
    dispatchTypedEvent('pdf-page-refs:clear', current, 'document');
  }, [sessionId]);

  const removePageRef = useCallback((page: number) => {
    const current = pageRefsRef.current;
    if (current?.targetSessionId !== sessionId || !current.pages.includes(page)) return;
    if (current.pages.length === 1) {
      clearPageRefs();
    } else {
      dispatchTypedEvent('pdf-page-refs:remove', { ...current, page }, 'document');
    }
  }, [sessionId, clearPageRefs]);

  // 构建引用标签
  const buildRefTags = useCallback((): string => {
    const current = pageRefsRef.current;
    if (current?.targetSessionId !== sessionId || current.pages.length === 0) return '';
    return current.pages
      .map((p) => `[PDF@${current.sourceId}:${p}]`)
      .join('');
  }, [sessionId]);

  // 构建所选页面的结构化正文快照（发送时自动注入 <selection> 上下文）
  const getSelectedPagesContext = useCallback((external = false): SelectedPdfPagesContextSnapshot | null => {
    const current = pageRefsRef.current;
    if (current?.targetSessionId !== sessionId || current.pages.length === 0) return null;
    const sorted = [...current.pages].sort((a, b) => a - b);
    const locator = `page:${formatPageList(sorted)}`;
    const blocks: string[] = [];
    for (const p of sorted) {
      const pageText = pageTextsMapRef.current.get(p);
      if (pageText) {
        const citeTag = current.sourceId ? `[PDF@${current.sourceId}:${p}] ` : '';
        blocks.push(`### ${citeTag}第 ${p} 页正文\n${pageText}`);
      }
    }
    // CLI adapters cannot use the built-in resource reader to fill missing pages.
    if (external && blocks.length !== sorted.length) return null;
    if (blocks.length === 0 && !current.sourceId) return null;
    const header = [
      `文档：《${current.sourceName || 'PDF'}》`,
      numPagesRef.current > 0 ? `总页数：${numPagesRef.current} 页` : '',
      `用户指定精读页码：第 ${sorted.join(', ')} 页`,
      current.sourceId ? `resource_id：${current.sourceId}` : '',
    ]
      .filter(Boolean)
      .join(' ｜ ');
    const toolHint = current.sourceId && !external
      ? `引用这些页面请使用 [PDF@${current.sourceId}:页码]。如需补读用户指定的页面，请按所选页码逐段调用 builtin-resource_read(resource_id="${current.sourceId}", page_start=起始页, page_end=结束页)。`
      : '';
    return {
      pages: sorted,
      sourceId: current.sourceId,
      sourceName: current.sourceName || 'PDF',
      locator,
      text: [header, ...blocks, toolHint].filter(Boolean).join('\n\n'),
    };
  }, [sessionId]);

  return {
    pageRefs,
    clearPageRefs,
    removePageRef,
    buildRefTags,
    getSelectedPagesContext,
    hasPageRefs: pageRefs !== null && pageRefs.pages.length > 0,
  };
}
