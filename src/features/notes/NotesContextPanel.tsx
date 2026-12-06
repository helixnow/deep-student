import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { useTranslation } from "react-i18next";
import { TextAlignLeft, Calendar, CaretRight, Tag, Clock, X, Plus, PencilSimple, Check, Books, ArrowsInLineVertical, ArrowsOutLineVertical } from "@phosphor-icons/react";
import { ScrollArea } from "@/components/ui/shad/ScrollArea";
import { Separator } from "@/components/ui/shad/Separator";
import { cn } from "@/utils/cn";
import { Input } from "@/components/ui/shad/Input";
import { Badge } from "@/components/ui/shad/Badge";
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dstu, updatedAtToVersionToken } from '@/dstu';
import { isContentDirty } from '@/features/workbench/apps/content/contentDirtyRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { isInternalSystemNoteTag, splitNoteTags } from './noteInputLimits';

const normalizeHeadingText = (raw: string) => {
    const withoutLinks = raw.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    const withoutFormatting = withoutLinks.replace(/[*_`~]/g, '');
    const withoutTrailingHashes = withoutFormatting.replace(/\s*#+\s*$/, '');
    return withoutTrailingHashes.replace(/\s+/g, ' ').trim();
};

const isFenceLine = (line: string) => /^(```|~~~)/.test(line.trim());

/** 大纲 hover 预览：剥掉行首列表/引用/任务标记与行内格式 */
const normalizePreviewLine = (raw: string) => {
    const withoutBlockMarkers = raw.replace(/^\s*(?:>\s*)*(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)?/, '');
    return normalizeHeadingText(withoutBlockMarkers).slice(0, 120);
};

interface OutlineHeading {
    level: number;
    text: string;
    searchText: string;
    id: string;
    /** 标题后的首行正文（hover 预览用），可能为空 */
    preview: string;
    /** 同级同文本标题的文档序号（0 起），供滚动跟随去歧义 */
    occurrence: number;
    /** 折叠状态的稳定 key（level:searchText:occurrence，跨重新解析保持） */
    collapseKey: string;
}

import { emitOutlineDebugLog, emitOutlineDebugSnapshot } from '../../debug-panel/events/NotesOutlineDebugChannel';
import { addTypedEventListener } from '@/events/registry';
import {
    NOTES_ACTIVE_HEADING_EVENT,
    type NotesActiveHeadingDetail,
} from './components/outlineActiveHeadingBridge';
import './NotesContextPanel.css';
import '@/styles/notes-typography.css';

// ============================================================================
// DSTU 模式 Props 接口
// ============================================================================

export interface NotesContextPanelProps {
    // ========== DSTU 模式 props ==========
    /** 笔记 ID（DSTU 模式） */
    noteId?: string;
    /** 笔记标题（DSTU 模式） */
    title?: string;
    /** 创建时间（DSTU 模式，Unix 毫秒） */
    createdAt?: number;
    /** 更新时间（DSTU 模式，Unix 毫秒） */
    updatedAt?: number;
    /** 标签（DSTU 模式） */
    tags?: string[];
    /** 内容（DSTU 模式，用于大纲解析） */
    content?: string;
    /** C9：内容加载状态；error/loading 时大纲不可操作 */
    contentStatus?: 'loading' | 'ready' | 'error';
    /** C9：内容读取失败后的重试 */
    onRetryContent?: () => void;
    /** 标签变更回调（DSTU 模式） */
    onTagsChange?: (tags: string[]) => Promise<void>;
    /** 大纲之前的附加区块（DSTU 模式；如工作区属性页的自定义键值编辑器） */
    beforeOutline?: React.ReactNode;
    /**
     * 控制面板渲染哪些区块（默认 'all' 保持向后兼容）：
     * - 'all'：完整上下文面板（大纲 → 附加属性 → 元数据与标签），按自然 DOM 顺序渲染；
     * - 'outline'：仅大纲区块，撑满面板 100% 高度；
     * - 'properties'：仅属性区块（beforeOutline + 元数据 + 标签），单一平滑滚动容器。
     */
    sections?: 'all' | 'outline' | 'properties';
    /**
     * 隐藏内嵌的大纲标题行（当外层已有「大纲」页签头时避免双标题重叠）。
     */
    hideHeader?: boolean;
    /**
     * C8：大纲章节被选中后的宿主回调（窄屏时宿主据此关闭属性子页并回到正文）。
     * 定位动作仍由编辑器消费 notes:scroll-to-heading 事件完成。
     */
    onHeadingNavigate?: () => void;
}

const formatPanelDate = (value: string | undefined, locale: string) => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleDateString(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
    });
};

export const NotesContextPanel: React.FC<NotesContextPanelProps> = (props) => {
    const { t, i18n } = useTranslation(['notes', 'common']);
    const sections = props.sections ?? 'all';
    const showOutline = sections === 'all' || sections === 'outline';
    const showProperties = sections === 'all' || sections === 'properties';
    
    const effectiveActive = props.noteId !== undefined
        ? {
            id: props.noteId,
            title: props.title || '',
            created_at: props.createdAt ? new Date(props.createdAt).toISOString() : undefined,
            updated_at: props.updatedAt ? new Date(props.updatedAt).toISOString() : undefined,
            tags: props.tags || [],
            content_md: props.content || '',
        }
        : null;
    
    const [headings, setHeadings] = useState<OutlineHeading[]>([]);
    const [tagInput, setTagInput] = useState("");
    const [isAddingTag, setIsAddingTag] = useState(false);
    const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
    // 折叠的大纲分组（key = collapseKey，跨重新解析稳定）
    const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(new Set());
    // 大纲行 DOM（滚动跟随时把高亮行滚入面板可视区）
    const outlineRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
    const outlineButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
    const tagInputRef = useRef<HTMLInputElement>(null);
    const tagTriggerRef = useRef<HTMLButtonElement>(null);
    const renameTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
    const restoreTagFocusRef = useRef(false);
    const restoreRenameFocusRef = useRef<string | null>(null);
    // 标签行内重命名（双击 chip / 铅笔按钮进入；跨笔记全局传播）
    const [editingTag, setEditingTag] = useState<string | null>(null);
    const [renameValue, setRenameValue] = useState("");
    const [isRenamingTag, setIsRenamingTag] = useState(false);
    // 明确的全库重命名待确认对象（默认局部改名不触发跨篇传播）
    const [pendingGlobalRename, setPendingGlobalRename] = useState<{ oldName: string; newName: string } | null>(null);
    
    // 实时内容缓存（用于大纲实时更新）
    const [liveContent, setLiveContent] = useState<string | null>(null);
    const liveContentDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const largeContentThreshold = 200_000;
    const largeContentDebounceMs = 1200;

    const lang = i18n.language || 'en-US';
    const dateLocale = lang.startsWith('zh') ? 'zh-CN' : lang;

    const { userTags, systemTags } = splitNoteTags(effectiveActive?.tags || []);
    const hasTags = userTags.length > 0;
    // 标签是否可编辑：由宿主是否传入 onTagsChange 决定（只读消费者传 undefined）
    const canEditTags = Boolean(props.onTagsChange);

    // 解析标题的工具函数
    const parseHeadings = useCallback((content: string) => {
        const start = performance.now();
        const lines = content.split('\n');
        const extractedHeadings: OutlineHeading[] = [];
        const occurrenceCounter = new Map<string, number>();
        let inFence = false;
        let headingCount = 0;

        /** 标题后首个非空正文行（hover 预览）；最多向后看 6 行，跳过代码与公式围栏 */
        const extractPreview = (headingIndex: number): string => {
            let fenced = false;
            let mathFenced = false;
            for (let i = headingIndex + 1; i < Math.min(headingIndex + 7, lines.length); i++) {
                const line = lines[i];
                const trimmed = line.trim();
                if (isFenceLine(line)) {
                    fenced = !fenced;
                    continue;
                }
                if (fenced) continue;
                if (trimmed === '$$') {
                    mathFenced = !mathFenced;
                    continue;
                }
                if (mathFenced || (trimmed.startsWith('$$') && trimmed.endsWith('$$'))) continue;
                if (/^(#{1,6})\s+/.test(line)) return '';
                const preview = normalizePreviewLine(line);
                if (preview) return preview;
            }
            return '';
        };

        lines.forEach((line, index) => {
            if (isFenceLine(line)) {
                inFence = !inFence;
                return;
            }
            if (inFence) return;
            // 支持 1-6 级标题
            const match = line.match(/^(#{1,6})\s+(.+)$/);
            if (match) {
                const rawText = match[2].trim();
                const normalized = normalizeHeadingText(rawText);
                const displayText = normalized || rawText;
                const searchText = (normalized || rawText).toLowerCase();
                const level = match[1].length;
                const occurrenceKey = `${level}:${searchText}`;
                const occurrence = occurrenceCounter.get(occurrenceKey) ?? 0;
                occurrenceCounter.set(occurrenceKey, occurrence + 1);
                headingCount++;
                extractedHeadings.push({
                    level,
                    text: displayText,
                    searchText,
                    id: `heading-${headingCount}-${index}`,
                    preview: extractPreview(index),
                    occurrence,
                    collapseKey: `${occurrenceKey}:${occurrence}`,
                });
            }
        });
        const duration = performance.now() - start;
        emitOutlineDebugLog({
            category: 'outline',
            action: 'parseHeadings:complete',
            details: {
                noteId: effectiveActive?.id || null,
                headings: extractedHeadings.length,
                durationMs: Number(duration.toFixed(2)),
            },
        });
        return extractedHeadings;
    }, [effectiveActive?.id]);

    // 监听编辑器实时内容变化（300ms 防抖）
    useEffect(() => {
        if (!showOutline) return;
        const handleContentChanged = (e: CustomEvent<{ noteId: string; content: string }>) => {
            if (e.detail.noteId !== effectiveActive?.id) return;
            
            // 防抖更新
            if (liveContentDebounceRef.current) {
                clearTimeout(liveContentDebounceRef.current);
            }
            const contentLength = e.detail.content.length;
            const debounceMs = contentLength > largeContentThreshold ? largeContentDebounceMs : 300;
            liveContentDebounceRef.current = setTimeout(() => {
                setLiveContent(e.detail.content);
            }, debounceMs);
        };

        window.addEventListener('notes:content-changed', handleContentChanged as EventListener);
        return () => {
            window.removeEventListener('notes:content-changed', handleContentChanged as EventListener);
            if (liveContentDebounceRef.current) {
                clearTimeout(liveContentDebounceRef.current);
            }
        };
    }, [effectiveActive?.id, showOutline]);

    // 切换笔记时重置实时内容与大纲高亮
    useEffect(() => {
        setLiveContent(null);
        setActiveHeadingId(null);
        setCollapsedKeys(new Set());
        setIsAddingTag(false);
        setTagInput("");
        setEditingTag(null);
        setRenameValue("");
        setPendingGlobalRename(null);
    }, [effectiveActive?.id]);

    // Parse headings from active note content (支持 1-6 级标题)
    // 优先使用实时内容，否则使用保存的内容
    useEffect(() => {
        if (!showOutline) return;
        const content = liveContent ?? effectiveActive?.content_md;
        if (!content) {
            setHeadings([]);
            return;
        }

        if (content.length > largeContentThreshold) {
            let idleHandle: number | ReturnType<typeof setTimeout> | null = null;
            const run = () => setHeadings(parseHeadings(content));
            const requestIdle = typeof window !== 'undefined' ? (window as any).requestIdleCallback : undefined;
            const cancelIdle = typeof window !== 'undefined' ? (window as any).cancelIdleCallback : undefined;

            if (typeof requestIdle === 'function') {
                idleHandle = requestIdle(run, { timeout: 2000 });
            } else {
                idleHandle = setTimeout(run, largeContentDebounceMs);
            }

            return () => {
                if (idleHandle != null) {
                    if (typeof cancelIdle === 'function') {
                        cancelIdle(idleHandle as number);
                    } else {
                        clearTimeout(idleHandle as ReturnType<typeof setTimeout>);
                    }
                }
            };
        }

        setHeadings(parseHeadings(content));
    }, [liveContent, effectiveActive?.content_md, parseHeadings, largeContentThreshold, largeContentDebounceMs, showOutline]);

    // 大纲内容变化时，若当前高亮项已不存在则清除
    useEffect(() => {
        if (!showOutline || !activeHeadingId) return;
        if (!headings.some((h) => h.id === activeHeadingId)) {
            setActiveHeadingId(null);
        }
    }, [headings, activeHeadingId, showOutline]);

    // 编辑器滚动跟随：高亮视口顶部附近的标题，并把大纲行滚入面板可视区
    const headingsRef = useRef(headings);
    headingsRef.current = headings;
    // 点击定位后的平滑滚动窗口内不接受滚动跟随（避免高亮被"上一个标题"抢走）
    const scrollFollowSuppressedUntilRef = useRef(0);
    useEffect(() => {
        if (!showOutline) return;
        const noteIdForScroll = effectiveActive?.id;
        if (!noteIdForScroll) return;
        return addTypedEventListener<NotesActiveHeadingDetail>(
            NOTES_ACTIVE_HEADING_EVENT,
            (detail) => {
                if (detail.noteId !== noteIdForScroll) return;
                if (Date.now() < scrollFollowSuppressedUntilRef.current) return;
                const list = headingsRef.current;
                const matched =
                    list.find((h) =>
                        h.level === detail.level &&
                        h.searchText === detail.text &&
                        h.occurrence === detail.occurrence) ??
                    list.find((h) => h.level === detail.level && h.searchText === detail.text) ??
                    list.find((h) => h.searchText === detail.text) ??
                    null;
                if (!matched) return;
                setActiveHeadingId((prev) => (prev === matched.id ? prev : matched.id));
            },
        );
    }, [effectiveActive?.id, showOutline]);

    // 高亮行随滚动跟随时保持在面板可视区内（block: nearest 不打扰无关滚动）
    useEffect(() => {
        if (!showOutline || !activeHeadingId) return;
        const row = outlineRowRefs.current.get(activeHeadingId);
        row?.scrollIntoView({ block: 'nearest' });
    }, [activeHeadingId, showOutline]);

    const toggleCollapsed = useCallback((collapseKey: string) => {
        setCollapsedKeys((prev) => {
            const next = new Set(prev);
            if (next.has(collapseKey)) next.delete(collapseKey);
            else next.add(collapseKey);
            return next;
        });
    }, []);

    // 折叠过滤：被折叠标题之后、更深层级的行全部隐藏
    const visibleHeadings = useMemo(() => {
        const result: OutlineHeading[] = [];
        let hideDeeperThan: number | null = null;
        for (const heading of headings) {
            if (hideDeeperThan !== null && heading.level > hideDeeperThan) continue;
            hideDeeperThan = null;
            result.push(heading);
            if (collapsedKeys.has(heading.collapseKey)) hideDeeperThan = heading.level;
        }
        return result;
    }, [headings, collapsedKeys]);

    /** 是否存在子级（决定折叠箭头的展示） */
    const hasChildrenById = useMemo(() => {
        const map = new Map<string, boolean>();
        headings.forEach((heading, index) => {
            map.set(heading.id, (headings[index + 1]?.level ?? 0) > heading.level);
        });
        return map;
    }, [headings]);

    const collapsibleKeys = useMemo(
        () => headings.filter((heading) => hasChildrenById.get(heading.id)).map((heading) => heading.collapseKey),
        [headings, hasChildrenById],
    );

    const minHeadingLevel = useMemo(
        () => (headings.length > 0 ? Math.min(...headings.map((heading) => heading.level)) : 1),
        [headings],
    );

    const allOutlineCollapsed = collapsibleKeys.length > 0 && collapsibleKeys.every((key) => collapsedKeys.has(key));

    const toggleCollapseAll = useCallback(() => {
        setCollapsedKeys((prev) => {
            const everyCollapsed = collapsibleKeys.length > 0 && collapsibleKeys.every((key) => prev.has(key));
            return everyCollapsed ? new Set() : new Set(collapsibleKeys);
        });
    }, [collapsibleKeys]);

    const handleOutlineItemKeyDown = useCallback((
        event: React.KeyboardEvent<HTMLButtonElement>,
        index: number,
        heading: OutlineHeading,
        hasChildren: boolean,
        isCollapsed: boolean,
    ) => {
        if (isComposingKeyEvent(event)) return;
        const focusByIndex = (nextIndex: number) => {
            const target = visibleHeadings[nextIndex];
            if (!target) return;
            outlineButtonRefs.current.get(target.id)?.focus();
        };
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            focusByIndex(Math.min(visibleHeadings.length - 1, index + 1));
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            focusByIndex(Math.max(0, index - 1));
        } else if (event.key === 'Home') {
            event.preventDefault();
            focusByIndex(0);
        } else if (event.key === 'End') {
            event.preventDefault();
            focusByIndex(visibleHeadings.length - 1);
        } else if (event.key === 'ArrowLeft') {
            if (hasChildren && !isCollapsed) {
                event.preventDefault();
                toggleCollapsed(heading.collapseKey);
            } else if (heading.level > 1) {
                for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
                    if (visibleHeadings[cursor].level < heading.level) {
                        event.preventDefault();
                        focusByIndex(cursor);
                        break;
                    }
                }
            }
        } else if (event.key === 'ArrowRight' && hasChildren) {
            event.preventDefault();
            if (isCollapsed) {
                toggleCollapsed(heading.collapseKey);
            } else {
                focusByIndex(Math.min(visibleHeadings.length - 1, index + 1));
            }
        }
    }, [toggleCollapsed, visibleHeadings]);

    const handleHeadingClick = (heading: { id: string; text: string; searchText: string; level: number; occurrence: number }) => {
        setActiveHeadingId(heading.id);
        // 平滑滚动约需 <1s；期间编辑器滚动事件不得改写点击选中的高亮
        scrollFollowSuppressedUntilRef.current = Date.now() + 1000;
        emitOutlineDebugLog({
            category: 'event',
            action: 'outline:headingClick',
            details: {
                heading,
                noteId: effectiveActive?.id || null,
            },
        });
        emitOutlineDebugSnapshot({
            noteId: effectiveActive?.id || null,
            heading: {
                text: heading.text,
                normalized: heading.searchText,
                level: heading.level,
            },
            outlineState: {
                headings: headings.length,
                liveContent: !!liveContent,
            },
            scrollEvent: {
                reason: 'outline-click',
                exactMatch: false,
            },
        });
        window.dispatchEvent(new CustomEvent('notes:scroll-to-heading', {
            detail: {
                text: heading.text,
                normalizedText: heading.searchText,
                level: heading.level,
                // C6：同名同级标题靠 occurrence 消歧，避免落到最后一个同名标题
                occurrence: heading.occurrence,
                // ★ Y2 修复：携带 noteId，编辑器侧按当前笔记过滤
                noteId: effectiveActive?.id,
            },
        }));
        // C8：把“已选择章节”交给宿主处理（窄屏关闭属性子页并回正文）
        props.onHeadingNavigate?.();
    };

    const handleAddTag = async () => {
        if (!tagInput.trim() || !effectiveActive || !props.onTagsChange) return;

        const newTag = tagInput.trim();
        if (isInternalSystemNoteTag(newTag)) {
            showGlobalNotification(
                'warning',
                t('notes:editorV2.tag_reserved_prefix', {
                    defaultValue: "Tags can't start with an underscore",
                }),
            );
            return;
        }
        if (userTags.includes(newTag)) {
            setTagInput("");
            setIsAddingTag(false);
            return;
        }

        const newTags = [...systemTags, ...userTags, newTag];

        try {
            await props.onTagsChange(newTags);
            setTagInput("");
            setIsAddingTag(false);
        } catch (error: unknown) {
            console.error("Failed to add tag", error);
            showGlobalNotification('error', t('notes:context.tag_add_failed'));
        }
    };

    const handleRemoveTag = async (tagToRemove: string) => {
        if (!effectiveActive || !props.onTagsChange) return;

        const newTags = [...systemTags, ...userTags.filter(t => t !== tagToRemove)];

        try {
            await props.onTagsChange(newTags);
        } catch (error: unknown) {
            console.error("Failed to remove tag", error);
            showGlobalNotification('error', t('notes:context.tag_remove_failed'));
        }
    };

    /**
     * DSTU 模式下的跨笔记标签重命名回退实现（workbench 等无 NotesProvider 宿主）。
     * 与 NotesContext.renameTagAcrossNotes 走同一 DSTU 协议
     * （dstu.list 分页 + dstu.setMetadata）。
     *
     * 先收集完所有分页再写回：setMetadata 会更新 updated_at 从而改变列表
     * 排序，边翻页边写会让 offset 分页跳过 / 重复访问笔记（幂等写回不至于
     * 损坏数据，但会漏改）。
     */
    const renameTagAcrossNotesDstu = useCallback(async (
        oldName: string,
        newName: string,
        skipId: string
    ): Promise<{ updated: number; skipped: number; failed: number }> => {
        const pageSize = 200;
        const maxTotal = 20000;
        let offset = 0;
        const targets: Array<{ id: string; tags: string[]; version?: string }> = [];

        while (true) {
            const result = await dstu.list('/', { typeFilter: 'note', limit: pageSize, offset });
            if (!result.ok) {
                throw new Error(result.error.toUserMessage());
            }
            for (const node of result.value) {
                if (node.id === skipId) continue;
                const nodeTags = (node.metadata?.tags as string[] | undefined) || [];
                if (!nodeTags.includes(oldName)) continue;
                targets.push({
                    id: node.id,
                    tags: nodeTags,
                    version: updatedAtToVersionToken(node.updatedAt),
                });
            }
            if (result.value.length < pageSize) break;
            offset += pageSize;
            if (offset >= maxTotal) break;
        }

        let updated = 0;
        let skipped = 0;
        let failed = 0;
        // 逐篇写回并携带各自的乐观锁版本：某篇失败不阻断其余篇（批次结果可解释）
        for (const target of targets) {
            if (isContentDirty('note', target.id)) {
                skipped += 1;
                continue;
            }
            const { userTags: targetUserTags, systemTags: targetSystemTags } = splitNoteTags(target.tags);
            const nextUserTags = Array.from(
                new Set(targetUserTags.map(tag => (tag === oldName ? newName : tag))),
            );
            const nextTags = [...targetSystemTags, ...nextUserTags];
            const setResult = await dstu.setMetadata(`/${target.id}`, { tags: nextTags }, target.version);
            if (!setResult.ok) {
                failed += 1;
                continue;
            }
            updated += 1;
        }

        return { updated, skipped, failed };
    }, []);

    const handleStartRenameTag = (tag: string) => {
        setEditingTag(tag);
        setRenameValue(tag);
    };

    /** 打开全库重命名确认框（先校验，再做范围确认，最后才执行）。 */
    const requestRenameAcrossLibrary = () => {
        if (!effectiveActive) return;
        const oldName = editingTag;
        const normalizedNewName = renameValue.trim();
        if (!oldName || !normalizedNewName || oldName === normalizedNewName) {
            handleCancelRenameTag();
            return;
        }
        if (isInternalSystemNoteTag(normalizedNewName)) {
            showGlobalNotification(
                'warning',
                t('notes:editorV2.tag_reserved_prefix', {
                    defaultValue: "Tags can't start with an underscore",
                }),
            );
            return;
        }
        if (userTags.includes(normalizedNewName)) {
            showGlobalNotification('warning', t('notes:header.tag_exists'));
            return;
        }
        setPendingGlobalRename({ oldName, newName: normalizedNewName });
    };

    const handleCancelRenameTag = () => {
        restoreRenameFocusRef.current = editingTag;
        setEditingTag(null);
        setRenameValue("");
        setPendingGlobalRename(null);
    };

    const handleRenameTag = async () => {
        if (!effectiveActive) return;
        const oldName = editingTag;
        const normalizedNewName = renameValue.trim();

        if (!oldName || !normalizedNewName || oldName === normalizedNewName) {
            handleCancelRenameTag();
            return;
        }
        if (isInternalSystemNoteTag(normalizedNewName)) {
            showGlobalNotification(
                'warning',
                t('notes:editorV2.tag_reserved_prefix', {
                    defaultValue: "Tags can't start with an underscore",
                }),
            );
            return;
        }

        if (userTags.includes(normalizedNewName)) {
            showGlobalNotification('warning', t('notes:header.tag_exists'));
            return;
        }

        setIsRenamingTag(true);
        try {
            // B04/R07：默认只改当前篇——局部标签编辑不再隐式影响整个文库。
            const nextUserTags = userTags.map(tag => (tag === oldName ? normalizedNewName : tag));
            const newTags = [...systemTags, ...nextUserTags];
            if (props.onTagsChange) {
                await props.onTagsChange(newTags);
            }

            showGlobalNotification('success', t('notes:header.rename_tag_success'));
            handleCancelRenameTag();
        } catch (error: unknown) {
            console.error("Failed to rename tag", error);
            showGlobalNotification('error', t('notes:header.rename_failed'));
        } finally {
            setIsRenamingTag(false);
        }
    };

    /** 明确的全库重命名：需用户在确认框中确认作用范围后才执行。 */
    const handleRenameTagAcrossLibrary = async () => {
        if (!effectiveActive) return;
        const pending = pendingGlobalRename;
        setPendingGlobalRename(null);
        if (!pending) return;
        const { oldName, newName } = pending;
        setIsRenamingTag(true);
        try {
            let activeUpdated = false;
            if (userTags.includes(oldName) && props.onTagsChange) {
                const nextActiveUserTags = Array.from(
                    new Set(userTags.map(tag => (tag === oldName ? newName : tag))),
                );
                await props.onTagsChange([...systemTags, ...nextActiveUserTags]);
                activeUpdated = true;
            }
            const { updated, skipped, failed } = await renameTagAcrossNotesDstu(
                oldName,
                newName,
                effectiveActive.id,
            );
            const totalUpdated = updated + (activeUpdated ? 1 : 0);
            const summary = t('notes:header.rename_tag_batch_summary', {
                defaultValue: '已更新 {{updated}} 篇，跳过 {{skipped}} 篇（有未保存修改），失败 {{failed}} 篇',
                updated: totalUpdated,
                skipped,
                failed,
            });
            showGlobalNotification(
                failed > 0 ? 'warning' : 'success',
                t('notes:header.rename_tag_across_success', { defaultValue: '全库标签已重命名' }),
                summary,
            );
            handleCancelRenameTag();
        } catch (error: unknown) {
            console.error("Failed to rename tag across library", error);
            showGlobalNotification('error', t('notes:header.rename_failed'));
        } finally {
            setIsRenamingTag(false);
        }
    };

    useEffect(() => {
        if (isAddingTag && tagInputRef.current) {
            tagInputRef.current.focus();
        } else if (!isAddingTag && restoreTagFocusRef.current) {
            restoreTagFocusRef.current = false;
            tagTriggerRef.current?.focus({ preventScroll: true });
        }
    }, [isAddingTag]);

    useEffect(() => {
        if (!editingTag && restoreRenameFocusRef.current) {
            renameTriggerRefs.current.get(restoreRenameFocusRef.current)?.focus({ preventScroll: true });
            restoreRenameFocusRef.current = null;
        }
    }, [editingTag]);

    if (!effectiveActive) {
        return (
            <div className="flex flex-col h-full items-center justify-center text-muted-foreground/60 bg-muted/5 px-4 text-center">
                <p className="text-sm">{t('notes:context.select_hint')}</p>
            </div>
        );
    }

    const outlineCollapseToggle = collapsibleKeys.length > 0 ? (
        <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className={cn(
                "notes-outline-collapse-all shrink-0 text-muted-foreground/70 hover:text-foreground transition-colors duration-150 motion-reduce:transition-none",
                coarseHitClassFor24,
            )}
            onClick={toggleCollapseAll}
            aria-label={allOutlineCollapsed
                ? t('notes:editorV2.outline_expand_all')
                : t('notes:editorV2.outline_collapse_all')}
            title={allOutlineCollapsed
                ? t('notes:editorV2.outline_expand_all')
                : t('notes:editorV2.outline_collapse_all')}
        >
            {allOutlineCollapsed ? (
                <ArrowsOutLineVertical className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
                <ArrowsInLineVertical className="w-3.5 h-3.5" aria-hidden="true" />
            )}
        </DsButton>
    ) : null;

    const outlineHeader = showOutline ? (
        props.hideHeader ? (
            outlineCollapseToggle ? (
                <div className="flex items-center justify-end px-2.5 pt-1.5 pb-0.5">
                    {outlineCollapseToggle}
                </div>
            ) : null
        ) : (
            <div className="px-3 pt-2.5 pb-1 flex items-center gap-1.5">
                <h3 className="text-sm font-medium text-muted-foreground flex flex-1 items-center gap-1.5 min-w-0">
                    <TextAlignLeft className="w-4 h-4 shrink-0" />
                    <span className="truncate">{t('notes:context.outline')}</span>
                    {headings.length > 0 && (
                        <span className="ml-auto text-xs font-mono tabular-nums font-normal text-muted-foreground/70">
                            {headings.length}
                        </span>
                    )}
                </h3>
                {outlineCollapseToggle}
            </div>
        )
    ) : null;

    const outlineBody = showOutline ? (
        <div className={cn("px-2.5 pb-2.5 space-y-0.5", props.hideHeader && !outlineCollapseToggle ? "pt-2" : "pt-0")}>
            {headings.length > 0 ? (
                visibleHeadings.map((heading, index) => {
                    const isActive = activeHeadingId === heading.id;
                    const hasChildren = hasChildrenById.get(heading.id) ?? false;
                    const isCollapsed = collapsedKeys.has(heading.collapseKey);
                    const indentDepth = Math.max(0, heading.level - minHeadingLevel);
                    return (
                        <div
                            key={heading.id}
                            ref={(el) => {
                                if (el) outlineRowRefs.current.set(heading.id, el);
                                else outlineRowRefs.current.delete(heading.id);
                            }}
                            className={cn(
                                "notes-outline-row flex min-w-0 overflow-hidden items-stretch transition-colors duration-150 motion-reduce:transition-none",
                                isActive
                                    ? "bg-[var(--interactive-hover)] shadow-[inset_2px_0_0_hsl(var(--primary))]"
                                    : "hover:bg-[var(--interactive-hover)]",
                            )}
                        >
                            {/* 层级缩进线：相对文档最浅标题层级每深一级增加一条竖向导轨 */}
                            {indentDepth > 0 && Array.from({ length: indentDepth }).map((_, guideIndex) => (
                                <span
                                    key={guideIndex}
                                    className="w-2.5 shrink-0 self-stretch border-l border-border/50 ml-1"
                                    aria-hidden="true"
                                />
                            ))}
                            {collapsibleKeys.length > 0 ? (
                                hasChildren ? (
                                    <DsButton
                                        variant="ghost" iconOnly size="sm"
                                        className={cn(
                                            "notes-outline-caret shrink-0 self-center text-muted-foreground/70 hover:text-foreground",
                                            coarseHitClassFor24,
                                        )}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            toggleCollapsed(heading.collapseKey);
                                        }}
                                        aria-expanded={!isCollapsed}
                                        aria-label={isCollapsed
                                            ? t('notes:editorV2.outline_expand', { defaultValue: '展开分组' })
                                            : t('notes:editorV2.outline_collapse', { defaultValue: '折叠分组' })}
                                    >
                                        <CaretRight
                                            className={cn(
                                                "w-3.5 h-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none",
                                                !isCollapsed && "rotate-90",
                                            )}
                                            aria-hidden="true"
                                        />
                                    </DsButton>
                                ) : (
                                    <span className="notes-outline-caret-spacer shrink-0" aria-hidden="true" />
                                )
                            ) : null}
                            <DsButton
                                ref={(el) => {
                                    if (el) outlineButtonRefs.current.set(heading.id, el);
                                    else outlineButtonRefs.current.delete(heading.id);
                                }}
                                variant="ghost" size="sm"
                                className={cn(
                                    "notes-outline-item min-w-0 flex-1 text-left leading-snug",
                                    heading.level === minHeadingLevel && "font-medium",
                                    isActive
                                        ? "text-foreground font-medium"
                                        : cn(
                                            "hover:text-foreground",
                                            heading.level === 1 && "text-foreground",
                                            heading.level === 2 && "text-foreground/90",
                                            heading.level === 3 && "text-muted-foreground",
                                            heading.level === 4 && "text-muted-foreground/85",
                                            heading.level === 5 && "text-muted-foreground/75",
                                            heading.level === 6 && "text-muted-foreground/65",
                                        ),
                                )}
                                onClick={() => handleHeadingClick(heading)}
                                onKeyDown={(event) => handleOutlineItemKeyDown(event, index, heading, hasChildren, isCollapsed)}
                                title={heading.text}
                                aria-current={isActive ? 'true' : undefined}
                            >
                                <span className="w-full min-w-0 truncate">{heading.text}</span>
                                {heading.preview && (
                                    <span
                                        className="notes-outline-preview w-full min-w-0 truncate text-xs font-normal leading-snug text-muted-foreground/65"
                                        aria-hidden="true"
                                    >
                                        {heading.preview}
                                    </span>
                                )}
                            </DsButton>
                        </div>
                    );
                })
            ) : props.contentStatus === 'error' ? (
                <div className="py-3 px-1 text-center space-y-2">
                    <p className="text-sm text-muted-foreground/75">
                        {t('notes:context.content_load_failed', { defaultValue: '正文加载失败，大纲不可用。' })}
                    </p>
                    {props.onRetryContent && (
                        <DsButton variant="ghost" size="sm" className="px-3 text-sm" onClick={props.onRetryContent}>
                            {t('common:retry', { defaultValue: '重试' })}
                        </DsButton>
                    )}
                </div>
            ) : props.contentStatus === 'loading' ? (
                <div className="py-3 px-1 text-center">
                    <p className="text-sm text-muted-foreground/65">
                        {t('notes:context.content_loading', { defaultValue: '正在加载正文…' })}
                    </p>
                </div>
            ) : (
                <div className="py-3 px-1 text-center space-y-1">
                    <p className="text-sm text-muted-foreground/70">
                        {t('notes:context.no_headings')}
                    </p>
                    <p className="text-xs text-muted-foreground/55 leading-snug">
                        {t('notes:context.outline_empty_hint')}
                    </p>
                </div>
            )}
        </div>
    ) : null;

    const metadataSection = showProperties ? (
        <div
            className={cn(
                "notes-context-metadata space-y-3 px-3 py-2.5",
                Boolean(props.beforeOutline) && "border-t border-border/35",
            )}
        >
            {/* Dates — compact two-column rows with subtle hairline */}
            <div className="divide-y divide-border/40">
                <div className="flex min-h-9 items-center justify-between gap-3 py-1.5 text-sm text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5 shrink-0">
                        <Calendar className="w-4 h-4 shrink-0 opacity-75" />
                        <span>{t('notes:context.created')}</span>
                    </span>
                    <span className="text-foreground/90 tabular-nums truncate">
                        {formatPanelDate(effectiveActive.created_at, dateLocale)}
                    </span>
                </div>
                <div className="flex min-h-9 items-center justify-between gap-3 py-1.5 text-sm text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5 shrink-0">
                        <Clock className="w-4 h-4 shrink-0 opacity-75" />
                        <span>{t('notes:context.updated')}</span>
                    </span>
                    <span className="text-foreground/90 tabular-nums truncate">
                        {formatPanelDate(effectiveActive.updated_at, dateLocale)}
                    </span>
                </div>
            </div>

            {/* Tags — prominent section */}
            <div className="space-y-1.5 pt-0.5">
                <div className="flex items-center gap-1.5">
                    <Tag className="w-4 h-4 text-muted-foreground shrink-0" />
                    <h3 className="text-sm font-medium text-muted-foreground">
                        {t('notes:context.tags')}
                    </h3>
                    {hasTags && (
                        <span className="ml-auto text-xs font-mono tabular-nums font-normal text-muted-foreground/70">
                            {userTags.length}
                        </span>
                    )}
                </div>

                {!hasTags && !isAddingTag && (
                    <p className="pl-0.5 text-sm leading-snug text-muted-foreground/70">
                        {t('notes:context.tags_empty_hint')}
                    </p>
                )}

                <div className="flex flex-wrap gap-1.5 items-center">
                    {userTags.map((tag: string) => (
                        <Badge
                            key={tag}
                            variant="secondary"
                            className="notes-context-tag group min-h-7 max-w-full min-w-0 gap-1 rounded-md px-2 py-0.5 text-sm font-normal transition-colors duration-150 hover:bg-[var(--interactive-hover)]"
                        >
                            {canEditTags && editingTag === tag ? (
                                <span className="flex items-center gap-1">
                                    <Input
                                        className="h-8 w-24 px-2 py-1 text-base sm:text-sm [@media(pointer:coarse)]:text-base"
                                        value={renameValue}
                                        onChange={e => setRenameValue(e.target.value)}
                                        onKeyDown={e => {
                                            if (isComposingKeyEvent(e)) return;
                                            if (e.key === 'Enter') {
                                                e.preventDefault();
                                                handleRenameTag();
                                            }
                                            if (e.key === 'Escape') {
                                                e.preventDefault();
                                                handleCancelRenameTag();
                                            }
                                        }}
                                        aria-label={t('notes:header.rename_tag')}
                                        autoFocus
                                    />
                                    <DsButton
                                        variant="ghost" iconOnly size="sm"
                                        className={cn("notes-tag-inline-action opacity-70 hover:opacity-100 disabled:opacity-40", coarseHitClassFor24)}
                                        onClick={handleRenameTag}
                                        disabled={isRenamingTag}
                                        aria-label={t('notes:header.confirm_rename')}
                                    >
                                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                                    </DsButton>
                                    <DsButton
                                        variant="ghost" iconOnly size="sm"
                                        className={cn("notes-tag-inline-action opacity-70 hover:opacity-100 disabled:opacity-40", coarseHitClassFor24)}
                                        onClick={requestRenameAcrossLibrary}
                                        disabled={isRenamingTag}
                                        title={t('notes:header.rename_tag_across_library', { defaultValue: '在整个文库重命名此标签' })}
                                        aria-label={t('notes:header.rename_tag_across_library', { defaultValue: '在整个文库重命名此标签' })}
                                    >
                                        <Books className="w-3.5 h-3.5" aria-hidden="true" />
                                    </DsButton>
                                    <DsButton
                                        variant="ghost" iconOnly size="sm"
                                        className={cn("notes-tag-inline-action opacity-70 hover:opacity-100 disabled:opacity-40", coarseHitClassFor24)}
                                        onClick={handleCancelRenameTag}
                                        disabled={isRenamingTag}
                                        aria-label={t('notes:header.cancel_rename')}
                                    >
                                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                                    </DsButton>
                                </span>
                            ) : (
                                <>
                                    <span
                                        className="min-w-0 truncate"
                                        title={tag}
                                        onDoubleClick={canEditTags ? () => handleStartRenameTag(tag) : undefined}
                                    >
                                        {tag}
                                    </span>
                                    {canEditTags && (
                                        <>
                                            <DsButton
                                                variant="ghost" iconOnly size="sm"
                                                className={cn("notes-tag-inline-action opacity-0 group-hover:opacity-70 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-70 hover:opacity-100 transition-opacity", coarseHitClassFor24)}
                                                ref={(node) => { if (node) renameTriggerRefs.current.set(tag, node); else renameTriggerRefs.current.delete(tag); }}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    handleStartRenameTag(tag);
                                                }}
                                                title={t('notes:header.rename_tag')}
                                                aria-label={`${t('notes:header.rename_tag')}: ${tag}`}
                                            >
                                                <PencilSimple className="w-3.5 h-3.5" aria-hidden="true" />
                                            </DsButton>
                                            <DsButton
                                                variant="ghost" iconOnly size="sm"
                                                className={cn("notes-tag-inline-action opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-70 hover:text-destructive transition-opacity", coarseHitClassFor24)}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    handleRemoveTag(tag);
                                                }}
                                                aria-label={t('notes:context.tag_remove_named', {
                                                    tag,
                                                    defaultValue: `${t('notes:context.tag_remove')} ${tag}`,
                                                })}
                                            >
                                                <X className="w-3.5 h-3.5" aria-hidden="true" />
                                            </DsButton>
                                        </>
                                    )}
                                </>
                            )}
                        </Badge>
                    ))}

                    {!canEditTags ? null : isAddingTag ? (
                        <Input
                            ref={tagInputRef}
                            className="h-9 w-36 text-base sm:text-sm [@media(pointer:coarse)]:text-base px-2.5 py-1.5"
                            value={tagInput}
                            placeholder={t('notes:context.add_tag')}
                            onChange={e => setTagInput(e.target.value)}
                            onKeyDown={e => {
                                if (isComposingKeyEvent(e)) return;
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    handleAddTag();
                                }
                                if (e.key === 'Escape') {
                                    e.preventDefault();
                                    restoreTagFocusRef.current = true;
                                    setIsAddingTag(false);
                                    setTagInput("");
                                }
                            }}
                            onBlur={() => {
                                if (tagInput) handleAddTag();
                                else setIsAddingTag(false);
                            }}
                        />
                    ) : (
                        <DsButton
                            ref={tagTriggerRef}
                            variant="ghost" size="sm"
                            className="relative inline-flex items-center gap-1 rounded-md px-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
                            onClick={() => setIsAddingTag(true)}
                        >
                            <Plus className="w-3.5 h-3.5" />
                            {t('notes:context.add_tag')}
                        </DsButton>
                    )}
                </div>
            </div>
        </div>
    ) : null;

    const renameDialog = showProperties ? (
        <DsAlertDialog
            open={pendingGlobalRename !== null}
            onOpenChange={(open) => { if (!open) setPendingGlobalRename(null); }}
            icon={<Books size={20} />}
            title={t('notes:header.rename_tag_across_library', { defaultValue: '在整个文库重命名此标签' })}
            description={pendingGlobalRename
                ? t('notes:header.rename_tag_across_confirm', {
                    defaultValue: '将把整个文库中所有「{{oldName}}」标签重命名为「{{newName}}」，并写入其他笔记。此操作影响多篇笔记。',
                    oldName: pendingGlobalRename.oldName,
                    newName: pendingGlobalRename.newName,
                })
                : undefined}
            confirmText={t('notes:header.rename_tag_across_confirm_action', { defaultValue: '全库重命名' })}
            cancelText={t('common:cancel', { defaultValue: '取消' })}
            onConfirm={() => { void handleRenameTagAcrossLibrary(); }}
        />
    ) : null;

    if (sections === 'outline') {
        return (
            <div
                className="notes-context-panel notes-context-panel--outline flex h-full min-h-0 flex-col bg-background text-sm text-foreground"
                data-sections="outline"
            >
                <div className="notes-context-outline flex flex-1 flex-col min-h-0">
                    {outlineHeader}
                    <ScrollArea className="flex-1 min-h-0" applyDefaultViewportClassName={false} viewportClassName="min-h-0 min-w-0">
                        {outlineBody}
                    </ScrollArea>
                </div>
            </div>
        );
    }

    if (sections === 'properties') {
        return (
            <div
                className="notes-context-panel notes-context-panel--properties flex h-full min-h-0 flex-col bg-background text-sm text-foreground"
                data-sections="properties"
            >
                <div className="notes-context-properties-scroll flex-1 min-h-0 overflow-y-auto overscroll-contain">
                    {props.beforeOutline}
                    {metadataSection}
                </div>
                {renameDialog}
            </div>
        );
    }

    return (
        <div
            className="notes-context-panel notes-context-panel--all flex h-full min-h-0 flex-col bg-background text-sm text-foreground"
            data-sections="all"
        >
            <div className="notes-context-scroll flex-1 min-h-0 overflow-y-auto overscroll-contain">
                {/* 自然 DOM 顺序：大纲 → 附加属性（beforeOutline）→ 元数据与标签，确保 Tab 焦序与视觉顺序一致 */}
                <div className="notes-context-outline flex flex-col">
                    {outlineHeader}
                    <div className="max-h-[42vh] overflow-y-auto overscroll-contain">
                        {outlineBody}
                    </div>
                </div>
                <Separator />
                {props.beforeOutline}
                {metadataSection}
            </div>
            {renameDialog}
        </div>
    );
};
