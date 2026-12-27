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
import { CaretLeft, CaretRight, CircleNotch, FileText, NotePencil } from '@phosphor-icons/react';
import { DsDialog, DsDialogHeader, DsDialogTitle, DsDialogFooter } from '@/components/ui/DsDialog';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { TouchTarget, touchTargetCoarseClassName } from '@/components/ui/TouchTarget';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { dstu, folderApi, type DstuNode } from '@/dstu';
import { listStudySpaceProfiles } from '@/shared/study-space/studySpaceApi';
import { isInternalMemoryVfsNode } from '../../../contracts/memory-vfs';
import { cn } from '@/lib/utils';
import { useImeCompositionGuard } from './imeGuard';
import { disambiguateTabTitles, type TabTitleInput } from './tabTitleDisambiguation';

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

// Bound space memory may outlive a move or a change to the global memory root.
async function memoryFolderPaths() {
  const [config, profiles] = await Promise.all([
    import('@/api/memoryApi').then(api => api.getMemoryConfig()),
    listStudySpaceProfiles(),
  ]);
  const rootId = config.memoryRootFolderId;
  if (rootId !== null && (!rootId || !config.memoryRootFolderTitle?.trim())) return undefined;
  const ids = new Set<string>();
  if (rootId) ids.add(rootId);
  for (const profile of profiles) {
    // Older profile projections omit this field.
    if ('memoryFolderId' in profile && typeof profile.memoryFolderId === 'string') {
      const id = profile.memoryFolderId.trim();
      if (id) ids.add(id);
    }
  }
  const paths = await Promise.all([...ids].map(async id => {
    const crumbs = await folderApi.getBreadcrumbs(id);
    if (!crumbs.ok) return undefined;
    // A purged binding with no folder has no live descendants.
    if (id !== rootId && crumbs.value.length === 0) return null;
    if (crumbs.value.at(-1)?.id !== id) return undefined;
    return crumbs.value.map(({ name }) => name.trim());
  }));
  if (paths.includes(undefined)) return undefined;
  return paths.filter((path): path is string[] => Boolean(path));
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
  const ime = useImeCompositionGuard();
  const rootLabel = t('learningHub:finder.folderPicker.root', '根目录');
  const untitled = t('chatV2:selectionToolbar.saveAsNoteDefaultTitle', '未命名笔记');

  // Only compare eligible namesakes. The distinguishing folder may be in the middle of the path.
  const folders = React.useMemo(() => {
    const groups = new Map<string, (TabTitleInput & { time: string; tag: string })[]>();
    for (const note of notes) {
      const name = note.name || untitled;
      const group = groups.get(name) ?? [];
      const updated = new Date(note.updatedAt);
      const time = note.updatedAt > 0 && Number.isFinite(updated.getTime()) ? updated.toTimeString().slice(0, 5) : '';
      const tags = note.metadata?.tags;
      const tag = Array.isArray(tags) && typeof tags[0] === 'string' ? tags[0].trim() : '';
      group.push({ key: note.id, title: folderLabelOf(note) || rootLabel, time, tag });
      groups.set(name, group);
    }
    return new Map([...groups.values()].flatMap(group => {
      const labels = disambiguateTabTitles(group, { compactBudget: 8, prefixHintUnits: 2 });
      for (const { key, title, time, tag } of group) {
        const twins = group.filter(item => item.title === title);
        if (twins.length < 2) continue;
        // Keep the distinguishing text first, including when the folder itself is truncated.
        let hint = time;
        if (tag && tag.length <= 6 && !twins.some(item => item.key !== key && item.tag === tag)) {
          hint = '「' + tag + '」';
        } else if (!time || twins.some(item => item.key !== key && item.time === time)) {
          const suffix = key.slice(-4);
          const sameSuffix = twins.filter(item => item.key.endsWith(suffix)).map(item => item.key).sort();
          hint = sameSuffix.length === 1 ? `#${suffix}` : `#${suffix}·${sameSuffix.indexOf(key) + 1}`;
        }
        const label = labels.get(key)!;
        labels.set(key, { ...label, display: `${hint} · ${label.display}`, fullTitle: `${hint} · ${title}` });
      }
      return [...labels];
    }));
  }, [notes, rootLabel, untitled]);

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
      const memoryPaths = await memoryFolderPaths().catch(() => undefined);
      if (seq !== requestSeqRef.current) return;
      if (memoryPaths === undefined) {
        setError(t('chatV2:selectionToolbar.appendToNoteConfigError', '无法读取记忆目录配置，暂时无法确认哪些笔记可以追加。'));
      } else {
        const eligible = new Map<string, DstuNode>();
        let offset = 0;
        let page = result.value;
        for (;;) {
          for (const node of page) {
            if (node.type !== 'note' || isInternalMemoryVfsNode(node)) continue;
            const folders = (node.path ?? '').split('/').filter(Boolean).slice(0, -1);
            if (memoryPaths.some(path => path.every((name, i) => folders[i]?.trim() === name))) continue;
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
        setIsLoading(false);
        return eligible;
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

  // Leaving the append step must also invalidate a pending confirmation read.
  React.useLayoutEffect(() => () => { requestSeqRef.current++; }, [open]);

  // 📱 内联子屏：Android 返回键 = 回到上一步（目录选择）
  useEffect(() => {
    if (!open || !inline) return;
    return registerBackHandler(() => {
      onBack();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [open, inline, onBack]);

  const selected = isLoading ? null : notes.find((note) => note.id === selectedId) ?? null;
  const selectedFolder = selected && folders.get(selected.id);

  const handleConfirm = async (note = selected) => {
    if (!note || isSaving || isLoading || !notes.includes(note)) return;
    // Directory changes need not emit a resource event. Recheck the same filtered
    // search and identity before handing the excerpt to the write transaction.
    const checking = load(query);
    const seq = requestSeqRef.current;
    const eligible = await checking;
    if (!eligible || seq !== requestSeqRef.current) return;
    const current = eligible.get(note.id);
    if (!current || current.path !== note.path || current.name !== note.name) {
      setError(t('chatV2:inputBar.resourceChanged', '资料已更改，请重新选择。'));
      return;
    }
    const saved = await onConfirm({ id: current.id, name: current.name });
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
    <div className={cn('shrink-0 pb-2 [@media(pointer:coarse)]:pb-0', inline ? 'px-3 pt-2' : 'px-5 pt-1')}>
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
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={() => {
          if (ime.isComposingRef.current) ime.onCompositionEnd();
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || !selected) return;
          e.stopPropagation();
          if (ime.shouldIgnoreKeyEvent(e)) return;
          e.preventDefault();
          if (!e.repeat) handleConfirm();
        }}
      />
      <div
        className={cn(
          'mt-2 flex min-h-4 min-w-0 items-center px-1 text-xs [@media(pointer:coarse)]:mt-0',
          touchTargetCoarseClassName,
        )}
        role={selected ? 'status' : undefined}
      >
        {selected && selectedFolder ? (
          <details key={selected.id} className="group min-w-0 flex-1">
            <summary
              tabIndex={0}
              aria-label={`${selected.name || untitled} — ${selectedFolder.fullTitle}`}
              className={cn(
                'flex cursor-pointer items-center gap-2 rounded-sm focus-visible:ring-2 focus-visible:ring-ring',
                touchTargetCoarseClassName,
              )}
            >
              <bdi className="min-w-0 flex-1 truncate">{selected.name || untitled}</bdi>
              <bdi className="max-w-[55%] truncate text-muted-foreground">{selectedFolder.display}</bdi>
              <CaretRight size={14} aria-hidden="true" className="shrink-0 group-open:rotate-90" />
            </summary>
            <div
              tabIndex={0}
              className="scroll-area--native max-h-[15dvh] overflow-y-auto overscroll-contain py-1 pr-3 [overflow-wrap:anywhere]"
              data-selectable="true"
            >
              <bdi className="block">{selected.name || untitled}</bdi>
              <bdi className="block text-muted-foreground">{selectedFolder.fullTitle}</bdi>
            </div>
          </details>
        ) : error && notes.length > 0 ? (
          <span role="alert" className="text-muted-foreground">{error}</span>
        ) : !query.trim() && (
          <span className="text-muted-foreground">{t('chatV2:selectionToolbar.appendToNoteRecent', '最近编辑')}</span>
        )}
      </div>
    </div>
  );

  const listBody = isLoading ? (
    <div className="flex items-center justify-center h-32 px-5" role="status" aria-busy="true">
      <CircleNotch size={20} className="motion-safe:animate-spin text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">{t('common:loading')}</span>
    </div>
  ) : error && notes.length === 0 ? (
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
        const folder = folders.get(note.id)!;
        const name = note.name || untitled;
        const date = formatDate(note.updatedAt);
        return (
          <TouchTarget asChild key={note.id}>
            <div
              role="option"
              aria-selected={isSelected}
              aria-label={[name, folder.fullTitle, date].filter(Boolean).join(' ')}
              title={`${name} — ${folder.fullTitle}`}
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
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.stopPropagation();
                if (ime.shouldIgnoreKeyEvent(e)) return;
                e.preventDefault();
                if (e.repeat) return;
                if (e.key === 'Enter' && isSelected) handleConfirm(note);
                else setSelectedId(note.id);
              }}
            >
              <FileText
                size={16}
                className={cn('shrink-0', isSelected ? 'text-primary' : 'text-muted-foreground')}
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm truncate">{name}</div>
                <bdi className="block text-xs text-muted-foreground truncate">{folder.display}</bdi>
              </div>
              {date && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{date}</span>}
            </div>
          </TouchTarget>
        );
      })}
    </div>
  );

  const results = (
    <div className={cn(
      'scroll-area--native min-h-0 overflow-y-auto overscroll-contain',
      inline ? 'flex-1' : 'mb-3 h-[320px] max-h-[50vh]',
    )}>
      {listBody}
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

        {results}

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

        {results}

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
