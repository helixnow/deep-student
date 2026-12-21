/**
 * PDF 侧栏批注面板（0824 Wave2-B r5「SOTA-PDF」）
 *
 * 从 EnhancedPdfViewer 内联的 renderHighlightList 独立出来的批注 tab 内容，
 * 桌面侧栏与移动全屏子屏共用。在原「列表 + 跳页 + 删除」之上补齐：
 * - S5：颜色 chips + 文本过滤（纯前端列表过滤，逻辑在 pdfAnnotationList）
 * - S1：点击批注项经 onSelectHighlight 精确定位到高亮块（滚动 + 闪烁，
 *   由 viewer 侧 focusHighlight 实现——面板不碰页面 DOM）
 * - S2：「导出为笔记」把当前（筛选后）批注按页分组汇总成 Markdown，
 *   走共享 useSaveAsNoteFlow 选目录落库；来源行带 pdfref:// 回链（S4），
 *   在笔记里点击即可跳回原 PDF 对应页
 *
 * 本组件由 viewer React.lazy 挂载（与 PdfSelectionActions 同一纪律）：
 * shared/notes → FolderPickerDialog 链路不进 PDF 主 chunk。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Export, Highlighter, NotePencil, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import { cn } from '@/utils/cn';
import { Input } from '@/components/ui/shad/Input';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { SaveAsNoteFolderPicker, useSaveAsNoteFlow } from '@/shared/notes';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { resolveHighlightSemanticKey } from '../pdfAcademicText';
import {
  buildAnnotationSummaryMarkdown,
  collectHighlightColors,
  filterHighlights,
  resourceIdFromDstuPath,
  sortHighlightsForList,
  type AnnotationHighlight,
} from '../pdfAnnotationList';

export interface PdfAnnotationsPanelProps {
  highlights: AnnotationHighlight[];
  /** 人类可读文件名（导出笔记标题与来源行用），不是 DSTU 资源 ID */
  fileName?: string;
  /** DSTU 资源路径（末段为 sourceId）；缺省时导出来源行降级为纯文本、无回链 */
  resourcePath?: string;
  /** 点击批注项：viewer 侧跳页 + 精确定位闪烁；移动端由 viewer 包一层关面板 */
  onSelectHighlight: (highlight: AnnotationHighlight) => void;
  onRemoveHighlight: (id: string) => void;
  /** 当前 PDF 会话中的未提交草稿，跨侧栏切换保留。 */
  commentDrafts?: Map<string, string>;
  failedComments?: ReadonlyMap<string, string>;
  onDismissFailedComment?: (id: string) => void;
  onUpdateHighlightComment?: (id: string, comment: string) => void;
}

function RemovedCommentDraft({ text }: { text: string }) {
  const { t } = useTranslation('pdf');
  const [status, setStatus] = useState<'copying' | 'copied' | 'copy_failed' | null>(null);
  const copy = async () => {
    setStatus('copying');
    try {
      setStatus(await copyTextToClipboard(text) ? 'copied' : 'copy_failed');
    } catch {
      setStatus('copy_failed');
    }
  };
  return (
    <div className="min-w-0 shrink-0 rounded-md bg-muted/50 p-2 text-xs">
      <label className="block">
        <span role="status">{t('pdf:annotations.removed_draft')}</span>
        <textarea readOnly rows={3} value={text} className="ds-highlight-note-textarea mt-1.5" />
      </label>
      <div className="ds-highlight-note-actions mt-1 flex-wrap">
        <span role="status" className="min-w-0">
          {status === 'copied' && t('pdf:selection.copied')}
          {status === 'copy_failed' && t('pdf:selection.copy_failed')}
        </span>
        <DsButton size="sm" variant="outline" onClick={copy} disabled={status === 'copying'}>
          {t('pdf:selection.copy')}
        </DsButton>
      </div>
    </div>
  );
}

export const PdfAnnotationsPanel: React.FC<PdfAnnotationsPanelProps> = ({
  highlights,
  fileName,
  resourcePath,
  onSelectHighlight,
  onRemoveHighlight,
  onUpdateHighlightComment,
  commentDrafts,
  failedComments,
  onDismissFailedComment,
}) => {
  const { t } = useTranslation(['pdf', 'common']);
  const [query, setQuery] = useState('');
  const [activeColors, setActiveColors] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const drafts = useMemo(() => commentDrafts ?? new Map<string, string>(), [commentDrafts, resourcePath]);
  const [, refreshDraft] = React.useReducer((revision: number) => revision + 1, 0);

  const prevResourcePathRef = useRef(resourcePath);
  useEffect(() => {
    if (prevResourcePathRef.current === resourcePath) return;
    prevResourcePathRef.current = resourcePath;
    setQuery('');
    setActiveColors([]);
    setEditingId(null);
  }, [resourcePath]);

  const sorted = useMemo(() => sortHighlightsForList(highlights), [highlights]);
  const colors = useMemo(() => collectHighlightColors(sorted), [sorted]);
  useEffect(() => {
    setActiveColors((prev) => {
      const remaining = prev.filter((color) => colors.some((c) => c.toLowerCase() === color.toLowerCase()));
      return remaining.length === prev.length ? prev : remaining;
    });
  }, [colors]);
  const visible = useMemo(
    () => filterHighlights(sorted, { colors: activeColors, query }),
    [sorted, activeColors, query],
  );

  const getColorLabel = useCallback(
    (color: string) => {
      const semantic = resolveHighlightSemanticKey(color);
      if (semantic) {
        return t(`pdf:annotations.semantic_${semantic}`);
      }
      return t('pdf:annotations.color_chip', { color });
    },
    [t],
  );

  const beginEditComment = useCallback((hl: AnnotationHighlight) => {
    setEditingId(hl.id);
  }, []);

  const clearDraft = (id: string) => {
    drafts.delete(id);
    onDismissFailedComment?.(id);
    setEditingId(null);
  };
  const cancelEditComment = () => {
    if (editingId) clearDraft(editingId);
  };

  const toggleColor = useCallback((color: string) => {
    setActiveColors((prev) => {
      const key = color.toLowerCase();
      return prev.some((c) => c.toLowerCase() === key)
        ? prev.filter((c) => c.toLowerCase() !== key)
        : [...prev, color];
    });
  }, []);

  // 导出为笔记：当前筛选结果按页分组 → Markdown（来源行带 pdfref:// 回链）
  // → 共享目录选择流程（与划词「保存为笔记」同一落库路径，绝不直写根目录）
  const saveAsNoteFlow = useSaveAsNoteFlow({ openSource: 'pdf-annotations' });
  const startSaveAsNote = saveAsNoteFlow.start;
  const handleExport = useCallback(() => {
    const content = buildAnnotationSummaryMarkdown({
      highlights: visible,
      sourceId: resourceIdFromDstuPath(resourcePath),
      labels: {
        pageHeading: (page) => t('pdf:toolbar.page', { page }),
        sourceLine: (page) =>
          fileName
            ? t('pdf:selection.note_source', { name: fileName, page })
            : t('pdf:toolbar.page', { page }),
        commentPrefix: t('pdf:annotations.comment_prefix'),
      },
    });
    if (!content) return;
    startSaveAsNote({
      content,
      title: fileName
        ? t('pdf:annotations.summary_title', { name: fileName })
        : t('pdf:annotations.summary_title_fallback'),
    });
  }, [visible, resourcePath, fileName, startSaveAsNote, t]);

  const hasAnyHighlights = sorted.length > 0;
  // These session maps are mutated in place. Prefer the latest typed value,
  // including an explicit clear, and never treat a filtered row as deleted.
  const removedDrafts = new Map(failedComments);
  drafts.forEach((text, id) => removedDrafts.set(id, text));
  if (removedDrafts.size) {
    for (const hl of sorted) removedDrafts.delete(hl.id);
    for (const [id, text] of removedDrafts) if (!text.trim()) removedDrafts.delete(id);
  }

  return (
    <div className="ds-annotations-panel">
      {hasAnyHighlights && (
        <div className="ds-annotations-toolbar border-b border-border/35 pb-2">
          <Input
            type="search"
            className="ds-annotations-filter-input [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!text-base"
            placeholder={t('pdf:annotations.filter_placeholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t('pdf:annotations.filter_placeholder')}
          />
          <div className="ds-annotations-toolbar-row">
            {colors.length > 1 && (
              <div
                className="ds-annotations-color-chips"
                role="group"
                aria-label={t('pdf:annotations.filter_by_color')}
              >
                {colors.map((color) => {
                  const active = activeColors.some(
                    (c) => c.toLowerCase() === color.toLowerCase(),
                  );
                  const chipLabel = getColorLabel(color);
                  return (
                    <DsButton
                      key={color.toLowerCase()}
                      variant="ghost"
                      size="icon"
                      iconOnly
                      className={cn(
                        'ds-annotations-color-chip !h-4 !w-4 !rounded-full !min-h-0 !min-w-0 !p-0',
                        coarseHitClassFor24,
                        active && 'active',
                      )}
                      style={{ backgroundColor: color }}
                      onClick={() => toggleColor(color)}
                      aria-pressed={active}
                      aria-label={chipLabel}
                      title={chipLabel}
                    />
                  );
                })}
                {activeColors.length === 1 && (
                  <span className="text-2xs text-muted-foreground truncate max-w-[84px]">
                    {getColorLabel(activeColors[0]!)}
                  </span>
                )}
              </div>
            )}
            <DsButton
              variant="ghost"
              size="sm"
              className="ds-annotations-export gap-1.5 font-mono tabular-nums"
              onClick={handleExport}
              disabled={visible.length === 0 || saveAsNoteFlow.isSaving}
              title={t('pdf:annotations.export_hint')}
            >
              <Export size={14} />
              {t('pdf:annotations.export', { num: visible.length })}
            </DsButton>
          </div>
        </div>
      )}

      <CustomScrollArea
        className="ds-highlights-list"
        viewportClassName="ds-highlights-list-viewport"
      >
        {Array.from(removedDrafts, ([id, text]) => (
          <RemovedCommentDraft key={`${resourcePath}:${id}`} text={text} />
        ))}
        {!hasAnyHighlights ? removedDrafts.size ? null : (
          <div className="ds-bookmarks-empty">
            <Highlighter size={24} className="ds-bookmarks-empty-icon" />
            <p>{t('pdf:toolbar.no_highlights')}</p>
            <p className="ds-bookmarks-empty-hint">{t('pdf:toolbar.no_highlights_hint')}</p>
          </div>
        ) : visible.length === 0 ? (
          <div className="ds-bookmarks-empty">
            <Highlighter size={24} className="ds-bookmarks-empty-icon" />
            <p role="status">{t('pdf:annotations.no_filter_match')}</p>
            <DsButton size="sm" variant="ghost" onClick={() => { setQuery(''); setActiveColors([]); }}>
              {t('pdf:annotations.clear_filters')}
            </DsButton>
          </div>
        ) : (
          visible.map((hl) => {
            const semanticKey = resolveHighlightSemanticKey(hl.color);
            const isEditing = editingId === hl.id;
            const hasComment = Boolean(hl.comment?.trim());
            const failed = failedComments?.has(hl.id);
            const draftComment = drafts.get(hl.id) ?? failedComments?.get(hl.id) ?? hl.comment ?? '';
            const commitEditComment = (id: string) => {
              onUpdateHighlightComment?.(id, draftComment.trim());
              clearDraft(id);
            };
            return (
              <div
                key={hl.id}
                className="ds-highlight-item transition-colors"
                style={{ borderLeftColor: hl.color }}
                onClick={() => {
                  if (!isEditing) onSelectHighlight(hl);
                }}
                title={t('pdf:annotations.locate', { page: hl.pageIndex })}
              >
                <div className="ds-highlight-content">
                  {isEditing ? <div className="ds-highlight-text">{hl.text}</div> : (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      className="!block !h-auto !min-h-0 w-full !whitespace-normal !p-0 text-left"
                      aria-label={`${t('pdf:annotations.locate', { page: hl.pageIndex })} · ${hl.text}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectHighlight(hl);
                      }}
                    >
                      <span className="ds-highlight-text">{hl.text}</span>
                    </DsButton>
                  )}
                  {failed && (
                    <div className="text-xs text-destructive" role="alert">
                      {t('pdf:annotations.draft_kept')}
                      {!isEditing && (
                        <DsButton size="sm" variant="ghost" onClick={(event) => {
                          event.stopPropagation();
                          beginEditComment(hl);
                        }}>{t('pdf:annotations.reopen_draft')}</DsButton>
                      )}
                      {isEditing && hasComment && hl.comment !== draftComment && (
                        <p className="whitespace-pre-wrap break-words text-foreground">{hl.comment}</p>
                      )}
                    </div>
                  )}
                  {isEditing ? (
                    <div
                      className="ds-highlight-note-editor mt-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <textarea
                        rows={2}
                        value={draftComment}
                        onChange={(e) => {
                          drafts.set(hl.id, e.target.value);
                          refreshDraft();
                        }}
                        onKeyDown={(e) => {
                          if (isComposingKeyEvent(e)) return;
                          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault();
                            e.stopPropagation();
                            commitEditComment(hl.id);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelEditComment();
                          }
                        }}
                        aria-label={t('pdf:annotations.edit_note')}
                        placeholder={t('pdf:annotations.note_placeholder')}
                        className="ds-highlight-note-textarea [@media(pointer:coarse)]:!text-base"
                        autoFocus
                      />
                      <div className="ds-highlight-note-actions">
                        <DsButton
                          variant="ghost"
                          size="sm"
                          className="!h-6 !px-2 text-xs"
                          onClick={cancelEditComment}
                        >
                          {t('pdf:annotations.cancel_note')}
                        </DsButton>
                        <DsButton
                          variant="primary"
                          size="sm"
                          className="!h-6 !px-2.5 text-xs"
                          onClick={() => commitEditComment(hl.id)}
                        >
                          {t('pdf:annotations.save_note')}
                        </DsButton>
                      </div>
                    </div>
                  ) : hasComment ? (
                    <div
                      className="ds-highlight-comment"
                      onClick={(e) => {
                        if (!onUpdateHighlightComment) return;
                        e.stopPropagation();
                        beginEditComment(hl);
                      }}
                    >
                      {hl.comment}
                    </div>
                  ) : null}
                  <div className="ds-highlight-meta font-mono tabular-nums">
                    <span>{t('pdf:toolbar.page', { page: hl.pageIndex })}</span>
                    {semanticKey && (
                      <span className="ds-highlight-semantic-tag font-sans">
                        · {t(`pdf:annotations.semantic_${semanticKey}`)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="ds-highlight-actions">
                  {onUpdateHighlightComment && !isEditing && (
                    <DsButton
                      variant="ghost"
                      size="icon"
                      iconOnly
                      className="ds-highlight-edit"
                      onClick={(e) => {
                        e.stopPropagation();
                        beginEditComment(hl);
                      }}
                      title={
                        hasComment
                          ? t('pdf:annotations.edit_note')
                          : t('pdf:annotations.add_note')
                      }
                      aria-label={
                        hasComment
                          ? t('pdf:annotations.edit_note')
                          : t('pdf:annotations.add_note')
                      }
                    >
                      <NotePencil size={12} />
                    </DsButton>
                  )}
                  <DsButton
                    variant="ghost"
                    size="icon"
                    iconOnly
                    className="ds-highlight-delete"
                    onClick={(e) => {
                      e.stopPropagation();
                      drafts.delete(hl.id);
                      onDismissFailedComment?.(hl.id);
                      onRemoveHighlight(hl.id);
                    }}
                    title={t('pdf:toolbar.delete_highlight')}
                    aria-label={t('pdf:a11y.delete')}
                  >
                    <X size={12} />
                  </DsButton>
                </div>
              </div>
            );
          })
        )}
      </CustomScrollArea>

      <SaveAsNoteFolderPicker {...saveAsNoteFlow.pickerProps} />
    </div>
  );
};

export default PdfAnnotationsPanel;
