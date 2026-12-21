/**
 * 制卡任务 — 会话行（主行 + 展开详情区）
 */
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  CaretDown, CaretRight, Play, Pause, ArrowCounterClockwise,
  Trash, DownloadSimple, ArrowSquareOut, XCircle,
  CircleNotch, FileText, Hash, TrendUp, ChartBar, Circle, Warning,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { CommonTooltip } from '@/components/shared/CommonTooltip';
import type { AnkiCard, CustomAnkiTemplate } from '@/types';
import { exportCardsAsApkg } from '@/features/chat/anki';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import {
  normalizeTaskCardsForExport,
  selectTaskExportCards,
} from '@/components/anki/utils/normalizeTaskCardsForExport';
import {
  controlDocumentTask,
  listFailedDocumentTasks,
  retryFailedDocumentTasks,
} from '@/features/anki/taskControl';
import {
  classify, hasWarnings, timeAgo, formatDate, getCardFieldValue,
  CARDS_PAGE_SIZE, type DocumentSession,
} from '../types';
import { PropRow, StatusTag, InlineProgress } from './bits';
import { FailedTasksPanel } from './FailedTasksPanel';

type RowAction = 'pause' | 'resume' | 'cancel' | 'delete' | { retry: true; taskId?: string };

const INTERNAL_CARD_BOOKKEEPING_KEYS = new Set([
  'ankicardord',
  'ankinoteid',
  'ankicardid',
  'ankimodelid',
  'ankicardscope',
  'ankiivl',
  'ankireps',
  'ankischedtype',
  'ankilapses',
  'ankifactor',
  'ankidue',
  'ankiqueue',
  'ankileft',
  'sourcenodeid',
  'sourcemindmapid',
  'sourcedocumentid',
  'sourcesessionid',
  'sourcemessageid',
  'sourceanchor',
  'sourceanchoruri',
  'sourceblockid',
]);

/** 过滤内部元数据字段（`_qa_flags` / `_original_generation` / `_deck` 等下划线字段，以及大小写不敏感的 Anki 调度与内部溯源键）。 */
export function isInternalCardField(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed || trimmed.startsWith('_')) return true;
  return INTERNAL_CARD_BOOKKEEPING_KEYS.has(trimmed.toLowerCase());
}

export const SessionRow: React.FC<{
  session: DocumentSession;
  isSmallScreen: boolean;
  expanded: boolean;
  onToggle: () => void;
  onJump?: () => void;
  onRefresh: () => void | Promise<void>;
}> = ({ session, isSmallScreen, expanded, onToggle, onJump, onRefresh }) => {
  const { t } = useTranslation('anki');
  // 移动端：行内 24px 图标簇触控目标过小且会溢出 48px 容器，改为隐藏行内簇、
  // 在展开区提供全套 44px 操作按钮（见下方展开区）
  const summaryId = React.useId();
  const [cards, setCards] = useState<AnkiCard[]>([]);
  const [loadingCards, setLoadingCards] = useState(false);
  const [cardsError, setCardsError] = useState<string | null>(null);
  const [cardsRevision, setCardsRevision] = useState(0);
  const [busy, setBusy] = useState<RowAction | 'export' | null>(null);
  const actionLockRef = useRef(false);
  const [retryRevision, setRetryRevision] = useState(0);
  const [showAllCards, setShowAllCards] = useState(false);
  const [templateMap, setTemplateMap] = useState<Record<string, CustomAnkiTemplate>>({});
  // 内联删除确认
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const deleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 组件卸载时清理内联删除确认计时器，避免在已卸载组件上触发 setState
  useEffect(() => () => {
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
  }, []);

  // classify 已修为互斥且不丢运行事实（types.ts）：failed+running 混合态
  // group='active'，行内暂停/取消（绑 group === 'active'）保持可见；
  // 失败/警告用下方非阻断徽章叠加提示，不改变分组与状态标签
  const group = classify(session);
  const sessionHasWarnings = hasWarnings(session);
  // 徽章计数：混合态计失败分段，「带警告完成」计后端 optional 警告数
  const warningCount = session.failedTasks + (session.warningTasks ?? 0);

  // 轮询更新不能被上一次慢请求挡住。重新展开也要重读，编辑卡片不会更新任务时间。
  useEffect(() => {
    if (!expanded) {
      setLoadingCards(false);
      return;
    }
    let current = true;
    setLoadingCards(true);
    setCardsError(null);
    Promise.all([
      invoke<AnkiCard[]>('get_document_cards', { documentId: session.documentId }),
      invoke<CustomAnkiTemplate[]>('get_all_custom_templates').catch(err => {
        if (current) debugLog.error('[AnkiTasks] loadTemplates failed:', err);
        return [] as CustomAnkiTemplate[];
      }),
    ]).then(([loadedCards, allTemplates]) => {
      if (!current) return;
      setCards(loadedCards);
      const uniqueTemplateIds = new Set(
        loadedCards
          .map(c => c.template_id)
          .filter((id): id is string => !!id && id.trim() !== '')
      );
      const map: Record<string, CustomAnkiTemplate> = {};
      if (uniqueTemplateIds.size > 0 && allTemplates.length > 0) {
        for (const tpl of allTemplates) {
          if (uniqueTemplateIds.has(tpl.id)) {
            map[tpl.id] = tpl;
          }
        }
      }
      setTemplateMap(map);
    }).catch((err: unknown) => {
      if (!current) return;
      debugLog.error('[AnkiTasks] loadCards failed:', err);
      setCardsError(getErrorMessage(err));
    }).finally(() => {
      if (current) setLoadingCards(false);
    });
    return () => { current = false; };
  }, [expanded, session.documentId, session.totalCards, session.lastUpdated, cardsRevision]);

  // 同一会话的行内和展开区共用操作状态，收起详情也不会提前释放重试锁。
  const act = useCallback(async (action: RowAction) => {
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy(action);
    try {
      if (action === 'pause') {
        await controlDocumentTask({ documentId: session.documentId, action: 'pause' });
        showGlobalNotification('success', t('taskDashboard.paused'));
      } else if (action === 'resume') {
        await controlDocumentTask({ documentId: session.documentId, action: 'resume' });
        showGlobalNotification('success', t('taskDashboard.resumed'));
      } else if (action === 'cancel') {
        await controlDocumentTask({ documentId: session.documentId, action: 'cancel' });
        showGlobalNotification('success', t('tasks.cancelled'));
      } else if (typeof action === 'object') {
        if (action.taskId !== undefined) {
          // trigger_task_processing 也接受 Pending。旧按钮不能重启已回到队列的分段。
          const failed = await listFailedDocumentTasks(session.documentId);
          if (failed.some(task => task.id === action.taskId)) {
            await controlDocumentTask({ action: 'retry', taskId: action.taskId });
            showGlobalNotification('success', t('taskDashboard.retryStarted', { count: 1 }));
          } else {
            showGlobalNotification('info', t('taskDashboard.retryNoLongerNeeded'));
          }
        } else {
          const result = await retryFailedDocumentTasks(session.documentId);
          if (result.total === 0) {
            showGlobalNotification('info', t('taskDashboard.retryNoLongerNeeded'));
          } else if (result.succeeded === 0) {
            showGlobalNotification('error', getErrorMessage(result.firstError) || t('errors.generation_failed'));
          } else if (result.failed === 0) {
            showGlobalNotification('success', t('taskDashboard.retryStarted', { count: result.succeeded }));
          } else {
            showGlobalNotification('warning', t('taskDashboard.retryPartial', { succeeded: result.succeeded, failed: result.failed }));
          }
        }
      } else if (action === 'delete') {
        await invoke('delete_document_session', { documentId: session.documentId });
        showGlobalNotification('success', t('taskDashboard.deleted'));
      }
      await onRefresh();
    } catch (err: unknown) {
      showGlobalNotification('error', getErrorMessage(err));
    } finally {
      if (typeof action === 'object') setRetryRevision(value => value + 1);
      setBusy(null);
      actionLockRef.current = false;
    }
  }, [session.documentId, onRefresh, t]);

  // 内联确认删除（点击一次显示确认态，3s 后回退；再次点击真删）
  const handleDelete = useCallback(() => {
    if (!deleteConfirm) {
      setDeleteConfirm(true);
      deleteTimerRef.current = setTimeout(() => setDeleteConfirm(false), 3000);
      return;
    }
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
    setDeleteConfirm(false);
    act('delete');
  }, [deleteConfirm, act]);

  // 行内一键导出 — 始终获取最新卡片，过滤错误卡，使用 extra_fields
  const handleQuickExport = useCallback(async () => {
    // 同步锁防止快速双击
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy('export');
    try {
      // 优先读取聊天块中持久化的编辑后卡片；若无则回退任务库卡片
      const [editedCards, freshCards] = await Promise.all([
        invoke<AnkiCard[]>(
          'chat_v2_get_anki_cards_from_block_by_document_id',
          { documentId: session.documentId },
        ).catch(() => []),
        invoke<AnkiCard[]>(
          'get_document_cards',
          { documentId: session.documentId },
        ),
      ]);
      const sourceCards = selectTaskExportCards(editedCards, freshCards);
      const exportable = sourceCards.filter(c => !c.is_error_card);
      if (exportable.length === 0) {
        showGlobalNotification('info', t('taskDashboard.noExportableCards'));
        return;
      }
      const normalizedCards = normalizeTaskCardsForExport(exportable);
      const result = await exportCardsAsApkg({
        cards: normalizedCards,
        deckName: session.documentName || 'Export',
      });
      // 在保存对话框里点了取消：不是失败，不提示
      if (result.cancelled) return;
      if (!result.success) throw new Error(t('chatV2.exportFailed'));
      const missingMedia = result.missingMedia ?? [];
      if (missingMedia.length > 0) {
        showGlobalNotification(
          'warning',
          t('taskDashboard.exportedMissingMedia', { count: missingMedia.length }),
        );
      } else {
        showGlobalNotification('success', t('taskDashboard.exported'));
      }
    } catch (err: unknown) {
      showGlobalNotification('error', getErrorMessage(err));
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  }, [session.documentId, session.documentName, t]);

  // 错误卡片
  const errorCards = useMemo(() => cards.filter(c => c.is_error_card), [cards]);
  // 正常卡片（分页）
  const normalCards = useMemo(() => cards.filter(c => !c.is_error_card), [cards]);
  const visibleCards = showAllCards ? normalCards : normalCards.slice(0, CARDS_PAGE_SIZE);
  const hasMoreCards = normalCards.length > CARDS_PAGE_SIZE;

  // 动态计算列和模板信息
  const { templateName, columns, isFallback } = useMemo(() => {
    if (normalCards.length === 0) {
      return { templateName: null, columns: [] as string[], isFallback: true };
    }

    const templateIds = [...new Set(
      normalCards
        .map(c => c.template_id)
        .filter((id): id is string => !!id && id.trim() !== '')
    )];

    // 单模板场景：直接使用模板声明的可见字段列表（过滤内部元数据字段）
    if (templateIds.length === 1 && templateMap[templateIds[0]]) {
      const tmpl = templateMap[templateIds[0]];
      const visibleFields = tmpl.fields.filter((f) => !isInternalCardField(f));
      if (visibleFields.length > 0) {
        return { templateName: tmpl.name, columns: visibleFields, isFallback: false };
      }
    }

    // 从卡片 extra_fields 推导列（保持首次出现顺序，过滤 `_` 开头与内部追踪键）
    const fieldKeys: string[] = [];
    const seen = new Set<string>();
    for (const c of normalCards) {
      const ef = c.extra_fields ?? c.fields;
      if (ef) {
        for (const k of Object.keys(ef)) {
          if (isInternalCardField(k)) continue;
          if (!seen.has(k)) { seen.add(k); fieldKeys.push(k); }
        }
      }
    }

    if (fieldKeys.length > 0) {
      const name = templateIds.length === 1 && templateMap[templateIds[0]]
        ? templateMap[templateIds[0]].name
        : templateIds.length > 1
          ? t('taskDashboard.multipleTemplates', { count: templateIds.length })
          : null;
      return { templateName: name, columns: fieldKeys, isFallback: false };
    }

    // 完全回退到 Front/Back
    return { templateName: null, columns: [], isFallback: true };
  }, [normalCards, templateMap, t]);

  const isRunning = group === 'active' && session.activeTasks > 0;

  return (
    <div
      className={`wb-at-row group/row${isRunning ? ' wb-at-row-running' : ''}`}
      data-agent-entity={`taskDashboard:${session.documentId}`}
    >
      {/* ---- 主行 ---- */}
      <div className="wb-at-row-summary">
        <DsButton
          variant="nav"
          className="wb-at-row-main"
          aria-expanded={expanded}
          aria-describedby={`${summaryId}-status ${summaryId}-cards`}
          aria-label={`${t(expanded ? 'taskDashboard.collapseDetail' : 'taskDashboard.expandDetail')} ${session.documentName || session.documentId} ${formatDate(session.createdAt)}`}
          onClick={onToggle}
        >
          {/* 展开箭头 */}
          <span className="text-muted-foreground/30 w-4 flex-shrink-0">
            {expanded
              ? <CaretDown size={14} />
              : <CaretRight size={14} />}
          </span>

          {/* 同名制卡批次在窄屏没有独立时间列，名称下保留创建时间。 */}
          <FileText className="hidden h-[15px] w-[15px] flex-shrink-0 text-muted-foreground/50 sm:block" />
          <span className="min-w-0 flex-1">
            <span className={`text-ui text-foreground [overflow-wrap:anywhere] ${expanded ? 'block' : 'line-clamp-2 sm:block sm:truncate'}`}>
              {session.documentName || session.documentId.slice(0, 12)}
            </span>
            <time dateTime={session.createdAt} className="block text-xs tabular-nums text-muted-foreground sm:hidden">
              {formatDate(session.createdAt)}
            </time>
          </span>

          {/* 非阻断警告徽章：混合态（运行中但有失败分段）/「带警告完成」。
              仅叠加提示，不改变状态标签与分组，也不拦任何操作 */}
          {sessionHasWarnings && (
            <span
              data-testid="wb-at-warning-badge"
              title={t('taskDashboard.sessionWarningsHint', {
                defaultValue: '存在失败或警告分段（不阻断运行与完成）',
              })}
              className="inline-flex flex-shrink-0 items-center gap-0.5 rounded-sm px-1 py-0.5 text-2xs font-medium text-warning bg-warning/10"
            >
              <Warning size={11} />
              {warningCount > 0 && <span className="tabular-nums">{warningCount}</span>}
            </span>
          )}

          {/* 状态（宽度与表头 60/72px 对齐，避免小屏列错位） */}
          <span id={`${summaryId}-status`} className="w-[60px] sm:w-[72px] flex-shrink-0">
            <StatusTag group={group} paused={group === 'active' && session.activeTasks === 0 && session.pausedTasks > 0} noCards={session.totalCards === 0} />
          </span>

          {/* 卡片数 */}
          <span id={`${summaryId}-cards`} className="wb-at-col-cards flex-shrink-0 text-right">
            <span className="sr-only">{t('taskDashboard.chartCards')}</span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {session.totalCards}
            </span>
          </span>

          {/* 进度（窄窗隐藏，随窗口分级而非视口） */}
          <span className="w-[140px] flex-shrink-0 wb-at-col-progress">
            <InlineProgress completed={session.completedTasks} total={session.totalTasks} failed={session.failedTasks} active={isRunning} />
          </span>

          {/* 时间 */}
          <span className="text-xs text-muted-foreground/60 w-[80px] text-right flex-shrink-0 tabular-nums hidden sm:block">
            {timeAgo(session.lastUpdated, t)}
          </span>
        </DsButton>

        {/* 操作按钮 — 桌面 fine 指针保持紧凑 24px + hover 提亮；
            ≥768 coarse 平板无 hover，容器常显且按钮放大到 44px 触控目标
            （宽度放开为 auto，避免多个 44px 按钮溢出固定 120px 列）。
            移动端（<768）隐藏：操作统一收入展开区的 44px 按钮（见下方） */}
        {!isSmallScreen && (
        <div
          className="wb-at-row-actions flex items-center justify-end gap-0 flex-shrink-0 min-w-[120px]
            opacity-60 group-hover/row:opacity-100 focus-within:opacity-100
            transition-opacity duration-150
            [@media(pointer:coarse)]:opacity-100
            [@media(pointer:coarse)]:w-auto [@media(pointer:coarse)]:min-w-[120px]"
        >
          {/* icon-only 按钮必须带 aria-label：CommonTooltip 只挂 aria-describedby
              （且仅悬停可见时），不构成可访问名称——读屏用户会听到空按钮 */}
          {group === 'active' && session.activeTasks > 0 && (
            <CommonTooltip content={t('pause')}>
              <DsButton size="sm" variant="ghost" onClick={() => act('pause')} disabled={!!busy} className="w-6 h-6 p-0" aria-label={t('pause')}>
                <Pause size={12} />
              </DsButton>
            </CommonTooltip>
          )}
          {session.pausedTasks > 0 && (
            <CommonTooltip content={t('resume')}>
              <DsButton size="sm" variant="ghost" onClick={() => act('resume')} disabled={!!busy} className="w-6 h-6 p-0" aria-label={t('resume')}>
                <Play size={12} />
              </DsButton>
            </CommonTooltip>
          )}
          {group === 'active' && (
            <CommonTooltip content={t('tasks.cancelTask')}>
              <DsButton size="sm" variant="ghost" onClick={() => act('cancel')} disabled={!!busy} className="w-6 h-6 p-0" aria-label={t('tasks.cancelTask')}>
                <XCircle size={12} />
              </DsButton>
            </CommonTooltip>
          )}
          {/* 只要存在失败分段就常显重试入口（此前附带 pausedTasks === 0 的隐藏
              条件：失败 + 暂停并存的会话在行内找不到重试，只能展开后再找） */}
          {session.failedTasks > 0 && (
            <CommonTooltip content={t('taskDashboard.retryFailed')}>
              <DsButton size="sm" variant="ghost" onClick={() => act({ retry: true })} disabled={!!busy} className="w-6 h-6 p-0" aria-label={t('taskDashboard.retryFailed')}>
                <ArrowCounterClockwise size={12} />
              </DsButton>
            </CommonTooltip>
          )}
          {session.totalCards > 0 && (
            <CommonTooltip content={t('taskDashboard.quickExport')}>
              <DsButton size="sm" variant="ghost" onClick={handleQuickExport} disabled={!!busy || loadingCards} className="w-6 h-6 p-0" aria-label={t('taskDashboard.quickExport')}>
                <DownloadSimple size={12} />
              </DsButton>
            </CommonTooltip>
          )}
          {session.sourceSessionId && onJump && (
            <CommonTooltip content={t('taskDashboard.jumpToChat')}>
              <DsButton size="sm" variant="ghost" onClick={onJump} className="w-6 h-6 p-0" aria-label={t('taskDashboard.jumpToChat')}>
                <ArrowSquareOut size={12} />
              </DsButton>
            </CommonTooltip>
          )}
          {/* 内联删除确认 */}
          <CommonTooltip content={deleteConfirm ? t('taskDashboard.confirmDeleteHint') : t('taskDashboard.deleteSession')}>
            <DsButton
              size="sm"
              variant={deleteConfirm ? 'danger' : 'ghost'}
              onClick={handleDelete}
              disabled={!!busy}
              className={`h-6 p-0 ${deleteConfirm ? 'px-2 gap-1' : 'w-6'}`}
              aria-label={deleteConfirm ? t('taskDashboard.confirmDeleteHint') : t('taskDashboard.deleteSession')}
            >
              <Trash size={12} />
              {deleteConfirm && (
                <span className="text-2xs">{t('taskDashboard.confirmDeleteHint')}</span>
              )}
            </DsButton>
          </CommonTooltip>
        </div>
        )}
      </div>

      {/* ---- 展开区域 ----（ui-rise-in：与设置 TabsContent 同款挂载入场，reduced-motion 自动降级） */}
      {expanded && (
        <div className="wb-at-row-detail space-y-3 ui-rise-in">
          {/* 属性行 */}
          <div className="space-y-0.5">
            <PropRow icon={<Hash size={14} />} label={t('taskDashboard.colStatus')}>
              <StatusTag group={group} paused={group === 'active' && session.activeTasks === 0 && session.pausedTasks > 0} noCards={session.totalCards === 0} />
              {group === 'active' && (
                <span className="ml-2 text-xs text-muted-foreground">
                  {session.activeTasks} {t('taskDashboard.statusActive')} / {session.pausedTasks} {t('taskDashboard.statusPaused')}
                  {/* 混合态：运行组里失败分段不静默，明示计数（重试入口在下方常显） */}
                  {session.failedTasks > 0 && (
                    <span className="ml-1 text-warning">
                      / {session.failedTasks} {t('taskDashboard.statusFailed')}
                    </span>
                  )}
                </span>
              )}
            </PropRow>
            <PropRow icon={<ChartBar size={14} />} label={t('taskDashboard.progressLabel')}>
              <InlineProgress completed={session.completedTasks} total={session.totalTasks} failed={session.failedTasks} active={isRunning} />
            </PropRow>
            <PropRow icon={<TrendUp size={14} />} label={t('taskDashboard.propTotalCards')}>
              <span className="tabular-nums">{session.totalCards}</span>
            </PropRow>
            <PropRow icon={<Circle size={14} />} label={t('taskDashboard.timeCreated')}>
              {formatDate(session.createdAt)}
            </PropRow>
            <PropRow icon={<Circle size={14} />} label={t('taskDashboard.timeUpdated')}>
              {formatDate(session.lastUpdated)}
            </PropRow>
          </div>

          {/* 操作按钮（移动端为唯一操作入口，桌面端行头已展示导出/重试/删除） */}
          {isSmallScreen && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {session.totalCards > 0 && (
                <DsButton size="sm" variant="default" onClick={handleQuickExport} disabled={!!busy || loadingCards}>
                  <DownloadSimple size={14} />{t('taskDashboard.exportApkg')}
                </DsButton>
              )}
              {group === 'active' && session.activeTasks > 0 && (
                <DsButton size="sm" variant="default" onClick={() => act('pause')} disabled={!!busy}>
                  <Pause size={14} />{t('pause')}
                </DsButton>
              )}
              {session.pausedTasks > 0 && (
                <DsButton size="sm" variant="default" onClick={() => act('resume')} disabled={!!busy}>
                  <Play size={14} />{t('resume')}
                </DsButton>
              )}
              {group === 'active' && (
                <DsButton size="sm" variant="default" onClick={() => act('cancel')} disabled={!!busy}>
                  <XCircle size={14} />{t('tasks.cancelTask')}
                </DsButton>
              )}
              {session.sourceSessionId && onJump && (
                <DsButton size="sm" variant="default" onClick={onJump}>
                  <ArrowSquareOut size={14} />{t('taskDashboard.jumpToChat')}
                </DsButton>
              )}
              <DsButton
                size="sm"
                variant={deleteConfirm ? 'danger' : 'default'}
                onClick={handleDelete}
                disabled={!!busy}
              >
                <Trash size={14} />
                {deleteConfirm ? t('taskDashboard.confirmDeleteHint') : t('taskDashboard.deleteSession')}
              </DsButton>
            </div>
          )}

          {/* 失败分段面板 — 展示后端写入的 error_message + 逐段/整体重试入口 */}
          {session.failedTasks > 0 && (
            <FailedTasksPanel
              documentId={session.documentId}
              failedCount={session.failedTasks}
              lastUpdated={session.lastUpdated}
              retryRevision={retryRevision}
              busy={!!busy}
              retrying={typeof busy === 'object' ? busy : null}
              onRetry={taskId => act({ retry: true, taskId })}
            />
          )}

          {/* 错误卡片详情（从已加载卡片中提取） */}
          {!loadingCards && !cardsError && errorCards.length > 0 && (
            <div className="py-1 space-y-1">
              <div className="text-xs font-medium text-warning">
                {t('taskDashboard.errorCardsFound', { count: errorCards.length })}
              </div>
              {errorCards.slice(0, 3).map((c, i) => (
                <div key={c.id || i} className="text-xs text-muted-foreground pl-4 py-0.5">
                  <span className="text-foreground/60 truncate inline-block max-w-[200px] align-middle">
                    {c.front || '—'}
                  </span>
                  {c.error_content && (
                    <span className="text-warning/70 ml-2 [overflow-wrap:anywhere]">
                      {t('taskDashboard.errorReason')}: {c.error_content}
                    </span>
                  )}
                </div>
              ))}
              {errorCards.length > 3 && (
                <div className="text-xs text-muted-foreground/30 pl-4">
                  +{errorCards.length - 3} ...
                </div>
              )}
            </div>
          )}

          {/* 卡片列表 */}
          {loadingCards ? (
            <div role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground justify-center">
              <CircleNotch size={16} className="animate-spin" />{t('taskDashboard.loadingCards')}
            </div>
          ) : cardsError ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 text-destructive [overflow-wrap:anywhere]">
                {t('errors.load_cards_failed')} {cardsError}
              </span>
              <DsButton size="sm" variant="utility" onClick={() => setCardsRevision(value => value + 1)}>
                <ArrowCounterClockwise size={14} />{t('taskDashboard.retry')}
              </DsButton>
            </div>
          ) : normalCards.length > 0 ? (
            <div className="min-w-0 max-w-full overflow-hidden">
              {/* 模板标签 */}
              {templateName && (
                <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs">
                  <span className="text-muted-foreground/50">{t('taskDashboard.templateLabel')}</span>
                  <span className="text-foreground/70 font-medium">{templateName}</span>
                </div>
              )}
              {/* 表头+卡片列表 — 可水平滚动，避免窄容器多列时列宽坍缩或撑破父容器 */}
              <div className="w-full max-w-full overflow-x-auto" data-testid="session-cards-scroll-container">
              <CustomScrollArea className="min-w-0 max-w-full" orientation="horizontal" fullHeight={false}>
                <div style={!isFallback && columns.length > 2 ? { minWidth: `${columns.length * 120 + 36}px` } : undefined}>
                  {/* 表头 — 根据模板字段动态生成列 */}
                  <div className="flex items-center gap-3 px-2 py-1.5 text-xs font-medium text-muted-foreground/50 uppercase tracking-wider">
                    <span className="w-6 text-right flex-shrink-0">#</span>
                    {isFallback ? (
                      <>
                        <span className="flex-1 min-w-[100px]">{t('taskDashboard.cardFront')}</span>
                        <span className="flex-1 min-w-[100px]">{t('taskDashboard.cardBack')}</span>
                      </>
                    ) : (
                      columns.map(col => (
                        <span key={col} className="flex-1 min-w-[100px] truncate">{col}</span>
                      ))
                    )}
                  </div>
                  {/* show-more 分页 — 展开后解除高度限制 */}
                  <CustomScrollArea
                    className={showAllCards ? 'max-h-[600px] min-h-0' : 'max-h-[280px] min-h-0'}
                    fullHeight={false}
                  >
                    {visibleCards.map((c, i) => (
                      <div key={c.id || i} className="flex items-start gap-3 px-2 py-2 hover:bg-[var(--interactive-hover)] transition-colors">
                        <span className="text-2xs text-muted-foreground/30 mt-0.5 w-6 text-right flex-shrink-0 tabular-nums">
                          {i + 1}
                        </span>
                        {isFallback ? (
                          <>
                            <div className="flex-1 min-w-[100px] text-ui text-foreground/90 truncate">
                              {c.front || '—'}
                            </div>
                            <div className="flex-1 min-w-[100px] text-ui text-muted-foreground truncate">
                              {c.back || '—'}
                            </div>
                          </>
                        ) : (
                          columns.map((col, ci) => (
                            <div
                              key={col}
                              className={`flex-1 min-w-[100px] text-ui truncate ${ci === 0 ? 'text-foreground/90' : 'text-muted-foreground'}`}
                            >
                              {getCardFieldValue(c, col)}
                            </div>
                          ))
                        )}
                      </div>
                    ))}
                  </CustomScrollArea>
                </div>
              </CustomScrollArea>
              </div>
              {hasMoreCards && (
                <DsButton variant="ghost" size="sm" onClick={() => setShowAllCards(v => !v)} className="w-full !py-1.5 text-sm text-muted-foreground/50 hover:text-muted-foreground">
                  {showAllCards
                    ? t('taskDashboard.showLessCards')
                    : t('taskDashboard.showMoreCards', { remaining: normalCards.length - CARDS_PAGE_SIZE })}
                </DsButton>
              )}
            </div>
          ) : session.totalCards === 0 ? (
            <p className="text-ui text-muted-foreground/40 py-3">{t('taskDashboard.noCards')}</p>
          ) : null}
        </div>
      )}
    </div>
  );
};
