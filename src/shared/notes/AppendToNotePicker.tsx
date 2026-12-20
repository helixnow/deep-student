/**
 * 「追加到已有笔记」笔记选择器（SaveAsNoteFolderPicker 的另一步）。
 *
 * - 列表：DSTU 智能文件夹模式 `dstu.list('/', { typeFilter: 'note' })`，后端按
 *   updated_at 倒序（最近编辑在前）；输入关键词后同一接口带 search（标题/正文）
 * - 桌面：DsDialog；窄屏（inline）：absolute inset-0 全屏子屏，外层由
 *   SaveAsNoteFolderPicker 套 fixed 承载 + 统一顶栏隔离（与 FolderPickerDialog 同契约），
 *   顶栏自绘「返回 + 标题」，Android 返回键 = 回到「新建笔记」目录选择步骤
 * - 移动端不自动聚焦搜索框（避免一进来就弹软键盘遮住列表）
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretLeft, CircleNotch, FileText, NotePencil } from '@phosphor-icons/react';
import { DsDialog, DsDialogHeader, DsDialogTitle, DsDialogFooter } from '@/components/ui/DsDialog';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { TouchTarget } from '@/components/ui/TouchTarget';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { dstu, folderApi, type DstuNode } from '@/dstu';
import { isInternalMemoryVfsNode } from '../../../contracts/memory-vfs';
import { cn } from '@/lib/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

/** 可选笔记上限，记忆和系统目录不占名额。 */
export const APPEND_NOTE_LIST_LIMIT = 50;
/** 搜索防抖 */
const SEARCH_DEBOUNCE_MS = 200;

export interface AppendTargetNote {
  id: string;
  name: string;
}

export interface AppendToNotePickerProps {
  open: boolean;
  /** 窄屏全屏子屏 */
  inline: boolean;
  title: string;
  /** 回到「新建笔记」目录选择步骤 */
  onBack: () => void;
  /** 关闭整个流程 */
  onCancel: () => void;
  onConfirm: (note: AppendTargetNote) => void | Promise<boolean | undefined>;
  /** 是否正在保存追加，防止重复提交 */
  isSaving?: boolean;
}

/** 从 DSTU 路径取所在目录（"/高考复习/函数/note_x" → "高考复习 / 函数"；根目录返回空串） */
function folderLabelOf(node: DstuNode): string {
  const segments = (node.path || '').split('/').filter(Boolean);
  return segments.slice(0, -1).join(' / ');
}

export const AppendToNotePicker: React.FC<AppendToNotePickerProps> = ({
  open,
  inline,
  title,
  onBack,
  onCancel,
  onConfirm,
  isSaving = false,
}) => {
  const { t, i18n } = useTranslation(['chatV2', 'learningHub', 'common']);
  const [query, setQuery] = useState('');
  const [notes, setNotes] = useState<DstuNode[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const load = useCallback(async (search: string) => {
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setSelectedId(null);
    setNotes([]);
    setError(null);
    const keyword = search.trim();
    const readPage = (offset: number) => dstu.list('/', {
      typeFilter: 'note',
      search: keyword || undefined,
      limit: APPEND_NOTE_LIST_LIMIT,
      offset,
      sortBy: 'updatedAt',
      sortOrder: 'desc',
    });
    const result = await readPage(0);
    // 只认最后一次请求，丢弃慢返回的旧关键词结果
    if (seq !== requestSeqRef.current) return;
    if (result.ok) {
      // 记忆笔记（AI 长期记忆）与内部目录不作为追加目标：学习内容追加进去会污染记忆
      // null 表示未配置，undefined 表示无法确认。只比较完整前缀，允许其他目录下的同名文件夹。
      const memoryPath = await import('@/api/memoryApi')
        .then(async ({ getMemoryConfig }) => {
          const config = await getMemoryConfig();
          const rootId = config.memoryRootFolderId;
          if (rootId === null) return null;
          if (!rootId || !config.memoryRootFolderTitle?.trim()) return undefined;
          const crumbs = await folderApi.getBreadcrumbs(rootId);
          if (!crumbs.ok || crumbs.value.at(-1)?.id !== rootId) return undefined;
          return crumbs.value.map(({ name }) => name.trim());
        })
        .catch(() => undefined);
      if (seq !== requestSeqRef.current) return;
      if (memoryPath === undefined) {
        setError(t('chatV2:selectionToolbar.appendToNoteConfigError', '无法读取记忆目录配置，暂时无法确认哪些笔记可以追加。'));
      } else {
        const eligible = new Map<string, DstuNode>();
        let offset = 0;
        let page = result.value;
        for (;;) {
          for (const node of page) {
            if (node.type !== 'note' || isInternalMemoryVfsNode(node)) continue;
            const folders = (node.path ?? '').split('/').filter(Boolean).slice(0, -1);
            if (memoryPath?.every((name, i) => folders[i]?.trim() === name)) continue;
            eligible.set(node.id, node);
            if (eligible.size === APPEND_NOTE_LIST_LIMIT) break;
          }
          if (eligible.size === APPEND_NOTE_LIST_LIMIT || page.length < APPEND_NOTE_LIST_LIMIT) break;
          offset += page.length;
          const next = await readPage(offset);
          if (seq !== requestSeqRef.current) return;
          if (!next.ok) {
            setError(next.error.toUserMessage());
            setIsLoading(false);
            return;
          }
          page = next.value;
        }
        setNotes([...eligible.values()]);
      }
    } else {
      setError(result.error.toUserMessage());
    }
    setIsLoading(false);
  }, [t]);

  // 打开时重置；关键词变化防抖后重新查询（首次打开立即查）
  const openedRef = useRef(false);
  useEffect(() => {
    if (!open) {
      openedRef.current = false;
      requestSeqRef.current += 1;
      return;
    }
    const first = !openedRef.current;
    openedRef.current = true;
    if (first) {
      void load(query);
      return;
    }
    const timer = window.setTimeout(() => { void load(query); }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [open, query, load]);

  // 📱 内联子屏：Android 返回键 = 回到上一步（目录选择）
  useEffect(() => {
    if (!open || !inline) return;
    return registerBackHandler(() => {
      onBack();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [open, inline, onBack]);

  const selected = isLoading ? null : notes.find((note) => note.id === selectedId) ?? null;

  const handleConfirm = async (note = selected) => {
    if (!note || isSaving || isLoading || !notes.includes(note)) return;
    const seq = requestSeqRef.current;
    const saved = await onConfirm({ id: note.id, name: note.name });
    if (saved === false && seq === requestSeqRef.current) void load(query);
  };

  const formatDate = (ms: number) => {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    try {
      return new Date(ms).toLocaleDateString(i18n.language || undefined, { month: 'short', day: 'numeric' });
    } catch {
      return '';
    }
  };

  const searchBox = (
    <div className={cn('shrink-0 pb-2', inline ? 'px-3 pt-2' : 'px-5 pt-1')}>
      <Input
        type="search"
        value={query}
        onChange={(e) => {
          if (e.target.value === query) return;
          // Invalidate the selection and in-flight request before debounce.
          requestSeqRef.current++;
          setNotes([]);
          setSelectedId(null);
          setIsLoading(true);
          setError(null);
          setQuery(e.target.value);
        }}
        placeholder={t('chatV2:selectionToolbar.appendToNoteSearchPlaceholder', '搜索笔记标题或内容')}
        aria-label={t('chatV2:selectionToolbar.appendToNoteSearchPlaceholder', '搜索笔记标题或内容')}
        autoFocus={!inline}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && selected && !isComposingKeyEvent(e)) {
            e.preventDefault();
            handleConfirm();
          }
        }}
      />
      {selected && <p className="truncate px-1 pt-2 text-xs" role="status" title={selected.name}>{selected.name}</p>}
      {!selected && !query.trim() && (
        <div className="px-1 pt-2 text-xs text-muted-foreground">
          {t('chatV2:selectionToolbar.appendToNoteRecent', '最近编辑')}
        </div>
      )}
    </div>
  );

  const listBody = isLoading ? (
    <div className="flex items-center justify-center h-32 px-5" role="status" aria-busy="true">
      <CircleNotch size={20} className="motion-safe:animate-spin text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">{t('common:loading')}</span>
    </div>
  ) : error ? (
    <div className="flex flex-col items-center justify-center gap-2 min-h-32 px-5 text-sm text-center">
      <p role="alert" className="text-destructive">{error}</p>
      <DsButton variant="outline" size="sm" onClick={() => void load(query)}>{t('common:retry')}</DsButton>
    </div>
  ) : notes.length === 0 ? (
    <div role="status" className="flex items-center justify-center min-h-12 break-words px-5 text-sm text-muted-foreground text-center [overflow-wrap:anywhere]">
      {query.trim()
        ? t('chatV2:selectionToolbar.appendToNoteNoMatch', { query: query.trim() })
        : t('chatV2:selectionToolbar.appendToNoteEmpty', '没有找到笔记')}
    </div>
  ) : (
    <div
      className={cn('py-1', inline ? 'px-3' : 'px-5')}
      role="listbox"
      aria-label={title}
      data-testid="append-note-list"
    >
      {notes.map((note) => {
        const isSelected = note.id === selectedId;
        const folder = folderLabelOf(note);
        const date = formatDate(note.updatedAt);
        return (
          <TouchTarget asChild key={note.id}>
            <div
              role="option"
              aria-selected={isSelected}
              tabIndex={0}
              data-note-id={note.id}
              className={cn(
                'flex w-full items-center justify-start gap-2 py-2 px-3 rounded-md cursor-pointer',
                'transition-all duration-150 ease-out active:scale-[0.99]',
                'focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.35)]',
                isSelected && 'bg-primary/10 text-primary shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.2)]',
                !isSelected && 'hover:bg-[var(--interactive-hover)]',
              )}
              onClick={() => setSelectedId(note.id)}
              onDoubleClick={() => handleConfirm(note)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (isSelected) {
                    handleConfirm(note);
                  } else {
                    setSelectedId(note.id);
                  }
                } else if (e.key === ' ') {
                  e.preventDefault();
                  setSelectedId(note.id);
                }
              }}
            >
              <FileText
                size={16}
                className={cn('shrink-0', isSelected ? 'text-primary' : 'text-muted-foreground')}
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm truncate">
                  {note.name || t('chatV2:selectionToolbar.saveAsNoteDefaultTitle', '未命名笔记')}
                </div>
                <div className="text-xs text-muted-foreground truncate">
                  {folder || t('learningHub:finder.folderPicker.root', '根目录')}
                </div>
              </div>
              {date && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{date}</span>}
            </div>
          </TouchTarget>
        );
      })}
    </div>
  );

  const backToCreate = (
    <DsButton variant="ghost" size="sm" onClick={onBack} disabled={isSaving} className="gap-1.5 px-2 max-w-full">
      <NotePencil size={14} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{t('chatV2:selectionToolbar.appendToNoteBackToCreate', '改为新建笔记')}</span>
    </DsButton>
  );

  const confirmLabel = t('chatV2:selectionToolbar.appendToNoteConfirm', '追加');

  if (!open) return null;

  if (inline) {
    return (
      <div
        className="absolute inset-0 z-40 flex min-h-0 flex-col overflow-hidden bg-background"
        role="dialog"
        aria-label={title}
        data-testid="append-note-picker"
        data-inline="true"
      >
        <div
          className="flex items-center gap-1 border-b border-border/50 pl-1 pr-2 pb-1.5 shrink-0"
          style={{
            paddingTop: 'calc(0.375rem + var(--mobile-safe-area-top, var(--android-safe-area-top, env(safe-area-inset-top, 0px))))',
          }}
        >
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onBack}
            disabled={isSaving}
            aria-label={t('common:back')}
            className="gap-1 px-2 shrink-0"
          >
            <CaretLeft className="h-4 w-4" aria-hidden="true" />
            {t('common:back')}
          </DsButton>
          <h2 className="text-sm font-semibold truncate">{title}</h2>
        </div>

        {searchBox}

        <CustomScrollArea className="flex-1 min-h-0" fullHeight>
          {listBody}
        </CustomScrollArea>

        <div className="flex items-center justify-end gap-2 border-t border-border/50 px-3 py-2 shrink-0 bg-background pb-[calc(0.5rem+var(--mobile-safe-area-bottom,var(--android-safe-area-bottom,env(safe-area-inset-bottom,0px))))]">
          <div className="mr-auto min-w-0">{backToCreate}</div>
          <DsButton variant="ghost" size="sm" onClick={onCancel} disabled={isSaving} className="px-4">
            {t('common:cancel')}
          </DsButton>
          <DsButton variant="primary" size="sm" onClick={() => handleConfirm()} disabled={!selected || isSaving} className="px-4">
            {confirmLabel}
          </DsButton>
        </div>
      </div>
    );
  }

  return (
    <DsDialog
      open={open}
      onOpenChange={(next) => { if (!next && !isSaving) onCancel(); }}
      maxWidth="max-w-md"
    >
      <div data-testid="append-note-picker" data-inline="false" className="contents">
        <DsDialogHeader>
          <DsDialogTitle className="flex items-center gap-2">
            <NotePencil size={16} className="text-muted-foreground" />
            {title}
          </DsDialogTitle>
        </DsDialogHeader>

        {searchBox}

        <div className="h-[320px] max-h-[50vh] overflow-hidden mb-3">
          <CustomScrollArea className="h-full" fullHeight>
            {listBody}
          </CustomScrollArea>
        </div>

        <DsDialogFooter>
          <div className="mr-auto min-w-0">{backToCreate}</div>
          <DsButton variant="ghost" size="sm" onClick={onCancel} disabled={isSaving}>
            {t('common:cancel')}
          </DsButton>
          <DsButton variant="primary" size="sm" onClick={() => handleConfirm()} disabled={!selected || isSaving}>
            {confirmLabel}
          </DsButton>
        </DsDialogFooter>
      </div>
    </DsDialog>
  );
};
