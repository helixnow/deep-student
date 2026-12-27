import React, { useState, useEffect, useLayoutEffect, useRef, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import { type NoteContentStats } from '../notesUtils';
import { CaretRight, CircleNotch, Folder, FileText, WarningCircle, Tag as TagIcon, X, Plus, Smiley } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { NoteGlyph } from './NoteGlyph';
import { ALL_NOTE_ICONS, NOTE_APPEARANCE_ICONS, NOTE_ICON_GROUPS, renderNoteIcon, useNoteAppearance } from '../noteAppearance';
import { coarseHitClassForBadge16, coarseHitClassFor32 } from '@/components/ui/coarseHit';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { registerContentDirtyChecker, registerContentSaveHandler } from '@/features/workbench/apps/content/contentDirtyRegistry';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { isAndroidMobileShell } from '@/utils/platform';
import { cn } from '@/utils/cn';
import { springSnap, motionSafe } from '@/styles/motion-springs';
import { useTagSuggestions } from '../hooks/useTagSuggestions';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import {
  NOTE_TAG_MAX_CHARS,
  NOTE_TAGS_MAX_COUNT,
  isInternalSystemNoteTag,
  sanitizeNoteTitleInput,
  splitNoteTags,
  validateNoteTag,
} from '../noteInputLimits';
import './NotesEditorHeader.css';

// A title is committed on blur, unlike body text. Keep its pending edit across Android
// WebView recreation without renaming the note (or rewriting its links) on every key.
function pendingTitle(noteId: string, baseline: string, edit?: string): string | undefined {
    if (!isAndroidMobileShell()) return;
    const key = 'notes:pending-title:' + noteId;
    try {
        if (edit !== undefined) {
            if (!edit.trim() || edit.trim() === baseline.trim()) localStorage.removeItem(key);
            else localStorage.setItem(key, JSON.stringify({ baseline, edit }));
            return;
        }
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const saved = JSON.parse(raw);
        // Never let an old draft replace a title renamed on another device.
        if (saved.baseline === baseline && typeof saved.edit === 'string') return sanitizeNoteTitleInput(saved.edit);
    } catch { /* Storage unavailable: the in-memory editor still commits on blur. */ }
}

export type NotesSaveStatus = 'saved' | 'saving' | 'unsaved' | 'failed' | 'conflict';

export interface NoteBreadcrumbItem {
    id: string;
    title: string;
    type: 'folder' | 'note';
}

export interface NotesEditorHeaderProps {
    lastSaved: Date | null;
    /** @deprecated Prefer saveStatus; kept for callers that only pass isSaving */
    isSaving?: boolean;
    /** Persistent save chrome: Saved / Saving / Unsaved / Failed / Conflict */
    saveStatus?: NotesSaveStatus;
    /** Retry after failed/conflict save (flush draft) */
    onRetrySave?: () => void | Promise<void>;
    /** 字数统计（非空白字符数） */
    charCount?: number;
    /**
     * 完整文档统计（字数/词数/阅读时间，用 notesUtils.computeNoteStats 生成）。
     * 未提供时回退到 charCount：仅展示字数并按 300 字/分估算阅读时间。
     */
    stats?: NoteContentStats;
    /** This editor's title only. Other panes can show the same note. */
    titleSaveRef?: React.Ref<NoteTitleSaveHandle>;
    /** 初始标题 */
    initialTitle?: string;
    /** 标题提交回调（仅在失焦、回车/Tab 提交、显式保存或切换/卸载 flush 时触发） */
    onTitleChange?: (title: string) => Promise<void>;
    /** 可选：标题输入期间的本地草稿变更通知（不触发持久化与全库双链重写） */
    onTitleDraftChange?: (draftTitle: string) => void;
    /** 笔记 ID */
    noteId?: string;
    /** 是否只读 */
    readOnly?: boolean;
    /** 标题下方内联标签行 */
    tags?: string[];
    /** 标签变更回调（传参后允许编辑标签） */
    onTagsChange?: (tags: string[]) => Promise<void> | void;
    /** 标题里按 Enter / 末尾按 ↓ 时，把光标送进正文开头 */
    onExitToBody?: () => void;
    /** 新建的空笔记：打开即聚焦标题并全选占位标题，直接输入即可命名 */
    autoFocusTitle?: boolean;
    /** 笔记路径面包屑（支持父文件夹路径，或父文件夹 + 当前笔记） */
    breadcrumbs?: readonly NoteBreadcrumbItem[];
    /** 点击非当前面包屑项时的导航回调 */
    onBreadcrumbClick?: (item: NoteBreadcrumbItem) => void;
}

export interface NoteTitleSaveHandle {
    flush(): Promise<void>;
    pending(): boolean;
}

interface PendingNoteTitleSnapshot {
    isEditing: boolean;
    titleInput: string;
    displayTitle: string;
    readOnly: boolean;
    committed: boolean;
    escaped: boolean;
    lastCommitted: string | null;
    onTitleChange?: (title: string) => Promise<void>;
}

export const NotesEditorHeader: React.FC<NotesEditorHeaderProps> = ({ 
    lastSaved, 
    isSaving,
    saveStatus: saveStatusProp,
    onRetrySave: _onRetrySave,
    charCount: _charCount,
    stats: _stats,
    initialTitle,
    titleSaveRef,
    onTitleChange,
    onTitleDraftChange,
    noteId,
    readOnly = false,
    tags: tagsProp,
    onTagsChange,
    onExitToBody,
    autoFocusTitle = false,
    breadcrumbs: breadcrumbsProp,
    onBreadcrumbClick,
}) => {
    const { t, i18n } = useTranslation(['notes', 'common', 'translation']);
    const isZh = (i18n.language || '').startsWith('zh');
    
    // Local state for input value to allow typing before commit
    const [titleInput, setTitleInput] = useState(initialTitle ?? '');
    const [titleSaveFailed, setTitleSaveFailed] = useState(false);
    const titleErrorId = useId();
    const titleRef = useRef<HTMLTextAreaElement>(null);
    const touchLayout = useMediaQuery('(pointer: coarse), (max-width: 767.98px)');
    const [narrowColumn, setNarrowColumn] = useState(false);
    const compactHeader = touchLayout || narrowColumn;
    const [expandedTags, setExpandedTags] = useState(false);
    const tagsRowId = useId();
    useLayoutEffect(() => {
        const title = titleRef.current;
        if (!title) return;
        const resize = () => {
            // A split editor can be narrower than the window. Ignore hidden tabs
            // until ResizeObserver reports a measurable inline size.
            if (title.clientWidth > 0) setNarrowColumn(title.clientWidth <= 560);
            title.style.height = 'auto';
            title.style.height = `${title.scrollHeight}px`;
        };
        resize();
        let width = title.clientWidth;
        const observer = new ResizeObserver(() => {
            if (title.clientWidth === width) return;
            width = title.clientWidth;
            resize();
        });
        observer.observe(title);
        return () => observer.disconnect();
    }, [titleInput]);
    const [isEditing, setIsEditing] = useState(false);
    const isEditingRef = useRef(false);
    isEditingRef.current = isEditing;
    const autoFocusedNoteRef = useRef<string | null>(null);
    // Track pending title to prevent useEffect from reverting to old value
    const pendingTitleRef = useRef<string | null>(null);
    // Esc 还原时跳过随后 blur 触发的提交
    const escapeRevertRef = useRef(false);
    const isTitleComposingRef = useRef(false);
    const lastCommittedTitleRef = useRef<string | null>(null);
    const queuedTargetTitleRef = useRef<string | null>(null);
    const titleCommitChainRef = useRef<Promise<void>>(Promise.resolve());
    const inFlightTitleRef = useRef<Promise<void> | null>(null);

    const appearance = useNoteAppearance(noteId);
    const appearanceTitleId = useId();
    const [appearanceOpen, setAppearanceOpen] = useState(false);
    const [collapsedBreadcrumbsOpen, setCollapsedBreadcrumbsOpen] = useState(false);
    const appearanceTriggerRef = useRef<HTMLButtonElement>(null);
    const appearancePanelRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (readOnly && appearanceOpen) {
            setAppearanceOpen(false);
        }
    }, [readOnly, appearanceOpen]);
    useEffect(() => {
        if (!appearanceOpen) return;
        const frame = requestAnimationFrame(() => {
            const panel = appearancePanelRef.current;
            const selected = panel?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)');
            (selected ?? panel)?.focus();
        });
        return () => cancelAnimationFrame(frame);
    }, [appearanceOpen]);
    useEffect(() => {
        setAppearanceOpen(false);
        setCollapsedBreadcrumbsOpen(false);
        setExpandedTags(false);
    }, [noteId]);
    useEffect(() => {
        if (!autoFocusTitle || !noteId || readOnly || autoFocusedNoteRef.current === noteId) return;
        const frame = requestAnimationFrame(() => {
            const title = titleRef.current;
            if (!title) return;
            autoFocusedNoteRef.current = noteId;
            // A click, paste or Enter may already have moved the caret before
            // this first frame. Never select the user's newly typed title.
            if (document.activeElement === title || isEditingRef.current || titleCommittedRef.current ||
                document.activeElement?.closest('.ProseMirror, [role="search"], [data-notes-tabstrip] [role="tab"]:focus-visible')) return;
            title.focus({ preventScroll: true });
            title.select();
        });
        return () => cancelAnimationFrame(frame);
    }, [autoFocusTitle, noteId, readOnly]);
    // 排版（小字号/全宽/字体）已移入页面 ▾ 菜单（Notion 同款），此处只管页面图标
    const appearanceLabel = t('notes:appearance.icon', { defaultValue: isZh ? '页面图标' : 'Page icon' });
    const iconLabels = [
        t('notes:appearance.icon_none', { defaultValue: isZh ? '无图标' : 'No icon' }),
        t('notes:appearance.icon_document', { defaultValue: isZh ? '文档' : 'Document' }),
        t('notes:appearance.icon_books', { defaultValue: isZh ? '书籍' : 'Books' }),
        t('notes:appearance.icon_idea', { defaultValue: isZh ? '灵感' : 'Idea' }),
        t('notes:appearance.icon_experiment', { defaultValue: isZh ? '实验' : 'Experiment' }),
        t('notes:appearance.icon_notes', { defaultValue: isZh ? '记录' : 'Notes' }),
    ];
    
    // Determine display title
    const displayTitle = initialTitle ?? '';

    const titleDirtyRef = useRef(false);
    // C15：标题已在这轮编辑中被显式提交后同步置位
    const titleCommittedRef = useRef(false);
    const titleInputValueRef = useRef(titleInput);
    titleInputValueRef.current = titleInput;
    const displayTitleValueRef = useRef(displayTitle);
    displayTitleValueRef.current = displayTitle;
    const onTitleChangeRef = useRef(onTitleChange);
    onTitleChangeRef.current = onTitleChange;

    const trimmedInput = titleInput.trim();
    titleDirtyRef.current =
        !readOnly &&
        Boolean(noteId) &&
        Boolean(trimmedInput) &&
        trimmedInput !== (displayTitle || '').trim() &&
        (isEditing || pendingTitleRef.current !== null) &&
        !titleCommittedRef.current;

    // 按 noteId 隔离缓存编辑态快照：确保切换 noteId 或卸载时使用原笔记自身的 onTitleChange flush，
    // 绝不把上一篇未失焦标题误写入新切换的笔记。
    const noteSnapshotsRef = useRef<Map<string, PendingNoteTitleSnapshot>>(new Map());
    const activeNoteIdRef = useRef<string | undefined>(noteId);
    if (noteId && activeNoteIdRef.current === noteId) {
        noteSnapshotsRef.current.set(noteId, {
            isEditing,
            titleInput,
            displayTitle,
            readOnly,
            committed: titleCommittedRef.current,
            escaped: escapeRevertRef.current,
            lastCommitted: lastCommittedTitleRef.current,
            onTitleChange,
        });
    }

    const enqueueTitleCommit = (trimmedTitle: string): Promise<void> => {
        if (!noteId || readOnly) return Promise.resolve();
        const baseline =
            queuedTargetTitleRef.current ??
            lastCommittedTitleRef.current ??
            (displayTitleValueRef.current || '').trim();
        if (trimmedTitle === baseline) {
            pendingTitleRef.current = null;
            setTitleInput(trimmedTitle);
            return titleCommitChainRef.current;
        }
        queuedTargetTitleRef.current = trimmedTitle;
        setTitleSaveFailed(false);
        const capturedCallback = onTitleChangeRef.current;
        const next = titleCommitChainRef.current.then(async () => {
            if (!trimmedTitle) return;
            const currentBaseline = lastCommittedTitleRef.current ?? (displayTitleValueRef.current || '').trim();
            if (trimmedTitle === currentBaseline) return;
            lastCommittedTitleRef.current = trimmedTitle;
            if (!capturedCallback) return;
            try {
                await capturedCallback(trimmedTitle);
                if (titleInputValueRef.current.trim() === trimmedTitle && activeNoteIdRef.current === noteId) {
                    pendingTitle(noteId, trimmedTitle, '');
                    titleCommittedRef.current = true;
                    titleDirtyRef.current = false;
                }
            } catch (error) {
                if (activeNoteIdRef.current === noteId) {
                    lastCommittedTitleRef.current = null;
                    if (queuedTargetTitleRef.current === trimmedTitle) queuedTargetTitleRef.current = null;
                    if (titleInputValueRef.current.trim() === trimmedTitle) {
                        pendingTitleRef.current = trimmedTitle;
                        titleCommittedRef.current = false;
                        titleDirtyRef.current = true;
                        setTitleSaveFailed(true);
                    }
                }
                throw error;
            }
        });
        inFlightTitleRef.current = next;
        titleCommitChainRef.current = next.catch(() => {}).finally(() => {
            if (inFlightTitleRef.current === next) inFlightTitleRef.current = null;
        });
        return next;
    };

    // Unlike blur, a keyboard save leaves the caret and the live draft alone.
    // The queue catches errors to keep later edits writable. Await the original
    // request so a rejected rename cannot be reported as a successful save.
    React.useImperativeHandle(titleSaveRef, () => ({
        async flush() {
            if (!noteId || readOnly) return;
            const trimmed = titleInputValueRef.current.trim();
            if (isTitleComposingRef.current || (isEditingRef.current && !trimmed)) {
                throw new Error(t('notes:actions.save_failed'));
            }
            const pending = inFlightTitleRef.current;
            if (pending) await pending;
            if (activeNoteIdRef.current !== noteId || titleInputValueRef.current.trim() !== trimmed) return;
            if (!titleDirtyRef.current) return;
            if (!onTitleChangeRef.current) throw new Error(t('notes:actions.save_failed'));
            await enqueueTitleCommit(trimmed);
        },
        pending: () => Boolean(inFlightTitleRef.current || titleDirtyRef.current || isTitleComposingRef.current ||
            (isEditingRef.current && !titleInputValueRef.current.trim())),
    }));

    useEffect(() => {
        if (!noteId || readOnly) return;
        return registerContentDirtyChecker('note', noteId, () => titleDirtyRef.current);
    }, [noteId, readOnly]);

    useEffect(() => {
        if (!noteId || readOnly) return;
        return registerContentSaveHandler('note', noteId, async () => {
            // Tapping "attach" blurs the title before the click. Wait for that rename,
            // including its metadata refresh, before reading the resource for chat.
            if (inFlightTitleRef.current) await inFlightTitleRef.current;
            if (!titleDirtyRef.current) return;
            const trimmed = titleInputValueRef.current.trim();
            if (!trimmed) {
                titleCommittedRef.current = true;
                pendingTitleRef.current = null;
                isEditingRef.current = false;
                setIsEditing(false);
                setTitleInput(displayTitleValueRef.current);
                return;
            }
            if (trimmed === (displayTitleValueRef.current || '').trim()) {
                titleCommittedRef.current = true;
                pendingTitleRef.current = null;
                return;
            }
            if (!onTitleChangeRef.current) return;
            const existingSnap = noteSnapshotsRef.current.get(noteId);
            if (existingSnap) existingSnap.committed = true;
            await enqueueTitleCommit(trimmed);
            if (activeNoteIdRef.current !== noteId || titleInputValueRef.current.trim() !== trimmed) return;
            titleCommittedRef.current = true;
            pendingTitleRef.current = null;
            isEditingRef.current = false;
            setIsEditing(false);
            setTitleInput(trimmed);
        });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- enqueueTitleCommit reads latest refs
    }, [noteId, readOnly]);

    // First-class DSTU Breadcrumbs
    const breadcrumbs = breadcrumbsProp ?? [];
    const showBreadcrumbs = breadcrumbs.length > 1 || breadcrumbs[0]?.type === 'folder';
    const visibleTail = compactHeader && breadcrumbs.at(-1)?.type !== 'note' ? 1 : 2;
    const shouldCollapseBreadcrumbs = compactHeader
        ? breadcrumbs.length > visibleTail
        : breadcrumbs.length > 4;
    const collapsedBreadcrumbs = shouldCollapseBreadcrumbs
        ? breadcrumbs.slice(compactHeader ? 0 : 1, -visibleTail)
        : [];
    const collapsedPathLabel = collapsedBreadcrumbs.map((item) => item.title).join(' / ');
    const canNavigateBreadcrumbs = Boolean(onBreadcrumbClick);

    const saveStatus: NotesSaveStatus =
        saveStatusProp ??
        (isSaving ? 'saving' : 'saved');

    const handleBreadcrumbClick = (item: NoteBreadcrumbItem) => {
        onBreadcrumbClick?.(item);
    };

    // A first edit can arrive before passive effects. Only reset on a real
    // note switch, before the new title accepts input.
    useLayoutEffect(() => {
        if (activeNoteIdRef.current === noteId) return;
        activeNoteIdRef.current = noteId;
        setTitleSaveFailed(false);
        isEditingRef.current = false;
        setIsEditing(false);
        pendingTitleRef.current = null;
        titleCommittedRef.current = false;
        escapeRevertRef.current = false;
        lastCommittedTitleRef.current = null;
        queuedTargetTitleRef.current = null;
        setTitleInput(displayTitleValueRef.current);
    }, [noteId]);

    // 切换或卸载时，用原笔记的回调提交尚未失焦的标题草稿。
    useEffect(() => {
        const currentNoteId = noteId;
        const snapshots = noteSnapshotsRef.current;
        // Strict Mode replays effects with the same editor still attached.
        // A real unmount clears the ref, and a switch changes the active ID.
        const isCurrentEditor = () => activeNoteIdRef.current === currentNoteId && titleRef.current !== null;
        return () => {
            if (!currentNoteId || isCurrentEditor()) return;
            const snap = snapshots.get(currentNoteId);
            snapshots.delete(currentNoteId);
            if (!snap || snap.readOnly || !snap.isEditing || snap.committed || snap.escaped) return;
            const trimmed = snap.titleInput.trim();
            const baseline = snap.lastCommitted ?? (snap.displayTitle || '').trim();
            if (!trimmed || trimmed === baseline) return;
            if (snap.onTitleChange) {
                const commit = snap.onTitleChange;
                const pending = inFlightTitleRef.current
                    ? titleCommitChainRef.current.then(() => commit(trimmed))
                    : commit(trimmed);
                pending.catch((err) => {
                    console.warn('[NotesEditorHeader] Unmount/switch title flush failed:', err);
                });
            }
        };
    }, [noteId]);

    // A restore or rename in another window changes the authoritative title.
    // The previous local target must not suppress a later rename back to it.
    useEffect(() => {
        if (queuedTargetTitleRef.current === displayTitle || !inFlightTitleRef.current) {
            lastCommittedTitleRef.current = null;
            queuedTargetTitleRef.current = null;
        }
    }, [displayTitle]);

    useLayoutEffect(() => {
        // A layout replay can still see the render from before the first input.
        if (!isEditing && !isEditingRef.current) {
            if (pendingTitleRef.current !== null) {
                if (displayTitle === pendingTitleRef.current) {
                    pendingTitleRef.current = null;
                    setTitleInput(displayTitle);
                } else {
                    setTitleInput(pendingTitleRef.current);
                }
            } else {
                setTitleInput(displayTitle);
            }
        }
    }, [displayTitle, isEditing]);

    const syncActiveSnapshot = (overrides: Partial<PendingNoteTitleSnapshot>) => {
        if (!noteId) return;
        const prev = noteSnapshotsRef.current.get(noteId) ?? {
            isEditing: isEditingRef.current,
            titleInput: titleInputValueRef.current,
            displayTitle: displayTitleValueRef.current,
            readOnly,
            committed: titleCommittedRef.current,
            escaped: escapeRevertRef.current,
            lastCommitted: lastCommittedTitleRef.current,
            onTitleChange: onTitleChangeRef.current,
        };
        noteSnapshotsRef.current.set(noteId, { ...prev, ...overrides });
    };

    useEffect(() => {
        if (!noteId || readOnly || isEditingRef.current || !displayTitle) return;
        const recovered = pendingTitle(noteId, displayTitle);
        if (!recovered) return;
        titleInputValueRef.current = recovered;
        isEditingRef.current = true;
        setTitleInput(recovered);
        setIsEditing(true);
        showGlobalNotification('info', t('notes:host.recovered_title'));
    }, [noteId, displayTitle, readOnly, t]);

    const handleTitleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        if (readOnly) return;
        setTitleSaveFailed(false);
        // 标题输入期间仅更新本地显示与草稿通知，不在 120ms 停顿时触发 onTitleChange，
        // 根治边敲字边触发全库双链扫描与重写风暴（P1-6）。
        titleCommittedRef.current = false;
        escapeRevertRef.current = false;
        const nextValue = sanitizeNoteTitleInput(e.target.value);
        titleInputValueRef.current = nextValue;
        isEditingRef.current = true;
        setTitleInput(nextValue);
        setIsEditing(true);
        syncActiveSnapshot({
            isEditing: true,
            titleInput: nextValue,
            committed: false,
            escaped: false,
            onTitleChange: onTitleChangeRef.current,
        });
        if (noteId && !isTitleComposingRef.current) pendingTitle(noteId, displayTitle, nextValue);
        onTitleDraftChange?.(nextValue);
    };

    const handleTitleSubmit = async () => {
        if (readOnly) return;
        if (escapeRevertRef.current) {
            escapeRevertRef.current = false;
            return;
        }
        isEditingRef.current = false;
        setIsEditing(false);
        if (!noteId) return;

        const trimmedTitle = titleInputValueRef.current.trim();
        if (!trimmedTitle) {
            pendingTitleRef.current = null;
            titleInputValueRef.current = displayTitle;
            setTitleInput(displayTitle);
            syncActiveSnapshot({ isEditing: false, committed: true });
            return;
        }

        const baseline =
            queuedTargetTitleRef.current ??
            lastCommittedTitleRef.current ??
            (displayTitle || '').trim();
        if (trimmedTitle === baseline) {
            // Focusing and leaving an unchanged title is not an optimistic rename.
            // Keeping it pending here would mask the next rename from another tab.
            pendingTitleRef.current = trimmedTitle === displayTitle.trim() ? null : trimmedTitle;
            titleInputValueRef.current = trimmedTitle;
            setTitleInput(trimmedTitle);
            syncActiveSnapshot({ isEditing: false, committed: true });
            return;
        }

        pendingTitleRef.current = trimmedTitle;
        titleInputValueRef.current = trimmedTitle;
        setTitleInput(trimmedTitle);
        syncActiveSnapshot({
            isEditing: false,
            titleInput: trimmedTitle,
            committed: true,
        });

        if (onTitleChange) {
            try {
                await enqueueTitleCommit(trimmedTitle);
            } catch {
                // The queue keeps the failed input editable. A newer draft
                // may already be in the field, so never reset it here.
            }
        }
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (isComposingKeyEvent(e) || isTitleComposingRef.current) return;
        const atEnd = e.currentTarget.selectionStart === e.currentTarget.value.length
            && e.currentTarget.selectionEnd === e.currentTarget.value.length;
        const isPlainTab = e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
        if (e.key === 'Enter' || (e.key === 'ArrowDown' && atEnd && onExitToBody) || (isPlainTab && onExitToBody)) {
            // 标题与正文是同一份文档：Enter / 末尾 ↓ / Tab 提交最终标题并把光标送进正文开头
            e.preventDefault();
            void handleTitleSubmit();
            e.currentTarget.blur();
            onExitToBody?.();
        } else if (e.key === 'Escape') {
            // Esc 还原为已保存标题并退出编辑（blur 提交由 escapeRevertRef 短路）
            e.preventDefault();
            setTitleSaveFailed(false);
            if (noteId) pendingTitle(noteId, displayTitle, '');
            escapeRevertRef.current = true;
            pendingTitleRef.current = null;
            queuedTargetTitleRef.current = null;
            titleInputValueRef.current = displayTitle;
            isEditingRef.current = false;
            setTitleInput(displayTitle);
            setIsEditing(false);
            syncActiveSnapshot({
                isEditing: false,
                titleInput: displayTitle,
                escaped: true,
            });
            e.currentTarget.blur();
        }
    };

    const statusLabel = (() => {
        switch (saveStatus) {
            case 'saving':
                return t('notes:editor.save_status.saving');
            case 'unsaved':
                return t('notes:editor.save_status.unsaved');
            case 'failed':
                return t('notes:editor.save_status.save_failed');
            case 'conflict':
                return t('notes:editor.save_status.conflict');
            case 'saved':
            default:
                return lastSaved
                    ? t('notes:editor.save_status.saved_at', { time: lastSaved.toLocaleTimeString() })
                    : t('notes:editor.save_status.saved');
        }
    })();

    // ========== P1-10：内联标签行（chips + 内联展开输入，不用 Popover） ==========
    const { userTags, systemTags } = splitNoteTags(tagsProp ?? []);
    const commitTags = onTagsChange;
    const canEditTags = !readOnly && Boolean(noteId) && Boolean(commitTags);
    const [tagInputOpen, setTagInputOpen] = useState(false);
    const [tagInput, setTagInput] = useState('');
    const [isSavingTags, setIsSavingTags] = useState(false);
    /** 标签前置校验的内联错误（超长 / 控制字符 / 保留前缀 / 数量达上限） */
    const [tagError, setTagError] = useState<string | null>(null);
    useEffect(() => {
        setTagInputOpen(false);
        setTagInput('');
        setTagError(null);
    }, [noteId]);
    const tagInputRef = useRef<HTMLInputElement>(null);
    const tagEditorWrapRef = useRef<HTMLSpanElement>(null);
    const tagTriggerRef = useRef<HTMLButtonElement>(null);
    const restoreTagFocusRef = useRef(false);
    const tagInputLatestRef = useRef(tagInput);
    tagInputLatestRef.current = tagInput;
    const tagSuggestionsListId = useId();
    const tagErrorId = useId();

    const {
        suggestions: tagSuggestions,
        isLoading: isLoadingTagSuggestions,
        highlightIndex: tagHighlightIndex,
        setHighlightIndex: setTagHighlightIndex,
        moveHighlight: moveTagHighlight,
        highlighted: highlightedTagSuggestion,
    } = useTagSuggestions({
        currentTags: userTags,
        enabled: tagInputOpen && canEditTags,
        query: tagInput,
    });

    useEffect(() => {
        if (tagInputOpen) tagInputRef.current?.focus();
        else if (restoreTagFocusRef.current) {
            restoreTagFocusRef.current = false;
            tagTriggerRef.current?.focus({ preventScroll: true });
        }
    }, [tagInputOpen]);

    // Android 返回键：只要内联标签输入框处于展开态（无论是否有补全候选），
    // 先收起标签输入行，避免按物理返回键误退回笔记列表。
    const tagEditorBackInterceptable = canEditTags && tagInputOpen;
    useEffect(() => {
        if (!tagEditorBackInterceptable) return;
        return registerBackHandler(() => {
            const el = tagInputRef.current;
            if (!el || !el.isConnected) return false;
            if (el.closest('[hidden]') || el.closest('[aria-hidden="true"]')) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
            if (!isJsdom && el.getClientRects().length === 0) return false;
            tagInputLatestRef.current = '';
            setTagInput('');
            setTagError(null);
            setTagInputOpen(false);
            return true;
        }, BACK_PRIORITY.overlay);
    }, [tagEditorBackInterceptable]);

    const applyTags = async (next: string[]): Promise<boolean> => {
        if (!commitTags || isSavingTags) return false;
        setIsSavingTags(true);
        try {
            await commitTags(next);
            return true;
        } catch (error: unknown) {
            console.error('[NotesEditorHeader] Failed to update tags:', error);
            showGlobalNotification(
                'error',
                t('notes:notifications.tagStateSaveFailed', 'Failed to save tags'),
            );
            return false;
        } finally {
            setIsSavingTags(false);
        }
    };

    const handleAddTag = async (
        value?: string,
        options?: { closeAfter?: boolean },
    ) => {
        const closeAfter = options?.closeAfter ?? false;
        const normalized = (value ?? tagInputLatestRef.current).trim();
        if (!normalized) {
            setTagError(null);
            setTagInputOpen(false);
            return;
        }
        if (systemTags.length + userTags.length >= NOTE_TAGS_MAX_COUNT) {
            if (closeAfter) {
                setTagInput('');
                setTagError(null);
                setTagInputOpen(false);
                return;
            }
            setTagError(t('notes:editorV2.tags_limit_reached', {
                defaultValue: 'You can add up to {{max}} tags',
                max: NOTE_TAGS_MAX_COUNT,
            }));
            return;
        }
        if (isInternalSystemNoteTag(normalized)) {
            if (closeAfter) {
                setTagInput('');
                setTagError(null);
                setTagInputOpen(false);
                return;
            }
            setTagError(t('notes:editorV2.tag_reserved_prefix', {
                defaultValue: "Tags can't start with an underscore",
            }));
            return;
        }
        const violation = validateNoteTag(normalized);
        if (violation === 'too_long') {
            if (closeAfter) {
                setTagInput('');
                setTagError(null);
                setTagInputOpen(false);
                return;
            }
            setTagError(t('notes:editorV2.tag_too_long', {
                defaultValue: 'Tags can be at most {{max}} characters',
                max: NOTE_TAG_MAX_CHARS,
            }));
            return;
        }
        if (violation === 'control_chars') {
            if (closeAfter) {
                setTagInput('');
                setTagError(null);
                setTagInputOpen(false);
                return;
            }
            setTagError(t('notes:editorV2.tag_invalid_chars', "Tags can't contain control characters"));
            return;
        }
        setTagError(null);
        if (userTags.some((tag) => tag.toLowerCase() === normalized.toLowerCase())) {
            tagInputLatestRef.current = '';
            setTagInput('');
            if (closeAfter) setTagInputOpen(false);
            return;
        }
        tagInputLatestRef.current = '';
        setTagInput('');
        setTagHighlightIndex(-1);
        if (closeAfter) {
            setTagInputOpen(false);
        }
        const saved = await applyTags([...systemTags, ...userTags, normalized]);
        if (!saved && !closeAfter) {
            tagInputLatestRef.current = normalized;
            setTagInput(normalized);
        }
    };

    const handleAddTagRef = useRef(handleAddTag);
    handleAddTagRef.current = handleAddTag;

    const dismissTagEditorFromOutside = (event: Event) => {
        if (!(event.target instanceof Node)) return;
        if (
            tagEditorWrapRef.current?.contains(event.target) ||
            tagTriggerRef.current?.contains(event.target)
        ) {
            return;
        }
        void handleAddTagRef.current(undefined, { closeAfter: true });
    };
    useEventRegistry(
        tagInputOpen
            ? [
                { target: 'document', type: 'pointerdown', listener: dismissTagEditorFromOutside, options: true },
                { target: 'document', type: 'mousedown', listener: dismissTagEditorFromOutside, options: true },
                { target: 'document', type: 'focusin', listener: dismissTagEditorFromOutside, options: true },
            ]
            : [],
        [tagInputOpen],
    );

    const openTagEditor = () => {
        // Adding a first tag on mobile or a fourth on desktop enables the disclosure.
        // Keep the edited row and its focus return target visible until dismissed.
        setExpandedTags(true);
        setTagInputOpen(true);
    };

    const handleRemoveTag = (tag: string) => {
        void applyTags([...systemTags, ...userTags.filter((item) => item !== tag)]);
    };

    if (!noteId) return null;

    const hasIcon = Boolean(appearance.value.icon);
    const showAddTagInline = canEditTags && userTags.length === 0 && !tagInputOpen;
    const foldTags = userTags.length > 0 && (compactHeader || userTags.length > 3);
    const showTagRow = !foldTags || expandedTags || tagInputOpen || Boolean(tagError);
    const tagSummary = t(canEditTags ? 'notes:header.manage_tags' : 'notes:header.tags');

    const renderBreadcrumbNode = (item: NoteBreadcrumbItem, isCurrent: boolean) => {
        const icon = item.type === 'folder' ? (
            <Folder className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
        ) : (
            <NoteGlyph noteId={item.id} size={12} fallback={<FileText className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />} />
        );
        const label = (
            <span
                className={cn(
                    'notes-breadcrumb-label',
                    item.type === 'folder' ? 'max-w-[140px]' : 'max-w-[180px]',
                )}
            >
                {item.title}
            </span>
        );
        if (isCurrent) {
            // 标题紧接在路径下方，当前页只为屏幕阅读器保留，避免长标题重复换行。
            return (
                <span
                    className="notes-breadcrumb-current sr-only"
                    aria-current="page"
                    title={item.title}
                >
                    {label}
                </span>
            );
        }
        if (!canNavigateBreadcrumbs) {
            return (
                <span
                    className="notes-breadcrumb-static"
                    title={item.title}
                >
                    {icon}
                    {label}
                </span>
            );
        }
        return (
            <DsButton
                variant="ghost"
                size="sm"
                className="notes-breadcrumb-item"
                onClick={() => handleBreadcrumbClick(item)}
                title={item.title}
            >
                {icon}
                {label}
            </DsButton>
        );
    };

    return (
        <header
            className="notes-document-header group relative min-w-0 pt-5 pb-1.5"
            data-notes-preset={appearance.value.preset}
            data-notes-small-text={appearance.value.smallText ? 'true' : undefined}
            data-notes-full-width={appearance.value.fullWidth ? 'true' : undefined}
            data-notes-font={appearance.value.font}
            data-empty-title={!titleInput.trim() ? 'true' : undefined}
            data-readonly={readOnly ? 'true' : undefined}
        >
            {showBreadcrumbs && (
                <div className="notes-document-breadcrumbs-row mb-1.5 flex min-h-5 flex-wrap items-center">
                    <nav
                        aria-label={t('notes:header.breadcrumbs', { defaultValue: isZh ? '笔记路径' : 'Note path' })}
                        className="notes-document-breadcrumbs mr-auto"
                    >
                        {shouldCollapseBreadcrumbs ? (
                            <>
                                {!compactHeader && (
                                    <>
                                        {renderBreadcrumbNode(breadcrumbs[0], false)}
                                        <CaretRight className="notes-breadcrumb-sep h-3 w-3 shrink-0" aria-hidden="true" />
                                    </>
                                )}
                                {canNavigateBreadcrumbs ? (
                                    <Popover open={collapsedBreadcrumbsOpen} onOpenChange={setCollapsedBreadcrumbsOpen}>
                                        <PopoverTrigger asChild>
                                            <DsButton
                                                variant="ghost"
                                                size="sm"
                                                className={cn('relative notes-breadcrumb-item notes-breadcrumb-ellipsis', coarseHitClassForBadge16)}
                                                aria-label={t('notes:header.collapsed_breadcrumbs', {
                                                    defaultValue: isZh ? '展开中间路径' : 'Show intermediate path',
                                                })}
                                                aria-haspopup="menu"
                                                title={collapsedPathLabel}
                                            >
                                                <span aria-hidden="true">…</span>
                                            </DsButton>
                                        </PopoverTrigger>
                                        <PopoverContent
                                            align="start"
                                            sideOffset={4}
                                            className="notes-breadcrumb-popover w-auto min-w-[160px] max-w-[min(260px,calc(100vw-16px))] p-1"
                                        >
                                            <div
                                                role="menu"
                                                aria-label={t('notes:header.collapsed_breadcrumbs', {
                                                    defaultValue: isZh ? '中间路径' : 'Intermediate path',
                                                })}
                                                className="flex flex-col gap-0.5"
                                            >
                                                {collapsedBreadcrumbs.map((ancestor) => (
                                                    <DsButton
                                                        key={`${ancestor.type}:${ancestor.id}`}
                                                        variant="ghost"
                                                        size="sm"
                                                        role="menuitem"
                                                        className="notes-breadcrumb-popover-item justify-start"
                                                        title={ancestor.title}
                                                        onClick={() => {
                                                            setCollapsedBreadcrumbsOpen(false);
                                                            handleBreadcrumbClick(ancestor);
                                                        }}
                                                    >
                                                        {ancestor.type === 'folder' ? (
                                                            <Folder className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
                                                        ) : (
                                                            <NoteGlyph
                                                                noteId={ancestor.id}
                                                                size={14}
                                                                fallback={<FileText className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />}
                                                            />
                                                        )}
                                                        <span className="min-w-0 truncate">{ancestor.title}</span>
                                                    </DsButton>
                                                ))}
                                            </div>
                                        </PopoverContent>
                                    </Popover>
                                ) : (
                                    <span
                                        className="notes-breadcrumb-static notes-breadcrumb-ellipsis"
                                        title={collapsedPathLabel}
                                    >
                                        …
                                    </span>
                                )}
                                {breadcrumbs.slice(-visibleTail).map((item, tailIndex, tail) => {
                                    const isCurrent = tailIndex === tail.length - 1 && item.type === 'note';
                                    return (
                                        <React.Fragment key={`${item.type}:${item.id}`}>
                                            {!isCurrent && <CaretRight
                                                className="notes-breadcrumb-sep h-3 w-3 shrink-0"
                                                aria-hidden="true"
                                            />}
                                            {renderBreadcrumbNode(item, isCurrent)}
                                        </React.Fragment>
                                    );
                                })}
                            </>
                        ) : (
                            breadcrumbs.map((item, index) => {
                                const isCurrent = index === breadcrumbs.length - 1 && item.type === 'note';
                                return (
                                    <React.Fragment key={`${item.type}:${item.id}`}>
                                        {index > 0 && !isCurrent && (
                                            <CaretRight
                                                className="notes-breadcrumb-sep h-3 w-3 shrink-0"
                                                aria-hidden="true"
                                            />
                                        )}
                                        {renderBreadcrumbNode(item, isCurrent)}
                                    </React.Fragment>
                                );
                            })
                        )}
                    </nav>
                </div>
            )}
            {hasIcon && (
                readOnly ? (
                    <span
                        className="notes-document-icon pointer-events-none cursor-default text-foreground/85"
                        data-note-icon={appearance.value.icon}
                    >
                        <span aria-hidden="true" className="inline-flex items-center justify-center">
                            {renderNoteIcon ? renderNoteIcon(appearance.value.icon, '0.82em') : <FileText size={32} aria-hidden="true" />}
                        </span>
                    </span>
                ) : (
                    <DsButton
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className="notes-document-icon text-foreground/85"
                        data-note-icon={appearance.value.icon}
                        aria-label={t('notes:appearance.change_icon', { defaultValue: isZh ? '更换图标' : 'Change icon' })}
                        disabled={appearance.loading || appearance.error === 'load'}
                        onClick={() => setAppearanceOpen(true)}
                    >
                        <span aria-hidden="true" className="inline-flex items-center justify-center">
                            {renderNoteIcon ? renderNoteIcon(appearance.value.icon, '0.82em') : <FileText size={32} aria-hidden="true" />}
                        </span>
                    </DsButton>
                )
            )}
            {(!readOnly || foldTags) && (
                <div className="notes-document-affordances" data-has-icon={hasIcon || undefined}>
                    {foldTags && (
                        <DsButton
                            size="sm"
                            variant="ghost"
                            className="notes-document-affordance notes-tag-summary"
                            aria-label={`${tagSummary} (${userTags.length})`}
                            title={tagSummary}
                            aria-expanded={showTagRow}
                            aria-controls={tagsRowId}
                            onClick={() => setExpandedTags(!showTagRow)}
                        >
                            <TagIcon size={15} aria-hidden="true" />
                            {userTags.length}
                        </DsButton>
                    )}
                    {!readOnly && <Popover open={appearanceOpen} onOpenChange={setAppearanceOpen}>
                        <PopoverTrigger asChild>
                            <DsButton
                                ref={appearanceTriggerRef}
                                variant="ghost"
                                size="sm"
                                className="notes-document-affordance"
                                aria-label={appearanceLabel}
                                aria-haspopup="dialog"
                                aria-controls={appearanceOpen ? `${appearanceTitleId}-panel` : undefined}
                            >
                                <Smiley size={14} aria-hidden="true" />
                                <span>
                                    {hasIcon
                                        ? t('notes:appearance.change_icon', { defaultValue: isZh ? '更换图标' : 'Change icon' })
                                        : t('notes:appearance.add_icon', { defaultValue: isZh ? '添加图标' : 'Add icon' })}
                                </span>
                            </DsButton>
                        </PopoverTrigger>
                        <PopoverContent
                            ref={appearancePanelRef}
                            id={`${appearanceTitleId}-panel`}
                            tabIndex={-1}
                            align="end"
                            className="notes-appearance-panel w-80 max-w-[calc(100vw-16px)] p-3"
                            aria-labelledby={appearanceTitleId}
                            aria-busy={appearance.saving}
                            onKeyDown={(event) => {
                                if (event.key !== 'Escape') return;
                                if (isComposingKeyEvent(event)) {
                                    event.stopPropagation();
                                    return;
                                }
                                event.preventDefault();
                                event.stopPropagation();
                                setAppearanceOpen(false);
                                appearanceTriggerRef.current?.focus();
                            }}
                        >
                            <div className="mb-2 flex items-center justify-between">
                                <h3 id={appearanceTitleId} className="text-sm font-medium">{appearanceLabel}</h3>
                                <DsButton
                                    variant="ghost"
                                    size="sm"
                                    className="px-2 text-xs"
                                    disabled={appearance.loading || appearance.error === 'load'}
                                    aria-disabled={appearance.saving}
                                    onClick={() => {
                                        if (readOnly) return;
                                        const pool = ALL_NOTE_ICONS.filter((icon) => icon !== appearance.value.icon);
                                        void appearance.update({ icon: pool[Math.floor(Math.random() * pool.length)] });
                                    }}
                                >
                                    {t('notes:appearance.icon_random', { defaultValue: isZh ? '随机' : 'Random' })}
                                </DsButton>
                            </div>
                            <fieldset disabled={appearance.loading || appearance.error === 'load'}>
                                <legend className="sr-only">{appearanceLabel}</legend>
                                <div className="flex flex-wrap gap-1">
                                    {NOTE_APPEARANCE_ICONS.map((icon, index) => (
                                        <DsButton
                                            key={icon}
                                            variant="ghost"
                                            size="icon"
                                            iconOnly
                                            className="notes-appearance-option text-foreground/80"
                                            aria-label={iconLabels[index]}
                                            title={iconLabels[index]}
                                            aria-pressed={appearance.value.icon === icon}
                                            aria-disabled={appearance.saving}
                                            onClick={() => {
                                                if (!readOnly) void appearance.update({ icon });
                                            }}
                                        >
                                            {icon ? (renderNoteIcon ? renderNoteIcon(icon, 16) : <FileText size={16} aria-hidden="true" />) : <X size={14} aria-hidden="true" />}
                                        </DsButton>
                                    ))}
                                </div>
                                <div className="notes-icon-grid mt-2 max-h-48 overflow-y-auto pr-1">
                                    {NOTE_ICON_GROUPS.map((group) => (
                                        <div key={group.key} role="group" aria-label={t(`notes:appearance.icon_group_${group.key}`, { defaultValue: group.key })} className="grid grid-cols-8 gap-0.5 py-1">
                                            {group.icons.map((icon) => (
                                                <DsButton
                                                    key={icon}
                                                    variant="ghost"
                                                    size="sm"
                                                    iconOnly
                                                    className={cn('notes-icon-option text-foreground/80', coarseHitClassFor32)}
                                                    aria-label={icon.replace(/-/g, ' ')}
                                                    aria-pressed={appearance.value.icon === icon}
                                                    aria-disabled={appearance.saving}
                                                    onClick={() => {
                                                        if (!readOnly) void appearance.update({ icon });
                                                    }}
                                                >
                                                    {renderNoteIcon ? renderNoteIcon(icon, 16) : <FileText size={16} aria-hidden="true" />}
                                                </DsButton>
                                            ))}
                                        </div>
                                    ))}
                                </div>
                            </fieldset>
                            {(appearance.loading || appearance.saving) && <p role="status" className="mt-2 text-xs text-muted-foreground">{appearance.loading ? t('common:loading') : t('notes:editor.save_status.saving')}</p>}
                            {appearance.error && <div role="alert" className="mt-2 text-xs text-destructive">
                                {appearance.error === 'load'
                                    ? t('notes:appearance.load_failed', { defaultValue: isZh ? '外观加载失败' : 'Could not load appearance' })
                                    : t('notes:appearance.save_failed', { defaultValue: isZh ? '外观未保存，请重新选择' : 'Appearance was not saved. Please select again.' })}
                                {appearance.error === 'load' && <DsButton variant="ghost" size="sm" onClick={() => void appearance.reload()}>{t('notes:editor.save_status.retry')}</DsButton>}
                            </div>}
                        </PopoverContent>
                    </Popover>}
                    {showAddTagInline && (
                        <DsButton
                            ref={tagTriggerRef}
                            variant="ghost"
                            size="sm"
                            className="notes-document-affordance"
                            onClick={openTagEditor}
                            aria-label={t('notes:header.add_tags')}
                        >
                            <TagIcon size={14} aria-hidden="true" />
                            <span>{t('notes:header.add_tags')}</span>
                        </DsButton>
                    )}
                </div>
            )}

            <textarea
                ref={titleRef}
                rows={1}
                className="notes-document-title w-full min-w-0 border-none bg-transparent p-0 font-semibold text-foreground shadow-none outline-none placeholder:text-muted-foreground/40 focus-visible:ring-0"
                aria-label={t('notes:header.documentTitle')}
                aria-invalid={titleSaveFailed || undefined}
                aria-describedby={titleSaveFailed ? titleErrorId : undefined}
                title={titleInput || undefined}
                value={titleInput}
                onChange={readOnly ? undefined : handleTitleChange}
                onBlur={readOnly ? undefined : handleTitleSubmit}
                onKeyDown={readOnly ? undefined : handleKeyDown}
                onCompositionStart={readOnly ? undefined : () => {
                    isTitleComposingRef.current = true;
                }}
                onCompositionEnd={readOnly ? undefined : (e) => {
                    isTitleComposingRef.current = false;
                    const nextValue = sanitizeNoteTitleInput(e.currentTarget.value);
                    titleInputValueRef.current = nextValue;
                    isEditingRef.current = true;
                    setTitleInput(nextValue);
                    setIsEditing(true);
                    syncActiveSnapshot({
                        isEditing: true,
                        titleInput: nextValue,
                        committed: false,
                        escaped: false,
                        onTitleChange: onTitleChangeRef.current,
                    });
                    if (noteId) pendingTitle(noteId, displayTitle, nextValue);
                    onTitleDraftChange?.(nextValue);
                }}
                placeholder={t('notes:common.untitled')}
                readOnly={readOnly}
            />
            {titleSaveFailed && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
                    <span id={titleErrorId} role="alert">{t('notes:errors.title_save_failed')}</span>
                    {!readOnly && (
                        <DsButton variant="ghost" size="sm" onClick={() => void handleTitleSubmit()}>
                            {t('notes:editor.save_status.retry')}
                        </DsButton>
                    )}
                </div>
            )}

            {(userTags.length > 0 || tagInputOpen) && (
                <div
                    className="notes-document-tags mt-2 flex flex-wrap items-center gap-1.5"
                    id={tagsRowId}
                    hidden={!showTagRow}
                    data-testid="notes-editor-tags"
                >
                    <TagIcon className="h-3 w-3 shrink-0 text-muted-foreground/60" aria-hidden="true" />
                    <AnimatePresence initial={false}>
                        {userTags.map((tag) => (
                            <motion.span
                                key={tag}
                                layout="position"
                                initial={{ opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={{ opacity: 0 }}
                                transition={motionSafe(springSnap)}
                                className="inline-flex items-center gap-0.5 rounded-[5px] border-0 bg-[var(--notes-surface-subtle,hsl(var(--foreground)/0.045))] py-0.5 pl-2 pr-1 text-2xs leading-none text-muted-foreground"
                            >
                                <span className="max-w-[140px] min-w-0 truncate" title={tag}>{tag}</span>
                                {canEditTags ? (
                                    <DsButton
                                        variant="ghost"
                                        size="sm"
                                        iconOnly
                                        className={cn(
                                            'relative rounded-[4px] border-0 p-0 text-muted-foreground/70 hover:bg-[var(--notes-surface-hover,hsl(var(--foreground)/0.06))] hover:text-foreground',
                                            coarseHitClassForBadge16,
                                        )}
                                        onClick={() => handleRemoveTag(tag)}
                                        disabled={isSavingTags}
                                        aria-label={t('notes:header.remove_tag')}
                                        aria-description={tag}
                                        title={t('notes:header.remove_tag')}
                                    >
                                        <X className="h-2.5 w-2.5" aria-hidden="true" />
                                    </DsButton>
                                ) : (
                                    <span className="w-1" aria-hidden="true" />
                                )}
                            </motion.span>
                        ))}
                    </AnimatePresence>
                    {canEditTags && (tagInputOpen ? (
                        <span ref={tagEditorWrapRef} className="relative inline-flex">
                            <Input
                                ref={tagInputRef}
                                value={tagInput}
                                onChange={(e) => {
                                    if (isSavingTags) return;
                                    tagInputLatestRef.current = e.target.value;
                                    setTagInput(e.target.value);
                                    setTagError(null);
                                }}
                                onKeyDown={(e) => {
                                    if (isComposingKeyEvent(e) || isSavingTags) return;
                                    if (e.key === 'Enter') {
                                        e.preventDefault();
                                        void handleAddTag(highlightedTagSuggestion ?? undefined);
                                    } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        restoreTagFocusRef.current = true;
                                        tagInputLatestRef.current = '';
                                        setTagInput('');
                                        setTagError(null);
                                        setTagInputOpen(false);
                                    } else if (e.key === 'ArrowDown') {
                                        if (moveTagHighlight(1)) e.preventDefault();
                                    } else if (e.key === 'ArrowUp') {
                                        if (moveTagHighlight(-1)) e.preventDefault();
                                    }
                                }}
                                onBlur={(e) => {
                                    if (
                                        e.relatedTarget instanceof Node &&
                                        tagEditorWrapRef.current?.contains(e.relatedTarget)
                                    ) {
                                        return;
                                    }
                                    void handleAddTag(undefined, { closeAfter: true });
                                }}
                                placeholder={t('notes:header.tag_placeholder')}
                                aria-label={t('notes:header.add_tags')}
                                readOnly={isSavingTags}
                                aria-busy={isSavingTags || undefined}
                                role="combobox"
                                aria-expanded={tagSuggestions.length > 0}
                                aria-controls={tagSuggestionsListId}
                                aria-activedescendant={highlightedTagSuggestion
                                    ? `${tagSuggestionsListId}-${tagHighlightIndex}`
                                    : undefined}
                                aria-autocomplete="list"
                                aria-invalid={tagError ? true : undefined}
                                aria-describedby={tagError ? tagErrorId : undefined}
                                className="h-6 w-32 rounded-[5px] border border-[var(--notes-hairline,hsl(var(--border)/0.6))] bg-[var(--notes-surface-subtle,transparent)] px-2 py-0 text-xs text-foreground shadow-none outline-none placeholder:text-muted-foreground/50 focus:border-[hsl(var(--ring))] [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-40 [@media(pointer:coarse)]:text-base"
                            />
                            {(isLoadingTagSuggestions || tagSuggestions.length > 0) && (
                                <div className="ui-rise-in absolute left-0 top-full z-30 mt-1 w-56 overflow-hidden rounded-[var(--notes-radius-popup,12px)] border border-border bg-popover text-popover-foreground shadow-[var(--notes-popover-shadow,0_8px_24px_hsl(var(--shadow-base)/0.14))]">
                                    <ScrollArea
                                        className="max-h-[220px]"
                                        viewportClassName="min-h-0 min-w-0 p-1"
                                    >
                                        {isLoadingTagSuggestions ? (
                                            <div className="flex items-center gap-1.5 px-1.5 py-1 text-xs text-muted-foreground">
                                                <CircleNotch className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                                                {t('common:loading')}
                                            </div>
                                        ) : (
                                            <div
                                                id={tagSuggestionsListId}
                                                role="listbox"
                                                aria-label={t('notes:header.suggestions')}
                                                className="grid grid-cols-1 gap-0.5"
                                            >
                                                {tagSuggestions.map((tag, index) => (
                                                    <div
                                                        key={tag}
                                                        id={`${tagSuggestionsListId}-${index}`
                                                        }
                                                        role="option"
                                                        aria-selected={tagHighlightIndex === index}
                                                        className={cn(
                                                            'flex cursor-pointer items-center gap-1.5 truncate rounded-sm px-1.5 py-1 text-xs transition-colors duration-150 motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-2.5',
                                                            tagHighlightIndex === index
                                                                ? 'bg-[var(--interactive-hover)] text-foreground'
                                                                : 'hover:bg-[var(--interactive-hover)]',
                                                        )}
                                                        onPointerDown={(e) => e.preventDefault()}
                                                        onMouseDown={(e) => e.preventDefault()}
                                                        onClick={() => {
                                                            void handleAddTag(tag);
                                                            tagInputRef.current?.focus({ preventScroll: true });
                                                        }}
                                                        onMouseEnter={() => setTagHighlightIndex(index)}
                                                    >
                                                        <Plus className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                                                        <span className="truncate">{tag}</span>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </ScrollArea>
                                </div>
                            )}
                        </span>
                    ) : (
                        <DsButton
                            ref={tagTriggerRef}
                            variant="ghost"
                            size="sm"
                            className="gap-0.5 rounded-[5px] border-0 px-2 text-xs text-muted-foreground/70 hover:text-foreground"
                            onClick={openTagEditor}
                            aria-label={t('notes:header.add_tags')}
                        >
                            <Plus className="h-3 w-3" aria-hidden="true" />
                            <span>{t('notes:header.add_tags')}</span>
                        </DsButton>
                    ))}
                    {tagError && (
                        <span
                            id={tagErrorId}
                            role="alert"
                            className="w-full text-xs leading-snug text-destructive"
                        >
                            {tagError}
                        </span>
                    )}
                </div>
            )}

            {saveStatus === 'conflict' && (
                <div
                    className="mt-1.5 flex items-start gap-1.5 text-xs leading-snug text-destructive"
                    role="status"
                    aria-live="polite"
                >
                    <WarningCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{statusLabel}</span>
                </div>
            )}
        </header>
    );
};
