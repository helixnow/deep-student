import { insertImageFromDevice, runEditorCommand } from '@/features/notes/mobileEditorCommands';
/**
 * NoteContentView - 笔记内容视图
 *
 * 统一应用面板中的笔记编辑视图。
 * 通过 DSTU 协议获取笔记数据，直接传递给编辑器组件。
 *
 * 改造后移除了对 NotesProvider/NotesContext 与 @/features/notes 静态桶的依赖：
 * - 首屏仅静态加载编辑器核心，非首屏面板（NotesContextPanel / NoteLearningPropertiesSection）按需懒加载
 * - 复用宿主已拉取的节点 OCC 基线并合并并发请求，消除打开单篇笔记时的串行 IPC 瀑布流
 * - 在独立视图（移动端 / iPad / 经典壳）补齐「页内查找」与「反向链接与关联」面板
 */

import React, {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRight,
  CaretLeft,
  CircleNotch,
  FileText,
  LinkSimple,
  MagnifyingGlass,
  Plus,
  SidebarSimple,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { invoke } from '@tauri-apps/api/core';
import { DsButton } from '@/components/ui/DsButton';
import {
  DsDialog,
  DsDialogBody,
  DsDialogDescription,
  DsDialogHeader,
  DsDialogTitle,
} from '@/components/ui/DsDialog';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { coarseHitClassFor28 } from '@/components/ui/coarseHit';
import { useMobileSubviewChrome } from '@/components/layout';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { CrepeEditorApi } from '@/components/crepe';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { COMMAND_EVENTS, useCommandEvents } from '@/command-palette/hooks/useCommandEvents';
import { dstu, updatedAtToVersionToken, type DstuNode } from '@/dstu';
import { addTypedEventListener } from '@/events';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import i18n from '@/i18n';
import { reportError, toVfsError, VfsError, VfsErrorCode, type Result } from '@/shared/result';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { cn } from '@/utils/cn';
import { NotesCrepeEditor } from '@/features/notes/NotesCrepeEditor';
import { NoteGlyph } from '@/features/notes/components/NoteGlyph';
import {
  assertFullDocumentBaseline,
  assertNoteContentSize,
  type FullDocumentViewHost,
} from '@/features/notes/fullDocument';
import type { NotesFocusModeEventDetail } from '@/features/notes/focusModeOwnership';
import {
  DEFAULT_INITIAL_LINE_WINDOW,
  composeWindowedSave,
  createMarkdownWindow,
  expandMarkdownWindow,
  getLoadMoreLineChunk,
  shouldWindowMarkdown,
  type MarkdownLoadMoreResult,
  type MarkdownWindow,
} from '@/features/notes/markdownWindow';
import { loadInitialLineWindowSetting } from '@/features/notes/markdownWindowSettings';
import { noteNeedsColumnsWriter } from '@/features/notes/noteEditorHost';
import { useNotesChromeSlot } from '@/features/notes/notesChromeSlot';
import type { DstuOpenNoteDetail } from '@/features/notes/openNoteEvent';
import {
  registerNoteEditor,
  unregisterNoteEditor,
} from '@/features/workbench/agent/drivers/noteDriver';
import {
  isContentDirty,
  registerContentSaveHandler,
} from '@/features/workbench/apps/content/contentDirtyRegistry';
import { normalizeResourceInstanceKey } from '@/features/workbench/apps/content/resourceIdentity';
import { syncWikiLinksAfterNoteRename } from '@/features/workbench/apps/notes/wikilinkRenameSync';
import { requestLearningHubIntent } from '../../navigation/pendingLearningHubIntent';
import type { ContentViewProps } from '../UnifiedAppPanel';
// 顶部 SWR 刷新条依赖 progress-indeterminate 关键帧（设计系统 Progress 样式），
// 显式引入确保本视图独立加载时关键帧可用
import '@/components/ui/shad/Progress.css';

// ── 非首屏重面板按需懒加载（消除独立笔记视图首屏拉起属性/关系/大纲重包） ──
const LazyNotesContextPanel = React.lazy(() =>
  import('@/features/notes/NotesContextPanel').then((module) => ({
    default: module.NotesContextPanel,
  })),
);

const LazyNoteLearningPropertiesSection = React.lazy(() =>
  import('@/features/notes/components/NoteLearningPropertiesSection').then((module) => ({
    default: module.NoteLearningPropertiesSection,
  })),
);

type NotesPublicBridge = typeof import('@/features/notes');

let cachedNotesPublicBridge: NotesPublicBridge | null = null;
let notesPublicBridgePromise: Promise<NotesPublicBridge> | null = null;

function loadNotesPublicBridge(): Promise<NotesPublicBridge> {
  if (cachedNotesPublicBridge) {
    return Promise.resolve(cachedNotesPublicBridge);
  }
  if (!notesPublicBridgePromise) {
    notesPublicBridgePromise = import('@/features/notes')
      .then((mod) => {
        cachedNotesPublicBridge = mod;
        return mod;
      })
      .finally(() => {
        notesPublicBridgePromise = null;
      });
  }
  return notesPublicBridgePromise;
}

// ── 窗口化初始行数设置短 TTL 内存缓存（消除切篇时重复触发 get_setting SQLite IPC） ──
const LINE_WINDOW_SETTING_TTL_MS = 30_000;
let cachedLineWindowValue: number | null = null;
let cachedLineWindowAt = 0;
let cachedLineWindowLoaderRef: unknown = null;
let inflightLineWindowPromise: Promise<number> | null = null;

async function getCachedInitialLineWindowSetting(): Promise<number> {
  if (cachedLineWindowLoaderRef !== loadInitialLineWindowSetting) {
    cachedLineWindowLoaderRef = loadInitialLineWindowSetting;
    cachedLineWindowValue = null;
    cachedLineWindowAt = 0;
    inflightLineWindowPromise = null;
  }
  const now = Date.now();
  if (cachedLineWindowValue !== null && now - cachedLineWindowAt < LINE_WINDOW_SETTING_TTL_MS) {
    return cachedLineWindowValue;
  }
  if (!inflightLineWindowPromise) {
    inflightLineWindowPromise = loadInitialLineWindowSetting()
      .then((val) => {
        cachedLineWindowValue = val;
        cachedLineWindowAt = Date.now();
        return val;
      })
      .finally(() => {
        inflightLineWindowPromise = null;
      });
  }
  return inflightLineWindowPromise;
}

export function resetNoteContentViewSettingCacheForTests(): void {
  cachedLineWindowValue = null;
  cachedLineWindowAt = 0;
  inflightLineWindowPromise = null;
}

// ── 零耦合纯辅助函数（对齐 openNoteEvent / focusModeOwnership / noteInputLimits 语义） ──
const NOTES_OWNED_OPEN_SOURCES: ReadonlySet<string> = new Set([
  'notes-editor',
  'wikilink',
  'mention',
  'flashcards-library',
  'flashcards-review',
  'pdf-selection',
  'pdf-annotations',
  'pdf-related',
  'media-transcript',
  'essay-grading',
  'weekly-report',
  'save-as-note',
]);

function isWorkbenchOwnedOpenNote(detail: DstuOpenNoteDetail | null | undefined): boolean {
  return Boolean(detail?.noteId)
    && (detail?.source == null || NOTES_OWNED_OPEN_SOURCES.has(detail.source));
}

function applyFocusModeOwnerUpdate(
  current: ReadonlySet<string>,
  detail: NotesFocusModeEventDetail | null | undefined,
  expectedScopeId: string,
): Set<string> {
  const next = new Set(current);
  if (detail?.scopeId !== expectedScopeId) return next;
  const ownerId = detail?.ownerId?.trim();
  if (!ownerId) return next;
  if (detail?.enabled) next.add(ownerId);
  else next.delete(ownerId);
  return next;
}

function mergePreservingSystemNoteTags(
  previousTags: readonly string[],
  nextTags: readonly string[],
): string[] {
  const systemTags: string[] = [];
  const userTags: string[] = [];
  for (const raw of previousTags) {
    if (typeof raw === 'string' && raw.trim().startsWith('_') && !systemTags.includes(raw)) {
      systemTags.push(raw);
    }
  }
  for (const raw of nextTags) {
    if (typeof raw !== 'string') continue;
    if (raw.trim().startsWith('_')) {
      if (!systemTags.includes(raw)) systemTags.push(raw);
    } else if (raw.trim()) {
      userTags.push(raw);
    }
  }
  return [...systemTags, ...userTags];
}

function getMarkdownLineCount(markdown: string): number {
  return markdown.split('\n').length;
}

function projectMarkdownWindow(markdown: string, requestedLines: number): MarkdownWindow {
  const projected = createMarkdownWindow(markdown, requestedLines);
  if (!shouldWindowMarkdown(projected.totalLineCount, requestedLines)) {
    return {
      loadedMarkdown: markdown,
      loadedLineCount: projected.totalLineCount,
      totalLineCount: projected.totalLineCount,
      hasMore: false,
    };
  }
  return projected;
}

type OccNoteSnapshot = {
  nodeResult: Awaited<ReturnType<typeof dstu.get>>;
  contentResult: Awaited<ReturnType<typeof dstu.getContent>>;
};

/**
 * Read the OCC token before reading content. The two calls are not an atomic
 * database snapshot, but this order preserves the safety invariant: a write
 * racing the reads can only leave us with an older token, so the next save is
 * rejected. Starting both calls together could pair a newer token with older
 * content and let a later save silently overwrite that newer content.
 */
async function readOccSafeNoteSnapshot(path: string): Promise<OccNoteSnapshot> {
  const nodeResult = await dstu.get(path);
  const contentResult = await dstu.getContent(path);
  return { nodeResult, contentResult };
}

/**
 * 标题/标签写回。在途的正文自动保存会先推进 updated_at，拿旧基线的元数据写回必然 CONFLICT；
 * 磁盘上该字段仍是修改前的值时冲突与它无关，以最新基线重试一次。字段已被别处改过则照常返回冲突。
 * `retried` 为真时，调用方不得据此推进正文的乐观锁基线：重试只核对了这一个字段，
 * 越过的那次写入可能是别处的正文，要由下一次正文保存的冲突路径比对磁盘正文。
 */
async function setNoteMetadataWithOcc(
  path: string,
  metadata: Record<string, unknown>,
  expectedUpdatedAt: number | null,
  untouchedOnDisk: (latest: DstuNode) => boolean,
) {
  const first = await dstu.setMetadata(path, metadata, updatedAtToVersionToken(expectedUpdatedAt));
  if (first.ok || first.error.code !== VfsErrorCode.CONFLICT) return { result: first, retried: false };
  // RUST-FIX(RF-W09-note-metadata-conflict-retry): the Tauri frontend surfaced this conflict and rolled the title/tags input back
  const latest = await dstu.get(path);
  if (!latest.ok || !latest.value || !untouchedOnDisk(latest.value)) return { result: first, retried: false };
  const result = await dstu.setMetadata(path, metadata, updatedAtToVersionToken(latest.value.updatedAt ?? null));
  return { result, retried: true };
}

const sameTags = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((tag, i) => tag === b[i]);

// ── 独立视图轻量反向链接与出链面板（严守 learning-hub 分层边界，零 workbench 深层依赖） ──
interface BackendBacklinkRow {
  sourceId: string;
  sourceTitle: string;
  heading: string | null;
  alias: string | null;
  position: number;
  sourceUpdatedAt: string;
}

interface StandaloneBacklinkEntry {
  key: string;
  noteId: string;
  title: string;
  heading?: string;
  snippet?: string;
}

interface StandaloneOutgoingEntry {
  key: string;
  noteId: string;
  title: string;
  heading?: string;
}

interface StandaloneUnresolvedEntry {
  key: string;
  title: string;
}

const STANDALONE_BACKLINK_SEARCH_LIMIT = 64;
const STANDALONE_SNIPPET_SOURCE_LIMIT = 24;

function utf8ByteOffsetToCharIndex(text: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  let bytes = 0;
  let idx = 0;
  while (idx < text.length) {
    const code = text.codePointAt(idx) ?? 0;
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + size > byteOffset) return idx;
    bytes += size;
    idx += code > 0xffff ? 2 : 1;
    if (bytes === byteOffset) return idx;
  }
  return text.length;
}

function buildCompactExcerpt(content: string, start: number, end: number, radius = 72): string | undefined {
  if (!content || start < 0 || start >= content.length) return undefined;
  const safeEnd = Math.min(Math.max(end, start + 2), content.length);
  const from = Math.max(0, start - radius);
  const to = Math.min(content.length, safeEnd + radius);
  const raw = content.slice(from, to).replace(/\s+/g, ' ').trim();
  if (!raw) return undefined;
  return `${from > 0 ? '…' : ''}${raw}${to < content.length ? '…' : ''}`;
}

function buildBacklinkCandidateQueries(noteId: string, noteTitle: string): string[] {
  const targets = [noteId, noteTitle.trim()].filter(Boolean);
  const queries = new Set<string>();
  for (const target of targets) {
    queries.add(`[[${target}]]`);
    queries.add(`[[${target}|`);
    queries.add(`[[${target}#`);
    queries.add(`[[ ${target}]]`);
  }
  queries.add(`note://${noteId}`);
  return [...queries];
}

interface StandaloneBacklinksDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  noteId: string;
  noteTitle: string;
  noteMarkdown: string;
  readOnly: boolean;
  onNavigateNote: (targetNoteId: string, heading?: string) => void;
}

const StandaloneBacklinksDialog: React.FC<StandaloneBacklinksDialogProps> = ({
  open,
  onOpenChange,
  noteId,
  noteTitle,
  noteMarkdown,
  readOnly,
  onNavigateNote,
}) => {
  const { t } = useTranslation(['notes', 'common']);
  const titleId = useId();
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [incoming, setIncoming] = useState<StandaloneBacklinkEntry[]>([]);
  const [outgoing, setOutgoing] = useState<StandaloneOutgoingEntry[]>([]);
  const [unresolved, setUnresolved] = useState<StandaloneUnresolvedEntry[]>([]);
  const [creatingTitle, setCreatingTitle] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!open || !noteId) return undefined;
    let cancelled = false;
    setLoading(true);
    setErrorMessage(null);

    const loadRelationships = async () => {
      try {
        const bridge = await loadNotesPublicBridge();
        if (bridge.getWikilinkNotesCache().length === 0) {
          await bridge.refreshWikilinkNotesCache().catch(() => {});
        }
        if (cancelled) return;

        const cachedNotes = bridge.getWikilinkNotesCache();
        const notesForIndex = cachedNotes.some((entry) => entry.id === noteId)
          ? cachedNotes
          : [...cachedNotes, { id: noteId, title: noteTitle }];
        const index = bridge.createWikiLinkIndex(notesForIndex);
        const titleById = new Map<string, string>(
          notesForIndex.map((entry) => [entry.id, entry.title]),
        );

        // 1) 解析当前笔记正文中的出链与未解析双链
        const parsedOutgoing = bridge.parseNoteLinks(noteMarkdown || '');
        const nextOutgoing: StandaloneOutgoingEntry[] = [];
        const seenOutgoing = new Set<string>();
        const nextUnresolved: StandaloneUnresolvedEntry[] = [];
        const seenUnresolved = new Set<string>();

        for (const link of parsedOutgoing) {
          const resolution = index.resolve(link.target);
          if (resolution.noteId) {
            const dedupKey = `${resolution.noteId}#${link.heading ?? ''}`;
            if (!seenOutgoing.has(dedupKey)) {
              seenOutgoing.add(dedupKey);
              nextOutgoing.push({
                key: dedupKey,
                noteId: resolution.noteId,
                title: titleById.get(resolution.noteId) || link.label || link.target,
                heading: link.heading,
              });
            }
          } else {
            const rawTitle = link.target.trim();
            const lowerKey = rawTitle.toLowerCase();
            if (rawTitle && !seenUnresolved.has(lowerKey)) {
              seenUnresolved.add(lowerKey);
              nextUnresolved.push({ key: lowerKey, title: rawTitle });
            }
          }
        }

        // 2) 查询反向链接：优先走后端持久化 note_links 图，不可用时回退客户端 dstu.search 扫描
        let nextIncoming: StandaloneBacklinkEntry[] = [];
        let backendHandled = false;
        try {
          const rows = await invoke<BackendBacklinkRow[]>('notes_get_backlinks', { noteId });
          if (Array.isArray(rows)) {
            backendHandled = true;
            const filteredRows = rows.filter((row) => row.sourceId && row.sourceId !== noteId);
            const uniqueSourceIds = Array.from(
              new Set(filteredRows.map((row) => row.sourceId)),
            ).slice(0, STANDALONE_SNIPPET_SOURCE_LIMIT);
            const contentPairs = await Promise.all(
              uniqueSourceIds.map(async (sourceId) => {
                const res = await dstu.getContent(`/${sourceId}`).catch(() => null);
                return [
                  sourceId,
                  res && res.ok && typeof res.value === 'string' ? res.value : '',
                ] as const;
              }),
            );
            const contentBySourceId = new Map<string, string>(contentPairs);
            nextIncoming = filteredRows.map((row, idx) => {
              const body = contentBySourceId.get(row.sourceId) ?? '';
              let snippet: string | undefined;
              if (body) {
                const start = utf8ByteOffsetToCharIndex(body, row.position);
                const closeIdx = body.indexOf(']]', start);
                const end = closeIdx >= 0 ? closeIdx + 2 : start + 12;
                snippet = buildCompactExcerpt(body, start, end);
              }
              return {
                key: `${row.sourceId}:${row.position}:${idx}`,
                noteId: row.sourceId,
                title: row.sourceTitle || titleById.get(row.sourceId) || row.sourceId,
                heading: row.heading ?? undefined,
                snippet,
              };
            });
          }
        } catch {
          // VFS 命令不可用或测试环境未注入 invoke：降级到客户端候选搜索
        }

        if (!backendHandled && typeof dstu.search === 'function') {
          const queries = buildBacklinkCandidateQueries(noteId, noteTitle);
          const batches = await Promise.all(
            queries.map(async (query) => {
              const res = await dstu.search(query, {
                typeFilter: 'note',
                limit: STANDALONE_BACKLINK_SEARCH_LIMIT,
              });
              return res.ok && Array.isArray(res.value) ? res.value : [];
            }),
          );
          const candidateMap = new Map<string, DstuNode>();
          for (const nodes of batches) {
            for (const candidate of nodes) {
              if (candidate.type === 'note' && candidate.id !== noteId) {
                candidateMap.set(candidate.id, candidate);
              }
            }
          }
          const candidates = Array.from(candidateMap.values()).slice(0, STANDALONE_SNIPPET_SOURCE_LIMIT);
          const candidateEntries = await Promise.all(
            candidates.map(async (candidate) => {
              const bodyRes = await dstu.getContent(candidate.path || `/${candidate.id}`).catch(() => null);
              if (!bodyRes || !bodyRes.ok || typeof bodyRes.value !== 'string') return [];
              const body = bodyRes.value;
              const fallbackIndex = bridge.createWikiLinkIndex([
                ...notesForIndex,
                ...candidates.map((c) => ({ id: c.id, title: c.name })),
              ]);
              const links = bridge.parseNoteLinks(body);
              const matched: StandaloneBacklinkEntry[] = [];
              for (const link of links) {
                const resolved = fallbackIndex.resolve(link.target);
                if (resolved.noteId === noteId) {
                  matched.push({
                    key: `${candidate.id}:${link.start}`,
                    noteId: candidate.id,
                    title: candidate.name || titleById.get(candidate.id) || candidate.id,
                    heading: link.heading,
                    snippet: buildCompactExcerpt(body, link.start, link.end),
                  });
                }
              }
              return matched;
            }),
          );
          nextIncoming = candidateEntries.flat();
        }

        if (cancelled) return;
        setOutgoing(nextOutgoing);
        setUnresolved(nextUnresolved);
        setIncoming(nextIncoming);
      } catch (err) {
        if (!cancelled) {
          setErrorMessage(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void loadRelationships();
    return () => {
      cancelled = true;
    };
  }, [noteId, noteMarkdown, noteTitle, open, reloadTick]);

  const handleCreateUnresolved = useCallback(async (targetTitle: string) => {
    if (readOnly || creatingTitle) return;
    setCreatingTitle(targetTitle);
    try {
      const bridge = await loadNotesPublicBridge();
      const createdId = await bridge.createNoteFromWikilinkTitle(targetTitle);
      if (createdId) {
        onOpenChange(false);
        onNavigateNote(createdId);
      }
    } finally {
      setCreatingTitle(null);
    }
  }, [creatingTitle, onNavigateNote, onOpenChange, readOnly]);

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      maxWidth="max-w-xl"
      aria-labelledby={titleId}
    >
      <DsDialogHeader>
        <DsDialogTitle id={titleId}>
          {t('notes:backlinks.dialogTitle', { defaultValue: '反向链接与关联' })}
        </DsDialogTitle>
        <DsDialogDescription>
          {t('notes:backlinks.dialogSubtitle', {
            defaultValue: '查看引用当前笔记的来源与本篇双链结构，点击即可直接跳转。',
          })}
        </DsDialogDescription>
      </DsDialogHeader>
      <DsDialogBody className="py-3 space-y-4 max-h-[65dvh]">
        {loading && (
          <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground" role="status">
            <CircleNotch size={14} className="animate-spin text-primary" aria-hidden="true" />
            <span>{t('common:loading', { defaultValue: '加载中…' })}</span>
          </div>
        )}

        {errorMessage && !loading && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive" role="alert">
            <span className="min-w-0 break-words">{errorMessage}</span>
            <DsButton variant="ghost" size="sm" onClick={() => setReloadTick((v) => v + 1)}>
              {t('common:retry', { defaultValue: '重试' })}
            </DsButton>
          </div>
        )}

        {!loading && (
          <>
            <section aria-label={t('notes:backlinks.incoming', { defaultValue: '反向链接' })} className="space-y-1.5">
              <div className="flex items-center justify-between px-1">
                <h4 className="text-xs font-medium text-muted-foreground">
                  {t('notes:backlinks.incoming', { defaultValue: '反向链接' })}
                </h4>
                <span className="text-2xs tabular-nums text-muted-foreground/80">{incoming.length}</span>
              </div>
              {incoming.length === 0 ? (
                <p className="rounded-md bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                  {t('notes:backlinks.noIncoming', { defaultValue: '暂无其他笔记引用本篇' })}
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  {incoming.map((item) => (
                    <DsButton
                      key={item.key}
                      variant="ghost"
                      size="sm"
                      className="h-auto w-full flex-col items-start justify-start gap-1 px-2.5 py-2 text-left"
                      onClick={() => {
                        onOpenChange(false);
                        onNavigateNote(item.noteId, item.heading);
                      }}
                    >
                      <span className="flex w-full min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                        <NoteGlyph
                          noteId={item.noteId}
                          size={14}
                          fallback={<FileText size={14} className="shrink-0 opacity-70" aria-hidden="true" />}
                        />
                        <span className="min-w-0 flex-1 truncate">
                          {item.title}
                          {item.heading ? ` #${item.heading}` : ''}
                        </span>
                        <ArrowUpRight size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                      </span>
                      {item.snippet && (
                        <span className="line-clamp-2 w-full whitespace-normal break-words text-2xs leading-relaxed text-muted-foreground">
                          {item.snippet}
                        </span>
                      )}
                    </DsButton>
                  ))}
                </div>
              )}
            </section>

            <section aria-label={t('notes:backlinks.outgoing', { defaultValue: '本篇出链' })} className="space-y-1.5">
              <div className="flex items-center justify-between px-1">
                <h4 className="text-xs font-medium text-muted-foreground">
                  {t('notes:backlinks.outgoing', { defaultValue: '本篇出链' })}
                </h4>
                <span className="text-2xs tabular-nums text-muted-foreground/80">{outgoing.length}</span>
              </div>
              {outgoing.length === 0 ? (
                <p className="rounded-md bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                  {t('notes:backlinks.noOutgoing', { defaultValue: '本篇尚未添加指向其他笔记的双链' })}
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  {outgoing.map((item) => (
                    <DsButton
                      key={item.key}
                      variant="ghost"
                      size="sm"
                      className="w-full justify-start gap-1.5 px-2.5"
                      onClick={() => {
                        onOpenChange(false);
                        onNavigateNote(item.noteId, item.heading);
                      }}
                    >
                      <NoteGlyph
                        noteId={item.noteId}
                        size={14}
                        fallback={<FileText size={14} className="shrink-0 opacity-70" aria-hidden="true" />}
                      />
                      <span className="min-w-0 flex-1 truncate text-left text-xs">
                        {item.title}
                        {item.heading ? ` #${item.heading}` : ''}
                      </span>
                      <ArrowUpRight size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                    </DsButton>
                  ))}
                </div>
              )}
            </section>

            {unresolved.length > 0 && (
              <section aria-label={t('notes:backlinks.unresolved', { defaultValue: '待创建双链' })} className="space-y-1.5">
                <div className="flex items-center justify-between px-1">
                  <h4 className="text-xs font-medium text-muted-foreground">
                    {t('notes:backlinks.unresolved', { defaultValue: '待创建双链' })}
                  </h4>
                  <span className="text-2xs tabular-nums text-muted-foreground/80">{unresolved.length}</span>
                </div>
                <div className="flex flex-col gap-1">
                  {unresolved.map((item) => (
                    <div
                      key={item.key}
                      className="flex items-center justify-between gap-2 rounded-md border border-border/50 px-2.5 py-1.5"
                    >
                      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                        [[{item.title}]]
                      </span>
                      {!readOnly && (
                        <DsButton
                          variant="ghost"
                          size="sm"
                          disabled={creatingTitle !== null}
                          onClick={() => {
                            void handleCreateUnresolved(item.title);
                          }}
                        >
                          <Plus size={13} aria-hidden="true" />
                          <span>{t('notes:backlinks.createNote', { defaultValue: '新建并打开' })}</span>
                        </DsButton>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </DsDialogBody>
    </DsDialog>
  );
};

/**
 * 笔记编辑器骨架屏。
 * 模拟真实编辑器的标题 + 工具栏 + 正文行结构，并与 NotesCrepeEditor 的
 * 可读内容列完全对齐，加载完成时内容原位淡入、无布局跳动。
 */
const NoteEditorSkeleton: React.FC<{ label: string }> = ({ label }) => (
  <div className="flex-1 min-h-0 overflow-hidden" role="status" aria-label={label}>
    <div className="flex h-9 max-[767.98px]:h-11 items-center border-b border-border px-5 sm:px-12">
      <Skeleton className="h-7 w-7" />
      <div className="ml-auto flex gap-1">
        <Skeleton className="h-7 w-7" />
        <Skeleton className="h-7 w-7" />
        <Skeleton className="h-7 w-7" />
      </div>
    </div>
    <div className="notes-column pt-10 flex flex-col">
      <Skeleton className="h-9 w-1/2" />
      <div className="mt-10 flex flex-col gap-3">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-9/12" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  </div>
);

/**
 * 笔记内容视图
 *
 * 直接使用 DSTU 协议获取和保存笔记数据，
 * 不再依赖 NotesProvider/NotesContext。
 */
const NoteContentView: React.FC<ContentViewProps> = ({
  node,
  onClose,
  onTitleChange,
  readOnly = false,
  isActive = false,
  focusOnActive = false,
  onSaveStateChange,
  hostWindowId,
  propertiesPanelDisabled = false,
  noteBreadcrumbs,
  onNoteBreadcrumbClick,
  suppressFloatingToc = false,
}) => {
  const { t } = useTranslation(['notes', 'common']);
  const focusOnActiveRef = useRef(focusOnActive);
  const isActiveRef = useRef(isActive);
  const readOnlyRef = useRef(readOnly);
  const onSaveStateChangeRef = useRef(onSaveStateChange);
  const latestNodeRef = useRef(node);
  focusOnActiveRef.current = focusOnActive;
  isActiveRef.current = isActive;
  readOnlyRef.current = readOnly;
  onSaveStateChangeRef.current = onSaveStateChange;
  latestNodeRef.current = node;

  // 后台预热公开桥接模块，确保点击双链/重命名时已是热缓存，同时不阻塞首屏静态分包
  useEffect(() => {
    void loadNotesPublicBridge();
  }, []);

  // Fallback path-derived breadcrumbs when rendered outside NotesWorkspaceApp (e.g. standalone Learning Hub)
  const resolvedBreadcrumbs = useMemo(() => {
    if (noteBreadcrumbs !== undefined) return noteBreadcrumbs;
    const rawSegments = node.path.split('/').filter(Boolean);
    if (rawSegments.length <= 1) return undefined;
    const folderSegments = rawSegments
      .slice(0, -1)
      .filter((seg) => seg !== '__system__' && seg !== 'notes');
    if (folderSegments.length === 0) return undefined;
    let accum = '';
    return folderSegments.map((seg) => {
      accum += `/${seg}`;
      return { id: accum, title: seg, type: 'folder' as const };
    });
  }, [noteBreadcrumbs, node.path]);

  // N-1: 与 App shell 的 <768 断点对齐（useIsMobile 为 min-width:768 的精确取反）
  const contentHostRef = useRef<HTMLDivElement>(null);
  const [contentWidth, setContentWidth] = useState(0);
  const prevContentWidthRef = useRef(0);
  const isViewportMobile = useIsMobile();
  const isSmallScreen = isViewportMobile;
  const [rightPanelVisible, setRightPanelVisible] = useState(false);
  const [backlinksOpen, setBacklinksOpen] = useState(false);

  // 专注模式期间收起独立 NoteContentView 的右侧属性/大纲栏
  const fallbackFocusScopeId = useId();
  const effectiveFocusScopeId = hostWindowId ?? fallbackFocusScopeId;
  const focusModeOwnersRef = useRef<Set<string>>(new Set());
  const [focusModeActive, setFocusModeActive] = useState(false);
  useEffect(() => {
    focusModeOwnersRef.current = new Set();
    setFocusModeActive(false);
    return addTypedEventListener<NotesFocusModeEventDetail>('notes:focus-mode-changed', (detail) => {
      if (!detail || detail.scopeId !== effectiveFocusScopeId) return;
      const normalizedDetail: NotesFocusModeEventDetail = detail.ownerId?.trim()
        ? detail
        : { ...detail, ownerId: '__default__' };
      const next = applyFocusModeOwnerUpdate(
        focusModeOwnersRef.current,
        normalizedDetail,
        effectiveFocusScopeId,
      );
      focusModeOwnersRef.current = next;
      setFocusModeActive(next.size > 0);
    });
  }, [effectiveFocusScopeId]);

  // 移动端：上下文面板（大纲/标签）以 inline 子屏形式全屏呈现（移动端契约：禁用 Sheet/抽屉浮层）
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false);
  const propertiesOverlay =
    !propertiesPanelDisabled &&
    !isSmallScreen &&
    rightPanelVisible &&
    !focusModeActive &&
    contentWidth > 0 &&
    contentWidth < 900;
  const propertiesReplaceEditor = !propertiesPanelDisabled && isSmallScreen && mobilePanelOpen;
  const editorInteractive = isActive && !propertiesReplaceEditor && !backlinksOpen;

  // 移动端子屏打开时接管 Android 返回键：先关子屏，不退出笔记
  useEffect(() => {
    if (!isActive || !isSmallScreen || !mobilePanelOpen) return;
    return registerBackHandler(() => {
      setMobilePanelOpen(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isActive, isSmallScreen, mobilePanelOpen]);

  const subviewChromeHosted = useMobileSubviewChrome(
    {
      title: t('notes:contextPanel.title'),
      onBack: () => setMobilePanelOpen(false),
    },
    isActive && isSmallScreen && mobilePanelOpen,
  );

  const toggleRightPanel = useCallback(() => {
    setRightPanelVisible((visible) => !visible);
  }, []);
  const notesChromeSlot = useNotesChromeSlot();

  const parentFolderId = useMemo(() => {
    const segments = (node.path || '').split('/').filter(Boolean);
    if (segments.length <= 1) return null;
    const candidate = segments[segments.length - 2];
    return candidate && candidate !== '_trash' ? candidate : null;
  }, [node.path]);

  // 经典壳与移动端（无 hostWindowId）：注册双链新建上下文，并直连 DSTU_OPEN_NOTE -> LearningHub 打开目标笔记
  useEffect(() => {
    if (!isActive || hostWindowId) return undefined;
    let cancelled = false;
    let dispose: (() => void) | undefined;
    void loadNotesPublicBridge().then(({ setWikilinkCreateContext }) => {
      if (cancelled) return;
      dispose = setWikilinkCreateContext({
        folderId: parentFolderId,
        onCreated: (createdNoteId) => {
          setMobilePanelOpen(false);
          setBacklinksOpen(false);
          requestLearningHubIntent('learningHubOpenNote', {
            noteId: createdNoteId,
            source: 'wikilink',
          });
        },
      });
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [hostWindowId, isActive, parentFolderId]);

  const navigateToResolvedWikilinkNote = useCallback((
    targetNoteId: string,
    source: string | undefined,
    heading?: string,
  ) => {
    if (!targetNoteId) return;
    const dispatchNavigation = () => {
      setMobilePanelOpen(false);
      setBacklinksOpen(false);
      if (hostWindowId) {
        window.dispatchEvent(
          new CustomEvent<DstuOpenNoteDetail>('DSTU_OPEN_NOTE', {
            detail: { noteId: targetNoteId, source: source ?? 'wikilink', heading },
          }),
        );
        return;
      }
      requestLearningHubIntent('learningHubOpenNote', {
        noteId: targetNoteId,
        source: source ?? 'wikilink',
      });
    };

    if (heading) {
      if (cachedNotesPublicBridge) {
        cachedNotesPublicBridge.publishNotesHeadingTarget({ noteId: targetNoteId, heading });
        dispatchNavigation();
      } else {
        void loadNotesPublicBridge().then(({ publishNotesHeadingTarget }) => {
          publishNotesHeadingTarget({ noteId: targetNoteId, heading });
          dispatchNavigation();
        });
      }
      return;
    }
    dispatchNavigation();
  }, [hostWindowId]);

  const handleOpenWikilinkNoteEvent = useCallback((event: Event) => {
    if (!isActive || hostWindowId) return;
    const detail = (event as CustomEvent<DstuOpenNoteDetail>).detail;
    if (!isWorkbenchOwnedOpenNote(detail)) return;
    const rawId = detail.noteId.trim();
    const rawTarget = (detail.target ?? detail.noteId).trim();

    const runWithBridge = (bridge: NotesPublicBridge) => {
      const cached = bridge.getWikilinkNotesCache();
      if (rawId.startsWith('note_') || cached.some((item) => item.id === rawId)) {
        navigateToResolvedWikilinkNote(rawId, detail.source, detail.heading);
        return;
      }
      const syncResolved = bridge.resolveWikilinkTarget(rawTarget);
      if (syncResolved.resolved && syncResolved.noteId) {
        navigateToResolvedWikilinkNote(syncResolved.noteId, detail.source, detail.heading);
        return;
      }
      void bridge.resolveWikilinkTargetWithRefresh(rawTarget).then((refreshed) => {
        navigateToResolvedWikilinkNote(refreshed.noteId ?? rawId, detail.source, detail.heading);
      });
    };

    if (cachedNotesPublicBridge) {
      runWithBridge(cachedNotesPublicBridge);
      return;
    }
    void loadNotesPublicBridge().then(runWithBridge);
  }, [hostWindowId, isActive, navigateToResolvedWikilinkNote]);

  useEventRegistry(
    isActive && !hostWindowId
      ? [{ target: 'window', type: 'DSTU_OPEN_NOTE', listener: handleOpenWikilinkNoteEvent }]
      : [],
    [handleOpenWikilinkNoteEvent, hostWindowId, isActive],
  );

  useEffect(() => {
    if (!isActive || hostWindowId) return undefined;
    const host = contentHostRef.current;
    if (!host) return undefined;
    const handleUnresolvedChipCapture = (event: Event) => {
      const targetEl = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.crepe-wikilink[data-resolved="false"]')
        : null;
      if (!targetEl) return;
      if (targetEl.dataset.wikilinkRefreshBypass === '1') {
        delete targetEl.dataset.wikilinkRefreshBypass;
        return;
      }
      const rawAttr = (targetEl.getAttribute('data-target') || '').trim();
      if (!rawAttr) return;
      const hashIdx = rawAttr.indexOf('#');
      const noteTarget = (hashIdx >= 0 ? rawAttr.slice(0, hashIdx) : rawAttr).trim();
      const heading = hashIdx >= 0 ? rawAttr.slice(hashIdx + 1).trim() || undefined : undefined;
      if (!noteTarget) return;

      event.preventDefault();
      event.stopPropagation();
      void loadNotesPublicBridge()
        .then(({ resolveWikilinkTargetWithRefresh }) => resolveWikilinkTargetWithRefresh(noteTarget))
        .then((res) => {
          if (res.resolved && res.noteId) {
            navigateToResolvedWikilinkNote(res.noteId, 'wikilink', heading);
            return;
          }
          targetEl.dataset.wikilinkRefreshBypass = '1';
          targetEl.click();
        });
    };

    host.addEventListener('click', handleUnresolvedChipCapture, true);
    return () => {
      host.removeEventListener('click', handleUnresolvedChipCapture, true);
    };
  }, [hostWindowId, isActive, navigateToResolvedWikilinkNote]);

  // ========== 状态 ==========
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<VfsError | null>(null);
  useLayoutEffect(() => {
    const host = contentHostRef.current;
    if (!host) return;
    const applyMeasuredWidth = (measuredWidth: number) => {
      if (measuredWidth <= 0) return;
      const prevWidth = prevContentWidthRef.current;
      prevContentWidthRef.current = measuredWidth;
      setContentWidth(measuredWidth);
      if (prevWidth > 560 && measuredWidth <= 560) {
        setRightPanelVisible(false);
      }
    };
    applyMeasuredWidth(host.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const entryWidth = entries[0]?.contentRect?.width;
      const nextWidth = typeof entryWidth === 'number' && entryWidth > 0 ? entryWidth : host.clientWidth;
      applyMeasuredWidth(nextWidth);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [isLoading]);

  const [content, setContent] = useState<string | null>(null);
  const [markdownWindow, setMarkdownWindowState] = useState<MarkdownWindow | null>(null);
  const markdownWindowRef = useRef<MarkdownWindow | null>(null);
  const [initialLineWindow, setInitialLineWindow] = useState(DEFAULT_INITIAL_LINE_WINDOW);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const isLoadingMoreRef = useRef(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const fullContentRef = useRef<string>('');
  const markdownWindowRevisionRef = useRef(0);
  const setMarkdownWindow = useCallback((nextWindow: MarkdownWindow | null) => {
    markdownWindowRevisionRef.current += 1;
    markdownWindowRef.current = nextWindow;
    setMarkdownWindowState(nextWindow);
  }, []);
  const [contentNoteId, setContentNoteId] = useState<string | null>(null);
  const [title, setTitle] = useState<string>(node.name || '');
  const titleRef = useRef(title);
  titleRef.current = title;
  const [tags, setTags] = useState<string[]>((node.metadata?.tags as string[]) || []);
  const tagsRef = useRef(tags);
  tagsRef.current = tags;
  const editorApiRef = useRef<CrepeEditorApi | null>(null);

  const loadingNoteIdRef = React.useRef<string | null>(null);
  const lastKnownUpdatedAtRef = useRef<number | null>(null);
  const [lastKnownUpdatedAt, setLastKnownUpdatedAt] = useState<number | null>(null);
  const updateKnownBaseline = useCallback((ms: number | null) => {
    lastKnownUpdatedAtRef.current = ms;
    setLastKnownUpdatedAt(ms);
  }, []);
  const persistedContentRef = useRef<string | null>(null);
  const pendingExternalUpdatedAtRef = useRef<number | null>(null);
  const maintenanceWarnedAtRef = useRef(0);
  const savingContentNoteIdRef = useRef<string | null>(null);
  const savingMetadataCountsRef = useRef<Map<string, number>>(new Map());
  const renameSyncChainRef = useRef<Promise<void>>(Promise.resolve());
  const softRefreshInFlightRef = useRef<{ noteId: string; promise: Promise<void> } | null>(null);
  const noteBaselinesRef = useRef<Map<string, { title: string; updatedAt: number | null }>>(new Map());

  const isSavingMetadataForNote = useCallback(
    (targetNoteId: string) => (savingMetadataCountsRef.current.get(targetNoteId) ?? 0) > 0,
    [],
  );
  const beginMetadataSave = useCallback((targetNoteId: string) => {
    const prev = savingMetadataCountsRef.current.get(targetNoteId) ?? 0;
    savingMetadataCountsRef.current.set(targetNoteId, prev + 1);
  }, []);
  const endMetadataSave = useCallback((targetNoteId: string) => {
    const prev = savingMetadataCountsRef.current.get(targetNoteId) ?? 0;
    if (prev <= 1) {
      savingMetadataCountsRef.current.delete(targetNoteId);
    } else {
      savingMetadataCountsRef.current.set(targetNoteId, prev - 1);
    }
  }, []);

  const noteId = node.id;
  const renderedNoteIdRef = useRef(noteId);
  renderedNoteIdRef.current = noteId;
  if (loadingNoteIdRef.current === noteId) {
    noteBaselinesRef.current.set(noteId, {
      title,
      updatedAt: lastKnownUpdatedAtRef.current,
    });
  }

  // ========== 加载笔记内容（收敛重复 IPC：初开直接复用宿主已预读节点基线，重试时强制拉新） ==========
  const loadNoteContent = useCallback(async (options?: { forceNodeRefresh?: boolean }) => {
    const targetNode = latestNodeRef.current;
    const currentNoteId = targetNode.id;
    const currentNotePath = targetNode.path;
    loadingNoteIdRef.current = currentNoteId;

    setIsLoading(true);
    setError(null);

    const canReuseProvidedNode =
      !options?.forceNodeRefresh &&
      typeof targetNode.updatedAt === 'number' &&
      Number.isFinite(targetNode.updatedAt) &&
      targetNode.updatedAt > 0;

    let nodeResult: Awaited<ReturnType<typeof dstu.get>>;
    let result: Awaited<ReturnType<typeof dstu.getContent>>;
    let settingValue: number;
    try {
      if (canReuseProvidedNode) {
        const [loadedContent, loadedSettingValue] = await Promise.all([
          dstu.getContent(currentNotePath),
          getCachedInitialLineWindowSetting(),
        ]);
        nodeResult = { ok: true, value: targetNode };
        result = loadedContent;
        settingValue = loadedSettingValue;
      } else {
        const [snapshot, loadedSettingValue] = await Promise.all([
          readOccSafeNoteSnapshot(currentNotePath),
          getCachedInitialLineWindowSetting(),
        ]);
        nodeResult = snapshot.nodeResult;
        result = snapshot.contentResult;
        settingValue = loadedSettingValue;
      }
    } catch (unexpected) {
      if (loadingNoteIdRef.current !== currentNoteId) return;
      setError(
        toVfsError(
          unexpected,
          i18n.t('backend_errors:note_content.load_note_failed', { defaultValue: '加载笔记内容失败' }),
        ),
      );
      setIsLoading(false);
      return;
    }

    if (loadingNoteIdRef.current !== currentNoteId) {
      return;
    }

    if (!result.ok) {
      console.error('[NoteContentView] Failed to load note content:', result.error);
      if (result.error.code !== VfsErrorCode.NOT_FOUND) {
        reportError(
          result.error,
          i18n.t('backend_errors:note_content.load_note_action', { defaultValue: '加载笔记内容' }),
        );
      }
      setError(result.error);
      setIsLoading(false);
      return;
    }

    const contentStr = typeof result.value === 'string' ? result.value : '';
    const freshNode = nodeResult.ok ? nodeResult.value : null;
    const nextWindow = projectMarkdownWindow(contentStr, settingValue);

    fullContentRef.current = contentStr;
    setContent(contentStr);
    setContentNoteId(currentNoteId);
    setInitialLineWindow(settingValue);
    setMarkdownWindow(nextWindow);
    isLoadingMoreRef.current = false;
    setIsLoadingMore(false);
    setLoadMoreError(null);
    persistedContentRef.current = contentStr;
    pendingExternalUpdatedAtRef.current = null;
    const resolvedUpdatedAt = freshNode?.updatedAt ?? targetNode.updatedAt ?? null;
    const resolvedTitle = freshNode?.name ?? targetNode.name ?? '';
    updateKnownBaseline(resolvedUpdatedAt);
    setTitle(resolvedTitle);
    noteBaselinesRef.current.set(currentNoteId, {
      title: resolvedTitle,
      updatedAt: resolvedUpdatedAt,
    });
    setTags(((freshNode?.metadata?.tags ?? targetNode.metadata?.tags) as string[]) || []);
    setIsLoading(false);
  }, [setMarkdownWindow, updateKnownBaseline]);

  const loadNoteContentRef = useRef(loadNoteContent);
  loadNoteContentRef.current = loadNoteContent;

  useEffect(() => {
    setTitle(node.name || '');
    setTags((node.metadata?.tags as string[]) || []);
    setBacklinksOpen(false);
    pendingExternalUpdatedAtRef.current = null;
    updateKnownBaseline(node.updatedAt ?? null);
    noteBaselinesRef.current.set(node.id, {
      title: node.name || '',
      updatedAt: node.updatedAt ?? null,
    });
    void loadNoteContent({ forceNodeRefresh: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在切换 node.id 时重拉，避免保存回写标题/标签引发自触发重拉瀑布
  }, [node.id]);

  // ========== 外部更新刷新（R3 + 快照复用与并发合并） ==========
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;

  const refreshFromDisk = useCallback(async (
    forceApply: boolean,
    requireSuccess = false,
    preloadedSnapshot?: OccNoteSnapshot,
  ) => {
    const currentNoteId = node.id;
    const currentNotePath = node.path;

    if (!forceApply && !requireSuccess && !preloadedSnapshot) {
      const existing = softRefreshInFlightRef.current;
      if (existing && existing.noteId === currentNoteId) {
        return existing.promise;
      }
    }

    const runRefresh = async () => {
      const { nodeResult, contentResult } = preloadedSnapshot
        ?? await readOccSafeNoteSnapshot(currentNotePath);
      if (loadingNoteIdRef.current !== null && loadingNoteIdRef.current !== currentNoteId) {
        if (requireSuccess) {
          throw new Error(
            i18n.t('backend_errors:note_content.refresh_after_note_switch', {
              defaultValue: '笔记已切换，无法刷新原编辑器。',
            }),
          );
        }
        return;
      }
      const diskUpdatedAt = nodeResult.ok && nodeResult.value
        ? (nodeResult.value.updatedAt ?? null)
        : null;
      if (
        !forceApply &&
        (
          savingContentNoteIdRef.current === currentNoteId ||
          isSavingMetadataForNote(currentNoteId) ||
          isContentDirty('note', currentNoteId)
        )
      ) {
        if (diskUpdatedAt !== null) {
          pendingExternalUpdatedAtRef.current = Math.max(
            pendingExternalUpdatedAtRef.current ?? 0,
            diskUpdatedAt,
          );
        }
        return;
      }
      if (requireSuccess && (!nodeResult.ok || !nodeResult.value || !contentResult.ok)) {
        throw new Error(
          i18n.t('backend_errors:note_content.refresh_after_commit_failed', {
            defaultValue: '笔记更新已提交，但刷新失败；请重试刷新后继续编辑。',
          }),
        );
      }
      if (!contentResult.ok) {
        if (diskUpdatedAt !== null) {
          pendingExternalUpdatedAtRef.current = Math.max(
            pendingExternalUpdatedAtRef.current ?? 0,
            diskUpdatedAt,
          );
        }
        return;
      }
      if (nodeResult.ok && nodeResult.value) {
        updateKnownBaseline(nodeResult.value.updatedAt ?? lastKnownUpdatedAtRef.current);
        setTitle(nodeResult.value.name || '');
        setTags((nodeResult.value.metadata?.tags as string[]) || []);
        onTitleChangeRef.current?.(nodeResult.value.name || '');
      }
      const latest = typeof contentResult.value === 'string' ? contentResult.value : '';
      const nextWindow = projectMarkdownWindow(latest, initialLineWindow);
      fullContentRef.current = latest;
      setContent(latest);
      setContentNoteId(currentNoteId);
      setMarkdownWindow(nextWindow);
      persistedContentRef.current = latest;
      pendingExternalUpdatedAtRef.current = null;
      window.dispatchEvent(new CustomEvent('notes:external-updated', {
        detail: {
          noteId: currentNoteId,
          content: nextWindow.loadedMarkdown,
          force: forceApply,
          windowId: hostWindowId,
        },
      }));
    };

    const promise = runRefresh();
    if (!forceApply && !requireSuccess && !preloadedSnapshot) {
      softRefreshInFlightRef.current = { noteId: currentNoteId, promise };
      void promise.finally(() => {
        if (softRefreshInFlightRef.current?.promise === promise) {
          softRefreshInFlightRef.current = null;
        }
      });
    }
    return promise;
  }, [hostWindowId, initialLineWindow, isSavingMetadataForNote, node.id, node.path, setMarkdownWindow, updateKnownBaseline]);

  const refreshFromDiskRef = useRef(refreshFromDisk);
  refreshFromDiskRef.current = refreshFromDisk;
  // 监听 DSTU watch 事件，外部更新（其他面板/AI 工具/同步）时自动刷新
  useEffect(() => {
    const currentNoteId = node.id;
    const currentNotePath = node.path;
    const unwatch = dstu.watch('*', (event) => {
      if (
        (event.type === 'deleted' || event.type === 'purged') &&
        (
          event.node?.id === currentNoteId ||
          event.path === currentNotePath ||
          normalizeResourceInstanceKey(event.path) === currentNoteId
        )
      ) {
        if (isContentDirty('note', currentNoteId)) {
          showGlobalNotification(
            'warning',
            i18n.t(
              'backend_errors:note_content.deleted_with_unsaved_changes',
              { defaultValue: '资源已被删除；窗口保留未保存内容，请复制内容后再关闭。' },
            ),
          );
          return;
        }
        setError(new VfsError(VfsErrorCode.NOT_FOUND, 'Note was deleted externally', true, { noteId: currentNoteId }));
        return;
      }
      if (
        event.type === 'restored' &&
        (event.node?.id === currentNoteId || event.path === currentNotePath)
      ) {
        void loadNoteContentRef.current({ forceNodeRefresh: true });
        return;
      }
      if (event.type !== 'updated' || !event.node) return;
      if (event.node.id !== currentNoteId) return;
      const known = lastKnownUpdatedAtRef.current ?? 0;
      const incoming = event.node.updatedAt ?? 0;
      if (incoming <= known) return;
      if (
        savingContentNoteIdRef.current === currentNoteId ||
        isSavingMetadataForNote(currentNoteId) ||
        isContentDirty('note', currentNoteId)
      ) {
        pendingExternalUpdatedAtRef.current = Math.max(
          pendingExternalUpdatedAtRef.current ?? 0,
          incoming,
        );
        return;
      }
      void refreshFromDiskRef.current(false);
    });
    return unwatch;
  }, [isSavingMetadataForNote, node.id, node.path]);

  const handleRequestLoadMore = useCallback(async (
    currentMarkdown: string,
  ): Promise<MarkdownLoadMoreResult | null> => {
    const currentWindow = markdownWindowRef.current;
    if (!currentWindow || !currentWindow.hasMore || isLoadingMoreRef.current) {
      return null;
    }

    setLoadMoreError(null);
    isLoadingMoreRef.current = true;
    setIsLoadingMore(true);
    try {
      const result = expandMarkdownWindow(
        fullContentRef.current,
        currentMarkdown,
        currentWindow.loadedLineCount,
        getLoadMoreLineChunk(initialLineWindow),
      );
      setMarkdownWindow(result);
      return result;
    } catch (err) {
      console.error('[NoteContentView] Failed to load more markdown lines:', err);
      setLoadMoreError(t('notes:editor.windowing.load_more_failed'));
      return null;
    } finally {
      isLoadingMoreRef.current = false;
      setIsLoadingMore(false);
    }
  }, [initialLineWindow, setMarkdownWindow, t]);

  // ========== 保存回调 ==========
  const handleSave = useCallback(async (newContent: string) => {
    if (readOnly) return;
    if (useSystemStatusStore.getState().maintenanceMode) {
      const msg = t('common:maintenance.blocked_note_save');
      const now = Date.now();
      if (now - maintenanceWarnedAtRef.current > 10_000) {
        maintenanceWarnedAtRef.current = now;
        showGlobalNotification('warning', msg);
      }
      const blocked = new Error(msg);
      (blocked as Error & { isNonRetryable?: boolean }).isNonRetryable = true;
      throw blocked;
    }
    const savedNoteId = node.id;
    const persistedSnapshot = persistedContentRef.current;
    const isViewStillCurrent = () => loadingNoteIdRef.current === savedNoteId;
    const currentWindow = markdownWindowRef.current;
    const currentWindowRevision = markdownWindowRevisionRef.current;
    const fullContentSnapshot = fullContentRef.current;
    const saveContent = currentWindow
      ? composeWindowedSave(newContent, fullContentSnapshot, currentWindow.loadedLineCount, currentWindow.hasMore)
      : newContent;
    const applySuccess = (updatedAt?: number) => {
      if (!isViewStillCurrent()) return;
      fullContentRef.current = saveContent;
      setContent(saveContent);
      setContentNoteId(savedNoteId);
      persistedContentRef.current = saveContent;
      if (currentWindow) {
        if (markdownWindowRevisionRef.current !== currentWindowRevision) {
          const liveWindow = markdownWindowRef.current;
          if (liveWindow) {
            const editorMarkdown = editorApiRef.current?.getMarkdown();
            const liveMarkdown = editorMarkdown && (
              editorMarkdown !== newContent || liveWindow.loadedMarkdown === newContent
            )
              ? editorMarkdown
              : liveWindow.loadedMarkdown;
            const totalLineCount = getMarkdownLineCount(saveContent);
            const previousTotalLineCount = getMarkdownLineCount(fullContentSnapshot);
            const hiddenSuffixLineCount = liveWindow.hasMore
              ? Math.max(0, previousTotalLineCount - liveWindow.loadedLineCount)
              : 0;
            const loadedLineCount = Math.max(0, totalLineCount - hiddenSuffixLineCount);
            setMarkdownWindow({
              loadedMarkdown: liveMarkdown,
              loadedLineCount,
              totalLineCount,
              hasMore: hiddenSuffixLineCount > 0,
            });
          }
        } else if (currentWindow.hasMore) {
          const loadedLineCount = getMarkdownLineCount(newContent);
          const totalLineCount = getMarkdownLineCount(saveContent);
          setMarkdownWindow({
            loadedMarkdown: newContent,
            loadedLineCount,
            totalLineCount,
            hasMore: loadedLineCount < totalLineCount,
          });
        } else {
          const totalLineCount = getMarkdownLineCount(saveContent);
          setMarkdownWindow({
            loadedMarkdown: saveContent,
            loadedLineCount: totalLineCount,
            totalLineCount,
            hasMore: false,
          });
        }
      }
      updateKnownBaseline(updatedAt ?? lastKnownUpdatedAtRef.current);
      if (
        updatedAt !== undefined &&
        (pendingExternalUpdatedAtRef.current ?? 0) <= updatedAt
      ) {
        pendingExternalUpdatedAtRef.current = null;
      }
    };

    const writeContent = async (expectedUpdatedAtMs: number | undefined): Promise<Result<{ updatedAt: number | undefined }>> => {
      if (noteNeedsColumnsWriter(savedNoteId)) {
        try {
          const saved = await invoke<{ updated_at: string }>('notes_update', {
            note: {
              id: savedNoteId,
              content_md: saveContent,
              expected_updated_at: updatedAtToVersionToken(expectedUpdatedAtMs),
              capabilities: ['ds-columns-v1'],
            },
          });
          return { ok: true, value: { updatedAt: new Date(saved.updated_at).getTime() } };
        } catch (error) {
          return { ok: false, error: toVfsError(error) };
        }
      }
      return dstu.update(node.path, saveContent, node.type, { expectedUpdatedAtMs });
    };

    savingContentNoteIdRef.current = savedNoteId;
    try {
      let result = await writeContent(lastKnownUpdatedAtRef.current ?? undefined);
      if (result.ok) {
        applySuccess(result.value.updatedAt);
        return;
      }

      let latestStr: string | null = null;
      let lastSnapshot: OccNoteSnapshot | undefined;
      if (result.error.code === VfsErrorCode.CONFLICT) {
        const MAX_METADATA_OCC_RETRIES = 3;
        for (let attempt = 0; attempt < MAX_METADATA_OCC_RETRIES; attempt += 1) {
          const snapshot = await readOccSafeNoteSnapshot(node.path);
          lastSnapshot = snapshot;
          const { nodeResult: latestNode, contentResult: latestContent } = snapshot;
          latestStr = latestContent.ok && typeof latestContent.value === 'string'
            ? latestContent.value
            : null;

          if (
            !latestNode.ok ||
            !latestNode.value ||
            latestStr === null ||
            latestStr !== persistedSnapshot
          ) {
            break;
          }

          const nextExpectedUpdatedAt = latestNode.value.updatedAt ?? lastKnownUpdatedAtRef.current ?? undefined;
          if (isViewStillCurrent()) {
            updateKnownBaseline(latestNode.value.updatedAt ?? lastKnownUpdatedAtRef.current);
            setTitle(latestNode.value.name || '');
            setTags((latestNode.value.metadata?.tags as string[]) || []);
          }
          result = await writeContent(nextExpectedUpdatedAt);
          if (result.ok) {
            applySuccess(result.value.updatedAt);
            return;
          }
          if (result.error.code !== VfsErrorCode.CONFLICT) {
            break;
          }
        }
      }

      if (result.error.code === VfsErrorCode.CONFLICT) {
        console.warn('[NoteContentView] Save conflict, refreshing from latest version:', result.error);
        const conflictNoteId = savedNoteId;
        const conflictNotePath = node.path;
        const userVersionFull = saveContent;
        const restoreMine = () => {
          if (isViewStillCurrent()) {
            const userWindow = projectMarkdownWindow(userVersionFull, initialLineWindow);
            fullContentRef.current = userVersionFull;
            setContent(userVersionFull);
            setContentNoteId(conflictNoteId);
            setMarkdownWindow(userWindow);
            persistedContentRef.current = userVersionFull;
            window.dispatchEvent(new CustomEvent('notes:external-updated', {
              detail: { noteId: conflictNoteId, content: userWindow.loadedMarkdown, force: true, windowId: hostWindowId },
            }));
            window.dispatchEvent(new CustomEvent('notes:request-save', {
              detail: { noteId: conflictNoteId, content: userWindow.loadedMarkdown, windowId: hostWindowId },
            }));
            return;
          }
          void (async () => {
            const latest = await dstu.get(conflictNotePath);
            const expected = latest.ok && latest.value ? latest.value.updatedAt : undefined;
            const restore = await writeContent(expected ?? undefined);
            if (restore.ok) showGlobalNotification('success', t('notes:actions.save_success'));
            else showGlobalNotification('error', restore.error.toUserMessage());
          })();
        };
        window.dispatchEvent(new CustomEvent('notes:content-conflict', {
          detail: { noteId: conflictNoteId, restoreMine, serverContent: latestStr ?? undefined },
        }));
        showGlobalNotification(
          'warning',
          t('notes:editor.conflict_refreshed'),
          undefined,
          {
            action: {
              label: t('notes:editor.conflict_restore_mine'),
              onClick: restoreMine,
            },
          },
        );
        const reusableSnapshot =
          lastSnapshot && lastSnapshot.nodeResult.ok && lastSnapshot.contentResult.ok
            ? lastSnapshot
            : undefined;
        await refreshFromDisk(true, false, reusableSnapshot);
        const conflictError = new Error(result.error.toUserMessage());
        (conflictError as Error & { isNoteConflict?: boolean }).isNoteConflict = true;
        throw conflictError;
      }

      console.error('[NoteContentView] Failed to save note:', result.error);
      reportError(result.error, i18n.t('backend_errors:note_content.save_note_action', { defaultValue: '保存笔记' }));
      throw new Error(result.error.toUserMessage());
    } finally {
      if (savingContentNoteIdRef.current === savedNoteId) {
        savingContentNoteIdRef.current = null;
      }
    }
  }, [hostWindowId, initialLineWindow, node.id, node.path, node.type, readOnly, t, refreshFromDisk, setMarkdownWindow, updateKnownBaseline]);

  // 标题变更（仅由 NotesEditorHeader 失焦/回车/切篇/卸载提交态调用，绝不在草稿键入期触发）
  const handleTitleChange = useCallback(async (newTitle: string) => {
    if (readOnly) return;
    if (useSystemStatusStore.getState().maintenanceMode) {
      const msg = t('common:maintenance.blocked_note_save');
      showGlobalNotification('warning', msg);
      throw new Error(msg);
    }
    const savedNoteId = node.id;
    const savedNotePath = node.path;
    const isStillActiveNote = loadingNoteIdRef.current === savedNoteId;
    const archivedBaseline = noteBaselinesRef.current.get(savedNoteId);
    const previousTitle = isStillActiveNote
      ? titleRef.current
      : (archivedBaseline?.title ?? '');
    const expectedUpdatedAt = isStillActiveNote
      ? lastKnownUpdatedAtRef.current
      : (archivedBaseline?.updatedAt ?? null);
    const trimmedNext = newTitle.trim();
    const trimmedPrevious = (previousTitle || '').trim();

    if (!trimmedNext || trimmedNext === trimmedPrevious) {
      return;
    }

    const bridgeForSnapshot = cachedNotesPublicBridge ?? await loadNotesPublicBridge().catch(() => null);
    const rawKnownNotes = bridgeForSnapshot
      ? bridgeForSnapshot.getWikilinkNotesCache().map((entry) => ({ id: entry.id, title: entry.title }))
      : [];
    const knownNotes = rawKnownNotes.some((entry) => entry.id === savedNoteId)
      ? rawKnownNotes.map((entry) => (
          entry.id === savedNoteId ? { id: savedNoteId, title: trimmedPrevious || entry.title } : entry
        ))
      : trimmedPrevious
        ? [...rawKnownNotes, { id: savedNoteId, title: trimmedPrevious }]
        : rawKnownNotes;

    beginMetadataSave(savedNoteId);
    try {
      const { result, retried } = await setNoteMetadataWithOcc(
        savedNotePath,
        { title: trimmedNext },
        expectedUpdatedAt,
        (latest) => (latest.name || '') === (previousTitle || ''),
      );
      if (!result.ok) {
        console.error('[NoteContentView] Failed to update title:', result.error);
        reportError(result.error, i18n.t('backend_errors:note_content.update_title_action', { defaultValue: '更新标题' }));
        throw new Error(result.error.toUserMessage());
      }
      noteBaselinesRef.current.set(savedNoteId, {
        title: trimmedNext,
        updatedAt: expectedUpdatedAt,
      });
      if (loadingNoteIdRef.current === savedNoteId) {
        setTitle(trimmedNext);
        const refreshed = await dstu.get(savedNotePath);
        if (refreshed.ok && loadingNoteIdRef.current === savedNoteId) {
          let safeToAdvanceBaseline = !retried;
          if (retried) {
            const latestBody = await dstu.getContent(savedNotePath);
            safeToAdvanceBaseline = latestBody.ok
              && typeof latestBody.value === 'string'
              && latestBody.value === persistedContentRef.current;
          }
          if (safeToAdvanceBaseline && loadingNoteIdRef.current === savedNoteId) {
            updateKnownBaseline(refreshed.value.updatedAt ?? null);
            noteBaselinesRef.current.set(savedNoteId, {
              title: trimmedNext,
              updatedAt: refreshed.value.updatedAt ?? null,
            });
          }
        }
        onTitleChange?.(trimmedNext);
      }
    } finally {
      endMetadataSave(savedNoteId);
    }

    if (trimmedPrevious && trimmedPrevious !== trimmedNext) {
      const nextSync = renameSyncChainRef.current.then(async () => {
        const summary = await syncWikiLinksAfterNoteRename({
          noteId: savedNoteId,
          oldTitle: trimmedPrevious,
          newTitle: trimmedNext,
          knownNotes,
        });
        if (summary.scanFailed) {
          showGlobalNotification('warning', t('notes:renameSync.scanFailed', {
            defaultValue: '标题已更新，但未能扫描引用来源，双链可能未同步，请手动检查。',
          }));
          return;
        }
        if (summary.updatedSources > 0) {
          showGlobalNotification('success', t('notes:renameSync.updated', {
            defaultValue: '已同步更新 {{count}} 篇笔记中的双链',
            count: summary.updatedSources,
          }));
        }
        if (summary.skippedDirtySources > 0 || summary.failedSources > 0 || summary.truncated) {
          showGlobalNotification('warning', t('notes:renameSync.incomplete', {
            defaultValue: '部分笔记中的双链未同步（有未保存修改、写回失败或超出单批上限），请手动检查。',
          }));
        }
      });
      renameSyncChainRef.current = nextSync.catch(() => {});
    }
  }, [node.id, node.path, readOnly, onTitleChange, t, updateKnownBaseline, beginMetadataSave, endMetadataSave]);

  // 标签变更
  const handleTagsChange = useCallback(async (newTags: string[]) => {
    if (readOnly) return;
    const savedNoteId = node.id;
    const previousTags = tagsRef.current;
    const mergedTags = mergePreservingSystemNoteTags(previousTags, newTags);
    beginMetadataSave(savedNoteId);
    try {
      const { result, retried } = await setNoteMetadataWithOcc(
        node.path,
        { tags: mergedTags },
        lastKnownUpdatedAtRef.current,
        (latest) => sameTags((latest.metadata?.tags as string[] | undefined) ?? [], previousTags),
      );
      if (!result.ok) {
        console.error('[NoteContentView] Failed to update tags:', result.error);
        reportError(result.error, i18n.t('backend_errors:note_content.update_tags_action', { defaultValue: '更新标签' }));
        throw new Error(result.error.toUserMessage());
      }
      if (loadingNoteIdRef.current !== savedNoteId) return;
      setTags(mergedTags);
      const refreshed = await dstu.get(node.path);
      if (refreshed.ok && loadingNoteIdRef.current === savedNoteId) {
        let safeToAdvanceBaseline = !retried;
        if (retried) {
          const latestBody = await dstu.getContent(node.path);
          safeToAdvanceBaseline = latestBody.ok
            && typeof latestBody.value === 'string'
            && latestBody.value === persistedContentRef.current;
        }
        if (safeToAdvanceBaseline && loadingNoteIdRef.current === savedNoteId) {
          updateKnownBaseline(refreshed.value.updatedAt ?? null);
        }
      }
    } finally {
      endMetadataSave(savedNoteId);
    }
  }, [node.id, node.path, readOnly, updateKnownBaseline, beginMetadataSave, endMetadataSave]);

  const isFocusAlreadyInsideHost = useCallback(() => {
    if (typeof document === 'undefined') return false;
    const active = document.activeElement;
    if (!active || active === document.body) return false;
    const host = contentHostRef.current;
    if (host) return active !== host && host.contains(active);
    const shell = active.closest?.('.notes-crepe-shell') as HTMLElement | null;
    return Boolean(shell && (!noteId || !shell.dataset.noteId || shell.dataset.noteId === noteId));
  }, [noteId]);

  const handleOpenInPageSearch = useCallback(() => {
    setMobilePanelOpen(false);
    setBacklinksOpen(false);
    const host = contentHostRef.current;
    const existingSearchInput = host?.querySelector<HTMLInputElement>(
      '[role="search"] input, .cm-search input[name="search"]',
    );
    if (existingSearchInput) {
      existingSearchInput.focus();
      existingSearchInput.select?.();
      return;
    }

    const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
    const selectedText = selection?.toString().trim() ?? '';
    if (selectedText && host && selection?.anchorNode && host.contains(selection.anchorNode)) {
      void loadNotesPublicBridge().then(({ publishNotesFindQuery }) => {
        publishNotesFindQuery({ noteId, query: selectedText });
      });
      return;
    }

    const editorSurface = host?.querySelector<HTMLElement>(
      '.notes-crepe-shell .ProseMirror, .notes-crepe-shell .cm-content',
    );
    if (editorSurface) {
      editorSurface.focus();
    } else {
      editorApiRef.current?.focus?.();
    }

    const dispatchTarget = (typeof document !== 'undefined' && document.activeElement) || document;
    dispatchTarget.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'f',
        code: 'KeyF',
        ctrlKey: true,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, [noteId]);

  const handleEditorReady = useCallback((api: CrepeEditorApi | null) => {
    editorApiRef.current = api;
    const titleTakesFocus = !readOnlyRef.current && !fullContentRef.current.trim();
    if (api && focusOnActiveRef.current && isActiveRef.current && !titleTakesFocus) {
      window.requestAnimationFrame(() => {
        if (!isFocusAlreadyInsideHost()) api.focus();
      });
    }
  }, [isFocusAlreadyInsideHost]);

  useEffect(() => {
    if (!focusOnActive || !isActive) return;
    const editor = editorApiRef.current;
    if (editor) {
      window.requestAnimationFrame(() => {
        if (!isFocusAlreadyInsideHost()) editor.focus();
      });
    }
  }, [focusOnActive, isActive, node.id, isFocusAlreadyInsideHost]);

  const extendEditorApi = useCallback((api: CrepeEditorApi): CrepeEditorApi => {
    const assertCurrentNote = () => {
      if (renderedNoteIdRef.current !== node.id || loadingNoteIdRef.current !== node.id) {
        throw new Error(
          i18n.t('backend_errors:note_content.stale_editor_write_rejected', {
            defaultValue: '笔记实例已切换，拒绝写入过期编辑器',
          }),
        );
      }
    };
    const getLiveFullMarkdown = () => {
      assertCurrentNote();
      const visible = api.getMarkdown();
      const currentWindow = markdownWindowRef.current;
      return currentWindow
        ? composeWindowedSave(
            visible,
            fullContentRef.current,
            currentWindow.loadedLineCount,
            currentWindow.hasMore,
          )
        : visible;
    };
    const acrApi: FullDocumentViewHost = {
      ...api,
      getStorageUpdatedAt: () => updatedAtToVersionToken(lastKnownUpdatedAtRef.current) ?? undefined,
      refreshDocumentFromDisk: () => refreshFromDiskRef.current(true, true),
      acceptFullDocumentView: (markdown) => {
        assertCurrentNote();
        fullContentRef.current = markdown;
        const lines = getMarkdownLineCount(markdown);
        setMarkdownWindow({
          loadedMarkdown: markdown,
          loadedLineCount: lines,
          totalLineCount: lines,
          hasMore: false,
        });
        setContent(markdown);
      },
      getFullMarkdown: getLiveFullMarkdown,
      isDocumentWindowed: () => markdownWindowRef.current?.hasMore === true,
      replaceFullMarkdown: async (markdown, options) => {
        assertCurrentNote();
        if (api.isReadonly()) {
          throw new Error(
            i18n.t('backend_errors:note_content.editor_readonly', {
              defaultValue: '笔记编辑器为只读状态',
            }),
          );
        }

        const owner = editorApiRef.current;
        const previousDocument = owner?.getFullDocument?.();
        if (options.baseline && previousDocument) {
          assertFullDocumentBaseline(previousDocument, options.baseline);
        }
        const previousFull = previousDocument?.markdown ?? getLiveFullMarkdown();
        const previousVisible = api.getMarkdown();
        if (previousFull !== options.expectedMarkdown) {
          throw new Error(
            i18n.t('backend_errors:note_content.full_write_occ_failed', {
              defaultValue: '笔记正文已变化，全文写入 OCC 校验失败',
            }),
          );
        }
        assertNoteContentSize(markdown);
        markdown = api.normalizeMarkdown?.(markdown) ?? markdown;
        assertNoteContentSize(markdown);
        if (!api.flushPendingSave) {
          throw new Error(
            i18n.t('backend_errors:note_content.flush_capability_missing', {
              defaultValue: '编辑器未提供持久化确认能力',
            }),
          );
        }

        const previousWindow = markdownWindowRef.current;
        const lineCount = getMarkdownLineCount(markdown);
        const fullWindow: MarkdownWindow = {
          loadedMarkdown: markdown,
          loadedLineCount: lineCount,
          totalLineCount: lineCount,
          hasMore: false,
        };

        fullContentRef.current = markdown;
        setContent(markdown);
        setContentNoteId(node.id);
        setMarkdownWindow(fullWindow);

        try {
          if (!api.setMarkdown(markdown) || api.getMarkdown() !== markdown) {
            throw new Error(
              i18n.t('backend_errors:note_content.full_replace_not_confirmed', {
                defaultValue: '编辑器未确认全文替换',
              }),
            );
          }
        } catch (error) {
          assertCurrentNote();
          if (editorApiRef.current === owner) {
            fullContentRef.current = previousFull;
            setContent(previousFull);
            const totalLineCount = getMarkdownLineCount(previousFull);
            setMarkdownWindow({
              loadedMarkdown: previousVisible,
              loadedLineCount: getMarkdownLineCount(previousVisible),
              totalLineCount,
              hasMore: previousWindow?.hasMore ?? false,
            });
            api.setMarkdown(previousVisible);
          }
          throw error;
        }

        await api.flushPendingSave();
        assertCurrentNote();
        if (persistedContentRef.current !== markdown) {
          throw new Error(
            i18n.t('backend_errors:note_content.full_replace_persist_failed', {
              defaultValue: '笔记全文替换未通过持久化验证',
            }),
          );
        }
        return true;
      },
    };
    return acrApi;
  }, [node.id, setMarkdownWindow]);

  const handleEditorApiReady = useCallback((api: CrepeEditorApi | null, previousApi?: CrepeEditorApi) => {
    if (api) {
      registerNoteEditor(node.id, api, hostWindowId);
    } else {
      if (previousApi && editorApiRef.current === previousApi) editorApiRef.current = null;
      if (previousApi) unregisterNoteEditor(node.id, previousApi, hostWindowId);
    }
  }, [hostWindowId, node.id]);

  useEffect(() => {
    const noteKey = node.id;
    return registerContentSaveHandler('note', noteKey, async () => {
      const editor = editorApiRef.current;
      if (!editor?.flushPendingSave) {
        throw new Error('[NoteContentView] editor flush capability unavailable');
      }
      await editor.flushPendingSave();
      if (isContentDirty('note', noteKey)) {
        throw new Error('[NoteContentView] note still dirty after flush');
      }
    });
  }, [node.id]);

  const handleRetryLoadMore = useCallback(() => {
    setLoadMoreError(null);
  }, []);

  const editorWindowingState = useMemo(
    () => (markdownWindow ? {
      enabled: true,
      loadedLineCount: markdownWindow.loadedLineCount,
      totalLineCount: markdownWindow.totalLineCount,
      hasMore: markdownWindow.hasMore,
      isLoadingMore,
      loadMoreError,
    } : undefined),
    [markdownWindow, isLoadingMore, loadMoreError],
  );

  useCommandEvents(
    {
      [COMMAND_EVENTS.NOTES_FORCE_SAVE]: () => {
        if (!isActive || readOnly) return;
        const editor = editorApiRef.current;
        if (!editor || editor.isReadonly()) return;
        if (editor.flushPendingSave) {
          void editor
            .flushPendingSave()
            .then(() => {
              showGlobalNotification('success', t('notes:actions.save_success'));
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : t('notes:actions.save_failed');
              showGlobalNotification('error', msg);
            });
          return;
        }
        void handleSave(editor.getMarkdown())
          .then(() => {
            showGlobalNotification('success', t('notes:actions.save_success'));
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : t('notes:actions.save_failed');
            showGlobalNotification('error', msg);
          });
      },
      [COMMAND_EVENTS.NOTES_TOGGLE_OUTLINE]: () => {
        if (!isActive) return;
        if (isSmallScreen) {
          setMobilePanelOpen((prev) => !prev);
        } else {
          toggleRightPanel();
        }
      },
      [COMMAND_EVENTS.NOTES_INSERT_MATH]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        runEditorCommand(editorApiRef.current, 'math');
      },
      [COMMAND_EVENTS.NOTES_INSERT_TABLE]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        editorApiRef.current?.insertTable();
      },
      [COMMAND_EVENTS.NOTES_INSERT_CODEBLOCK]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        editorApiRef.current?.insertCodeBlock();
      },
      [COMMAND_EVENTS.NOTES_INSERT_LINK]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        editorApiRef.current?.insertLink();
      },
      [COMMAND_EVENTS.NOTES_INSERT_IMAGE]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        void insertImageFromDevice(editorApiRef.current, noteId);
      },
    },
    true,
  );

  // ========== 渲染 ==========
  const isContentReady = content !== null && contentNoteId === node.id;
  const visibleContent = markdownWindow?.loadedMarkdown ?? (content ?? '');
  let outlineContent = isContentReady ? (content ?? '') : '';
  if (isContentReady) {
    try {
      outlineContent = editorApiRef.current?.getFullMarkdown?.() ?? outlineContent;
    } catch {
      /* The previous editor can still be disposing during a note switch. */
    }
  }

  if (error) {
    const message = error.code === VfsErrorCode.NOT_FOUND
      ? t('notes:error.notFound')
      : error.toUserMessage();
    return (
      <div className="flex flex-col items-center justify-center h-full px-6" role="alert">
        <WarningCircle size={32} className="text-destructive mb-2" aria-hidden="true" />
        <span className="text-destructive text-center break-words max-w-md">{message}</span>
        <div className="flex flex-wrap justify-center gap-2 mt-3">
          <DsButton variant="primary" onClick={() => void loadNoteContent({ forceNodeRefresh: true })}>
            {t('common:retry')}
          </DsButton>
          {onClose && (
            <DsButton variant="ghost" onClick={onClose}>
              {t('common:close')}
            </DsButton>
          )}
        </div>
      </div>
    );
  }

  const swrLoadingBar = isLoading && content !== null ? (
    <div
      className="absolute top-0 left-0 right-0 h-1 bg-primary/20 z-50 overflow-hidden"
      role="status"
      aria-label={t('notes:editor.windowing.loading_note')}
    >
      <div className="h-full w-2/5 bg-primary animate-[progress-indeterminate_1.5s_ease-in-out_infinite]" />
    </div>
  ) : null;

  const findInPageLabel = t('notes:toolbar.find_in_page', { defaultValue: '页内查找' });
  const backlinksLabel = t('notes:backlinks.dialogTitle', { defaultValue: '反向链接与关联' });
  const contextPanelLabel = t('notes:contextPanel.title');

  const standaloneHeaderActions = propertiesPanelDisabled ? undefined : (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            iconOnly={!isSmallScreen}
            size="sm"
            className={cn(
              !isSmallScreen && 'h-7 w-7 text-muted-foreground hover:text-foreground',
              !isSmallScreen && coarseHitClassFor28,
            )}
            onClick={handleOpenInPageSearch}
            aria-label={findInPageLabel}
            data-testid="note-content-find-trigger"
            role={isSmallScreen ? 'menuitem' : undefined}
          >
            <MagnifyingGlass size={15} aria-hidden="true" />
            {isSmallScreen && <span>{findInPageLabel}</span>}
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">{findInPageLabel}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            iconOnly={!isSmallScreen}
            size="sm"
            className={cn(
              !isSmallScreen && 'h-7 w-7 text-muted-foreground hover:text-foreground',
              !isSmallScreen && coarseHitClassFor28,
              backlinksOpen && !isSmallScreen && 'bg-[var(--interactive-hover)] text-foreground',
            )}
            onClick={() => setBacklinksOpen(true)}
            aria-label={backlinksLabel}
            aria-expanded={backlinksOpen}
            aria-haspopup="dialog"
            data-testid="note-content-backlinks-trigger"
            role={isSmallScreen ? 'menuitem' : undefined}
          >
            <LinkSimple size={15} aria-hidden="true" />
            {isSmallScreen && <span>{backlinksLabel}</span>}
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">{backlinksLabel}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            iconOnly={!isSmallScreen}
            size="sm"
            className={cn(
              !isSmallScreen && 'h-7 w-7 text-muted-foreground hover:text-foreground',
              !isSmallScreen && coarseHitClassFor28,
              (rightPanelVisible || mobilePanelOpen) && !isSmallScreen && 'bg-[var(--interactive-hover)] text-foreground',
            )}
            onClick={() => (isSmallScreen ? setMobilePanelOpen(true) : toggleRightPanel())}
            aria-label={contextPanelLabel}
            data-testid="note-content-context-trigger"
            role={isSmallScreen ? 'menuitem' : undefined}
            aria-expanded={isSmallScreen ? mobilePanelOpen : rightPanelVisible}
          >
            <SidebarSimple size={15} aria-hidden="true" />
            {isSmallScreen && <span>{contextPanelLabel}</span>}
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">{contextPanelLabel}</TooltipContent>
      </Tooltip>
    </>
  );

  const editorOrSkeleton = isContentReady ? (
    <NotesCrepeEditor
      initialContent={visibleContent}
      initialTitle={title}
      onSave={readOnly ? undefined : handleSave}
      onTitleChange={readOnly ? undefined : handleTitleChange}
      noteId={noteId}
      className={propertiesPanelDisabled ? 'h-full min-h-0' : 'flex-1 min-h-0'}
      readOnly={readOnly}
      onEditorReady={handleEditorReady}
      extendEditorApi={extendEditorApi}
      onEditorApiReady={handleEditorApiReady}
      onSaveStateChange={(state) => onSaveStateChangeRef.current?.(state)}
      tags={tags}
      onTagsChange={readOnly ? undefined : handleTagsChange}
      breadcrumbs={resolvedBreadcrumbs}
      onBreadcrumbClick={onNoteBreadcrumbClick}
      suppressFloatingToc={suppressFloatingToc || (rightPanelVisible && !focusModeActive)}
      dirtyRegistryKey={{ typeId: 'note', instanceKey: node.id }}
      acrWindowId={hostWindowId}
      focusModeScopeId={effectiveFocusScopeId}
      windowingState={editorWindowingState}
      onRequestLoadMore={handleRequestLoadMore}
      onRetryLoadMore={handleRetryLoadMore}
      suppressMobileToolbar={propertiesReplaceEditor || backlinksOpen || !isActive}
      isActive={isActive}
      headerActions={standaloneHeaderActions}
    />
  ) : (
    <NoteEditorSkeleton label={t('notes:editor.windowing.loading_note')} />
  );

  if (propertiesPanelDisabled) {
    return (
      <>
        {swrLoadingBar}
        {editorOrSkeleton}
      </>
    );
  }

  const contextBeforeOutline = (
    <div className="space-y-2">
      <div className="px-3 pt-2">
        <DsButton
          variant="ghost"
          size="sm"
          className="w-full justify-between px-2.5 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => setBacklinksOpen(true)}
          data-testid="note-context-open-backlinks"
        >
          <span className="inline-flex items-center gap-1.5">
            <LinkSimple size={14} aria-hidden="true" />
            <span>{backlinksLabel}</span>
          </span>
          <ArrowUpRight size={13} aria-hidden="true" />
        </DsButton>
      </div>
      <Suspense fallback={null}>
        <LazyNoteLearningPropertiesSection key={`${noteId}:${node.path}`} node={node} readOnly={readOnly} />
      </Suspense>
    </div>
  );

  return (
    <div ref={contentHostRef} className="flex h-full min-w-0 bg-background relative overflow-hidden">
      {swrLoadingBar}
      <div
        className={cn('flex-1 min-w-0 min-h-0 flex-col', propertiesReplaceEditor ? 'hidden' : 'flex')}
        data-note-content-area
      >
        {editorOrSkeleton}
      </div>

      {!propertiesPanelDisabled && !isSmallScreen && rightPanelVisible && !focusModeActive && (
        <aside
          className={cn(
            'notes-properties-panel min-w-0 flex flex-col overflow-hidden bg-background border-l border-[var(--notes-hairline,hsl(var(--border)))]',
            propertiesOverlay
              ? 'notes-properties-panel--overlay absolute inset-y-0 right-0 z-30 w-[min(320px,100%)] shadow-[-8px_0_24px_hsl(var(--shadow-base)/0.12)]'
              : 'w-72 shrink-0',
          )}
          aria-label={contextPanelLabel}
          onKeyDown={propertiesOverlay ? (event) => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            setRightPanelVisible(false);
          } : undefined}
        >
          {propertiesOverlay && !notesChromeSlot && (
            <div className="flex h-9 flex-shrink-0 items-center justify-between border-b border-[var(--notes-hairline,hsl(var(--border)))] px-2.5">
              <span className="text-xs font-medium text-foreground/80">{contextPanelLabel}</span>
              <DsButton
                variant="ghost"
                iconOnly
                size="sm"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                onClick={toggleRightPanel}
                aria-label={t('common:close')}
              >
                <X size={13} aria-hidden="true" />
              </DsButton>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-hidden">
            <Suspense
              fallback={
                <div className="p-3 text-xs text-muted-foreground" role="status">
                  {t('common:loading', { defaultValue: '加载中…' })}
                </div>
              }
            >
              <LazyNotesContextPanel
                noteId={noteId}
                title={title}
                createdAt={node.createdAt}
                updatedAt={lastKnownUpdatedAt ?? node.updatedAt}
                tags={tags}
                content={outlineContent}
                onTagsChange={readOnly ? undefined : handleTagsChange}
                beforeOutline={contextBeforeOutline}
              />
            </Suspense>
          </div>
        </aside>
      )}

      {!propertiesPanelDisabled && isSmallScreen && mobilePanelOpen && (
        <div className="absolute inset-0 z-40 flex flex-col bg-background">
          {!subviewChromeHosted && (
            <div className="flex items-center gap-1 px-2 py-1 border-b border-border/40 flex-shrink-0">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => setMobilePanelOpen(false)}
                aria-label={t('common:back')}
                className="gap-1 min-h-11 px-2"
              >
                <CaretLeft size={16} aria-hidden="true" />
                {t('common:back')}
              </DsButton>
              <span className="text-sm font-medium truncate text-foreground/90">
                {contextPanelLabel}
              </span>
            </div>
          )}
          <div className="flex-1 min-h-0 overflow-hidden pb-[var(--mobile-safe-area-bottom,0px)]">
            <Suspense
              fallback={
                <div className="p-3 text-xs text-muted-foreground" role="status">
                  {t('common:loading', { defaultValue: '加载中…' })}
                </div>
              }
            >
              <LazyNotesContextPanel
                noteId={noteId}
                title={title}
                createdAt={node.createdAt}
                updatedAt={lastKnownUpdatedAt ?? node.updatedAt}
                tags={tags}
                content={outlineContent}
                onTagsChange={readOnly ? undefined : handleTagsChange}
                onHeadingNavigate={() => setMobilePanelOpen(false)}
                beforeOutline={contextBeforeOutline}
              />
            </Suspense>
          </div>
        </div>
      )}

      {backlinksOpen && (
        <StandaloneBacklinksDialog
          open={backlinksOpen}
          onOpenChange={setBacklinksOpen}
          noteId={noteId}
          noteTitle={title}
          noteMarkdown={outlineContent}
          readOnly={readOnly}
          onNavigateNote={(targetId, heading) => navigateToResolvedWikilinkNote(targetId, 'wikilink', heading)}
        />
      )}
    </div>
  );
};

export default NoteContentView;
