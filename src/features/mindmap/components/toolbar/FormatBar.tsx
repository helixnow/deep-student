/**
 * W09 内联格式条（MindMapFormatBar）
 *
 * 契约（见 MindMapContentView）：无必需 props，内部消费当前 store。
 * 选中节点（focusedNodeId 或多选 selection）时在工具栏下方以浮层胶囊呈现：
 * - 文本格式 B/I/U/S 与标题级别 H1/H2/H3/T；
 * - 紧凑弹出式「文字色 / 背景色」色盘，释放水平空间消除静默截断；
 * - W08 快捷属性（优先级 P1-P6、完成进度、超链接、待办勾选框）；
 * - 学习与 AI 动作（归纳总结 }、投影闪卡、导出讲义、AI 扩写/总结、引用到聊天）；
 * - 批量样式 / 闪卡 / 属性修改聚合为单步 Undo（首节点记历史，其余 skipHistory: true）。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';
import {
  TextB,
  TextItalic,
  TextUnderline,
  TextStrikethrough,
  TextHOne,
  TextHTwo,
  TextHThree,
  TextT,
  CaretDown,
  Check,
  Palette,
  Highlighter,
  Quotes,
  BracketsCurly,
  Cards,
  Article,
  Flag,
  CheckSquare,
  Sparkle,
  TreeStructure,
  ListBullets,
  LinkSimple,
  X,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { useMindMapStore, useMindMapStoreApi, type MindMapStoreState } from '../../store';
import { getCachedNodeIndex } from '../../store/mindmapStoreHelpers';
import type { MindMapBatchNodeUpdate } from '../../store/mindmapStoreTypes';
import { exportMindMapSelectionToHandoutNote } from '../../interop/handoutExport';
import { serializeNodesToOutlineText } from '../../utils/node/outlineText';
import { resolveSiblingRangeForSummary } from '../../utils/summaryBraces';
import type { MindMapNode, NodeStyle, UpdateNodeParams } from '../../types';
import { getQuickBgColors, getQuickTextColors } from '../../constants/colors';
import { useMindMapDarkMode } from '../../hooks/useMindMapTheme';
import { useImeCompositionGuard } from '../../hooks/useImeCompositionGuard';

type ToggleStyleProp = 'fontWeight' | 'fontStyle' | 'textDecoration';

const PRIORITY_LEVELS = [1, 2, 3, 4, 5, 6] as const;
const PROGRESS_STEPS = [0, 25, 50, 75, 100] as const;

/** 仅放行 http/https/mailto；空串表示清除，非法协议返回 null */
function normalizeSafeHref(raw: string): string | undefined | null {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

const formatBtnClass = (active: boolean) =>
  cn(
    'ds-btn !w-7 !h-7 !p-0 justify-center rounded shrink-0',
    'transition-colors motion-reduce:transition-none',
    active
      ? 'bg-[var(--mm-bg-active)] text-[var(--mm-text)]'
      : 'text-[var(--mm-text-secondary)] hover:bg-[var(--mm-bg-hover)]',
  );

const formatPillBtnClass = (active: boolean) =>
  cn(
    '!h-7 px-2 text-xs gap-1 rounded-[var(--mm-radius-control,5px)] shrink-0',
    'transition-colors motion-reduce:transition-none',
    active
      ? 'bg-[var(--mm-celadon-pill-bg)] text-[var(--mm-celadon-pill-fg)] font-medium'
      : 'hover:bg-[var(--mm-bg-hover)] text-[var(--mm-text)]',
  );

/** 弹出色盘按钮：将平铺色块收纳为紧凑按钮 + 当前色微点 */
const ColorPalettePopover: React.FC<{
  colors: readonly string[];
  activeColor?: string;
  label: string;
  icon: React.ReactNode;
  onSelect: (color: string | undefined) => void;
  clearLabel: string;
  selectLabel: (color: string) => string;
  testId: string;
}> = ({ colors, activeColor, label, icon, onSelect, clearLabel, selectLabel, testId }) => {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip disabled={open}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <DsButton
              variant="ghost"
              className={cn(formatBtnClass(Boolean(activeColor)), 'relative')}
              aria-label={label}
              aria-expanded={open}
              data-testid={testId}
            >
              {icon}
              <span
                aria-hidden="true"
                className="absolute bottom-1 right-1 h-1.5 w-1.5 rounded-full border border-[var(--mm-bg-elevated)]"
                style={{ backgroundColor: activeColor || 'var(--mm-border-strong)' }}
              />
            </DsButton>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" closeOnScroll>{label}</TooltipContent>
      </Tooltip>
      <PopoverContent
        align="center"
        sideOffset={8}
        className="mindmap-container mm-format-popover w-auto p-2 rounded-[var(--mm-radius-popup,8px)] border border-[var(--mm-border)] bg-[var(--mm-bg-elevated)] shadow-[var(--mm-popover-shadow)]"
      >
        <div className="mb-1.5 text-[11px] font-medium text-[var(--mm-text-secondary)]">{label}</div>
        <div
          className="flex flex-wrap items-center gap-1.5 [@media(pointer:coarse)]:gap-3"
          role="group"
          aria-label={label}
        >
          {colors.map((color) => (
            <button
              key={color}
              type="button"
              className={cn(
                'w-5 h-5 rounded-full border transition-colors motion-reduce:transition-none',
                "relative [@media(pointer:coarse)]:w-7 [@media(pointer:coarse)]:h-7 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2 [@media(pointer:coarse)]:after:content-['']",
                activeColor === color
                  ? 'border-[var(--mm-primary)] ring-2 ring-[var(--mm-primary)] ring-offset-1 ring-offset-[var(--mm-bg-elevated)]'
                  : 'border-[var(--mm-border)] hover:border-[var(--mm-text-secondary)] hover:ring-2 hover:ring-[var(--mm-border-strong)]',
              )}
              style={{ backgroundColor: color }}
              onClick={() => {
                onSelect(color);
                setOpen(false);
              }}
              aria-pressed={activeColor === color}
              aria-label={selectLabel(color)}
            />
          ))}
          <button
            type="button"
            className="w-5 h-5 rounded-full border border-[var(--mm-border)] flex items-center justify-center text-[var(--mm-text-muted)] hover:bg-[var(--mm-bg-hover)] transition-colors motion-reduce:transition-none relative [@media(pointer:coarse)]:w-7 [@media(pointer:coarse)]:h-7 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2 [@media(pointer:coarse)]:after:content-['']"
            onClick={() => {
              onSelect(undefined);
              setOpen(false);
            }}
            aria-label={clearLabel}
          >
            <X size={11} />
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
};

function resolveFormatTargetIds(state: MindMapStoreState): readonly string[] {
  if (state.selection.length > 0) return state.selection;
  return state.focusedNodeId ? [state.focusedNodeId] : [];
}

const EMPTY_FORMAT_PROJECTION = {
  hasPrimary: false,
  primaryId: null as string | null,
  fontWeight: undefined as NodeStyle['fontWeight'],
  fontStyle: undefined as NodeStyle['fontStyle'],
  textDecoration: undefined as NodeStyle['textDecoration'],
  headingLevel: undefined as NodeStyle['headingLevel'],
  textColor: undefined as string | undefined,
  bgColor: undefined as string | undefined,
  showCheckbox: false,
  priority: undefined as MindMapNode['priority'],
  progress: undefined as number | undefined,
  href: undefined as string | undefined,
  allFlashcards: false,
  canAddSummaryBrace: false,
  mindmapId: null as string | null,
};

export const MindMapFormatBar: React.FC = () => {
  const { t } = useTranslation('mindmap');
  const isDark = useMindMapDarkMode();
  const storeApi = useMindMapStoreApi();

  // 窄化订阅：仅投影代表节点的纯量样式字段、allFlashcards 与 canAddSummaryBrace 布尔值，
  // 在任意节点输入正文时 useShallow 比较恒等，0 次重渲染！
  const projection = useMindMapStore(
    useShallow((state) => {
      const targetIds = resolveFormatTargetIds(state);
      if (targetIds.length === 0) {
        return state.mindmapId === null
          ? EMPTY_FORMAT_PROJECTION
          : { ...EMPTY_FORMAT_PROJECTION, mindmapId: state.mindmapId };
      }
      const { nodeById } = getCachedNodeIndex(state.document.root);
      let primary: MindMapNode | null = null;
      let allFlashcards = true;
      let foundAny = false;
      for (let i = 0; i < targetIds.length; i += 1) {
        const node = nodeById.get(targetIds[i]);
        if (!node) {
          allFlashcards = false;
          continue;
        }
        foundAny = true;
        if (!primary) primary = node;
        if (node.isFlashcard !== true) allFlashcards = false;
      }
      if (!primary) {
        return state.mindmapId === null
          ? EMPTY_FORMAT_PROJECTION
          : { ...EMPTY_FORMAT_PROJECTION, mindmapId: state.mindmapId };
      }
      const range = targetIds.length >= 2 && resolveSiblingRangeForSummary(state.document.root, targetIds);
      const canAddSummaryBrace = !!range &&
        (!state.touchMultiSelectMode || range.coveredChildIds.length === targetIds.length);
      const st = primary.style;
      return {
        hasPrimary: true,
        primaryId: primary.id,
        fontWeight: st?.fontWeight,
        fontStyle: st?.fontStyle,
        textDecoration: st?.textDecoration,
        headingLevel: st?.headingLevel,
        textColor: st?.textColor,
        bgColor: st?.bgColor,
        showCheckbox: Boolean(st?.showCheckbox),
        priority: primary.priority,
        progress: primary.progress,
        href: primary.href,
        allFlashcards: foundAny && allFlashcards,
        canAddSummaryBrace,
        mindmapId: state.mindmapId,
      };
    }),
  );

  const [headingOpen, setHeadingOpen] = useState(false);
  const [w08Open, setW08Open] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [hrefDraft, setHrefDraft] = useState('');
  const [hrefInvalid, setHrefInvalid] = useState(false);
  const hrefImeGuard = useImeCompositionGuard();

  useEffect(() => {
    setHrefDraft(projection.href ?? '');
    setHrefInvalid(false);
  }, [projection.primaryId, projection.href]);

  /** 批量更新节点：单事务 updateNodesBatch({ coalesceKey: null })，兼容回退逐个 updateNode */
  const applyBatchNodeUpdates = useCallback(
    (buildPatch: (node: MindMapNode) => UpdateNodeParams | null) => {
      const storeState = storeApi.getState();
      const targetIds = resolveFormatTargetIds(storeState);
      if (targetIds.length === 0) return;
      const { nodeById } = getCachedNodeIndex(storeState.document.root);
      const updates: MindMapBatchNodeUpdate[] = [];
      for (const id of targetIds) {
        const node = nodeById.get(id);
        if (!node) continue;
        const patch = buildPatch(node);
        if (patch) updates.push({ nodeId: id, patch });
      }
      if (updates.length === 0) return;
      if (typeof storeState.updateNodesBatch === 'function') {
        storeState.updateNodesBatch(updates, { coalesceKey: null });
      } else {
        updates.forEach(({ nodeId, patch }, idx) => {
          storeState.updateNode(
            nodeId,
            patch,
            idx === 0 ? { coalesceKey: null } : { skipHistory: true },
          );
        });
      }
    },
    [storeApi],
  );

  const applyStylePatch = useCallback(
    (patchStyle: (style: NodeStyle | undefined) => NodeStyle) => {
      applyBatchNodeUpdates((node) => ({ style: patchStyle(node.style) }));
    },
    [applyBatchNodeUpdates],
  );

  const handleToggleFlashcard = useCallback(() => {
    const next = !projection.allFlashcards;
    applyBatchNodeUpdates((node) => {
      if ((node.isFlashcard === true) === next) return null;
      return { isFlashcard: next ? true : undefined };
    });
  }, [applyBatchNodeUpdates, projection.allFlashcards]);

  const handleApplyHref = useCallback(() => {
    const normalized = normalizeSafeHref(hrefDraft);
    if (normalized === null) {
      setHrefInvalid(true);
      return;
    }
    setHrefInvalid(false);
    applyBatchNodeUpdates(() => ({ href: normalized }));
  }, [applyBatchNodeUpdates, hrefDraft]);

  const handleAddSummaryBrace = useCallback(() => {
    const storeState = storeApi.getState();
    const targetIds = resolveFormatTargetIds(storeState);
    if (targetIds.length >= 2) {
      storeState.addSummaryBrace([...targetIds]);
    }
  }, [storeApi]);

  const exportingHandoutRef = useRef(false);
  const [exportingHandout, setExportingHandout] = useState(false);

  const handleExportHandout = useCallback(() => {
    if (exportingHandoutRef.current) return;
    const storeState = storeApi.getState();
    const targetIds = resolveFormatTargetIds(storeState);
    const { nodeById } = getCachedNodeIndex(storeState.document.root);
    const selectedNodes: MindMapNode[] = [];
    for (const id of targetIds) {
      const node = nodeById.get(id);
      if (node) selectedNodes.push(node);
    }
    if (selectedNodes.length === 0) return;

    exportingHandoutRef.current = true;
    setExportingHandout(true);
    void exportMindMapSelectionToHandoutNote({
      nodes: selectedNodes,
      mindmapId: storeState.mindmapId,
      mindmapTitle: storeState.document.root.text,
      defaultNoteSuffix: t('mn5.exportHandoutSuffix'),
    })
      .then((outcome) => {
        showGlobalNotification(
          'success',
          t('mn5.exportHandoutSuccess', { title: outcome.noteTitle }),
        );
      })
      .catch((err) => {
        showGlobalNotification(
          'error',
          t('mn5.exportHandoutFailed', { error: getErrorMessage(err) }),
        );
      })
      .finally(() => {
        exportingHandoutRef.current = false;
        setExportingHandout(false);
      });
  }, [storeApi, t]);

  const sendSelectionToChat = useCallback(
    (promptPrefix?: string) => {
      const storeState = storeApi.getState();
      if (!storeState.mindmapId) return;
      const targetIds = resolveFormatTargetIds(storeState);
      const { nodeById } = getCachedNodeIndex(storeState.document.root);
      const nodes: MindMapNode[] = [];
      for (const id of targetIds) {
        const node = nodeById.get(id);
        if (node) nodes.push(node);
      }
      if (nodes.length === 0) return;
      const outlineText = serializeNodesToOutlineText(nodes);
      const text = promptPrefix ? `${promptPrefix}\n${outlineText}` : outlineText;
      const sourceId = storeState.mindmapId;
      const title = storeState.metadata?.title || undefined;
      const locator = targetIds.length === 1 ? `node:${targetIds[0]}` : `nodes:${targetIds.length}`;
      void import('@/features/chat/context/selectionRef').then(({ selectionToChat }) =>
        selectionToChat({
          text,
          source: {
            kind: 'mindmap',
            sourceId,
            locator,
            title,
          },
        }),
      );
    },
    [storeApi],
  );

  const handleAddAsContext = useCallback(() => {
    sendSelectionToChat(undefined);
  }, [sendSelectionToChat]);

  const handleAiAction = useCallback(
    (action: 'expand' | 'summarize') => {
      const storeState = storeApi.getState();
      const targetIds = resolveFormatTargetIds(storeState);
      const targetNodeId = targetIds[0] ?? projection.primaryId;
      if (typeof window !== 'undefined' && targetNodeId) {
        const aiEvent = new CustomEvent('mindmap:ai-action', {
          cancelable: true,
          detail: { action, nodeId: targetNodeId, mindmapId: storeState.mindmapId },
        });
        window.dispatchEvent(aiEvent);
        if (aiEvent.defaultPrevented) {
          setAiOpen(false);
          return;
        }
      }
      const prompt =
        action === 'expand'
          ? t('ai.expandPrompt', { defaultValue: '请围绕以下思维导图节点进行结构化扩写，补充关键子节点：' })
          : t('ai.summarizePrompt', { defaultValue: '请提炼总结以下思维导图分支的核心要点：' });
      sendSelectionToChat(prompt);
      setAiOpen(false);
    },
    [projection.primaryId, sendSelectionToChat, storeApi, t],
  );

  if (!projection.hasPrimary) return null;

  const { mindmapId, allFlashcards, canAddSummaryBrace } = projection;
  const style: Partial<NodeStyle> = {
    fontWeight: projection.fontWeight,
    fontStyle: projection.fontStyle,
    textDecoration: projection.textDecoration,
    headingLevel: projection.headingLevel,
    textColor: projection.textColor,
    bgColor: projection.bgColor,
    showCheckbox: projection.showCheckbox ? true : undefined,
  };
  const hasW08Decoration =
    projection.priority !== undefined ||
    projection.progress !== undefined ||
    Boolean(projection.href);

  const toggles: Array<{
    key: string;
    icon: React.ComponentType<{ className?: string }>;
    prop: ToggleStyleProp;
    val: NonNullable<NodeStyle[ToggleStyleProp]>;
  }> = [
    { key: 'bold', icon: TextB, prop: 'fontWeight', val: 'bold' },
    { key: 'italic', icon: TextItalic, prop: 'fontStyle', val: 'italic' },
    { key: 'underline', icon: TextUnderline, prop: 'textDecoration', val: 'underline' },
    { key: 'strikethrough', icon: TextStrikethrough, prop: 'textDecoration', val: 'line-through' },
  ];

  const headings = [
    ['h1', TextHOne, 'heading1'],
    ['h2', TextHTwo, 'heading2'],
    ['h3', TextHThree, 'heading3'],
    [undefined, TextT, 'normalText'],
  ] as const;
  const [, HeadingIcon, headingLabel] = headings.find(([level]) => level === style.headingLevel) ?? headings[3];

  return (
    <div
      className="mm-format-bar flex flex-nowrap items-center gap-1 px-2 py-1 max-w-full"
      role="toolbar"
      aria-label={t('contextMenu.textStyleGroup', { defaultValue: '文本样式' })}
    >
      {/* 格式与学习动作区：窄容器/分栏下独立水平滚动，避免挤压右侧固定的 AI 入口 */}
      <div
        className="mm-format-scroller flex flex-1 min-w-0 flex-nowrap items-center gap-1 overflow-x-auto scrollbar-none"
        data-testid="mm-format-scroll-group"
      >
      {/* 文本修饰 B / I / U / S */}
      <div className="flex items-center gap-0.5 shrink-0" role="group">
        {toggles.map(({ key, icon: Icon, prop, val }) => {
          const active = style?.[prop] === val;
          const nextValue = active ? undefined : val;
          const label = t(`contextMenu.${key}`);
          return (
            <Tooltip key={key}>
              <TooltipTrigger asChild>
                <DsButton
                  variant="ghost"
                  className={formatBtnClass(active)}
                  onClick={() => applyStylePatch((s) => ({ ...s, [prop]: nextValue }))}
                  aria-pressed={active}
                  aria-label={label}
                >
                  <Icon className="w-4 h-4" />
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="bottom" closeOnScroll>{label}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>

      <div className="w-px h-4 bg-[var(--mm-border)] shrink-0" />

      {/* 用当前文字样式作入口，保留标题级别与正文切换，避免四个互斥按钮平铺。 */}
      <Popover open={headingOpen} onOpenChange={setHeadingOpen}>
        <Tooltip disabled={headingOpen}>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <DsButton
                variant="ghost"
                className={cn(formatPillBtnClass(headingOpen), '!px-1.5')}
                aria-label={`${t('contextMenu.headingLevel')} · ${t(`contextMenu.${headingLabel}`)}`}
                aria-expanded={headingOpen}
                data-testid="mm-format-heading-trigger"
              >
                <HeadingIcon className="w-4 h-4" />
                <CaretDown size={11} aria-hidden />
              </DsButton>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('contextMenu.headingLevel')}</TooltipContent>
        </Tooltip>
        <PopoverContent
          side="bottom"
          align="start"
          sideOffset={6}
          className="mindmap-container mm-format-popover mm-heading-picker w-40 p-1"
          aria-label={t('contextMenu.headingLevel')}
        >
          {headings.map(([level, Icon, labelKey]) => {
            const active = style.headingLevel === level;
            return (
              <DsButton
                key={labelKey}
                variant="ghost"
                className="w-full justify-start gap-2 px-2 text-sm"
                onClick={() => {
                  applyStylePatch((s) => ({ ...s, headingLevel: active ? undefined : level }));
                  setHeadingOpen(false);
                }}
                aria-pressed={active}
              >
                <Icon className="w-4 h-4" aria-hidden />
                {t(`contextMenu.${labelKey}`)}
                {active && <Check size={14} className="ml-auto" aria-hidden />}
              </DsButton>
            );
          })}
        </PopoverContent>
      </Popover>

      <div className="w-px h-4 bg-[var(--mm-border)] shrink-0" />

      {/* 紧凑弹出式文字色 / 背景色 */}
      <div className="flex items-center gap-0.5 shrink-0" role="group">
        <ColorPalettePopover
          colors={getQuickTextColors(isDark)}
          activeColor={style?.textColor}
          label={t('contextMenu.textColor')}
          icon={<Palette size={15} />}
          onSelect={(color) => applyStylePatch((s) => ({ ...s, textColor: color }))}
          clearLabel={t('contextMenu.clearColor', { defaultValue: '清除颜色' })}
          selectLabel={(color) => t('contextMenu.selectColor', { color, defaultValue: `选择颜色 ${color}` })}
          testId="mm-format-text-color-trigger"
        />
        <ColorPalettePopover
          colors={getQuickBgColors(isDark)}
          activeColor={style?.bgColor}
          label={t('contextMenu.highlight')}
          icon={<Highlighter size={15} />}
          onSelect={(color) => applyStylePatch((s) => ({ ...s, bgColor: color }))}
          clearLabel={t('contextMenu.clearColor', { defaultValue: '清除颜色' })}
          selectLabel={(color) => t('contextMenu.selectColor', { color, defaultValue: `选择颜色 ${color}` })}
          testId="mm-format-bg-color-trigger"
        />
      </div>

      <div className="w-px h-4 bg-[var(--mm-border)] shrink-0" />

      {/* W08 快捷入口：优先级 / 进度 / 超链接 + 待办勾选框 */}
      <div className="flex items-center gap-0.5 shrink-0" role="group" aria-label={t('style.nodeAttributes', { defaultValue: '节点属性' })}>
        <Popover open={w08Open} onOpenChange={setW08Open}>
          <Tooltip disabled={w08Open}>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <DsButton
                  variant="ghost"
                  className={formatBtnClass(hasW08Decoration)}
                  aria-label={t('style.nodeAttributes', { defaultValue: '优先级、进度与超链接' })}
                  aria-expanded={w08Open}
                  data-testid="mm-format-w08-trigger"
                >
                  <Flag className="w-4 h-4" />
                </DsButton>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t('style.nodeAttributes', { defaultValue: '优先级、进度与超链接' })}
            </TooltipContent>
          </Tooltip>
          <PopoverContent
            align="center"
            sideOffset={8}
            className="mindmap-container mm-format-popover w-64 p-2.5 space-y-2.5 rounded-[var(--mm-radius-popup,8px)] border border-[var(--mm-border)] bg-[var(--mm-bg-elevated)] shadow-[var(--mm-popover-shadow)]"
          >
            {/* 优先级 P1-P6 */}
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-[var(--mm-text-secondary)]">
                {t('style.priority', { defaultValue: '优先级' })}
              </div>
              <div className="flex flex-wrap items-center gap-1" role="group">
                {PRIORITY_LEVELS.map((level) => {
                  const active = projection.priority === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      className={cn(
                        'h-6 min-w-6 px-1.5 rounded text-[11px] font-mono tabular-nums border transition-colors motion-reduce:transition-none',
                        '[@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11',
                        active
                          ? 'border-[var(--mm-primary)] bg-[var(--mm-primary-soft)] text-[var(--mm-primary)] font-semibold'
                          : 'border-[var(--mm-border)] text-[var(--mm-text-secondary)] hover:bg-[var(--mm-bg-hover)]',
                      )}
                      aria-pressed={active}
                      onClick={() =>
                        applyBatchNodeUpdates(() => ({ priority: active ? undefined : level }))
                      }
                      data-testid={`mm-format-priority-${level}`}
                    >
                      P{level}
                    </button>
                  );
                })}
                {projection.priority !== undefined && (
                  <button
                    type="button"
                    className="h-6 px-1.5 rounded text-[11px] text-[var(--mm-text-muted)] hover:bg-[var(--mm-bg-hover)] transition-colors motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11"
                    onClick={() => applyBatchNodeUpdates(() => ({ priority: undefined }))}
                    aria-label={t('style.clearPriority', { defaultValue: '清除优先级' })}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>

            {/* 完成进度 */}
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-[var(--mm-text-secondary)]">
                {t('style.progress', { defaultValue: '完成进度' })}
              </div>
              <div className="flex flex-wrap items-center gap-1" role="group">
                {PROGRESS_STEPS.map((pct) => {
                  const active = projection.progress === pct;
                  return (
                    <button
                      key={pct}
                      type="button"
                      className={cn(
                        'h-6 px-1.5 rounded text-[11px] font-mono tabular-nums border transition-colors motion-reduce:transition-none',
                        '[@media(pointer:coarse)]:min-h-11',
                        active
                          ? 'border-[var(--mm-primary)] bg-[var(--mm-primary-soft)] text-[var(--mm-primary)] font-semibold'
                          : 'border-[var(--mm-border)] text-[var(--mm-text-secondary)] hover:bg-[var(--mm-bg-hover)]',
                      )}
                      aria-pressed={active}
                      onClick={() =>
                        applyBatchNodeUpdates(() => ({ progress: active ? undefined : pct }))
                      }
                      data-testid={`mm-format-progress-${pct}`}
                    >
                      {pct}%
                    </button>
                  );
                })}
                {projection.progress !== undefined && (
                  <button
                    type="button"
                    className="h-6 px-1.5 rounded text-[11px] text-[var(--mm-text-muted)] hover:bg-[var(--mm-bg-hover)] transition-colors motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11"
                    onClick={() => applyBatchNodeUpdates(() => ({ progress: undefined }))}
                    aria-label={t('style.clearProgress', { defaultValue: '清除进度' })}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>

            {/* 超链接 */}
            <div className="space-y-1">
              <label className="flex items-center gap-1 text-[11px] font-medium text-[var(--mm-text-secondary)]">
                <LinkSimple size={12} />
                <span>{t('style.hyperlink', { defaultValue: '超链接' })}</span>
              </label>
              <div className="flex items-center gap-1">
                <input
                  type="url"
                  value={hrefDraft}
                  onChange={(e) => {
                    setHrefDraft(e.target.value);
                    if (hrefInvalid) setHrefInvalid(false);
                  }}
                  onCompositionStart={hrefImeGuard.onCompositionStart}
                  onCompositionEnd={hrefImeGuard.onCompositionEnd}
                  onKeyDown={(e) => {
                    if (hrefImeGuard.isComposingKeyEvent(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleApplyHref();
                    }
                  }}
                  placeholder="https://..."
                  className={cn(
                    'flex-1 min-w-0 h-7 px-2 rounded text-xs bg-[var(--mm-bg)] border text-[var(--mm-text)] outline-none focus:border-[var(--mm-primary)]',
                    '[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:text-base',
                    hrefInvalid ? 'border-[hsl(var(--destructive))]' : 'border-[var(--mm-border)]',
                  )}
                  data-testid="mm-format-href-input"
                />
                <DsButton
                  variant="ghost"
                  className="ds-btn !h-7 px-2 text-xs [@media(pointer:coarse)]:!min-h-11"
                  onClick={handleApplyHref}
                  data-testid="mm-format-href-apply"
                >
                  {t('common:confirm', { defaultValue: '确定' })}
                </DsButton>
              </div>
              {hrefInvalid && (
                <div className="text-[11px] text-[hsl(var(--destructive))]">
                  {t('style.invalidHref', { defaultValue: '请输入有效的 http/https/mailto 链接' })}
                </div>
              )}
            </div>
          </PopoverContent>
        </Popover>

        <Tooltip>
          <TooltipTrigger asChild>
            <DsButton
              variant="ghost"
              className={formatBtnClass(Boolean(style?.showCheckbox))}
              onClick={() => {
                const nextShowCheckbox = style?.showCheckbox ? undefined : true;
                applyStylePatch((s) => ({
                  ...s,
                  showCheckbox: nextShowCheckbox,
                }));
              }}
              aria-pressed={Boolean(style?.showCheckbox)}
              aria-label={t('style.showCheckbox', { defaultValue: '待办勾选框' })}
              data-testid="mm-format-checkbox-toggle"
            >
              <CheckSquare className="w-4 h-4" />
            </DsButton>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t('style.showCheckbox', { defaultValue: '待办勾选框' })}
          </TooltipContent>
        </Tooltip>
      </div>

      <div className="w-px h-4 bg-[var(--mm-border)] shrink-0" />

      {/* 学习动作：归纳总结 } / 投影闪卡 / 导出讲义 */}
      {canAddSummaryBrace && (
        <Tooltip>
          <TooltipTrigger asChild>
            <DsButton
              variant="ghost"
              className={cn(formatBtnClass(false), 'mm-format-summary')}
              onClick={handleAddSummaryBrace}
              aria-label={t('mn5.addSummaryBrace')}
              data-testid="mm-format-add-summary-brace"
            >
              <BracketsCurly className="w-4 h-4" aria-hidden />
            </DsButton>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('mn5.addSummaryBraceHint')}</TooltipContent>
        </Tooltip>
      )}

      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            className={formatBtnClass(allFlashcards)}
            onClick={handleToggleFlashcard}
            aria-pressed={allFlashcards}
            aria-label={t(allFlashcards ? 'mn5.unprojectFlashcard' : 'mn5.projectAsFlashcard')}
            data-testid="mm-format-flashcard-toggle"
          >
            <Cards className="w-4 h-4" aria-hidden />
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {t(allFlashcards ? 'mn5.unprojectFlashcard' : 'mn5.projectAsFlashcard')}
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            disabled={exportingHandout}
            className={formatBtnClass(false)}
            onClick={handleExportHandout}
            aria-label={t('mn5.exportHandout')}
            data-testid="mm-format-export-handout"
          >
            <Article className="w-4 h-4" aria-hidden />
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t('mn5.exportHandoutHint')}</TooltipContent>
      </Tooltip>
      </div>

      {/* AI 扩写 / 总结 + 引用到聊天：固定在滚动区外侧，1440×900 开侧边栏也不被裁剪 */}
      {mindmapId && (
        <div
          className="flex items-center gap-1 shrink-0 pl-1 border-l border-[var(--mm-border)]"
          data-testid="mm-format-ai-pinned"
        >
          <Popover open={aiOpen} onOpenChange={setAiOpen}>
            <Tooltip disabled={aiOpen}>
              <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                  <DsButton
                    variant="ghost"
                    className={formatPillBtnClass(aiOpen)}
                    aria-label={t('ai.quickActions', { defaultValue: 'AI 扩写/总结' })}
                    aria-expanded={aiOpen}
                    data-testid="mm-format-ai-trigger"
                  >
                    <Sparkle className="w-3.5 h-3.5 text-[var(--mm-primary)]" />
                    <span className="mm-format-pill-label">{t('ai.label', { defaultValue: 'AI' })}</span>
                  </DsButton>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t('ai.quickActions', { defaultValue: 'AI 扩写/总结' })}
              </TooltipContent>
            </Tooltip>
            <PopoverContent
              align="end"
              sideOffset={8}
              className="mindmap-container mm-format-popover w-40 p-1 rounded-[var(--mm-radius-popup,8px)] border border-[var(--mm-border)] bg-[var(--mm-bg-elevated)] shadow-[var(--mm-popover-shadow)]"
            >
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-[var(--mm-radius-control,5px)] px-2.5 py-1.5 text-xs text-[var(--mm-text)] hover:bg-[var(--mm-bg-hover)] transition-colors motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11"
                onClick={() => handleAiAction('expand')}
                data-testid="mm-format-ai-expand"
              >
                <TreeStructure size={13} className="text-[var(--mm-primary)] shrink-0" />
                <span>{t('ai.expand', { defaultValue: 'AI 扩写' })}</span>
              </button>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-[var(--mm-radius-control,5px)] px-2.5 py-1.5 text-xs text-[var(--mm-text)] hover:bg-[var(--mm-bg-hover)] transition-colors motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11"
                onClick={() => handleAiAction('summarize')}
                data-testid="mm-format-ai-summarize"
              >
                <ListBullets size={13} className="text-[var(--mm-primary)] shrink-0" />
                <span>{t('ai.summarize', { defaultValue: 'AI 总结' })}</span>
              </button>
            </PopoverContent>
          </Popover>

          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                className={formatBtnClass(false)}
                onClick={handleAddAsContext}
                aria-label={t('toolbar.quoteToChat', { defaultValue: '引用到 AI 对话' })}
              >
                <Quotes className="w-4 h-4" />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t('toolbar.quoteToChat', { defaultValue: '引用到 AI 对话' })}
            </TooltipContent>
          </Tooltip>
        </div>
      )}
    </div>
  );
};
