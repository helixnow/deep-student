import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowsDownUp,
  CalendarCheck,
  CaretDown,
  CaretRight,
  CaretUp,
  Check,
  ClockCountdown,
  FolderSimple,
  Kanban,
  MagnifyingGlass,
  NoteBlank,
  Plus,
  Table,
  X,
} from '@phosphor-icons/react';
import type { DstuNode } from '@/dstu';
import { DsButton } from '@/components/ui/DsButton';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { coarseHitClassFor28 } from '@/components/ui/coarseHit';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { localCalendarDate } from '@/features/notes/noteLearningProps';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import {
  ACTIVE_REVIEW_BUCKETS,
  COURSE_BASE_REVIEW_INTERVALS,
  DEFAULT_COURSE_BASE_FILTERS,
  MASTERY_STATES,
  UNCATEGORIZED_COURSE_VALUE,
  buildMasteryKanbanColumns,
  buildReviewCheckinPatch,
  buildReviewScheduleBuckets,
  collectCourseBaseFacets,
  filterCourseBaseRows,
  groupCourseBaseRowsByCourse,
  hasActiveCourseBaseFilters,
  loadCourseBasePreferences,
  projectCourseBaseRows,
  saveCourseBasePreferences,
  sortCourseBaseRows,
  summarizeCourseBaseRows,
  type ActiveReviewBucketKey,
  type CourseBaseFilterState,
  type CourseBasePreferences,
  type CourseBasePropPatch,
  type CourseBaseReviewFilter,
  type CourseBaseRow,
  type CourseBaseSortField,
  type CourseBaseViewMode,
  type MasteryState,
} from './courseBaseModel';
import './NotesCourseBaseView.css';

export interface NotesCourseBaseViewProps {
  /** 笔记资源节点列表（混合列表中仅消费 type === 'note' 的节点） */
  notes: readonly DstuNode[];
  /** 当前工作区正在编辑的活跃笔记 ID */
  activeNoteId?: string | null;
  /** localStorage 偏好持久化的分片作用域键 */
  storageScopeId?: string;
  /** 只读开关 */
  readOnly?: boolean;
  /** 列表加载状态 */
  loading?: boolean;
  /** 基准时钟（测试注入用，缺省取当前本地时间） */
  now?: Date;
  /** 点击打开目标笔记 */
  onOpenNote: (node: DstuNode) => void;
  /** 原位写回学习属性或自定义属性的宿主回调（返回 false 或抛错均保留原草稿并提示错误） */
  onUpdateNoteProps?: (node: DstuNode, patch: CourseBasePropPatch) => Promise<boolean | void>;
  /** 可选：顶栏快速打开或创建今日学习笔记 */
  onOpenDailyNote?: () => void | Promise<void>;
  className?: string;
}

interface EditingCellState {
  noteId: string;
  field: 'course' | 'chapter';
  draft: string;
  initial: string;
  error?: string;
}

const DRAG_DATA_MIME = 'application/x-ds-course-base-note-id';

function formatUpdatedDate(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '—';
  return localCalendarDate(new Date(timestampMs));
}

interface KanbanCardItemProps {
  row: CourseBaseRow;
  isActive: boolean;
  canEdit: boolean;
  isSaving: boolean;
  isHtmlDragging: boolean;
  masteryLabels: Record<MasteryState, string>;
  uncategorizedLabel: string;
  moveAriaLabel: string;
  onOpen: (node: DstuNode) => void;
  onSelectMastery: (row: CourseBaseRow, nextState: MasteryState) => void;
  onHtmlDragStart: (noteId: string) => void;
  onHtmlDragEnd: () => void;
}

const KanbanCardItem: React.FC<KanbanCardItemProps> = ({
  row,
  isActive,
  canEdit,
  isSaving,
  isHtmlDragging,
  masteryLabels,
  uncategorizedLabel,
  moveAriaLabel,
  onOpen,
  onSelectMastery,
  onHtmlDragStart,
  onHtmlDragEnd,
}) => {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: row.id,
    disabled: !canEdit || isSaving,
  });

  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  const dragging = isDragging || isHtmlDragging;

  return (
    <div
      ref={setNodeRef}
      style={style}
      className="ncb-kanban-item"
      data-kanban-card={row.id}
      data-active={isActive ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      draggable={canEdit && !isSaving}
      onDragStart={(event) => {
        if (!canEdit || isSaving) return;
        event.dataTransfer?.setData(DRAG_DATA_MIME, row.id);
        event.dataTransfer?.setData('text/plain', row.id);
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
        }
        onHtmlDragStart(row.id);
      }}
      onDragEnd={onHtmlDragEnd}
      {...attributes}
      {...listeners}
    >
      <DsButton
        variant="ghost"
        size="sm"
        className="ncb-kanban-item-title"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => onOpen(row.node)}
      >
        <span className="ncb-title-text">{row.name}</span>
      </DsButton>

      <div className="ncb-kanban-item-meta">
        <span className="ncb-kanban-course" title={row.course || uncategorizedLabel}>
          {row.course || uncategorizedLabel}
          {row.chapter ? ` · ${row.chapter}` : ''}
        </span>
        {row.reviewDate && (
          <span
            className="ncb-kanban-date"
            data-overdue={row.reviewBucket === 'overdue' ? 'true' : undefined}
          >
            {row.reviewDate}
          </span>
        )}
      </div>

      {canEdit && (
        <select
          className="ncb-kanban-move-select"
          aria-label={moveAriaLabel}
          value={row.effectiveMastery}
          disabled={isSaving}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onChange={(event) => {
            const target = event.target.value as MasteryState;
            onSelectMastery(row, target);
          }}
        >
          {MASTERY_STATES.map((state) => (
            <option key={state} value={state}>
              {masteryLabels[state]}
            </option>
          ))}
        </select>
      )}
    </div>
  );
};

interface KanbanColumnSectionProps {
  state: MasteryState;
  title: string;
  rows: readonly CourseBaseRow[];
  emptyText: string;
  activeNoteId?: string | null;
  canEdit: boolean;
  savingIds: ReadonlySet<string>;
  htmlDraggingId: string | null;
  isHtmlDropTarget: boolean;
  masteryLabels: Record<MasteryState, string>;
  uncategorizedLabel: string;
  getMoveAriaLabel: (noteName: string) => string;
  onOpen: (node: DstuNode) => void;
  onSelectMastery: (row: CourseBaseRow, nextState: MasteryState) => void;
  onHtmlDragStart: (noteId: string) => void;
  onHtmlDragEnd: () => void;
  onHtmlDragEnterColumn: (state: MasteryState) => void;
  onHtmlDragLeaveColumn: (state: MasteryState) => void;
  onHtmlDropOnColumn: (state: MasteryState, noteIdFromTransfer: string) => void;
}

const KanbanColumnSection: React.FC<KanbanColumnSectionProps> = ({
  state,
  title,
  rows,
  emptyText,
  activeNoteId,
  canEdit,
  savingIds,
  htmlDraggingId,
  isHtmlDropTarget,
  masteryLabels,
  uncategorizedLabel,
  getMoveAriaLabel,
  onOpen,
  onSelectMastery,
  onHtmlDragStart,
  onHtmlDragEnd,
  onHtmlDragEnterColumn,
  onHtmlDragLeaveColumn,
  onHtmlDropOnColumn,
}) => {
  const { isOver, setNodeRef } = useDroppable({
    id: state,
    disabled: !canEdit,
  });

  const dropActive = (isOver || isHtmlDropTarget) && canEdit;

  return (
    <section
      ref={setNodeRef}
      className="ncb-kanban-col"
      data-kanban-column={state}
      data-drop-over={dropActive ? 'true' : undefined}
      aria-label={title}
      onDragOver={(event) => {
        if (!canEdit) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        onHtmlDragEnterColumn(state);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onHtmlDragLeaveColumn(state);
        }
      }}
      onDrop={(event) => {
        if (!canEdit) return;
        event.preventDefault();
        const transferred =
          event.dataTransfer?.getData(DRAG_DATA_MIME) ||
          event.dataTransfer?.getData('text/plain') ||
          '';
        onHtmlDropOnColumn(state, transferred.trim());
      }}
    >
      <header className="ncb-kanban-col-head">
        <h3 className="ncb-kanban-col-title">{title}</h3>
        <span className="ncb-kanban-col-count">{rows.length}</span>
      </header>
      <div className="ncb-kanban-list">
        {rows.length === 0 ? (
          <p className="ncb-kanban-empty">{emptyText}</p>
        ) : (
          rows.map((row) => (
            <KanbanCardItem
              key={row.id}
              row={row}
              isActive={activeNoteId === row.id}
              canEdit={canEdit}
              isSaving={savingIds.has(row.id)}
              isHtmlDragging={htmlDraggingId === row.id}
              masteryLabels={masteryLabels}
              uncategorizedLabel={uncategorizedLabel}
              moveAriaLabel={getMoveAriaLabel(row.name)}
              onOpen={onOpen}
              onSelectMastery={onSelectMastery}
              onHtmlDragStart={onHtmlDragStart}
              onHtmlDragEnd={onHtmlDragEnd}
            />
          ))
        )}
      </div>
    </section>
  );
};

export const NotesCourseBaseView: React.FC<NotesCourseBaseViewProps> = ({
  notes,
  activeNoteId = null,
  storageScopeId = 'default',
  readOnly = false,
  loading = false,
  now,
  onOpenNote,
  onUpdateNoteProps,
  onOpenDailyNote,
  className,
}) => {
  const { t, i18n } = useTranslation('notes');
  const locale = i18n.resolvedLanguage ?? i18n.language;

  const [prefs, setPrefs] = useState<CourseBasePreferences>(() =>
    loadCourseBasePreferences(storageScopeId),
  );
  const [filters, setFilters] = useState<CourseBaseFilterState>(() => ({
    ...DEFAULT_COURSE_BASE_FILTERS,
  }));
  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const [savingIds, setSavingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dailyBusy, setDailyBusy] = useState(false);
  const [htmlDraggingId, setHtmlDraggingId] = useState<string | null>(null);
  const [htmlDropColumn, setHtmlDropColumn] = useState<MasteryState | null>(null);
  const skipNextBlurCommitRef = useRef(false);

  useEffect(() => {
    setPrefs(loadCourseBasePreferences(storageScopeId));
  }, [storageScopeId]);

  const updatePrefs = useCallback(
    (updater: (prev: CourseBasePreferences) => CourseBasePreferences) => {
      setPrefs((prev) => {
        const next = updater(prev);
        saveCourseBasePreferences(next, storageScopeId);
        return next;
      });
    },
    [storageScopeId],
  );

  const canEdit = !readOnly && typeof onUpdateNoteProps === 'function';
  const referenceNow = useMemo(() => now ?? new Date(), [now]);

  const allRows = useMemo(
    () => projectCourseBaseRows(notes, referenceNow),
    [notes, referenceNow],
  );
  const rowById = useMemo(
    () => new Map(allRows.map((row) => [row.id, row])),
    [allRows],
  );
  const facets = useMemo(
    () => collectCourseBaseFacets(allRows, locale),
    [allRows, locale],
  );

  // 切换视图或目标行被移除时自动清理局部原位编辑状态
  useEffect(() => {
    setEditingCell(null);
    setHtmlDraggingId(null);
    setHtmlDropColumn(null);
  }, [prefs.viewMode]);

  useEffect(() => {
    if (editingCell && !rowById.has(editingCell.noteId)) {
      setEditingCell(null);
    }
  }, [editingCell, rowById]);

  const filteredRows = useMemo(
    () => filterCourseBaseRows(allRows, filters),
    [allRows, filters],
  );
  const sortedRows = useMemo(
    () => sortCourseBaseRows(filteredRows, prefs.sortBy, prefs.sortOrder, locale),
    [filteredRows, prefs.sortBy, prefs.sortOrder, locale],
  );
  const summary = useMemo(
    () => summarizeCourseBaseRows(sortedRows),
    [sortedRows],
  );

  const courseGroups = useMemo(
    () => (prefs.groupByCourse ? groupCourseBaseRowsByCourse(sortedRows, locale) : []),
    [prefs.groupByCourse, sortedRows, locale],
  );
  const kanbanColumns = useMemo(
    () => buildMasteryKanbanColumns(sortedRows),
    [sortedRows],
  );
  const reviewBuckets = useMemo(
    () => buildReviewScheduleBuckets(sortedRows, locale),
    [sortedRows, locale],
  );

  const activeCustomColumn = useMemo(() => {
    if (!prefs.activeCustomPropKey) return '';
    return facets.customPropKeys.includes(prefs.activeCustomPropKey)
      ? prefs.activeCustomPropKey
      : '';
  }, [facets.customPropKeys, prefs.activeCustomPropKey]);

  const masteryLabels = useMemo<Record<MasteryState, string>>(
    () => ({
      unstarted: t('learning.mastery.unstarted', { defaultValue: '未开始' }),
      learning: t('learning.mastery.learning', { defaultValue: '学习中' }),
      'needs-review': t('learning.mastery.needs-review', { defaultValue: '待巩固' }),
      mastered: t('learning.mastery.mastered', { defaultValue: '已掌握' }),
    }),
    [t],
  );

  const reviewBucketLabels = useMemo<Record<ActiveReviewBucketKey, string>>(
    () => ({
      overdue: t('courseBase.reviewBuckets.overdue', { defaultValue: '已逾期' }),
      today: t('courseBase.reviewBuckets.today', { defaultValue: '今日待复习' }),
      upcoming: t('courseBase.reviewBuckets.upcoming', { defaultValue: '未来 7 天' }),
      unscheduled: t('courseBase.reviewBuckets.unscheduled', { defaultValue: '待安排计划' }),
    }),
    [t],
  );

  const uncategorizedCourseLabel = t('courseBase.uncategorizedCourse', {
    defaultValue: '未归类课程',
  });
  const unsetLabel = t('learning.unset', { defaultValue: '未设置' });

  const commitPropPatch = useCallback(
    async (row: CourseBaseRow, patch: CourseBasePropPatch): Promise<boolean> => {
      if (!canEdit || !onUpdateNoteProps) return false;
      if (savingIds.has(row.id)) return false;

      setSavingIds((prev) => {
        const next = new Set(prev);
        next.add(row.id);
        return next;
      });

      try {
        const outcome = await onUpdateNoteProps(row.node, patch);
        if (outcome === false) {
          const fallbackMsg = t('courseBase.errors.saveFailed', {
            defaultValue: '未能保存笔记属性，请重试。',
          });
          showGlobalNotification('error', fallbackMsg);
          return false;
        }
        return true;
      } catch (error) {
        const message = getErrorMessage(error);
        showGlobalNotification('error', message);
        setEditingCell((prev) =>
          prev && prev.noteId === row.id ? { ...prev, error: message } : prev,
        );
        return false;
      } finally {
        setSavingIds((prev) => {
          if (!prev.has(row.id)) return prev;
          const next = new Set(prev);
          next.delete(row.id);
          return next;
        });
      }
    },
    [canEdit, onUpdateNoteProps, savingIds, t],
  );

  const commitActiveCellEdit = useCallback(async () => {
    if (!editingCell) return;
    const row = rowById.get(editingCell.noteId);
    if (!row) {
      setEditingCell(null);
      return;
    }
    const nextValue = editingCell.draft.trim();
    if (nextValue === editingCell.initial) {
      setEditingCell(null);
      return;
    }
    const ok = await commitPropPatch(row, { [editingCell.field]: nextValue });
    if (ok) {
      setEditingCell((current) =>
        current && current.noteId === editingCell.noteId && current.field === editingCell.field
          ? null
          : current,
      );
    }
  }, [commitPropPatch, editingCell, rowById]);

  const handleSortHeaderClick = useCallback(
    (field: CourseBaseSortField) => {
      updatePrefs((prev) => {
        if (prev.sortBy === field) {
          return {
            ...prev,
            sortOrder: prev.sortOrder === 'asc' ? 'desc' : 'asc',
          };
        }
        return {
          ...prev,
          sortBy: field,
          sortOrder: field === 'updatedAt' ? 'desc' : 'asc',
        };
      });
    },
    [updatePrefs],
  );

  const toggleCourseGroupCollapse = useCallback(
    (groupKey: string) => {
      updatePrefs((prev) => {
        const exists = prev.collapsedGroups.includes(groupKey);
        return {
          ...prev,
          collapsedGroups: exists
            ? prev.collapsedGroups.filter((key) => key !== groupKey)
            : [...prev.collapsedGroups, groupKey],
        };
      });
    },
    [updatePrefs],
  );

  const handleMoveToMastery = useCallback(
    (row: CourseBaseRow, targetMastery: MasteryState) => {
      if (!canEdit) return;
      if (row.mastery === targetMastery) return;
      void commitPropPatch(row, { mastery: targetMastery });
    },
    [canEdit, commitPropPatch],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );

  const handleDndStart = useCallback((event: DragStartEvent) => {
    setHtmlDraggingId(String(event.active.id));
  }, []);

  const handleDndEnd = useCallback(
    (event: DragEndEvent) => {
      setHtmlDraggingId(null);
      setHtmlDropColumn(null);
      const overId = event.over?.id;
      if (!overId) return;
      const targetState = String(overId) as MasteryState;
      if (!MASTERY_STATES.includes(targetState)) return;
      const row = rowById.get(String(event.active.id));
      if (!row) return;
      handleMoveToMastery(row, targetState);
    },
    [handleMoveToMastery, rowById],
  );

  const handleHtmlDrop = useCallback(
    (targetState: MasteryState, transferredNoteId: string) => {
      const resolvedId = transferredNoteId || htmlDraggingId || '';
      setHtmlDraggingId(null);
      setHtmlDropColumn(null);
      if (!resolvedId) return;
      const row = rowById.get(resolvedId);
      if (!row) return;
      handleMoveToMastery(row, targetState);
    },
    [handleMoveToMastery, htmlDraggingId, rowById],
  );

  const handleOpenDaily = useCallback(async () => {
    if (!onOpenDailyNote || dailyBusy) return;
    setDailyBusy(true);
    try {
      await onOpenDailyNote();
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      setDailyBusy(false);
    }
  }, [dailyBusy, onOpenDailyNote]);

  const renderSortIcon = (field: CourseBaseSortField) => {
    if (prefs.sortBy !== field) {
      return <ArrowsDownUp size={12} aria-hidden="true" />;
    }
    return prefs.sortOrder === 'asc' ? (
      <CaretUp size={12} aria-hidden="true" />
    ) : (
      <CaretDown size={12} aria-hidden="true" />
    );
  };

  const getAriaSort = (field: CourseBaseSortField): 'ascending' | 'descending' | 'none' => {
    if (prefs.sortBy !== field) return 'none';
    return prefs.sortOrder === 'asc' ? 'ascending' : 'descending';
  };

  const renderEditableTextCell = (row: CourseBaseRow, field: 'course' | 'chapter') => {
    const currentValue = row[field];
    const isRowSaving = savingIds.has(row.id);
    const isEditing =
      editingCell?.noteId === row.id && editingCell.field === field;

    const fieldLabel =
      field === 'course'
        ? t('learning.fields.course', { defaultValue: '课程' })
        : t('learning.fields.chapter', { defaultValue: '章节' });

    if (!canEdit) {
      return (
        <span className={cn(!currentValue && 'text-muted-foreground')}>
          {currentValue || unsetLabel}
        </span>
      );
    }

    if (isEditing) {
      return (
        <div>
          <input
            className="ncb-inline-input"
            value={editingCell.draft}
            disabled={isRowSaving}
            maxLength={512}
            aria-label={t('courseBase.table.editFieldAria', {
              defaultValue: '编辑《{{title}}》的{{field}}',
              title: row.name,
              field: fieldLabel,
            })}
            autoFocus
            onChange={(event) => {
              const val = event.target.value;
              setEditingCell((prev) =>
                prev && prev.noteId === row.id && prev.field === field
                  ? { ...prev, draft: val, error: undefined }
                  : prev,
              );
            }}
            onKeyDown={(event) => {
              if (event.defaultPrevented || isComposingKeyEvent(event) || isRowSaving) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                skipNextBlurCommitRef.current = true;
                void commitActiveCellEdit();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                skipNextBlurCommitRef.current = true;
                setEditingCell(null);
              }
            }}
            onBlur={() => {
              if (skipNextBlurCommitRef.current) {
                skipNextBlurCommitRef.current = false;
                return;
              }
              void commitActiveCellEdit();
            }}
          />
          {editingCell.error && (
            <p role="alert" className="mt-1 text-xs text-destructive">
              {editingCell.error}
            </p>
          )}
        </div>
      );
    }

    return (
      <DsButton
        variant="ghost"
        size="sm"
        className="ncb-cell-btn"
        data-empty={!currentValue ? 'true' : undefined}
        disabled={isRowSaving}
        aria-label={t('courseBase.table.editFieldAria', {
          defaultValue: '编辑《{{title}}》的{{field}}',
          title: row.name,
          field: fieldLabel,
        })}
        onClick={() => {
          setEditingCell({
            noteId: row.id,
            field,
            draft: currentValue,
            initial: currentValue,
          });
        }}
      >
        <span className="ncb-title-text">{currentValue || unsetLabel}</span>
      </DsButton>
    );
  };

  const renderTableRow = (row: CourseBaseRow) => {
    const isRowSaving = savingIds.has(row.id);
    const isActive = activeNoteId === row.id;

    return (
      <tr
        key={row.id}
        className="ncb-row"
        data-note-row={row.id}
        data-active={isActive ? 'true' : undefined}
      >
        <td className="ncb-title-cell">
          <DsButton
            variant="ghost"
            size="sm"
            className="ncb-title-btn"
            onClick={() => onOpenNote(row.node)}
          >
            <span className="ncb-title-text">{row.name}</span>
          </DsButton>
          {row.tags.length > 0 && (
            <span className="ncb-tags-inline">
              {row.tags.slice(0, 2).map((tag) => (
                <span key={tag} className="ncb-tag-chip" title={tag}>
                  #{tag}
                </span>
              ))}
            </span>
          )}
        </td>

        <td>{renderEditableTextCell(row, 'course')}</td>
        <td>{renderEditableTextCell(row, 'chapter')}</td>

        <td>
          {canEdit ? (
            <select
              className="ncb-inline-select"
              data-mastery={row.mastery ?? undefined}
              disabled={isRowSaving}
              aria-label={t('courseBase.table.selectMasteryAria', {
                defaultValue: '设置《{{title}}》的掌握状态',
                title: row.name,
              })}
              value={row.mastery ?? ''}
              onChange={(event) => {
                const nextVal = event.target.value as MasteryState | '';
                void commitPropPatch(row, { mastery: nextVal });
              }}
            >
              <option value="">{unsetLabel}</option>
              {MASTERY_STATES.map((state) => (
                <option key={state} value={state}>
                  {masteryLabels[state]}
                </option>
              ))}
            </select>
          ) : (
            <span className={cn(!row.mastery && 'text-muted-foreground')}>
              {row.mastery ? masteryLabels[row.mastery] : unsetLabel}
            </span>
          )}
        </td>

        <td>
          {canEdit ? (
            <input
              type="date"
              className="ncb-inline-date"
              data-empty={!row.reviewDate ? 'true' : undefined}
              data-overdue={row.reviewBucket === 'overdue' ? 'true' : undefined}
              disabled={isRowSaving}
              aria-label={t('courseBase.table.selectReviewDateAria', {
                defaultValue: '设置《{{title}}》的复习日期',
                title: row.name,
              })}
              value={row.reviewDate ?? ''}
              onChange={(event) => {
                void commitPropPatch(row, { reviewDate: event.target.value });
              }}
            />
          ) : (
            <span
              className={cn(
                !row.reviewDate && 'text-muted-foreground',
                row.reviewBucket === 'overdue' && 'text-destructive',
              )}
            >
              {row.reviewDate || unsetLabel}
            </span>
          )}
        </td>

        {activeCustomColumn && (
          <td>
            <span className={cn(!row.customProps[activeCustomColumn] && 'text-muted-foreground')}>
              {row.customProps[activeCustomColumn] || '—'}
            </span>
          </td>
        )}

        <td className="ncb-updated-cell">{formatUpdatedDate(row.updatedAt)}</td>
      </tr>
    );
  };

  const viewModes: Array<{ id: CourseBaseViewMode; label: string; icon: React.ReactNode }> = [
    {
      id: 'table',
      label: t('courseBase.views.table', { defaultValue: '表格' }),
      icon: <Table size={14} aria-hidden="true" />,
    },
    {
      id: 'kanban',
      label: t('courseBase.views.kanban', { defaultValue: '掌握看板' }),
      icon: <Kanban size={14} aria-hidden="true" />,
    },
    {
      id: 'review',
      label: t('courseBase.views.review', { defaultValue: '复习日程' }),
      icon: <CalendarCheck size={14} aria-hidden="true" />,
    },
  ];

  const colSpanCount = activeCustomColumn ? 7 : 6;
  const activeFilters = hasActiveCourseBaseFilters(filters);

  return (
    <section
      className={cn('notes-course-base', className)}
      aria-label={t('courseBase.ariaLabel', { defaultValue: '课程笔记多维视图' })}
      data-course-base-view={prefs.viewMode}
    >
      <header className="ncb-toolbar">
        <div
          className="ncb-view-tabs"
          role="tablist"
          aria-label={t('courseBase.viewSwitcherAria', { defaultValue: '切换课程笔记视图模式' })}
        >
          {viewModes.map((mode, idx) => (
            <DsButton
              key={mode.id}
              role="tab"
              variant="ghost"
              size="sm"
              className="ncb-view-tab"
              aria-selected={prefs.viewMode === mode.id}
              tabIndex={prefs.viewMode === mode.id ? 0 : -1}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
                event.preventDefault();
                const delta = event.key === 'ArrowRight' ? 1 : -1;
                const nextIdx = (idx + delta + viewModes.length) % viewModes.length;
                updatePrefs((prev) => ({ ...prev, viewMode: viewModes[nextIdx].id }));
              }}
              onClick={() => updatePrefs((prev) => ({ ...prev, viewMode: mode.id }))}
            >
              {mode.icon}
              <span>{mode.label}</span>
            </DsButton>
          ))}
        </div>

        <div className="ncb-search-wrap">
          <MagnifyingGlass size={14} className="ncb-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="ncb-search-input"
            value={filters.keyword}
            placeholder={t('courseBase.filters.searchPlaceholder', {
              defaultValue: '筛选标题、课程、章节…',
            })}
            aria-label={t('courseBase.filters.searchAria', {
              defaultValue: '搜索课程笔记',
            })}
            onChange={(event) => {
              const keyword = event.target.value;
              setFilters((prev) => ({ ...prev, keyword }));
            }}
            onKeyDown={(event) => {
              if (isComposingKeyEvent(event)) return;
              if (event.key === 'Escape' && filters.keyword) {
                event.preventDefault();
                event.stopPropagation();
                setFilters((prev) => ({ ...prev, keyword: '' }));
              }
            }}
          />
          {filters.keyword && (
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              className={cn('ncb-search-clear', coarseHitClassFor28)}
              aria-label={t('courseBase.filters.clearSearch', { defaultValue: '清空搜索词' })}
              onClick={() => setFilters((prev) => ({ ...prev, keyword: '' }))}
            >
              <X size={12} aria-hidden="true" />
            </DsButton>
          )}
        </div>

        <select
          className="ncb-filter-select"
          aria-label={t('courseBase.filters.courseAria', { defaultValue: '按课程筛选' })}
          value={filters.course}
          onChange={(event) => setFilters((prev) => ({ ...prev, course: event.target.value }))}
        >
          <option value="">
            {t('courseBase.filters.allCourses', { defaultValue: '全部课程' })}
          </option>
          {facets.courses.map((courseName) => (
            <option key={courseName} value={courseName}>
              {courseName}
            </option>
          ))}
          {facets.hasUncategorizedCourse && (
            <option value={UNCATEGORIZED_COURSE_VALUE}>{uncategorizedCourseLabel}</option>
          )}
        </select>

        {prefs.viewMode !== 'kanban' && (
          <select
            className="ncb-filter-select"
            aria-label={t('courseBase.filters.masteryAria', { defaultValue: '按掌握状态筛选' })}
            value={filters.mastery}
            onChange={(event) =>
              setFilters((prev) => ({
                ...prev,
                mastery: event.target.value as CourseBaseFilterState['mastery'],
              }))
            }
          >
            <option value="all">
              {t('courseBase.filters.allMastery', { defaultValue: '全部掌握状态' })}
            </option>
            {MASTERY_STATES.map((state) => (
              <option key={state} value={state}>
                {masteryLabels[state]}
              </option>
            ))}
            <option value="unset">{unsetLabel}</option>
          </select>
        )}

        {prefs.viewMode === 'table' && (
          <select
            className="ncb-filter-select"
            aria-label={t('courseBase.filters.reviewAria', { defaultValue: '按复习状态筛选' })}
            value={filters.reviewFilter}
            onChange={(event) =>
              setFilters((prev) => ({
                ...prev,
                reviewFilter: event.target.value as CourseBaseReviewFilter,
              }))
            }
          >
            <option value="all">
              {t('courseBase.filters.allReview', { defaultValue: '全部复习计划' })}
            </option>
            <option value="due-today-or-overdue">
              {t('courseBase.filters.dueTodayOrOverdue', { defaultValue: '今日及已逾期' })}
            </option>
            <option value="overdue">{reviewBucketLabels.overdue}</option>
            <option value="today">{reviewBucketLabels.today}</option>
            <option value="upcoming-7d">{reviewBucketLabels.upcoming}</option>
            <option value="unscheduled">{reviewBucketLabels.unscheduled}</option>
          </select>
        )}

        {facets.tags.length > 0 && (
          <select
            className="ncb-filter-select"
            aria-label={t('courseBase.filters.tagAria', { defaultValue: '按标签筛选' })}
            value={filters.tag}
            onChange={(event) => setFilters((prev) => ({ ...prev, tag: event.target.value }))}
          >
            <option value="">
              {t('courseBase.filters.allTags', { defaultValue: '全部标签' })}
            </option>
            {facets.tags.map((tag) => (
              <option key={tag} value={tag}>
                #{tag}
              </option>
            ))}
          </select>
        )}

        {prefs.viewMode === 'table' && facets.customPropKeys.length > 0 && (
          <select
            className="ncb-filter-select"
            aria-label={t('courseBase.filters.customPropColAria', {
              defaultValue: '附加属性列',
            })}
            value={activeCustomColumn}
            onChange={(event) =>
              updatePrefs((prev) => ({ ...prev, activeCustomPropKey: event.target.value }))
            }
          >
            <option value="">
              {t('courseBase.filters.noExtraPropCol', { defaultValue: '无附加属性列' })}
            </option>
            {facets.customPropKeys.map((propKey) => (
              <option key={propKey} value={propKey}>
                {propKey}
              </option>
            ))}
          </select>
        )}

        <div className="ncb-toolbar-actions">
          {activeFilters && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => setFilters({ ...DEFAULT_COURSE_BASE_FILTERS })}
            >
              <X size={13} aria-hidden="true" />
              <span>{t('courseBase.filters.reset', { defaultValue: '重置筛选' })}</span>
            </DsButton>
          )}

          {prefs.viewMode === 'table' && (
            <DsButton
              variant="ghost"
              size="sm"
              className="ncb-group-btn"
              aria-pressed={prefs.groupByCourse}
              onClick={() =>
                updatePrefs((prev) => ({ ...prev, groupByCourse: !prev.groupByCourse }))
              }
            >
              <FolderSimple size={14} aria-hidden="true" />
              <span>{t('courseBase.actions.groupByCourse', { defaultValue: '按课程分组' })}</span>
            </DsButton>
          )}

          {onOpenDailyNote && (
            <DsButton
              variant="ghost"
              size="sm"
              disabled={dailyBusy}
              onClick={() => void handleOpenDaily()}
            >
              <Plus size={14} aria-hidden="true" />
              <span>{t('courseBase.actions.todayNote', { defaultValue: '今日笔记' })}</span>
            </DsButton>
          )}
        </div>
      </header>

      <ScrollArea
        className="ncb-viewport"
        applyDefaultViewportClassName={false}
        viewportClassName="h-full min-h-0 min-w-0"
        orientation="both"
      >
        {loading && allRows.length === 0 ? (
          <div className="ncb-empty" role="status">
            <ClockCountdown size={20} aria-hidden="true" />
            <span>{t('courseBase.states.loading', { defaultValue: '正在读取课程笔记…' })}</span>
          </div>
        ) : sortedRows.length === 0 ? (
          <div className="ncb-empty">
            <NoteBlank size={20} aria-hidden="true" />
            <span>
              {activeFilters
                ? t('courseBase.states.emptyFiltered', {
                    defaultValue: '没有符合当前筛选条件的笔记。',
                  })
                : t('courseBase.states.emptyVault', {
                    defaultValue: '暂无学习笔记，新建笔记后可在此按课程与掌握状态统一管理。',
                  })}
            </span>
          </div>
        ) : prefs.viewMode === 'table' ? (
          <table className="ncb-table">
            <thead>
              <tr>
                <th aria-sort={getAriaSort('name')}>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ncb-sort-btn"
                    data-active={prefs.sortBy === 'name' ? 'true' : undefined}
                    onClick={() => handleSortHeaderClick('name')}
                  >
                    <span>{t('courseBase.columns.title', { defaultValue: '笔记标题' })}</span>
                    {renderSortIcon('name')}
                  </DsButton>
                </th>
                <th aria-sort={getAriaSort('course')}>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ncb-sort-btn"
                    data-active={prefs.sortBy === 'course' ? 'true' : undefined}
                    onClick={() => handleSortHeaderClick('course')}
                  >
                    <span>{t('learning.fields.course', { defaultValue: '课程' })}</span>
                    {renderSortIcon('course')}
                  </DsButton>
                </th>
                <th aria-sort={getAriaSort('chapter')}>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ncb-sort-btn"
                    data-active={prefs.sortBy === 'chapter' ? 'true' : undefined}
                    onClick={() => handleSortHeaderClick('chapter')}
                  >
                    <span>{t('learning.fields.chapter', { defaultValue: '章节' })}</span>
                    {renderSortIcon('chapter')}
                  </DsButton>
                </th>
                <th aria-sort={getAriaSort('mastery')}>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ncb-sort-btn"
                    data-active={prefs.sortBy === 'mastery' ? 'true' : undefined}
                    onClick={() => handleSortHeaderClick('mastery')}
                  >
                    <span>{t('learning.fields.mastery', { defaultValue: '掌握状态' })}</span>
                    {renderSortIcon('mastery')}
                  </DsButton>
                </th>
                <th aria-sort={getAriaSort('reviewDate')}>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ncb-sort-btn"
                    data-active={prefs.sortBy === 'reviewDate' ? 'true' : undefined}
                    onClick={() => handleSortHeaderClick('reviewDate')}
                  >
                    <span>{t('learning.fields.reviewDate', { defaultValue: '复习日期' })}</span>
                    {renderSortIcon('reviewDate')}
                  </DsButton>
                </th>
                {activeCustomColumn && (
                  <th aria-sort={getAriaSort(`prop:${activeCustomColumn}`)}>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      className="ncb-sort-btn"
                      data-active={
                        prefs.sortBy === `prop:${activeCustomColumn}` ? 'true' : undefined
                      }
                      onClick={() => handleSortHeaderClick(`prop:${activeCustomColumn}`)}
                    >
                      <span>{activeCustomColumn}</span>
                      {renderSortIcon(`prop:${activeCustomColumn}`)}
                    </DsButton>
                  </th>
                )}
                <th aria-sort={getAriaSort('updatedAt')}>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ncb-sort-btn"
                    data-active={prefs.sortBy === 'updatedAt' ? 'true' : undefined}
                    onClick={() => handleSortHeaderClick('updatedAt')}
                  >
                    <span>{t('courseBase.columns.updatedAt', { defaultValue: '最近修改' })}</span>
                    {renderSortIcon('updatedAt')}
                  </DsButton>
                </th>
              </tr>
            </thead>
            <tbody>
              {prefs.groupByCourse
                ? courseGroups.map((group) => {
                    const collapsed = prefs.collapsedGroups.includes(group.groupKey);
                    const groupLabel = group.isUncategorized
                      ? uncategorizedCourseLabel
                      : group.course;
                    return (
                      <React.Fragment key={group.groupKey}>
                        <tr className="ncb-group-row" data-course-group={group.groupKey}>
                          <td colSpan={colSpanCount}>
                            <DsButton
                              variant="ghost"
                              size="sm"
                              className="ncb-group-toggle"
                              aria-expanded={!collapsed}
                              onClick={() => toggleCourseGroupCollapse(group.groupKey)}
                            >
                              {collapsed ? (
                                <CaretRight size={13} aria-hidden="true" />
                              ) : (
                                <CaretDown size={13} aria-hidden="true" />
                              )}
                              <span>{groupLabel}</span>
                              <span className="ncb-group-meta">
                                {t('courseBase.groupSummary', {
                                  defaultValue: '{{count}} 篇 · 已掌握 {{mastered}}',
                                  count: group.rows.length,
                                  mastered: group.masteredCount,
                                })}
                              </span>
                            </DsButton>
                          </td>
                        </tr>
                        {!collapsed && group.rows.map((row) => renderTableRow(row))}
                      </React.Fragment>
                    );
                  })
                : sortedRows.map((row) => renderTableRow(row))}
            </tbody>
          </table>
        ) : prefs.viewMode === 'kanban' ? (
          <DndContext
            sensors={sensors}
            onDragStart={handleDndStart}
            onDragEnd={handleDndEnd}
            onDragCancel={() => {
              setHtmlDraggingId(null);
              setHtmlDropColumn(null);
            }}
          >
            <div className="ncb-kanban">
              {MASTERY_STATES.map((state) => (
                <KanbanColumnSection
                  key={state}
                  state={state}
                  title={masteryLabels[state]}
                  rows={kanbanColumns[state]}
                  emptyText={t('learning.group_empty', {
                    defaultValue: '此掌握状态下暂无笔记。',
                  })}
                  activeNoteId={activeNoteId}
                  canEdit={canEdit}
                  savingIds={savingIds}
                  htmlDraggingId={htmlDraggingId}
                  isHtmlDropTarget={htmlDropColumn === state}
                  masteryLabels={masteryLabels}
                  uncategorizedLabel={uncategorizedCourseLabel}
                  getMoveAriaLabel={(noteName) =>
                    t('courseBase.kanban.moveAria', {
                      defaultValue: '切换《{{title}}》的掌握状态',
                      title: noteName,
                    })
                  }
                  onOpen={onOpenNote}
                  onSelectMastery={handleMoveToMastery}
                  onHtmlDragStart={setHtmlDraggingId}
                  onHtmlDragEnd={() => {
                    setHtmlDraggingId(null);
                    setHtmlDropColumn(null);
                  }}
                  onHtmlDragEnterColumn={setHtmlDropColumn}
                  onHtmlDragLeaveColumn={(col) =>
                    setHtmlDropColumn((curr) => (curr === col ? null : curr))
                  }
                  onHtmlDropOnColumn={handleHtmlDrop}
                />
              ))}
            </div>
          </DndContext>
        ) : (
          <div className="ncb-review">
            {ACTIVE_REVIEW_BUCKETS.map((bucketKey) => {
              const items = reviewBuckets[bucketKey];
              return (
                <section
                  key={bucketKey}
                  className="ncb-review-section"
                  data-bucket={bucketKey}
                  aria-label={reviewBucketLabels[bucketKey]}
                >
                  <header className="ncb-review-head">
                    <h3 className="ncb-review-title">{reviewBucketLabels[bucketKey]}</h3>
                    <span className="ncb-review-count">{items.length}</span>
                  </header>

                  {items.length === 0 ? (
                    <p className="ncb-review-empty">
                      {t('courseBase.review.emptyBucket', {
                        defaultValue: '当前分档下没有待处理的笔记。',
                      })}
                    </p>
                  ) : (
                    <ul className="ncb-review-list">
                      {items.map((row) => {
                        const isRowSaving = savingIds.has(row.id);
                        return (
                          <li
                            key={row.id}
                            className="ncb-review-item"
                            data-review-item={row.id}
                          >
                            <div className="ncb-review-info">
                              <DsButton
                                variant="ghost"
                                size="sm"
                                className="ncb-title-btn"
                                onClick={() => onOpenNote(row.node)}
                              >
                                <span className="ncb-title-text">{row.name}</span>
                              </DsButton>
                              <div className="ncb-review-sub">
                                <span>{row.course || uncategorizedCourseLabel}</span>
                                {row.chapter && <span>{row.chapter}</span>}
                                {row.reviewDate && (
                                  <span
                                    className={cn(
                                      row.reviewBucket === 'overdue' && 'text-destructive',
                                    )}
                                  >
                                    {t('courseBase.review.scheduledDate', {
                                      defaultValue: '计划日期：{{date}}',
                                      date: row.reviewDate,
                                    })}
                                  </span>
                                )}
                              </div>
                            </div>

                            {canEdit && (
                              <div
                                className="ncb-review-actions"
                                role="group"
                                aria-label={t('courseBase.review.actionsAria', {
                                  defaultValue: '《{{title}}》的复习打卡间隔',
                                  title: row.name,
                                })}
                              >
                                {COURSE_BASE_REVIEW_INTERVALS.map((days) => (
                                  <DsButton
                                    key={days}
                                    variant="ghost"
                                    size="sm"
                                    disabled={isRowSaving}
                                    onClick={() => {
                                      void commitPropPatch(
                                        row,
                                        buildReviewCheckinPatch(row, days, referenceNow),
                                      );
                                    }}
                                  >
                                    {t(`courseBase.review.plusDays.${days}`, {
                                      defaultValue: `+${days}天`,
                                      days,
                                    })}
                                  </DsButton>
                                ))}
                                <DsButton
                                  variant="ghost"
                                  size="sm"
                                  disabled={isRowSaving}
                                  onClick={() => {
                                    void commitPropPatch(
                                      row,
                                      buildReviewCheckinPatch(row, null, referenceNow),
                                    );
                                  }}
                                >
                                  <Check size={13} aria-hidden="true" />
                                  <span>
                                    {t('courseBase.review.markMastered', {
                                      defaultValue: '已掌握',
                                    })}
                                  </span>
                                </DsButton>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </ScrollArea>

      <footer
        className="ncb-footer"
        aria-label={t('courseBase.footer.ariaLabel', { defaultValue: '当前视图统计汇总' })}
      >
        <span className="ncb-footer-stat">
          {t('courseBase.footer.total', { defaultValue: '笔记总数' })}{' '}
          <strong>{summary.totalCount}</strong>
        </span>
        <span className="ncb-footer-stat">
          {t('courseBase.footer.courses', { defaultValue: '涉及课程' })}{' '}
          <strong>{summary.courseCount}</strong>
        </span>
        <span className="ncb-footer-stat">
          {t('courseBase.footer.masteredRate', { defaultValue: '已掌握占比' })}{' '}
          <strong>
            {summary.masteredPercent}% ({summary.masteredCount}/{summary.totalCount})
          </strong>
        </span>
        <span className="ncb-footer-stat">
          {t('courseBase.footer.dueCount', { defaultValue: '今日及逾期复习' })}{' '}
          <strong>{summary.dueTodayOrOverdueCount}</strong>
        </span>
      </footer>
    </section>
  );
};

export default NotesCourseBaseView;
