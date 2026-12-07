/**
 * XMind（.xmind）只读多画布预览组件
 *
 * 同时兼容现代 XMind ZEN（content.json）与经典 XMind 8（content.xml），
 * 支持多画布切换、层级折叠/展开、备注/标签/优先级与完成态展示；
 * 对大工作簿（> 300 节点）默认折叠深层分支，并采用扁平可见行列表 + 视口窗口虚拟化渲染，
 * 避免万级节点递归直出 DOM 卡死主线程。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  CaretDown,
  CaretRight,
  CheckCircle,
  Flag,
  Note,
  TreeStructure,
  ArrowsOutSimple,
  ArrowsInSimple,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { PreviewEmbeddedToolbarActionsSlot } from '@/components/shared/PreviewToolbarSlotContext';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import { cn } from '@/utils/cn';
import {
  normalizeBase64,
  decodeBase64ToArrayBuffer,
  waitForNextFrame,
} from './previewUtils';
import { findCompleteZipEndOffset } from './officeZipContainer';
import { PreviewStatus } from './PreviewStatus';

const MAX_XMIND_PREVIEW_BYTES = 16 * 1024 * 1024;
const MAX_XMIND_CONTENT_BYTES = 32 * 1024 * 1024;
const MAX_XMIND_DEPTH = 60;
const MAX_XMIND_NODES = 10_000;

/** 超过该节点数时默认收起 depth >= 2 的深层分支，确保打开万级节点工作簿首屏瞬开 */
export const XMIND_AUTO_COLLAPSE_NODE_THRESHOLD = 300;
const XMIND_AUTO_COLLAPSE_DEPTH = 2;
/** 可见行数超过该阈值时切换为 @tanstack/react-virtual 窗口虚拟化渲染 */
const XMIND_VIRTUALIZE_ROW_THRESHOLD = 80;
const XMIND_INDENT_PX = 20;

export interface XmindPreviewNode {
  id: string;
  title: string;
  note?: string;
  labels: string[];
  priority?: number;
  completed?: boolean;
  children: XmindPreviewNode[];
}

export interface XmindPreviewSheet {
  id: string;
  title: string;
  root: XmindPreviewNode;
  nodeCount: number;
}

interface FlatXmindRow {
  node: XmindPreviewNode;
  depth: number;
  isCollapsed: boolean;
}

interface XmindJsonTopic {
  id?: string;
  title?: string;
  notes?: { plain?: { content?: string } } | string;
  labels?: unknown;
  markers?: Array<{ markerId?: string }>;
  children?: { attached?: XmindJsonTopic[] };
}

function parseMarkerFlags(markerIds: string[]): { priority?: number; completed?: boolean } {
  let priority: number | undefined;
  let completed: boolean | undefined;
  for (const id of markerIds) {
    const pMatch = /^priority-(\d+)$/i.exec(id);
    if (pMatch) {
      const n = Number(pMatch[1]);
      if (n >= 1 && n <= 6) priority = n;
    } else if (/^task-done$/i.test(id)) {
      completed = true;
    }
  }
  return { priority, completed };
}

function directChildrenByLocalName(parent: Element, localName: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i += 1) {
    const child = parent.children[i];
    if (child.localName === localName) out.push(child);
  }
  return out;
}

function parseJsonTopic(
  topic: XmindJsonTopic,
  depth: number,
  counter: { count: number },
  untitledLabel: string,
  pathKey: string,
): XmindPreviewNode {
  if (depth > MAX_XMIND_DEPTH) {
    throw new Error('XMIND_DEPTH_EXCEEDED');
  }
  counter.count += 1;
  if (counter.count > MAX_XMIND_NODES) {
    throw new Error('XMIND_NODE_LIMIT_EXCEEDED');
  }

  const rawNote = typeof topic.notes === 'string'
    ? topic.notes
    : topic.notes?.plain?.content;
  const note = typeof rawNote === 'string' && rawNote.trim() ? rawNote.trim() : undefined;
  const labels = Array.isArray(topic.labels)
    ? topic.labels.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const markerIds = Array.isArray(topic.markers)
    ? topic.markers.map((m) => m?.markerId ?? '').filter(Boolean)
    : [];
  const { priority, completed } = parseMarkerFlags(markerIds);
  const attached = Array.isArray(topic.children?.attached) ? topic.children.attached : [];

  return {
    id: topic.id?.trim() || pathKey,
    title: topic.title?.trim() || untitledLabel,
    note,
    labels,
    priority,
    completed,
    children: attached.map((child, idx) =>
      parseJsonTopic(child, depth + 1, counter, untitledLabel, `${pathKey}.${idx}`),
    ),
  };
}

function parseXmlTopic(
  topicEl: Element,
  depth: number,
  counter: { count: number },
  untitledLabel: string,
  pathKey: string,
): XmindPreviewNode {
  if (depth > MAX_XMIND_DEPTH) {
    throw new Error('XMIND_DEPTH_EXCEEDED');
  }
  counter.count += 1;
  if (counter.count > MAX_XMIND_NODES) {
    throw new Error('XMIND_NODE_LIMIT_EXCEEDED');
  }

  const title = directChildrenByLocalName(topicEl, 'title')[0]?.textContent?.trim() || untitledLabel;
  const notesEl = directChildrenByLocalName(topicEl, 'notes')[0];
  const rawNote = notesEl
    ? directChildrenByLocalName(notesEl, 'plain')[0]?.textContent ?? notesEl.textContent ?? ''
    : '';
  const note = rawNote.trim() || undefined;
  const labels = directChildrenByLocalName(topicEl, 'labels')
    .flatMap((el) => directChildrenByLocalName(el, 'label'))
    .map((el) => (el.textContent ?? '').trim())
    .filter(Boolean);
  const markerIds = directChildrenByLocalName(topicEl, 'marker-refs')
    .flatMap((el) => directChildrenByLocalName(el, 'marker-ref'))
    .map((el) => el.getAttribute('marker-id') ?? '')
    .filter(Boolean);
  const { priority, completed } = parseMarkerFlags(markerIds);

  const attached = directChildrenByLocalName(topicEl, 'children')
    .flatMap((container) => directChildrenByLocalName(container, 'topics'))
    .filter((topicsEl) => (topicsEl.getAttribute('type') || 'attached') === 'attached')
    .flatMap((topicsEl) => directChildrenByLocalName(topicsEl, 'topic'));

  return {
    id: topicEl.getAttribute('id')?.trim() || pathKey,
    title,
    note,
    labels,
    priority,
    completed,
    children: attached.map((child, idx) =>
      parseXmlTopic(child, depth + 1, counter, untitledLabel, `${pathKey}.${idx}`),
    ),
  };
}

export async function parseXmindBase64(
  base64Content: string,
  untitledLabel: string,
  sheetFallbackPrefix: string,
): Promise<XmindPreviewSheet[]> {
  const normalized = normalizeBase64(base64Content);
  if (!normalized) {
    throw new Error('EMPTY_CONTENT');
  }

  const buffer = decodeBase64ToArrayBuffer(normalized);
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength > MAX_XMIND_PREVIEW_BYTES) {
    throw new Error('XMIND_TOO_LARGE');
  }

  const endOffset = findCompleteZipEndOffset(bytes);
  if (endOffset === null) {
    throw new Error('INVALID_ARCHIVE');
  }
  const cleanBytes = endOffset < bytes.byteLength ? bytes.subarray(0, endOffset) : bytes;

  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(cleanBytes);

  const readPreviewEntryTextWithLimit = async (
    entry: {
      async(type: 'string'): Promise<string>;
      _data?: { uncompressedSize?: number };
      internalStream?: (type: 'uint8array') => {
        on(event: 'data', cb: (chunk: Uint8Array) => void): unknown;
        on(event: 'error', cb: (err: unknown) => void): unknown;
        on(event: 'end', cb: () => void): unknown;
        pause(): void;
        resume(): void;
      };
    },
    maxBytes: number,
  ): Promise<string> => {
    const advertisedSize = entry._data?.uncompressedSize;
    if (typeof advertisedSize === 'number' && Number.isFinite(advertisedSize) && advertisedSize > maxBytes) {
      throw new Error('XMIND_TOO_LARGE');
    }
    if (typeof entry.internalStream === 'function') {
      const stream = entry.internalStream('uint8array');
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      const bytesOut = await new Promise<Uint8Array>((resolve, reject) => {
        let settled = false;
        stream.on('data', (chunk: Uint8Array) => {
          if (settled) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            settled = true;
            stream.pause();
            reject(new Error('XMIND_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        stream.on('error', (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
        stream.on('end', () => {
          if (settled) return;
          settled = true;
          const combined = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
          }
          resolve(combined);
        });
        stream.resume();
      });
      return new TextDecoder().decode(bytesOut);
    }
    const text = await entry.async('string');
    if (text.length > maxBytes) {
      throw new Error('XMIND_TOO_LARGE');
    }
    return text;
  };

  const jsonEntry = zip.file('content.json');
  if (jsonEntry) {
    const rawText = await readPreviewEntryTextWithLimit(
      jsonEntry as unknown as Parameters<typeof readPreviewEntryTextWithLimit>[0],
      MAX_XMIND_CONTENT_BYTES,
    );
    const parsed = JSON.parse(rawText) as unknown;
    const rawSheets = Array.isArray(parsed) ? parsed : [parsed];
    const sheets: XmindPreviewSheet[] = [];

    rawSheets.forEach((item, idx) => {
      if (!item || typeof item !== 'object' || !('rootTopic' in item)) return;
      const rec = item as { id?: string; title?: string; rootTopic?: XmindJsonTopic };
      if (!rec.rootTopic || typeof rec.rootTopic !== 'object') return;
      const counter = { count: 0 };
      const root = parseJsonTopic(rec.rootTopic, 0, counter, untitledLabel, `s${idx}_r`);
      sheets.push({
        id: rec.id?.trim() || `sheet_${idx + 1}`,
        title: rec.title?.trim() || root.title || `${sheetFallbackPrefix} ${idx + 1}`,
        root,
        nodeCount: counter.count,
      });
    });

    if (sheets.length === 0) {
      throw new Error('MISSING_ROOT_TOPIC');
    }
    return sheets;
  }

  const xmlEntry = zip.file('content.xml');
  if (xmlEntry && typeof DOMParser !== 'undefined') {
    const rawXml = await readPreviewEntryTextWithLimit(
      xmlEntry as unknown as Parameters<typeof readPreviewEntryTextWithLimit>[0],
      MAX_XMIND_CONTENT_BYTES,
    );
    if (/<!ENTITY\b/i.test(rawXml)) {
      throw new Error('INVALID_XML');
    }
    const doc = new DOMParser().parseFromString(rawXml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error('INVALID_XML');
    }
    const sheetEls = Array.from(doc.getElementsByTagName('*')).filter((el) => el.localName === 'sheet');
    const sheets: XmindPreviewSheet[] = [];
    sheetEls.forEach((sheetEl, idx) => {
      const rootTopicEl = directChildrenByLocalName(sheetEl, 'topic')[0];
      if (!rootTopicEl) return;
      const sheetTitle = directChildrenByLocalName(sheetEl, 'title')[0]?.textContent?.trim();
      const counter = { count: 0 };
      const root = parseXmlTopic(rootTopicEl, 0, counter, untitledLabel, `s${idx}_r`);
      sheets.push({
        id: sheetEl.getAttribute('id')?.trim() || `sheet_${idx + 1}`,
        title: sheetTitle || root.title || `${sheetFallbackPrefix} ${idx + 1}`,
        root,
        nodeCount: counter.count,
      });
    });

    if (sheets.length === 0) {
      throw new Error('MISSING_ROOT_TOPIC');
    }
    return sheets;
  }

  throw new Error('INVALID_ARCHIVE');
}

function collectBranchIdsIterative(
  root: XmindPreviewNode,
  minDepth = 0,
): Set<string> {
  const out = new Set<string>();
  const stack: Array<{ node: XmindPreviewNode; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (node.children.length > 0) {
      if (depth >= minDepth) {
        out.add(node.id);
      }
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node.children[i]!, depth: depth + 1 });
      }
    }
  }
  return out;
}

/** 大画布（> 300 节点）默认折叠 depth >= 2 的分支，小画布默认全展开 */
export function buildInitialXmindCollapsedIds(sheet: XmindPreviewSheet | undefined): Set<string> {
  if (!sheet || sheet.nodeCount <= XMIND_AUTO_COLLAPSE_NODE_THRESHOLD) {
    return new Set<string>();
  }
  return collectBranchIdsIterative(sheet.root, XMIND_AUTO_COLLAPSE_DEPTH);
}

/** 迭代式按折叠状态展平可见行（零递归调用栈，支持任意深度与万级节点） */
export function flattenVisibleXmindRows(
  root: XmindPreviewNode,
  collapsed: ReadonlySet<string>,
): FlatXmindRow[] {
  const rows: FlatXmindRow[] = [];
  const stack: Array<{ node: XmindPreviewNode; depth: number }> = [{ node: root, depth: 0 }];

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    const hasChildren = node.children.length > 0;
    const isCollapsed = hasChildren && collapsed.has(node.id);
    rows.push({ node, depth, isCollapsed });
    if (hasChildren && !isCollapsed) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node.children[i]!, depth: depth + 1 });
      }
    }
  }

  return rows;
}

interface XmindRowProps {
  node: XmindPreviewNode;
  depth: number;
  isCollapsed: boolean;
  onToggle: (id: string) => void;
}

const XmindRow = React.memo(function XmindRow({
  node,
  depth,
  isCollapsed,
  onToggle,
}: XmindRowProps) {
  const { t } = useTranslation(['learningHub']);
  const hasChildren = node.children.length > 0;
  const isRoot = depth === 0;
  const indentStyle = !isRoot
    ? ({ paddingLeft: `${depth * XMIND_INDENT_PX}px` } satisfies React.CSSProperties)
    : undefined;

  return (
    <div style={indentStyle} data-xmind-node-id={node.id}>
      <div
        className={cn(
          'group flex items-start gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-muted/50',
          isRoot
            ? 'border-b border-border/60 pb-2.5 mb-2'
            : 'border-l border-border/60 pl-3',
        )}
      >
        {hasChildren ? (
          <DsButton
            variant="ghost"
            size="icon"
            className="mt-0.5 shrink-0 text-muted-foreground"
            onClick={() => onToggle(node.id)}
            aria-label={
              isCollapsed
                ? t('learningHub:xmindPreview.expandNode')
                : t('learningHub:xmindPreview.collapseNode')
            }
            aria-expanded={!isCollapsed}
          >
            {isCollapsed ? <CaretRight size={14} /> : <CaretDown size={14} />}
          </DsButton>
        ) : (
          <span
            className="mt-2 ml-2 mr-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/45"
            aria-hidden
          />
        )}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                'min-w-0 break-words',
                isRoot
                  ? 'text-base font-semibold text-foreground'
                  : depth === 1
                    ? 'text-sm font-medium text-foreground'
                    : 'text-sm text-foreground/90',
                node.completed && 'line-through text-muted-foreground',
              )}
            >
              {node.title}
            </span>

            {node.completed && (
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                <CheckCircle size={12} weight="fill" />
                {t('learningHub:xmindPreview.completed')}
              </span>
            )}

            {node.priority !== undefined && (
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                <Flag size={12} />
                P{node.priority}
              </span>
            )}

            {node.labels.map((label) => (
              <span
                key={label}
                className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-xs text-muted-foreground"
              >
                {label}
              </span>
            ))}

            {hasChildren && isCollapsed && (
              <span className="text-xs text-muted-foreground">
                ({node.children.length})
              </span>
            )}
          </div>

          {node.note && (
            <div className="mt-1 flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
              <Note size={13} className="mt-0.5 shrink-0" />
              <p className="min-w-0 whitespace-pre-wrap break-words">{node.note}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export interface XmindPreviewProps {
  base64Content: string;
  fileName: string;
  className?: string;
  /** 外部窗口标题栏已承载文件名时不再重复显示文件名 */
  hideTitle?: boolean;
}

export const XmindPreview: React.FC<XmindPreviewProps> = ({
  base64Content,
  fileName,
  className = '',
  hideTitle = false,
}) => {
  const { t } = useTranslation(['learningHub']);
  const [sheets, setSheets] = useState<XmindPreviewSheet[]>([]);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let isMounted = true;
    const run = async () => {
      setIsLoading(true);
      setError(null);
      setSheets([]);
      setActiveSheetIdx(0);
      setCollapsedIds(new Set());

      await waitForNextFrame();
      if (!isMounted) return;

      try {
        const parsed = await parseXmindBase64(
          base64Content,
          t('learningHub:xmindPreview.untitledTopic'),
          t('learningHub:xmindPreview.sheetFallback'),
        );
        if (!isMounted) return;
        setSheets(parsed);
        setCollapsedIds(buildInitialXmindCollapsedIds(parsed[0]));
        setIsLoading(false);
      } catch {
        if (!isMounted) return;
        setError(t('learningHub:xmindPreview.invalidArchive'));
        setIsLoading(false);
      }
    };

    void run();
    return () => {
      isMounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t 切换语言不重新解析二进制
  }, [base64Content]);

  const activeSheet = sheets[activeSheetIdx] ?? sheets[0] ?? null;

  const totalBranchCount = useMemo(() => {
    if (!activeSheet) return 0;
    return collectBranchIdsIterative(activeSheet.root, 0).size;
  }, [activeSheet]);

  const flatRows = useMemo<FlatXmindRow[]>(() => {
    if (!activeSheet) return [];
    return flattenVisibleXmindRows(activeSheet.root, collapsedIds);
  }, [activeSheet, collapsedIds]);

  const shouldVirtualize = flatRows.length > XMIND_VIRTUALIZE_ROW_THRESHOLD;

  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? flatRows.length : 0,
    getScrollElement: () => scrollViewportRef.current,
    getItemKey: (index) => flatRows[index]?.node.id ?? index,
    estimateSize: (index) => (flatRows[index]?.node.note ? 64 : 38),
    overscan: 12,
    initialRect: { width: 800, height: 640 },
  });

  const handleToggle = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleExpandAll = useCallback(() => {
    setCollapsedIds(new Set());
  }, []);

  const handleCollapseAll = useCallback(() => {
    if (!activeSheet) return;
    setCollapsedIds(collectBranchIdsIterative(activeSheet.root, 1));
  }, [activeSheet]);

  if (isLoading) {
    return (
      <div className={cn('flex h-full flex-col gap-3 p-6', className)}>
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-4 w-72" />
        <Skeleton className="h-4 w-64 ml-6" />
        <Skeleton className="h-4 w-56 ml-6" />
      </div>
    );
  }

  if (error) {
    return (
      <PreviewStatus
        tone="error"
        title={error}
        meta={fileName}
      />
    );
  }

  if (!activeSheet) {
    return (
      <PreviewStatus
        tone="empty"
        title={t('learningHub:xmindPreview.emptyWorkbook')}
        meta={fileName}
      />
    );
  }

  const virtualItems = shouldVirtualize ? rowVirtualizer.getVirtualItems() : [];
  const fallbackHeadlessSlice =
    shouldVirtualize && virtualItems.length === 0 ? flatRows.slice(0, 40) : null;

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-background', className)} data-testid="xmind-preview">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-1.5">
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <TreeStructure size={15} className="shrink-0 text-foreground/80" />
          {!hideTitle && (
            <>
              <span className="truncate font-medium text-foreground">{fileName}</span>
              <span aria-hidden>·</span>
            </>
          )}
          <span className="shrink-0 tabular-nums">
            {t('learningHub:xmindPreview.summaryStats', {
              sheets: sheets.length,
              nodes: activeSheet.nodeCount,
            })}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {totalBranchCount > 1 && (
            <>
              <DsButton variant="ghost" size="sm" onClick={handleExpandAll}>
                <ArrowsOutSimple size={14} />
                <span>{t('learningHub:xmindPreview.expandAll')}</span>
              </DsButton>
              <DsButton variant="ghost" size="sm" onClick={handleCollapseAll}>
                <ArrowsInSimple size={14} />
                <span>{t('learningHub:xmindPreview.collapseAll')}</span>
              </DsButton>
            </>
          )}
          <PreviewEmbeddedToolbarActionsSlot />
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1" viewportRef={scrollViewportRef}>
        <div className="mx-auto max-w-4xl px-5 py-4">
          {!shouldVirtualize ? (
            <div className="space-y-0.5">
              {flatRows.map((row) => (
                <XmindRow
                  key={row.node.id}
                  node={row.node}
                  depth={row.depth}
                  isCollapsed={row.isCollapsed}
                  onToggle={handleToggle}
                />
              ))}
            </div>
          ) : fallbackHeadlessSlice ? (
            <div className="space-y-0.5" data-virtualized="fallback">
              {fallbackHeadlessSlice.map((row) => (
                <XmindRow
                  key={row.node.id}
                  node={row.node}
                  depth={row.depth}
                  isCollapsed={row.isCollapsed}
                  onToggle={handleToggle}
                />
              ))}
            </div>
          ) : (
            <div
              data-virtualized="true"
              style={{
                height: `${rowVirtualizer.getTotalSize()}px`,
                width: '100%',
                position: 'relative',
              }}
            >
              {virtualItems.map((virtualRow) => {
                const row = flatRows[virtualRow.index];
                if (!row) return null;
                return (
                  <div
                    key={row.node.id}
                    data-index={virtualRow.index}
                    ref={rowVirtualizer.measureElement}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    <XmindRow
                      node={row.node}
                      depth={row.depth}
                      isCollapsed={row.isCollapsed}
                      onToggle={handleToggle}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </ScrollArea>

      {sheets.length > 1 && (
        <div
          role="tablist"
          aria-label={t('learningHub:xmindPreview.sheetTabs')}
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border/60 bg-muted/25 px-3 py-1"
        >
          {sheets.map((sheet, idx) => {
            const isSelected = idx === activeSheetIdx;
            return (
              <DsButton
                key={sheet.id}
                role="tab"
                aria-selected={isSelected}
                data-active={isSelected ? 'true' : undefined}
                variant="ghost"
                size="sm"
                onClick={() => {
                  setActiveSheetIdx(idx);
                  setCollapsedIds(buildInitialXmindCollapsedIds(sheets[idx]));
                }}
                className={cn(
                  'h-6 shrink-0 rounded-sm border py-0 text-xs',
                  isSelected
                    ? 'border-border/70 bg-background font-medium text-foreground shadow-2xs'
                    : 'border-transparent text-muted-foreground hover:text-foreground',
                )}
              >
                <span className="max-w-48 truncate">{sheet.title}</span>
              </DsButton>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default XmindPreview;
