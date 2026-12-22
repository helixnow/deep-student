/**
 * 逐句详解视图 — 将行内标注展开为卡片式详解
 * 每个错误/替换/删除/亮点标注显示：分类标签 + 原文 → 修改 + 详细解释
 *
 * 交互契约（与 GradingStreamRenderer 联动）：
 * - marker 身份 = 完整 markers 数组的原始下标
 * - 点击卡片 onMarkerSelect(原始下标)，再次点击取消（null）
 * - activeMarkerIndex 匹配时卡片高亮并 scrollIntoView({ block: 'nearest' })
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import type { StreamingMarker } from '@/essay-grading/streamingMarkerParser';
import { buildSuggestionChange, type SuggestionChange } from '@/essay-grading/suggestionAnchors';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { getErrorMessage } from '@/utils/errorUtils';
import { isSuggestionErr } from './StreamingAnnotatedText';
import { EssayExcerpt, useEssaySelectionGuard } from './EssayText';
import {
  Warning,
  ArrowRight,
  Trash,
  Pen,
  Plus,
  Copy,
  Check,
  ListChecks,
  ArrowCounterClockwise,
  ChatCircleText,
} from '@phosphor-icons/react';
import type { Icon } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';

interface SentenceDetailViewProps {
  markers: StreamingMarker[];
  className?: string;
  /** 当前选中标注的原始下标（markers 数组下标），null 表示无选中 */
  activeMarkerIndex?: number | null;
  /** 选中/取消选中标注（传原始下标，取消传 null） */
  onMarkerSelect?: (index: number | null) => void;
  /** 采纳单条修改建议（落回原文） */
  onApplySuggestion?: (change: SuggestionChange) => void;
  /** 撤销已采纳的单条修改建议 */
  onUndoSuggestion?: (change: SuggestionChange) => void;
  /** 当前轮已采纳建议的 key 集合 */
  appliedSuggestionKeys?: ReadonlySet<string>;
  /** 顶栏单行句子批注筛选（仅在逐句详解激活时生效） */
  markerFilter?: 'all' | 'errors' | 'suggestions' | 'highlights';
  /** 外层已提供单行筛选条时隐藏内部重复分组跳转胶囊 */
  hideGroupJumpBar?: boolean;
  markerIndexOffset?: never;
}

/** 语义色徽章 — 与行内批注色系一致：错误 destructive、建议 warning、亮点 success */
const BADGE_ERROR = 'bg-destructive/10 text-destructive border-destructive/20';
const BADGE_SUGGESTION = 'bg-warning/10 text-warning border-warning/20';
const BADGE_HIGHLIGHT = 'bg-success/10 text-success border-success/20';

const getErrBadgeStyle = (marker: StreamingMarker): string =>
  isSuggestionErr(marker) ? BADGE_SUGGESTION : BADGE_ERROR;

/** 非 err 标记类型 → badge 配置 */
const MARKER_BADGE_CONFIG: Partial<Record<StreamingMarker['type'], { icon: Icon; i18nKey: string; style: string }>> = {
  del: { icon: Trash, i18nKey: 'essay_grading:markers.delete', style: BADGE_ERROR },
  replace: { icon: Pen, i18nKey: 'essay_grading:markers.replace', style: BADGE_SUGGESTION },
  ins: { icon: Plus, i18nKey: 'essay_grading:markers.insert', style: BADGE_SUGGESTION },
  note: { icon: Warning, i18nKey: 'essay_grading:markers.note', style: BADGE_SUGGESTION },
  good: { icon: Check, i18nKey: 'essay_grading:markers.good', style: BADGE_HIGHLIGHT },
};

type GroupId = 'errors' | 'suggestions' | 'highlights';

/** 与 StreamingAnnotatedText 筛选语义一致：偏建议的 err 子类型归入建议组 */
export const groupOfMarker = (marker: StreamingMarker): GroupId | null => {
  switch (marker.type) {
    case 'del':
      return 'errors';
    case 'err':
      return isSuggestionErr(marker) ? 'suggestions' : 'errors';
    case 'replace':
    case 'ins':
    case 'note':
      return 'suggestions';
    case 'good':
      return 'highlights';
    default:
      return null;
  }
};

const GROUP_ORDER: GroupId[] = ['errors', 'suggestions', 'highlights'];

interface IndexedMarker {
  marker: StreamingMarker;
  /** markers 数组的原始下标（跨代理身份契约） */
  originalIndex: number;
  /** 原文阅读顺序全局序号（#1, #2...） */
  globalNumber: number;
  /** 所属原文段落号（1-based，¶1, ¶2...） */
  paragraphNumber: number;
}

/** 常显复制按钮 + 就地"已复制"反馈 */
const InlineCopyButton: React.FC<{ text: string; label: string; copiedLabel: string }> = ({
  text,
  label,
  copiedLabel,
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await copyTextToClipboard(text);
      if (!mountedRef.current) return;
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error));
    }
  };

  return (
    <DsButton
      variant="ghost"
      size="sm"
      aria-label={copied ? copiedLabel : label}
      onClick={(e) => { void handleCopy(e); }}
      className={cn(
        'px-1.5 ml-auto shrink-0 gap-1 transition-colors duration-200 motion-reduce:transition-none',
        copied
          ? 'text-success hover:text-success'
          : 'text-muted-foreground hover:text-foreground'
      )}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
      <span>{copied ? copiedLabel : label}</span>
    </DsButton>
  );
};

/** 渲染标记卡片的内容区（纯展示，不含可点击按钮，避免 nested interactive controls） */
const MarkerContent: React.FC<{ marker: StreamingMarker }> = ({ marker }) => {
  switch (marker.type) {
    case 'replace':
      return (
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-2 text-sm essay-detail-change">
          <span className="max-w-full break-words text-destructive line-through decoration-destructive/50 bg-destructive/[0.05] px-1 rounded-sm"><EssayExcerpt text={marker.oldText} /></span>
          <ArrowRight size={15} className="text-muted-foreground/40 shrink-0 mt-0.5" />
          <span className="max-w-full break-words text-warning font-medium bg-warning/[0.08] px-1 rounded-sm"><EssayExcerpt text={marker.newText} /></span>
        </div>
      );
    case 'del':
      return (
        <div className="text-sm break-words">
          <span className="inline-block max-w-full text-destructive line-through decoration-destructive/50 bg-destructive/[0.05] px-1 rounded-sm"><EssayExcerpt text={marker.content} /></span>
        </div>
      );
    case 'ins':
      return (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="max-w-full break-words text-warning bg-warning/[0.08] px-1 rounded-sm"><EssayExcerpt text={marker.content} /></span>
        </div>
      );
    case 'err':
      return (
        <div className="text-sm">
          <span
            className={cn(
              'underline decoration-wavy underline-offset-4',
              isSuggestionErr(marker)
                ? 'text-warning decoration-warning/60'
                : 'text-destructive decoration-destructive/50'
            )}
          >
            <EssayExcerpt text={marker.content} />
          </span>
        </div>
      );
    case 'note':
      return (
        <div className="text-sm text-warning border-b border-dashed border-warning/70 w-fit max-w-full">
          <EssayExcerpt text={marker.content} />
        </div>
      );
    case 'good':
      return (
        <div className="text-sm">
          <span className="inline-block max-w-full text-success bg-success/[0.08] rounded-sm px-1">
            <EssayExcerpt text={marker.content} />
          </span>
        </div>
      );
    default:
      return null;
  }
};

export const SentenceDetailView: React.FC<SentenceDetailViewProps> = ({
  markers,
  className,
  activeMarkerIndex,
  onMarkerSelect,
  onApplySuggestion,
  onUndoSuggestion,
  appliedSuggestionKeys,
  markerFilter = 'all',
  hideGroupJumpBar = false,
}) => {
  const { t } = useTranslation(['essay_grading']);
  const selectionGuard = useEssaySelectionGuard();
  const cardRefs = useRef(new Map<number, HTMLDivElement>());
  const groupRefs = useRef(new Map<GroupId, HTMLDivElement>());

  // 保留原始下标作为身份（跨代理契约），同时计算全篇段落号与阅读顺序号，过滤空标记
  const grouped = useMemo(() => {
    let currentParagraph = 1;
    let hasPrecedingContentInParagraph = false;
    let seq = 0;
    const indexed: IndexedMarker[] = [];

    markers.forEach((marker, originalIndex) => {
      if (marker.type === 'text' || marker.type === 'pending') {
        const parts = marker.content.split(/\n+/);
        parts.forEach((part, segIdx) => {
          if (segIdx > 0 && hasPrecedingContentInParagraph) {
            currentParagraph += 1;
            hasPrecedingContentInParagraph = false;
          }
          if (part.length > 0) {
            hasPrecedingContentInParagraph = true;
          }
        });
        return;
      }
      hasPrecedingContentInParagraph = true;
      const hasBody =
        marker.type === 'replace'
          ? Boolean(marker.oldText?.trim() || marker.newText?.trim())
          : Boolean(marker.content?.trim());
      if (!hasBody) return;
      seq += 1;
      indexed.push({
        marker,
        originalIndex,
        globalNumber: seq,
        paragraphNumber: currentParagraph,
      });
    });

    const byGroup = new Map<GroupId, IndexedMarker[]>();
    for (const item of indexed) {
      const group = groupOfMarker(item.marker);
      if (!group) continue;
      const list = byGroup.get(group) ?? [];
      list.push(item);
      byGroup.set(group, list);
    }
    return { indexed, byGroup, totalParagraphs: currentParagraph };
  }, [markers]);

  // 选中项变化时滚动到可见区域
  useEffect(() => {
    if (activeMarkerIndex == null) return;
    const reduceMotion = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    cardRefs.current.get(activeMarkerIndex)?.scrollIntoView?.({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [activeMarkerIndex]);

  const visibleGroups = useMemo(
    () => (markerFilter === 'all' ? GROUP_ORDER : GROUP_ORDER.filter((group) => group === markerFilter)),
    [markerFilter],
  );
  const hasVisibleGroupItems = visibleGroups.some((group) => (grouped.byGroup.get(group)?.length ?? 0) > 0);

  if (grouped.indexed.length === 0 || !hasVisibleGroupItems) {
    return (
      <div className={cn('flex flex-col items-center justify-center py-16 gap-2 select-none', className)}>
        <ListChecks size={28} className="text-muted-foreground/30" />
        <div className="text-sm font-medium text-muted-foreground/70">
          {t('essay_grading:sections.no_corrections')}
        </div>
        <div className="text-xs text-muted-foreground/45">
          {t('essay_grading:sections.no_corrections_desc')}
        </div>
      </div>
    );
  }

  const scrollToGroup = (group: GroupId) => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    groupRefs.current.get(group)?.scrollIntoView?.({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
  };

  const handleCardClick = (originalIndex: number) => {
    if (!onMarkerSelect) return;
    onMarkerSelect(activeMarkerIndex === originalIndex ? null : originalIndex);
  };

  return (
    <div className={cn('essay-annotations space-y-5', className)}>
      {/* 分组摘要头：仅在外层未提供单行筛选条时展示，避免双层筛选重叠 */}
      {!hideGroupJumpBar && (
        <div data-wb-blur-surface className="flex items-center gap-1.5 flex-wrap sticky top-0 z-10 -mx-1 px-1 py-1.5 bg-background/95 backdrop-blur-sm">
          {GROUP_ORDER.map((group) => {
            const items = grouped.byGroup.get(group);
            if (!items || items.length === 0) return null;
            return (
              <DsButton
                key={group}
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => scrollToGroup(group)}
                className="gap-1.5 rounded-full border border-border/40 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <span>{t(`essay_grading:legend.filter_${group}`)}</span>
                <span className="tabular-nums font-medium">{items.length}</span>
              </DsButton>
            );
          })}
        </div>
      )}

      {visibleGroups.map((group) => {
        const items = grouped.byGroup.get(group);
        if (!items || items.length === 0) return null;
        return (
          <div
            key={group}
            ref={(el) => {
              if (el) groupRefs.current.set(group, el);
              else groupRefs.current.delete(group);
            }}
            className="space-y-2 scroll-mt-10"
          >
            {/* 分组标题 */}
            <div className="flex items-center gap-2 px-1 pt-0.5">
              <span className="text-xs font-medium text-muted-foreground/75 uppercase tracking-wide">
                {t(`essay_grading:legend.filter_${group}`)}
              </span>
              <span className="text-xs font-mono text-muted-foreground/45 tabular-nums">{items.length}</span>
            </div>

            {/* 拍平三层评语套娃框：同一分组共用单层细线分割表面，条目为扁平行 */}
            <div className="divide-y divide-border/30 overflow-hidden rounded-xl border border-border/35 bg-card/30">
              {items.map(({ marker, originalIndex, globalNumber, paragraphNumber }) => {
                const isActive = activeMarkerIndex === originalIndex;
                const applyChange = buildSuggestionChange(markers, originalIndex);
                const isApplied = Boolean(applyChange?.key && appliedSuggestionKeys?.has(applyChange.key));
                const originalText = marker.type === 'replace' ? marker.oldText : marker.content;
                const suggestionText =
                  marker.type === 'replace'
                    ? marker.newText
                    : marker.type === 'err'
                      ? (marker.newText ?? applyChange?.replacement)
                      : undefined;
                const explanation = marker.explanation || marker.reason || marker.comment;
                const badgeLabel = marker.type === 'err'
                  ? t(`essay_grading:markers.error.${marker.errorType ?? 'grammar'}`, {
                      defaultValue: marker.errorType ?? 'grammar',
                    })
                  : MARKER_BADGE_CONFIG[marker.type]
                    ? t(MARKER_BADGE_CONFIG[marker.type]!.i18nKey)
                    : '';
                const anchorText = grouped.totalParagraphs > 1
                  ? `#${globalNumber} · ¶${paragraphNumber}`
                  : `#${globalNumber}`;
                const handleAskAi = (e: React.MouseEvent) => {
                  e.stopPropagation();
                  const parts: string[] = [];
                  if (badgeLabel) parts.push(`【${badgeLabel}】`);
                  if (originalText) parts.push(`原文：「${originalText}」`);
                  if (suggestionText) parts.push(`建议：「${suggestionText}」`);
                  if (explanation) parts.push(`批注说明：${explanation}`);
                  const prompt = t('essay_grading:annotation_card.ask_ai_prompt', {
                    context: parts.join('\n'),
                    defaultValue: `请帮我深入讲解这处作文批注，并给出 2 个地道替换例句：\n${parts.join('\n')}`,
                  });
                  dispatchAppEvent(APP_EVENTS.PREFILL_CHAT_INPUT, {
                    content: prompt,
                    autoSend: false,
                  });
                  dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'chat-v2' });
                };
                return (
                  <div
                    key={originalIndex}
                    ref={(el) => {
                      if (el) cardRefs.current.set(originalIndex, el);
                      else cardRefs.current.delete(originalIndex);
                    }}
                    className={cn(
                      'px-4 py-3 scroll-mt-12 transition-colors duration-150 motion-reduce:transition-none',
                      isActive
                        ? 'bg-primary/[0.06] shadow-[inset_2px_0_0_hsl(var(--primary))]'
                        : 'bg-transparent',
                      onMarkerSelect && !isActive && 'hover:bg-foreground/[0.025]',
                    )}
                  >
                    <div
                      {...selectionGuard}
                      role={onMarkerSelect ? 'button' : undefined}
                      tabIndex={onMarkerSelect ? 0 : undefined}
                      aria-pressed={onMarkerSelect ? isActive : undefined}
                      onClick={() => handleCardClick(originalIndex)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (onMarkerSelect && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          handleCardClick(originalIndex);
                        }
                      }}
                      className={cn(onMarkerSelect && 'cursor-pointer focus-visible:outline-primary')}
                    >
                      {/* 条目头部：原文段落锚点 (#M · ¶P) + 轻量语义标签 */}
                      <div className="flex flex-wrap items-center gap-2 mb-1.5">
                        <span className="font-mono text-2xs tabular-nums text-muted-foreground select-none">
                          {anchorText}
                        </span>
                        {marker.type === 'err' ? (
                          <span className={cn(
                            'px-1.5 py-0.5 text-2xs font-medium rounded',
                            getErrBadgeStyle(marker)
                          )}>
                            {badgeLabel}
                          </span>
                        ) : MARKER_BADGE_CONFIG[marker.type] ? (() => {
                          const cfg = MARKER_BADGE_CONFIG[marker.type]!;
                          const BadgeIcon = cfg.icon;
                          return (
                            <span className={cn('inline-flex items-center gap-1 px-1.5 py-0.5 text-2xs font-medium rounded', cfg.style)}>
                              <BadgeIcon size={11} />
                              {badgeLabel}
                            </span>
                          );
                        })() : null}
                      </div>

                      {/* 条目内容 */}
                      <div className="essay-detail-body space-y-1.5">
                        <MarkerContent marker={marker} />
                        {marker.type === 'err' && suggestionText && (
                          <div className="flex flex-wrap items-center gap-1.5 text-xs">
                            <span className="text-muted-foreground/60">{t('essay_grading:annotation_card.suggestion')}</span>
                            <ArrowRight size={12} className="text-muted-foreground/40 shrink-0" />
                            <span className="min-w-0 max-w-full font-medium text-warning bg-warning/[0.08] px-1.5 py-0.5 rounded-sm">
                              <EssayExcerpt text={suggestionText} />
                            </span>
                          </div>
                        )}

                        {/* 详细解释：无重复内嵌边框，依靠排版层级呼吸 */}
                        {explanation && (
                          <div className="text-sm text-muted-foreground leading-relaxed pt-0.5">
                            <EssayExcerpt text={explanation} />
                          </div>
                        )}
                      </div>
                    </div>

                    {/* 操作栏：与可点击主体平级，避免 button 嵌套在 role="button" 内 */}
                    <div className="flex flex-wrap items-center justify-end gap-1 pt-1.5">
                      {((marker.type === 'replace' && marker.newText) || (marker.type === 'ins' && marker.content)) && (
                        <InlineCopyButton
                          text={marker.type === 'replace' ? marker.newText : marker.content}
                          label={t('common:copy')}
                          copiedLabel={t('essay_grading:sections.copied')}
                        />
                      )}
                      {applyChange && onApplySuggestion && (
                        isApplied ? (
                          <>
                            <span className="inline-flex items-center gap-1 px-2 text-xs text-success select-none">
                              <Check size={12} weight="bold" />
                              {t('essay_grading:markers.applied')}
                            </span>
                            {onUndoSuggestion && (
                              <DsButton
                                variant="ghost"
                                size="sm"
                                onClick={() => onUndoSuggestion(applyChange)}
                                className="gap-1 px-2 text-muted-foreground hover:text-foreground"
                              >
                                <ArrowCounterClockwise size={12} />
                                {t('essay_grading:markers.undo')}
                              </DsButton>
                            )}
                          </>
                        ) : (
                          <DsButton
                            variant="ghost"
                            size="sm"
                            onClick={() => onApplySuggestion(applyChange)}
                            className="gap-1 px-2 bg-primary/10 text-primary hover:bg-primary/15"
                          >
                            <Check size={12} />
                            {t('essay_grading:markers.apply')}
                          </DsButton>
                        )
                      )}
                      <DsButton
                        variant="ghost"
                        size="sm"
                        data-testid="annotation-ask-ai"
                        onClick={handleAskAi}
                        className="gap-1 px-2 text-muted-foreground hover:text-primary hover:bg-primary/10"
                      >
                        <ChatCircleText size={12} />
                        {t('essay_grading:annotation_card.ask_ai', { defaultValue: '追问 AI' })}
                      </DsButton>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
};
