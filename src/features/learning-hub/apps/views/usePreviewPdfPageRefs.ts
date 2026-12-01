import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';
import { dstu } from '@/dstu';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import {
  getPdfPageRefTargetSession,
  matchesPdfPageRefTarget,
  type PdfPageRefContent,
  type PdfPageRefRemove,
  type PdfPageRefTarget,
  type PdfPageRefUpdate,
} from '@/features/chat';
import { createPdfDocumentOptions } from '@/utils/pdfConfig';

const EMPTY_PAGES = new Set<number>();

type PageTextCacheSource = 'pdfjs' | 'ocr';

interface PageTextCacheEntry {
  text: string;
  source: PageTextCacheSource;
  seq: number;
}

async function readStoredPdfPages(resourcePath: string) {
  const result = await dstu.getContent(resourcePath);
  if (!result.ok || typeof result.value !== 'string') return new Map<number, string>();
  const text = result.value;
  const parts = text.split(/^--- 第 (\d+) 页 ---\r?$/m);
  if (parts.length > 1) {
    const pages = new Map<number, string>();
    for (let i = 1; i < parts.length; i += 2) pages.set(Number(parts[i]), parts[i + 1].trim());
    return pages;
  }
  const nativePages = text.split('\u000c');
  return nativePages.length > 1
    ? new Map(nativePages.map((page, index) => [index + 1, page.trim()]))
    : new Map<number, string>();
}

/** Keep the preview's selection attached to the conversation that received its first page. */
export function usePreviewPdfPageRefs({
  resourceKey, resourcePath, sourceId, sourceName, file, filePath,
}: {
  resourceKey: string;
  resourcePath: string;
  sourceId: string;
  sourceName: string;
  file: File | null;
  filePath?: string | null;
}) {
  const previewId = useId();
  const nextSelection = useRef(0);
  const [selection, setSelection] = useState<{
    resourceKey: string;
    pages: Set<number>;
    target: PdfPageRefTarget | null;
  } | null>(null);
  if (selection && selection.resourceKey !== resourceKey) setSelection(null);
  const selectedPages = selection?.resourceKey === resourceKey ? selection.pages : EMPTY_PAGES;
  const selectionTarget = selection?.resourceKey === resourceKey ? selection.target : null;
  const targetRef = useRef<PdfPageRefTarget | null>(null);
  const pageTextCacheRef = useRef(new Map<string, PageTextCacheEntry>());
  const numPagesCacheRef = useRef(new Map<string, number>());
  const sourceSnapshotRef = useRef(new Map<string, { file: File | null; filePath: string }>());
  const sourceEpochRef = useRef(new Map<string, number>());
  const cacheSeqRef = useRef(0);
  const selfDispatchingContentRef = useRef(false);

  const normalizedFilePath = filePath ?? '';
  const prevSourceSnapshot = sourceSnapshotRef.current.get(sourceId);
  if (
    prevSourceSnapshot &&
    (prevSourceSnapshot.file !== file || prevSourceSnapshot.filePath !== normalizedFilePath)
  ) {
    const prefix = `${sourceId}:`;
    for (const key of pageTextCacheRef.current.keys()) {
      if (key.startsWith(prefix)) pageTextCacheRef.current.delete(key);
    }
    numPagesCacheRef.current.delete(sourceId);
    sourceEpochRef.current.set(sourceId, (sourceEpochRef.current.get(sourceId) ?? 0) + 1);
    cacheSeqRef.current += 1;
  }
  sourceSnapshotRef.current.set(sourceId, { file, filePath: normalizedFilePath });

  const dispatchSelfPageRefContent = useCallback((detail: PdfPageRefContent) => {
    selfDispatchingContentRef.current = true;
    try {
      dispatchTypedEvent('pdf-page-refs:content', detail, 'document');
    } finally {
      selfDispatchingContentRef.current = false;
    }
  }, []);

  const writeSelection = useCallback((pages: Set<number>, target: PdfPageRefTarget | null) => {
    setSelection({ resourceKey, pages, target });
  }, [resourceKey]);

  const handlePageSelectionChange = useCallback((pages: Set<number>) => {
    const targetSessionId = targetRef.current?.targetSessionId ?? getPdfPageRefTargetSession();
    if (!targetSessionId) {
      writeSelection(pages, null);
      return;
    }
    if (!pages.size && !targetRef.current) {
      writeSelection(pages, null);
      return;
    }
    const target = targetRef.current ?? {
      targetSessionId,
      sourceId,
      selectionId: `${previewId}-${++nextSelection.current}`,
    };
    const nextTarget = pages.size ? target : null;
    targetRef.current = nextTarget;
    writeSelection(pages, nextTarget);
    const detail: PdfPageRefUpdate = { ...target, sourceName, pages: [...pages].sort((a, b) => a - b) };
    dispatchTypedEvent('pdf-page-refs:update', detail, 'document');
  }, [previewId, sourceId, sourceName, writeSelection]);

  useLayoutEffect(() => {
    const clear = addTypedEventListener<PdfPageRefTarget>('pdf-page-refs:clear', (detail) => {
      if (!targetRef.current || !detail || !matchesPdfPageRefTarget(targetRef.current, detail)) return;
      targetRef.current = null;
      writeSelection(EMPTY_PAGES, null);
    }, undefined, 'document');
    const remove = addTypedEventListener<PdfPageRefRemove>('pdf-page-refs:remove', (detail) => {
      if (!targetRef.current || !detail || !matchesPdfPageRefTarget(targetRef.current, detail)) return;
      setSelection((current) => {
        if (current?.resourceKey !== resourceKey) return current;
        const nextPages = new Set([...current.pages].filter((page) => page !== detail.page));
        const nextTarget = nextPages.size ? current.target : null;
        targetRef.current = nextTarget;
        return { resourceKey, pages: nextPages, target: nextTarget };
      });
    }, undefined, 'document');
    const content = addTypedEventListener<PdfPageRefContent>('pdf-page-refs:content', (detail) => {
      if (selfDispatchingContentRef.current || !detail || detail.sourceId !== sourceId) return;
      if (detail.numPages > 0) {
        numPagesCacheRef.current.set(sourceId, detail.numPages);
      }
      const seq = ++cacheSeqRef.current;
      for (const item of detail.pageTexts) {
        const trimmed = item.text.trim();
        if (trimmed) {
          pageTextCacheRef.current.set(`${sourceId}:${item.page}`, {
            text: trimmed,
            source: 'ocr',
            seq,
          });
        }
      }
    }, undefined, 'document');
    return () => {
      clear();
      remove();
      content();
      const target = targetRef.current;
      targetRef.current = null;
      if (target) {
        const detail: PdfPageRefUpdate = { ...target, sourceName: '', pages: [] };
        dispatchTypedEvent('pdf-page-refs:update', detail, 'document');
      }
    };
  }, [sourceId, resourceKey, writeSelection]);

  useEffect(() => {
    const target = targetRef.current;
    if (!target || !selectedPages.size || (!file && !filePath)) return;

    const orderedPages = [...selectedPages];
    const missingPages = orderedPages.filter(
      (page) => !pageTextCacheRef.current.has(`${sourceId}:${page}`),
    );
    if (missingPages.length === 0) {
      const cachedTexts: PdfPageRefContent['pageTexts'] = [];
      for (const page of orderedPages) {
        const cached = pageTextCacheRef.current.get(`${sourceId}:${page}`);
        if (cached) cachedTexts.push({ page, text: cached.text });
      }
      const detail: PdfPageRefContent = {
        ...target,
        numPages: numPagesCacheRef.current.get(sourceId) ?? 0,
        pageTexts: cachedTexts,
      };
      dispatchSelfPageRefContent(detail);
      return;
    }

    let cancelled = false;
    let task: PDFDocumentLoadingTask | undefined;
    const runStartSeq = ++cacheSeqRef.current;
    const runSourceEpoch = sourceEpochRef.current.get(sourceId) ?? 0;
    const isSameSourceEpoch = () => (sourceEpochRef.current.get(sourceId) ?? 0) === runSourceEpoch;
    const isCurrent = () => !cancelled && targetRef.current === target && isSameSourceEpoch();

    void (async () => {
      let pdf: PDFDocumentProxy | undefined;
      try {
        const { pdfjs } = await import('react-pdf');
        if (!isCurrent()) return;
        const source = file ? { data: new Uint8Array(await file.arrayBuffer()) } : {
          url: convertFileSrc(filePath!, 'pdfstream'),
        };
        if (!isCurrent()) return;
        task = pdfjs.getDocument({ ...createPdfDocumentOptions(), ...source });
        pdf = await task.promise;
        if (pdf?.numPages && isSameSourceEpoch()) {
          numPagesCacheRef.current.set(sourceId, pdf.numPages);
        }
      } catch {
        // A scanned or password-protected file can still have indexed page text.
      }
      let storedPages: Map<number, string> | undefined;
      for (const page of missingPages) {
        if (!isCurrent()) return;
        const cacheKey = `${sourceId}:${page}`;
        const preCheck = pageTextCacheRef.current.get(cacheKey);
        if (preCheck && (preCheck.source === 'ocr' || preCheck.seq > runStartSeq)) {
          continue;
        }
        let text = '';
        if (pdf && page <= pdf.numPages) {
          try {
            const pageProxy = await pdf.getPage(page);
            if (!isSameSourceEpoch()) return;
            const content = await pageProxy.getTextContent();
            text = content.items.map((item) =>
              'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '',
            ).join('').trim();
          } catch {
            // Use the indexed page if the PDF text layer fails to load.
          }
        }
        if (!text && isCurrent()) {
          storedPages ??= await readStoredPdfPages(resourcePath);
          text = storedPages.get(page) ?? '';
        }
        if (text && isSameSourceEpoch()) {
          const existing = pageTextCacheRef.current.get(cacheKey);
          const blockedByNewerOrOcr = Boolean(
            existing && (existing.source === 'ocr' || existing.seq > runStartSeq),
          );
          if (!blockedByNewerOrOcr && isCurrent()) {
            pageTextCacheRef.current.set(cacheKey, {
              text,
              source: 'pdfjs',
              seq: runStartSeq,
            });
          }
        }
      }
      if (isCurrent()) {
        const pageTexts: PdfPageRefContent['pageTexts'] = [];
        for (const page of orderedPages) {
          const cached = pageTextCacheRef.current.get(`${sourceId}:${page}`);
          if (cached) pageTexts.push({ page, text: cached.text });
        }
        const detail: PdfPageRefContent = {
          ...target,
          numPages: pdf?.numPages ?? numPagesCacheRef.current.get(sourceId) ?? 0,
          pageTexts,
        };
        dispatchSelfPageRefContent(detail);
      }
    })().finally(() => {
      const completed = task;
      task = undefined;
      void completed?.destroy().catch(() => {});
    }).catch(() => {
      // Page references remain available when neither text source can be read.
    });
    return () => {
      cancelled = true;
      const pending = task;
      task = undefined;
      void pending?.destroy().catch(() => {});
    };
  }, [dispatchSelfPageRefContent, file, filePath, resourcePath, selectedPages, sourceId]);

  return { selectedPages, selectionTarget, handlePageSelectionChange };
}
