/**
 * 归纳总结大括号 `}` SVG 浮层（SummaryBraceOverlay，C7 §3.3）
 *
 * 挂载在 `<ViewportPortal>` 内，直接使用导图布局引擎产出的 flow 坐标绘制确定性三次贝塞尔
 * 大括号与可点击编辑标签胶囊，不引入自由连线画布的混乱状态。
 *
 * 性能优化：
 * - React.memo 隔离无关画布渲染；
 * - 复用 getCachedNodeIndex(root) 做 O(1) 父节点与子节点下标查找；
 * - 仅针对 summaries 实际覆盖的兄弟子树构建局部 boxMap（O(S) 替代全图 O(N) 遍历）。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { isAndroid } from '@/utils/platform';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import type { LayoutDirection, MindMapNode, MindMapSummaryBrace } from '../../types';
import { useMindMapStoreApi } from '../../store';
import { getCachedNodeIndex } from '../../store/mindmapStoreHelpers';
import {
  computeSummaryBraceGeometry,
  type NodeBoxGeometry,
  type SummaryBraceOrientation,
} from '../../utils/summaryBraces';
import { useImeCompositionGuard } from '../../hooks/useImeCompositionGuard';
import '../../styles/mn5-excerpt.css';

export interface SummaryBraceNodeLayoutLike {
  position: { x: number; y: number };
  width?: number;
  height?: number;
  measured?: { width?: number; height?: number };
}

export interface SummaryBraceOverlayProps {
  summaries: readonly MindMapSummaryBrace[] | undefined;
  root: MindMapNode;
  layoutNodeById: ReadonlyMap<string, SummaryBraceNodeLayoutLike>;
  direction: LayoutDirection;
  readonly?: boolean;
  onUpdateLabel?: (id: string, label: string) => void;
  onRemove?: (id: string) => void;
}

/**
 * 为 SummaryBraceOverlay 按需叠加实测尺寸与活跃拖拽偏移；
 * 无 summaries 时直接原样返回 layoutNodeById，切焦点与框选期间零 Map 克隆。
 */
export function buildSummaryLayoutNodeById<T extends SummaryBraceNodeLayoutLike>(
  hasSummaries: boolean,
  layoutNodeById: Map<string, T>,
  measuredMap: ReadonlyMap<string, { width: number; height: number }>,
  dragPositionOverride: Record<string, { x: number; y: number }>,
): Map<string, T> {
  if (!hasSummaries) return layoutNodeById;
  const overrideKeys = Object.keys(dragPositionOverride);
  if (overrideKeys.length === 0 && measuredMap.size === 0) return layoutNodeById;
  const merged = new Map(layoutNodeById);
  if (measuredMap.size > 0) {
    measuredMap.forEach((dim, id) => {
      const base = merged.get(id);
      if (base && (!base.measured || base.measured.width !== dim.width || base.measured.height !== dim.height)) {
        merged.set(id, { ...base, measured: dim });
      }
    });
  }
  for (let i = 0; i < overrideKeys.length; i += 1) {
    const id = overrideKeys[i]!;
    const base = merged.get(id);
    const pos = dragPositionOverride[id];
    if (base && pos) {
      merged.set(id, { ...base, position: pos });
    }
  }
  return merged;
}

const stopEvent = (e: React.SyntheticEvent) => {
  e.stopPropagation();
};

function labelTransformForOrientation(orientation: SummaryBraceOrientation): string {
  switch (orientation) {
    case 'right':
      return 'translate(0, -50%)';
    case 'left':
      return 'translate(-100%, -50%)';
    case 'down':
      return 'translate(-50%, 0)';
    case 'up':
      return 'translate(-50%, -100%)';
  }
}

function findParentAndChildIndexFast(
  root: MindMapNode,
  targetId: string,
): { parent: MindMapNode; index: number } | null {
  const indexCache = getCachedNodeIndex(root);
  const parent = indexCache.parentById.get(targetId);
  const index = indexCache.indexById.get(targetId);
  if (!parent || index === undefined) return null;
  return { parent, index };
}

/**
 * 归一化归纳大括号条目：兼容标准 `{ parentId, startChildId, endChildId, label }`
 * 以及历史/预置种子中可能出现的 `nodeIds`、`startId`/`endId`、`startNodeId`/`endNodeId` 或 `text`/`title` 别名。
 */
function normalizeSummaryCandidate(
  item: MindMapSummaryBrace,
  root: MindMapNode,
  fallbackIndex: number,
): MindMapSummaryBrace | null {
  const raw = item as MindMapSummaryBrace & {
    nodeIds?: unknown;
    startId?: unknown;
    endId?: unknown;
    startNodeId?: unknown;
    endNodeId?: unknown;
    text?: unknown;
    title?: unknown;
  };
  const label =
    typeof raw.label === 'string'
      ? raw.label
      : typeof raw.text === 'string'
        ? raw.text
        : typeof raw.title === 'string'
          ? raw.title
          : '';
  let parentId = typeof raw.parentId === 'string' ? raw.parentId.trim() : '';
  let startChildId =
    (typeof raw.startChildId === 'string' && raw.startChildId.trim()) ||
    (typeof raw.startId === 'string' && raw.startId.trim()) ||
    (typeof raw.startNodeId === 'string' && raw.startNodeId.trim()) ||
    '';
  let endChildId =
    (typeof raw.endChildId === 'string' && raw.endChildId.trim()) ||
    (typeof raw.endId === 'string' && raw.endId.trim()) ||
    (typeof raw.endNodeId === 'string' && raw.endNodeId.trim()) ||
    '';

  if ((!startChildId || !endChildId) && Array.isArray(raw.nodeIds)) {
    const ids = raw.nodeIds.filter(
      (id): id is string => typeof id === 'string' && id.trim().length > 0,
    );
    if (ids.length > 0) {
      let sharedParent: MindMapNode | null = null;
      let minIndex = Infinity;
      let maxIndex = -Infinity;
      for (const id of ids) {
        const hit = findParentAndChildIndexFast(root, id.trim());
        if (!hit) continue;
        if (!sharedParent) sharedParent = hit.parent;
        else if (sharedParent.id !== hit.parent.id) continue;
        if (hit.index < minIndex) minIndex = hit.index;
        if (hit.index > maxIndex) maxIndex = hit.index;
      }
      if (sharedParent && minIndex <= maxIndex) {
        parentId = parentId || sharedParent.id;
        startChildId = sharedParent.children[minIndex]?.id ?? startChildId;
        endChildId = sharedParent.children[maxIndex]?.id ?? endChildId;
      }
    }
  }

  if (!parentId && startChildId) {
    parentId = findParentAndChildIndexFast(root, startChildId)?.parent.id ?? '';
  }
  if (!parentId || !startChildId || !endChildId) return null;

  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : `sum_${parentId}_${startChildId}_${endChildId}_${fallbackIndex}`;
  return {
    id,
    parentId,
    startChildId,
    endChildId,
    label,
  };
}

function putNodeBox(
  boxMap: Map<string, NodeBoxGeometry>,
  layoutNodeById: ReadonlyMap<string, SummaryBraceNodeLayoutLike>,
  nodeId: string,
): void {
  if (boxMap.has(nodeId)) return;
  const laid = layoutNodeById.get(nodeId);
  if (!laid) return;
  const width = laid.measured?.width ?? laid.width ?? 120;
  const height = laid.measured?.height ?? laid.height ?? 36;
  boxMap.set(nodeId, {
    x: laid.position.x,
    y: laid.position.y,
    width: Number.isFinite(width) && width > 0 ? width : 120,
    height: Number.isFinite(height) && height > 0 ? height : 36,
  });
}

function populateVisibleSubtreeBoxes(
  node: MindMapNode,
  boxMap: Map<string, NodeBoxGeometry>,
  layoutNodeById: ReadonlyMap<string, SummaryBraceNodeLayoutLike>,
): void {
  const stack: MindMapNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    putNodeBox(boxMap, layoutNodeById, current.id);
    if (!current.collapsed && current.children?.length) {
      for (let i = current.children.length - 1; i >= 0; i -= 1) {
        stack.push(current.children[i]!);
      }
    }
  }
}

interface SummaryRangeControlProps {
  id: string;
  siblings: readonly MindMapNode[];
  startIndex: number;
  endIndex: number;
  summaries: readonly MindMapSummaryBrace[];
}

// 仅打开的归纳才生成同级选项。拖拽刷新大括号几何时，节点树和区间未变则跳过渲染。
const SummaryRangeControl = React.memo(function SummaryRangeControl({
  id, siblings, startIndex, endIndex, summaries,
}: SummaryRangeControlProps) {
  const { t } = useTranslation('mindmap');
  const store = useMindMapStoreApi();
  const trigger = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<{ start: string; end: string } | null>(null);
  const from = draft ? siblings.findIndex((node) => node.id === draft.start) : -1;
  const to = draft ? siblings.findIndex((node) => node.id === draft.end) : -1;
  const duplicate = draft && summaries.some((item) =>
    item.id !== id && item.startChildId === draft.start && item.endChildId === draft.end
  );
  const close = () => {
    setDraft(null);
    trigger.current?.focus({ preventScroll: true });
  };
  return (
    <Popover
      open={!!draft}
      onOpenChange={(open) => setDraft(open ? { start: siblings[startIndex].id, end: siblings[endIndex].id } : null)}
    >
      <PopoverTrigger asChild>
        <DsButton
          ref={trigger}
          size="sm"
          className="mm-mn5-summary-range-trigger"
          data-testid="mm-summary-range-trigger"
          aria-haspopup="dialog"
          title={t('mn5.summaryRangeTitle')}
          onDoubleClick={stopEvent}
        >
          {t('mn5.summaryRange')}
        </DsButton>
      </PopoverTrigger>
      {draft && (
        <PopoverContent
          className="mindmap-container mm-format-popover mm-mn5-summary-range"
          aria-label={t('mn5.summaryRangeTitle')}
          data-testid="mm-summary-range"
          onDoubleClick={stopEvent}
        >
          <strong>{t('mn5.summaryRangeTitle')}</strong>
          {(['start', 'end'] as const).map((field) => {
            // 只挂载能维持有效区间的选项，长列表中不铺两份禁用节点。
            const first = field === 'start' ? 0 : from + 1;
            const limit = field === 'start' ? to : siblings.length;
            return (
              <label key={field}>
                {field === 'start' ? t('mn5.summaryRangeStart') : t('mn5.summaryRangeEnd')}
                <select
                  autoFocus={field === 'start'}
                  value={draft[field]}
                  data-testid={`mm-summary-range-${field}`}
                  onChange={(event) => setDraft({ ...draft, [field]: event.currentTarget.value })}
                >
                  {siblings.slice(first, limit).map((node, index) => (
                    <option key={node.id} value={node.id}>
                      {`${first + index + 1}. ${node.text.trim() || t('handout.unnamedNode')}`}
                    </option>
                  ))}
                </select>
              </label>
            );
          })}
          <span role="status" className={duplicate ? 'text-destructive' : 'text-[var(--mm-text-secondary)]'}>
            {duplicate ? t('mn5.summaryRangeDuplicate') : t('mn5.summaryRangeCount', { total: to - from + 1 })}
          </span>
          <div className="flex justify-end gap-2">
            <DsButton size="sm" onClick={close} data-testid="mm-summary-range-cancel">
              {t('canvasV2.cancel')}
            </DsButton>
            <DsButton
              size="sm"
              data-testid="mm-summary-range-confirm"
              disabled={!!duplicate || from < 0 || to <= from || (from === startIndex && to === endIndex)}
              onClick={() => {
                if (store.getState().setSummaryBraceRange(id, draft.start, draft.end)) close();
              }}
            >
              {t('touchEdit.done')}
            </DsButton>
          </div>
        </PopoverContent>
      )}
    </Popover>
  );
});

const SummaryBraceOverlayComponent: React.FC<SummaryBraceOverlayProps> = ({
  summaries,
  root,
  layoutNodeById,
  direction,
  readonly = false,
  onUpdateLabel,
  onRemove,
}) => {
  const { t } = useTranslation('mindmap');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const editingRef = useRef<string | null>(null);
  const { onCompositionStart, onCompositionEnd, isComposingKeyEvent } = useImeCompositionGuard();

  const geometries = useMemo(() => {
    if (!summaries?.length) return [];
    const indexCache = getCachedNodeIndex(root);
    const scopedBoxMap = new Map<string, NodeBoxGeometry>();
    const normalizedList: Array<{
      normalized: MindMapSummaryBrace;
      siblings: readonly MindMapNode[];
      startIndex: number;
      endIndex: number;
    }> = [];

    for (let idx = 0; idx < summaries.length; idx += 1) {
      const normalized = normalizeSummaryCandidate(summaries[idx]!, root, idx);
      if (!normalized) continue;
      const parent = indexCache.nodeById.get(normalized.parentId);
      if (!parent || parent.collapsed || !parent.children?.length) continue;
      const idxA = indexCache.indexById.get(normalized.startChildId);
      const idxB = indexCache.indexById.get(normalized.endChildId);
      if (
        idxA === undefined ||
        idxB === undefined ||
        indexCache.parentById.get(normalized.startChildId)?.id !== parent.id ||
        indexCache.parentById.get(normalized.endChildId)?.id !== parent.id
      ) {
        continue;
      }
      putNodeBox(scopedBoxMap, layoutNodeById, parent.id);
      const startIdx = Math.min(idxA, idxB);
      const endIdx = Math.max(idxA, idxB);
      for (let c = startIdx; c <= endIdx; c += 1) {
        const child = parent.children[c];
        if (child) populateVisibleSubtreeBoxes(child, scopedBoxMap, layoutNodeById);
      }
      normalizedList.push({ normalized, siblings: parent.children, startIndex: startIdx, endIndex: endIdx });
    }

    return normalizedList
      .map(({ normalized, ...range }) => {
        const geometry = computeSummaryBraceGeometry(normalized, root, scopedBoxMap, direction);
        return geometry && { ...geometry, ...range };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [direction, layoutNodeById, root, summaries]);

  useEffect(() => {
    if (editingId && inputRef.current) {
      // 由画布平移露出输入框，避免浏览器先滚动 React Flow 容器导致测量偏移。
      inputRef.current.focus({ preventScroll: true });
      inputRef.current.select();
    }
  }, [editingId]);

  const commitEdit = useCallback(
    (id: string) => {
      if (editingRef.current !== id) return;
      editingRef.current = null;
      // Android 可能不派发 compositionend，不能将组合态带入下一次归纳编辑。
      if (isAndroid()) onCompositionEnd();
      const trimmed = inputRef.current?.value.trim();
      if (trimmed) {
        onUpdateLabel?.(id, trimmed);
      }
      setEditingId(null);
    },
    [onCompositionEnd, onUpdateLabel],
  );

  useEffect(() => {
    const input = inputRef.current;
    if (!editingId || !input || !isAndroid()) return;
    // Gboard 的“完成”可能先给出组合态 Enter，随后才用非组合态 beforeinput 表达提交。
    const onReturn = (event: InputEvent) => {
      if (event.isComposing || (event.inputType !== 'insertLineBreak' && event.inputType !== 'insertParagraph')) return;
      event.preventDefault();
      commitEdit(editingId);
    };
    input.addEventListener('beforeinput', onReturn);
    return () => input.removeEventListener('beforeinput', onReturn);
  }, [editingId, commitEdit]);

  const svgBounds = useMemo(() => {
    if (geometries.length === 0) return null;
    const pad = 24;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const geom of geometries) {
      if (geom.bounds.minX < minX) minX = geom.bounds.minX;
      if (geom.bounds.minY < minY) minY = geom.bounds.minY;
      if (geom.bounds.maxX > maxX) maxX = geom.bounds.maxX;
      if (geom.bounds.maxY > maxY) maxY = geom.bounds.maxY;
    }
    const left = minX - pad;
    const top = minY - pad;
    const width = Math.max(1, maxX - minX + pad * 2);
    const height = Math.max(1, maxY - minY + pad * 2);
    return { left, top, width, height };
  }, [geometries]);

  if (geometries.length === 0 || !svgBounds) return null;

  return (
    <div
      className="pointer-events-none z-10"
      style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, overflow: 'visible' }}
      data-testid="mm-summary-brace-overlay"
    >
      <svg
        width={svgBounds.width}
        height={svgBounds.height}
        viewBox={`${svgBounds.left} ${svgBounds.top} ${svgBounds.width} ${svgBounds.height}`}
        style={{
          position: 'absolute',
          left: svgBounds.left,
          top: svgBounds.top,
          width: svgBounds.width,
          height: svgBounds.height,
          overflow: 'visible',
          pointerEvents: 'none',
        }}
        aria-hidden="true"
      >
        {geometries.map((geom) => (
          <path
            key={geom.id}
            d={geom.path}
            className="mm-mn5-summary-brace-path"
            data-summary-id={geom.id}
          />
        ))}
      </svg>

      {geometries.map((geom) => {
        const isEditing = editingId === geom.id && !readonly;
        return (
          <div
            key={geom.id}
            className={cn('mm-mn5-summary-pill group nodrag nopan')}
            style={{
              left: geom.labelX,
              top: geom.labelY,
              transform: labelTransformForOrientation(geom.orientation),
            }}
            onPointerDown={stopEvent}
            onMouseDown={stopEvent}
            onClick={stopEvent}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (readonly || isEditing || !onUpdateLabel) return;
              setDraftLabel(geom.label);
              editingRef.current = geom.id;
              setEditingId(geom.id);
            }}
            data-testid="mm-summary-brace-pill"
            data-summary-id={geom.id}
          >
            <span className="mm-mn5-status-dot" aria-hidden="true" />
            {isEditing ? (
              <div
                className="contents"
                onKeyDown={stopEvent}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) commitEdit(geom.id);
                }}
              >
                <input
                  ref={inputRef}
                  type="text"
                  enterKeyHint="done"
                  value={draftLabel}
                  onChange={(e) => setDraftLabel(e.target.value)}
                  onCompositionStart={onCompositionStart}
                  onCompositionEnd={onCompositionEnd}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (isComposingKeyEvent(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitEdit(geom.id);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      editingRef.current = null;
                      setEditingId(null);
                    }
                  }}
                  placeholder={t('mn5.summaryPlaceholder')}
                  className="min-w-[96px] max-w-[180px] bg-transparent text-xs text-[var(--mm-text)] outline-none border-b border-[var(--mm-celadon-accent)]"
                  data-testid="mm-summary-brace-input"
                />
                <DsButton
                  size="sm"
                  className="mm-mn5-summary-range-trigger"
                  data-testid="mm-summary-brace-done"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => commitEdit(geom.id)}
                >
                  {t('touchEdit.done')}
                </DsButton>
              </div>
            ) : (
              <button
                type="button"
                className="text-left text-xs text-[var(--mm-text)] truncate max-w-[190px]"
                onClick={(e) => {
                  e.stopPropagation();
                  if (readonly || !onUpdateLabel) return;
                  setDraftLabel(geom.label);
                  editingRef.current = geom.id;
                  setEditingId(geom.id);
                }}
              >
                {geom.label || t('mn5.summaryDefaultLabel')}
              </button>
            )}
            {!readonly && !isEditing && summaries && geom.siblings.length > 2 && (
              <SummaryRangeControl
                id={geom.id}
                siblings={geom.siblings}
                startIndex={geom.startIndex}
                endIndex={geom.endIndex}
                summaries={summaries}
              />
            )}
            {!readonly && !isEditing && onRemove && (
              <button
                type="button"
                className="mm-mn5-summary-remove relative opacity-0 group-hover:opacity-80 hover:!opacity-100 focus:opacity-100 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-80 [@media(pointer:coarse)]:after:content-[''] [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-[14px] inline-flex items-center justify-center w-4 h-4 rounded text-[var(--mm-text-muted)] hover:text-[var(--mm-text)] transition-opacity motion-reduce:transition-none"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(geom.id);
                }}
                title={t('mn5.removeSummaryBrace')}
                aria-label={t('mn5.removeSummaryBrace')}
                data-testid="mm-summary-brace-remove"
              >
                <X size={10} weight="bold" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
};

export const SummaryBraceOverlay = React.memo(SummaryBraceOverlayComponent);
SummaryBraceOverlay.displayName = 'SummaryBraceOverlay';

export default SummaryBraceOverlay;
