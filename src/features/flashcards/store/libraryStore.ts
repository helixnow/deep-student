import { create } from 'zustand';
import i18n from '@/i18n';
import type {
  AnkiLibraryCard,
  AnkiLibraryCardPatch,
  AnkiLibraryDeckCount,
  AnkiLibraryListResponse,
  AnkiLibraryStatusCounts,
  ListAnkiCardsParams,
} from '@/types';
import {
  deleteAnkiCard,
  enqueueAnkiLibraryCard,
  listAnkiLibraryCards,
  moveAnkiCardToDeck,
  resetFsrsCardProgress,
  suspendFsrsCard,
  undoFsrsLastReview,
  unsuspendFsrsCard,
  updateAnkiLibraryCard,
} from '@/utils/chatApi';
import { getErrorMessage } from '@/utils/errorUtils';
import { requestFlashcardsDueRefresh } from '../events';
import { extractClozeIndices, focusClozeForIndex, hasValidCloze } from '../cloze';
import { applyReviewCardEdit, type ReviewEditTemplate } from '../reviewCardEditFields';

export const FLASHCARDS_LIBRARY_PAGE_SIZE = 20;
export const FLASHCARDS_LIBRARY_PAGE_SIZE_OPTIONS = [20, 50, 100] as const;
export type LibraryPageSize = (typeof FLASHCARDS_LIBRARY_PAGE_SIZE_OPTIONS)[number];

/** 状态筛选（服务端执行，跨页生效；计数见 statusCounts）。 */
export type LibraryStatusFilter =
  | 'all'
  | 'due'
  | 'new'
  | 'learning'
  | 'review'
  | 'suspended'
  | 'notEnqueued';

/** 排序（服务端执行，跨页生效；'default' = 创建时间倒序）。 */
export type LibrarySortKey = 'default' | 'due' | 'created' | 'front';
export type LibrarySortDir = 'asc' | 'desc';

// The list and its export must use the same server-side filters on every page.
export function libraryListParams(
  { query, statusFilter, deckFilter, sortKey, sortDir }: Pick<
    FlashcardsLibraryState, 'query' | 'statusFilter' | 'deckFilter' | 'sortKey' | 'sortDir'
  >,
): ListAnkiCardsParams {
  return {
    search: query.trim() || undefined,
    status: statusFilter === 'all' ? undefined : statusFilter,
    deck: deckFilter ?? undefined,
    sort: sortKey === 'default' ? undefined : sortKey,
    sort_desc: sortKey === 'default' ? undefined : sortDir === 'desc',
  };
}

const DEFAULT_SORT_DIR: Record<Exclude<LibrarySortKey, 'default'>, LibrarySortDir> = {
  due: 'asc',
  created: 'desc',
  front: 'asc',
};

/** Only touched fields are drafts. Untouched fields follow the latest library response. */
interface LibraryEditDraft {
  front?: { original: string; value: string };
  back?: { original: string; value: string };
  templateFields?: Record<string, { original: string; value: string }>;
  tags?: { original: string[]; value: string };
  clozeMode?: boolean;
}

interface FlashcardsLibraryState {
  items: AnkiLibraryCard[];
  total: number;
  page: number;
  pageSize: number;
  searchInput: string;
  query: string;
  loading: boolean;
  loadError: string | null;
  actionError: string | null;
  busyCardId: string | null;
  editDrafts: ReadonlyMap<string, LibraryEditDraft>;
  setEditDraft: (cardId: string, draft: LibraryEditDraft | null) => void;
  /** 手动新建 / APKG 导入进行中（工具栏与空态 CTA 共用） */
  creating: boolean;
  importPhase: 'importing' | 'refreshing' | null;
  /** 批量操作进行中（与单卡 busyCardId 互斥使用）。 */
  bulkBusy: boolean;
  loaded: boolean;
  statusFilter: LibraryStatusFilter;
  sortKey: LibrarySortKey;
  sortDir: LibrarySortDir;
  /** 各状态全集计数（旧后端无此字段时为 null，界面退回本页计数） */
  statusCounts: AnkiLibraryStatusCounts | null;
  /** 牌组筛选（含子牌组）；null = 全部，'' = 未分组 */
  deckFilter: string | null;
  /** 全库按牌组计数（旧后端无此字段时为 null，界面不显示牌组筛选） */
  decks: AnkiLibraryDeckCount[] | null;

  setSearchInput: (value: string) => void;
  setStatusFilter: (filter: LibraryStatusFilter) => void;
  setDeckFilter: (deck: string | null) => void;
  /** 再次点击当前排序键时翻转方向。 */
  toggleSort: (key: Exclude<LibrarySortKey, 'default'>) => void;
  clearSort: () => void;
  /** 清空搜索 / 状态筛选 / 排序，只重拉一次 */
  clearFilters: () => Promise<boolean>;
  clearActionError: () => void;
  load: (query?: string, page?: number) => Promise<boolean>;
  refresh: () => Promise<boolean>;
  submitSearch: (query?: string, options?: { force?: boolean }) => Promise<boolean>;
  goToPage: (page: number) => Promise<boolean>;
  setPageSize: (pageSize: number) => Promise<boolean>;
  enqueueCard: (cardId: string) => Promise<boolean>;
  setCardSuspended: (cardId: string, suspended: boolean) => Promise<boolean>;
  updateCard: (
    cardId: string,
    patch: AnkiLibraryCardPatch,
    template?: ReviewEditTemplate | null,
  ) => Promise<boolean>;
  undoLastReview: (cardId: string) => Promise<boolean>;
  /** 危险操作：清除全部复习历史并重建 New 状态（stateId 会更换）。 */
  resetProgress: (cardId: string) => Promise<boolean>;
  deleteCard: (cardId: string) => Promise<boolean>;
  bulkEnqueue: (cardIds: string[]) => Promise<boolean>;
  bulkSetSuspended: (cardIds: string[], suspended: boolean) => Promise<boolean>;
  bulkMove: (cardIds: string[], deckName: string) => Promise<boolean>;
  bulkDelete: (cardIds: string[]) => Promise<boolean>;
  /** 手动新建一张卡片（走后端 save_anki_cards，可选立即入队 FSRS）。 */
  createCard: (input: NewLibraryCardInput) => Promise<boolean>;
  /** 选择本地 .apkg 并导入卡片库（后端 import_apkg_to_library，与命令面板同一条链路）。 */
  importApkg: (options?: ImportApkgOptions) => Promise<ApkgImportOutcome>;
  /** 选择本地 CSV/TSV 并解析导入卡片库（RFC 4180 + Anki 导出的文本表格）。 */
  importCsv: (options?: ImportCsvOptions) => Promise<CsvImportOutcome>;
  reset: () => void;
}

export interface ImportApkgOptions {
  file?: File;
}

export interface ImportCsvOptions {
  firstRowIsHeader?: boolean;
  targetDeck?: string;
  file?: File;
  rawText?: string;
}

export interface NewLibraryCardInput {
  front: string;
  back: string;
  tags?: string[];
  /** 可选目标牌组（如 `英语::词汇`）；留空为未分组 */
  deckName?: string;
  /** 卡片类型：Basic（问答）或 Cloze（挖空）；省略时若正面含有效挖空则自动按 Cloze 处理 */
  noteType?: 'Basic' | 'Cloze';
  /** 可选自定义模板 ID（S2-11） */
  templateId?: string | null;
  template?: ReviewEditTemplate;
  templateFields?: Record<string, string>;
  /** 建完立刻进入复习队列（默认 true，否则新卡不会出现在到期队列里） */
  enqueue?: boolean;
}

export type ApkgImportOutcome =
  | {
      status: 'imported';
      importedCards: number;
      documentId?: string;
      mediaImported?: number;
      mediaSkipped?: number;
      /** 导入时同步加入 FSRS 复习的卡数（后端 reviewEnqueue.enqueued） */
      reviewEnqueued: number;
      /** 其中沿用 Anki 复习进度（非新卡）建档的卡数 */
      reviewWithHistory: number;
      /** 暂停卡仍保留进度，但不会出现在待复习队列。 */
      reviewSuspended?: number;
    }
  | { status: 'canceled' }
  | { status: 'failed'; error: string };

export type CsvImportOutcome =
  | {
      status: 'imported';
      importedCards: number;
      reviewEnqueued: number;
      skippedRows: number;
    }
  | { status: 'canceled' }
  | { status: 'failed'; error: string; savedCards?: number };

const createNoteKey = () =>
  typeof globalThis.crypto?.randomUUID === 'function'
    ? `cloze_${globalThis.crypto.randomUUID()}`
    : `cloze_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

const initialState = {
  items: [] as AnkiLibraryCard[],
  total: 0,
  page: 1,
  pageSize: FLASHCARDS_LIBRARY_PAGE_SIZE,
  searchInput: '',
  query: '',
  loading: false,
  loadError: null as string | null,
  actionError: null as string | null,
  busyCardId: null as string | null,
  editDrafts: new Map<string, LibraryEditDraft>(),
  creating: false,
  importPhase: null,
  bulkBusy: false,
  loaded: false,
  statusFilter: 'all' as LibraryStatusFilter,
  sortKey: 'default' as LibrarySortKey,
  sortDir: 'asc' as LibrarySortDir,
  statusCounts: null as AnkiLibraryStatusCounts | null,
  deckFilter: null as string | null,
  decks: null as AnkiLibraryDeckCount[] | null,
};

/** 名称是否带有可识别的（短字母数字）扩展名，如 `notes.pdf`；不透明 ID 返回 false。 */
function hasRecognizableExtension(fileName: string): boolean {
  return /\.[a-z0-9]{1,8}$/i.test(fileName);
}

/** APKG 是 ZIP 容器：读取落盘文件头 4 字节核对 `PK\x03\x04`。读取失败视为不合法。 */
async function stagedFileLooksLikeZip(
  openFile: typeof import('@tauri-apps/plugin-fs').open,
  stagedPath: string,
): Promise<boolean> {
  try {
    const handle = await openFile(stagedPath, { read: true });
    try {
      const header = new Uint8Array(4);
      const read = await handle.read(header);
      return (
        read === 4 &&
        header[0] === 0x50 &&
        header[1] === 0x4b &&
        header[2] === 0x03 &&
        header[3] === 0x04
      );
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

const MOBILE_DIALOG_PICKS_PREFIX = '/deep-student/tmp/dialog-picks/';

function createApkgStagePrefix(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function resolveMobileDialogPickTarget(
  rawPath: string | null | undefined,
): { dirPath?: string; filePath: string } | null {
  if (typeof rawPath !== 'string') return null;
  const stripped = rawPath
    .trim()
    .replace(/^file:\/\/localhost(?=\/)/i, '')
    .replace(/^file:\/\//i, '')
    .replace(/\\/g, '/');
  if (!stripped) return null;
  const normalized = stripped.startsWith('/') ? stripped : `/${stripped}`;
  if (!normalized.startsWith(MOBILE_DIALOG_PICKS_PREFIX)) return null;
  if (normalized.split('/').includes('..')) return null;
  const rest = normalized.slice(MOBILE_DIALOG_PICKS_PREFIX.length);
  const parts = rest.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length >= 2) {
    return {
      dirPath: `${MOBILE_DIALOG_PICKS_PREFIX}${parts[0]}`,
      filePath: `${MOBILE_DIALOG_PICKS_PREFIX}${parts.join('/')}`,
    };
  }
  return { filePath: `${MOBILE_DIALOG_PICKS_PREFIX}${parts[0]}` };
}

async function cleanupMobileDialogPick(rawPath: string | null | undefined): Promise<void> {
  const target = resolveMobileDialogPickTarget(rawPath);
  if (!target) return;
  try {
    const { remove } = await import('@tauri-apps/plugin-fs');
    if (target.dirPath) {
      try {
        await remove(target.dirPath, { recursive: true });
        return;
      } catch {
        // Fall back to direct file removal if recursive directory removal fails
      }
    }
    await remove(target.filePath);
  } catch {
    // Best-effort OPFS dialog-pick cleanup
  }
}

export const useFlashcardsLibraryStore = create<FlashcardsLibraryState>((set, get) => {
  let requestId = 0;
  // 刷新可以和写入交错，只有 reset 会使整个写入会话失效。
  let session = 0;

  const cannotMutateRows = () => {
    const { loading, busyCardId, bulkBusy } = get();
    return loading || busyCardId !== null || bulkBusy;
  };

  const deleteCard = async (card: AnkiLibraryCard) => {
    const currentSession = session;
    if (!await deleteAnkiCard(card.id)) {
      throw new Error(i18n.t('flashcards:library.actionFailed'));
    }
    if (currentSession === session) get().setEditDraft(card.id, null);
  };

  const runMutation = async (
    cardId: string,
    mutation: (card: AnkiLibraryCard) => Promise<unknown>,
  ): Promise<boolean> => {
    if (cannotMutateRows()) return false;
    const currentSession = session;
    const card = get().items.find((item) => item.id === cardId);
    if (!card) {
      set({ actionError: i18n.t('flashcards:library.cardNotFound') });
      return false;
    }
    set({ busyCardId: cardId, actionError: null });
    try {
      await mutation(card);
      if (currentSession !== session) return false;
      requestFlashcardsDueRefresh();
      await get().refresh();
      return currentSession === session;
    } catch (error) {
      if (currentSession !== session) return false;
      set({
        actionError: getErrorMessage(error) || i18n.t('flashcards:library.actionFailed'),
      });
      return false;
    } finally {
      if (currentSession === session) set({ busyCardId: null });
    }
  };

  /**
   * 批量操作：逐卡执行、聚合失败，只在结束后刷新一次列表。
   * 目标卡不在当前页时按失败处理（与 runMutation 的 fail-closed 语义一致）。
   */
  const runBulkMutation = async (
    cardIds: string[],
    mutation: (card: AnkiLibraryCard) => Promise<unknown>,
  ): Promise<boolean> => {
    if (cannotMutateRows()) return false;
    const currentSession = session;
    const ids = Array.from(new Set(cardIds));
    if (ids.length === 0) return false;
    const byId = new Map(get().items.map((item) => [item.id, item]));
    const cards = ids
      .map((id) => byId.get(id))
      .filter((item): item is AnkiLibraryCard => Boolean(item));
    if (cards.length === 0) {
      set({ actionError: i18n.t('flashcards:library.cardNotFound') });
      return false;
    }
    set({ bulkBusy: true, actionError: null });
    let failed = ids.length - cards.length;
    let lastError: string | null = null;
    try {
      for (const card of cards) {
        if (currentSession !== session) return false;
        try {
          await mutation(card);
        } catch (error) {
          failed += 1;
          lastError = getErrorMessage(error) || null;
        }
      }
      if (currentSession !== session) return false;
      requestFlashcardsDueRefresh();
      await get().refresh();
      if (currentSession !== session) return false;
      if (failed > 0) {
        set({
          actionError: i18n.t('flashcards:library.bulkPartialFailure', {
            failed,
            total: ids.length,
            message: lastError ?? i18n.t('flashcards:library.actionFailed'),
          }),
        });
        return false;
      }
      return true;
    } finally {
      if (currentSession === session) set({ bulkBusy: false });
    }
  };

  // 首次请求尚未完成时也允许切换筛选；load 的 requestId 会忽略旧响应。
  const reloadFirstPageIfActive = () => {
    const { loaded, loading, load, query } = get();
    if (loaded || loading) void load(query, 1);
  };

  return {
    ...initialState,

    setEditDraft: (cardId, draft) => {
      const current = get().editDrafts;
      if (!draft && !current.has(cardId)) return;
      const editDrafts = new Map(current);
      if (draft) editDrafts.set(cardId, draft);
      else editDrafts.delete(cardId);
      set({ editDrafts });
    },

    setSearchInput: (value) => set({ searchInput: value }),
    // 筛选 / 排序在服务端执行：变化后回到第 1 页重新拉取
    setStatusFilter: (filter) => {
      if (get().statusFilter === filter) return;
      set({ statusFilter: filter, page: 1 });
      reloadFirstPageIfActive();
    },
    setDeckFilter: (deck) => {
      if (get().deckFilter === deck) return;
      set({ deckFilter: deck, page: 1 });
      reloadFirstPageIfActive();
    },
    toggleSort: (key) => {
      const { sortKey, sortDir } = get();
      if (sortKey === key) {
        set({ sortDir: sortDir === 'asc' ? 'desc' : 'asc', page: 1 });
      } else {
        set({ sortKey: key, sortDir: DEFAULT_SORT_DIR[key], page: 1 });
      }
      reloadFirstPageIfActive();
    },
    clearSort: () => {
      set({ sortKey: 'default', sortDir: 'asc', page: 1 });
      reloadFirstPageIfActive();
    },
    clearFilters: () => {
      set({
        statusFilter: 'all',
        deckFilter: null,
        sortKey: 'default',
        sortDir: 'asc',
        searchInput: '',
        query: '',
        page: 1,
        actionError: null,
      });
      return get().load('', 1);
    },
    clearActionError: () => set({ actionError: null }),

    load: async (query = get().query, page = get().page) => {
      const normalizedQuery = query.trim();
      const requestedPage = Math.max(1, Math.trunc(page));
      const currentRequest = ++requestId;
      set({ loading: true, loadError: null });
      try {
        const { statusFilter, deckFilter, sortKey, sortDir, pageSize } = get();
        const effectivePageSize = pageSize > 0 ? pageSize : FLASHCARDS_LIBRARY_PAGE_SIZE;
        const response: AnkiLibraryListResponse = await listAnkiLibraryCards({
          ...libraryListParams({ query: normalizedQuery, statusFilter, deckFilter, sortKey, sortDir }),
          page: requestedPage,
          page_size: effectivePageSize,
          include_decks: true,
        });
        if (currentRequest !== requestId) return false;

        const total = Math.max(0, response.total ?? 0);
        const lastPage = Math.max(1, Math.ceil(total / effectivePageSize));
        if (requestedPage > lastPage) {
          set({ page: lastPage, query: normalizedQuery });
          return get().load(normalizedQuery, lastPage);
        }

        set({
          items: Array.isArray(response.items) ? response.items : [],
          total,
          page: requestedPage,
          query: normalizedQuery,
          loading: false,
          loaded: true,
          statusCounts: response.statusCounts ?? null,
          decks: Array.isArray(response.decks) ? response.decks : null,
        });
        return true;
      } catch (error) {
        if (currentRequest !== requestId) return false;
        set({
          items: [],
          total: 0,
          loading: false,
          loaded: true,
          loadError: getErrorMessage(error) || i18n.t('flashcards:library.loadFailed'),
        });
        return false;
      }
    },

    refresh: () => get().load(get().query, get().page),

    submitSearch: (query = get().searchInput, options) => {
      const normalizedQuery = query.trim();
      const current = get();
      if (
        !options?.force
        && normalizedQuery === current.query
        && current.page === 1
        && current.loaded
        && !current.loadError
      ) {
        if (current.searchInput !== query) {
          set({ searchInput: query });
        }
        return Promise.resolve(false);
      }
      set({ searchInput: query, query: normalizedQuery, page: 1, actionError: null });
      return get().load(normalizedQuery, 1);
    },

    goToPage: (page) => {
      if (!Number.isFinite(page)) return Promise.resolve(false);
      const effectivePageSize = get().pageSize > 0 ? get().pageSize : FLASHCARDS_LIBRARY_PAGE_SIZE;
      const lastPage = Math.max(1, Math.ceil(get().total / effectivePageSize));
      const boundedPage = Math.min(lastPage, Math.max(1, Math.trunc(page)));
      if (boundedPage === get().page) return Promise.resolve(false);
      set({ page: boundedPage });
      return get().load(get().query, boundedPage);
    },

    setPageSize: (nextPageSize) => {
      if (!FLASHCARDS_LIBRARY_PAGE_SIZE_OPTIONS.includes(nextPageSize as LibraryPageSize)) {
        return Promise.resolve(false);
      }
      if (nextPageSize === get().pageSize) return Promise.resolve(false);
      set({ pageSize: nextPageSize, page: 1 });
      return get().load(get().query, 1);
    },

    enqueueCard: (cardId) => runMutation(cardId, (card) => enqueueAnkiLibraryCard(card.id)),

    setCardSuspended: (cardId, suspended) => runMutation(cardId, async (card) => {
      if (!card.stateId) throw new Error(i18n.t('flashcards:library.missingState'));
      return suspended
        ? suspendFsrsCard(card.stateId)
        : unsuspendFsrsCard(card.stateId);
    }),

    updateCard: (cardId, patch, template) => runMutation(
      cardId,
      // 未提供 template 时保持两参调用形态（既有调用方/断言不感知新参数）
      (card) => (template !== undefined
        ? updateAnkiLibraryCard(card, patch, template)
        : updateAnkiLibraryCard(card, patch)),
    ),

    undoLastReview: (cardId) => runMutation(cardId, async (card) => {
      const logId = card.latestReview?.undoable ? card.latestReview.logId : null;
      if (!card.stateId || !logId) {
        throw new Error(i18n.t('flashcards:library.undoUnavailable'));
      }
      return undoFsrsLastReview(card.stateId, logId);
    }),

    resetProgress: (cardId) => runMutation(cardId, async (card) => {
      if (!card.stateId) throw new Error(i18n.t('flashcards:library.missingState'));
      return resetFsrsCardProgress(card.stateId);
    }),

    deleteCard: (cardId) => runMutation(cardId, deleteCard),

    bulkEnqueue: (cardIds) => runBulkMutation(cardIds, async (card) => {
      if (card.enqueued) return;
      await enqueueAnkiLibraryCard(card.id);
    }),

    bulkSetSuspended: (cardIds, suspended) => runBulkMutation(cardIds, async (card) => {
      if (!card.enqueued || card.suspended === suspended) return;
      if (!card.stateId) throw new Error(i18n.t('flashcards:library.missingState'));
      await (suspended ? suspendFsrsCard(card.stateId) : unsuspendFsrsCard(card.stateId));
    }),

    bulkMove: (cardIds, deckName) => deckName.trim()
      ? runBulkMutation(cardIds, (card) => {
        // update_anki_card replaces the whole record. Keep the selected IDs,
        // but use fresh content if the page changed during the previous write.
        const latest = get().items.find((item) => item.id === card.id);
        if (!latest) throw new Error(i18n.t('flashcards:library.cardNotFound'));
        return moveAnkiCardToDeck(latest, deckName);
      })
      : Promise.resolve(false),
    bulkDelete: (cardIds) => runBulkMutation(cardIds, deleteCard),

    createCard: async ({ front, back, tags = [], deckName, noteType, templateId, template, templateFields, enqueue = true }) => {
      if (get().creating) return false;
      const currentSession = session;
      const trimmedFront = front.trim();
      const trimmedBack = back.trim();
      const trimmedDeck = deckName?.trim();
      const trimmedTemplateId = templateId?.trim() || undefined;
      const isCloze = noteType === 'Cloze' || (!noteType && hasValidCloze(trimmedFront));
      if (!trimmedFront || (!isCloze && !trimmedBack)) {
        set({ actionError: i18n.t('flashcards:library.create.incomplete') });
        return false;
      }
      if (isCloze && !hasValidCloze(trimmedFront)) {
        set({ actionError: i18n.t('flashcards:session.invalidClozeEdit') });
        return false;
      }
      set({ creating: true, actionError: null });
      try {
        const { ankiApiAdapter } = await import('@/services/ankiApiAdapter');
        if (currentSession !== session) return false;
        const sides = { front: trimmedFront, back: trimmedBack };
        const namedFields = template && trimmedTemplateId
          ? applyReviewCardEdit(sides, sides, template, templateFields).extraFields
          : {};
        const clozeIndices = isCloze ? extractClozeIndices(trimmedFront) : [];
        const cardsPayload = isCloze
          ? clozeIndices.length >= 2
            ? (() => {
                const noteKey = createNoteKey();
                return clozeIndices.map((clozeIndex) => {
                  const focused = focusClozeForIndex(trimmedFront, clozeIndex);
                  return {
                    front: focused,
                    back: trimmedBack,
                    text: focused,
                    extra_fields: {
                      ...namedFields,
                      Text: trimmedFront,
                      ...(trimmedBack ? { Extra: trimmedBack } : {}),
                      AnkiCardOrd: String(clozeIndex - 1),
                      _note_key: noteKey,
                      _source_origin: 'manual',
                      ...(trimmedDeck ? { _deck: trimmedDeck } : {}),
                    },
                    tags,
                    images: [] as string[],
                    ...(trimmedTemplateId ? { template_id: trimmedTemplateId } : {}),
                  };
                });
              })()
            : [
                {
                  front: trimmedFront,
                  back: trimmedBack,
                  text: trimmedFront,
                  extra_fields: {
                    ...namedFields,
                    Text: trimmedFront,
                    ...(trimmedBack ? { Extra: trimmedBack } : {}),
                    _source_origin: 'manual',
                    ...(trimmedDeck ? { _deck: trimmedDeck } : {}),
                  },
                  tags,
                  images: [] as string[],
                  ...(trimmedTemplateId ? { template_id: trimmedTemplateId } : {}),
                },
              ]
          : [
              {
                front: trimmedFront,
                back: trimmedBack,
                tags,
                images: [] as string[],
                extra_fields: {
                  ...namedFields,
                  _source_origin: 'manual',
                  ...(trimmedDeck ? { _deck: trimmedDeck } : {}),
                },
                ...(trimmedTemplateId ? { template_id: trimmedTemplateId } : {}),
              },
            ];

        const response = await ankiApiAdapter.saveAnkiCards({
          cards: cardsPayload,
          ...((trimmedDeck || trimmedTemplateId || isCloze)
            ? {
                options: {
                  // Empty is the library's ungrouped deck. "Default" is a named deck.
                  deck_name: trimmedDeck ?? '',
                  note_type: isCloze ? 'Cloze' : 'Basic',
                  enable_images: false,
                  max_cards_per_source: cardsPayload.length,
                  max_cards_per_mistake: cardsPayload.length,
                  ...(trimmedTemplateId ? { template_id: trimmedTemplateId } : {}),
                },
              }
            : {}),
        });
        if (currentSession !== session) return false;
        // Mixed insert/update responses put only newly inserted cards in savedIds.
        const savedIds = [...new Set([
          ...(response.savedIds ?? []),
          ...(response.cardIdMappings ?? []).map((mapping) => mapping.persistedId),
        ].filter((id) => typeof id === 'string' && id.trim().length > 0))];
        if (savedIds.length === 0) {
          const failure = response.failed?.[0]?.error;
          throw new Error(failure || i18n.t('flashcards:library.create.failed'));
        }
        const warnings: string[] = [];
        const failed = Math.max(response.failed?.length ?? 0, cardsPayload.length - savedIds.length);
        if (failed > 0) {
          warnings.push(i18n.t('flashcards:library.bulkPartialFailure', {
            failed,
            total: cardsPayload.length,
            message: response.failed?.[0]?.error || i18n.t('flashcards:library.create.failed'),
          }));
        }
        if (enqueue) {
          // 已落库的卡不能重复创建；即便一张入队失败，也要处理后续兄弟卡。
          for (const savedId of savedIds) {
            if (currentSession !== session) return false;
            try {
              await enqueueAnkiLibraryCard(savedId);
            } catch (error) {
              warnings.push(getErrorMessage(error) || i18n.t('flashcards:library.create.queueUnconfirmed'));
            }
          }
        }
        if (currentSession !== session) return false;
        requestFlashcardsDueRefresh();
        await get().refresh();
        if (currentSession !== session) return false;
        if (warnings.length) set({ actionError: [...new Set(warnings)].join(' · ') });
        return true;
      } catch (error) {
        if (currentSession !== session) return false;
        set({
          actionError: getErrorMessage(error) || i18n.t('flashcards:library.create.failed'),
        });
        return false;
      } finally {
        if (currentSession === session) set({ creating: false });
      }
    },

    importApkg: async (options) => {
      set({ importPhase: 'importing', actionError: null });
      let pickedDialogPath: string | null = null;
      let stagedPath: string | null = null;
      let removeStaged: ((targetPath: string) => Promise<void>) | null = null;
      try {
        const [{ fileManager, isVirtualUri, extractFileName, usesAndroidSaf }, { invoke }, { isWebUiShell }] = await Promise.all([
          import('@/utils/fileManager'),
          import('@tauri-apps/api/core'),
          import('@/utils/platform'),
        ]);
        const webUiShell = isWebUiShell();
        const androidSaf = typeof usesAndroidSaf === 'function' && usesAndroidSaf();
        let path: string | null = null;
        let importPath: string | null = null;
        if (options?.file) {
          const pickedFile = options.file;
          // Control bytes are intentionally rejected in a filesystem name.
          // eslint-disable-next-line no-control-regex
          const sanitizedName = (pickedFile.name || '').replace(/[\\/:*?<>|\x00-\x1f]/g, '_').trim();
          const hasApkgName = sanitizedName.toLowerCase().endsWith('.apkg');
          if (!hasApkgName && hasRecognizableExtension(sanitizedName)) {
            const message = i18n.t('flashcards:library.import.notApkg');
            set({ actionError: message });
            return { status: 'failed' as const, error: message };
          }
          if (webUiShell) {
            const stageRes = await fetch(`/api/files/stage?name=${encodeURIComponent(pickedFile.name)}`, {
              method: 'POST',
              headers: {
                'Content-Type': pickedFile.type || 'application/octet-stream',
                'X-File-Name': encodeURIComponent(pickedFile.name),
              },
              body: pickedFile,
            });
            if (!stageRes.ok) {
              throw new Error(`Stage APKG upload failed (${stageRes.status})`);
            }
            const contentType = stageRes.headers?.get?.('content-type') ?? '';
            if (contentType && !contentType.toLowerCase().includes('json')) {
              throw new Error(`Stage APKG upload returned unexpected content type (${contentType})`);
            }
            const staged = (await stageRes.json()) as { stagedUploadId?: unknown };
            if (typeof staged?.stagedUploadId !== 'string' || !/^[a-f0-9]{32}$/.test(staged.stagedUploadId)) {
              throw new Error('Invalid file staging receipt');
            }
            path = `dstu-staged:${staged.stagedUploadId}`;
          } else {
            // 原生桌面（Electron）与原生移动壳（Android Capacitor）没有 WebUI 的 `/api/files/stage` 接口：
            // 当经由拖放或 DOM `<input type="file">` 拿到 File 对象时，直接经 plugin-fs 写入应用私有临时目录。
            const buffer =
              typeof pickedFile.arrayBuffer === 'function'
                ? await pickedFile.arrayBuffer()
                : await new Response(pickedFile).arrayBuffer();
            const bytes = new Uint8Array(buffer);
            if (
              !hasApkgName &&
              !(bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)
            ) {
              const message = i18n.t('flashcards:library.import.notApkg');
              set({ actionError: message });
              return { status: 'failed' as const, error: message };
            }
            const [{ appDataDir, join }, { mkdir, remove, writeFile }] = await Promise.all([
              import('@tauri-apps/api/path'),
              import('@tauri-apps/plugin-fs'),
            ]);
            const stagedDir = await join(await appDataDir(), 'tmp_apkg_import');
            await mkdir(stagedDir, { recursive: true });
            const stagePrefix = createApkgStagePrefix();
            stagedPath = await join(
              stagedDir,
              hasApkgName ? `${stagePrefix}_${sanitizedName}` : `${stagePrefix}_import.apkg`,
            );
            await writeFile(stagedPath, bytes);
            removeStaged = remove;
            path = stagedPath;
            importPath = stagedPath;
          }
        } else {
          path = await fileManager.pickSingleFile({
            title: i18n.t('flashcards:library.import.pickTitle'),
            filters: [
              {
                name: 'Anki Deck',
                // Android WebView 的 MimeTypeMap 不认识 .apkg，只传 .apkg 会导致部分系统文件管理器把文件置灰
                extensions: androidSaf ? ['apkg', 'application/octet-stream', 'application/zip'] : ['apkg'],
              },
            ],
          });
          pickedDialogPath = path;
        }
        if (!path) return { status: 'canceled' as const };

        // Android SAF 选择器返回 content:// 等虚拟 URI（不是文件系统路径），而
        // import_apkg_to_library 只认真实路径：先经后端 copy_file（unified 层支持
        // 虚拟源、自动建父目录、SHA 回读校验）落盘到应用私有 tmp，再走同一条导入
        // 命令；桌面端真实路径保持原逻辑直传。
        if (!importPath) {
          importPath = path;
        }
        if (!stagedPath && isVirtualUri(path)) {
          // SAF document ID 解码后可能含 `:` 等文件名非法字符（如 `abc:deck.apkg`），
          // 统一净化为 `_` 再落盘
          // Control bytes are intentionally rejected in a filesystem name.
          // eslint-disable-next-line no-control-regex
          const fileName = (extractFileName(path) || '').replace(/[\\/:*?<>|\x00-\x1f]/g, '_');
          // 多数 Android provider 返回不透明 ID（`msf:1234`、`/document/446`），名称
          // 里根本没有扩展名：此时无法按名判断，改为落盘后按内容（ZIP 魔数）校验，
          // 真正的格式错误再由后端 APKG 解析器报出。只有名称带着别的扩展名时才前置拒绝。
          const hasApkgName = fileName.toLowerCase().endsWith('.apkg');
          if (!hasApkgName && hasRecognizableExtension(fileName)) {
            const message = i18n.t('flashcards:library.import.notApkg');
            set({ actionError: message });
            return { status: 'failed' as const, error: message };
          }
          const [{ copyFile: copyViaBackend }, { appDataDir, join }, { mkdir, remove, open }] =
            await Promise.all([
              import('@/utils/chatApi'),
              import('@tauri-apps/api/path'),
              import('@tauri-apps/plugin-fs'),
            ]);
          const stagedDir = await join(await appDataDir(), 'tmp_apkg_import');
          await mkdir(stagedDir, { recursive: true });
          const stagePrefix = createApkgStagePrefix();
          stagedPath = await join(
            stagedDir,
            hasApkgName ? `${stagePrefix}_${fileName}` : `${stagePrefix}_import.apkg`,
          );
          await copyViaBackend(path, stagedPath);
          removeStaged = remove;
          importPath = stagedPath;
          if (!hasApkgName && !(await stagedFileLooksLikeZip(open, stagedPath))) {
            try {
              await remove(stagedPath);
            } catch { /* ignore */ }
            stagedPath = null;
            const message = i18n.t('flashcards:library.import.notApkg');
            set({ actionError: message });
            return { status: 'failed' as const, error: message };
          }
        }

        const result = await invoke<{
          importedCards?: number;
          documentId?: string;
          mediaImported?: number;
          mediaSkipped?: number;
          reviewEnqueue?: { enqueued?: number; withHistory?: number; suspended?: number };
        }>('import_apkg_to_library', { path: importPath });
        if (result?.importedCards !== 0) {
          set({ importPhase: 'refreshing' });
          requestFlashcardsDueRefresh();
          await get().refresh();
        }
        return {
          status: 'imported' as const,
          importedCards: result?.importedCards ?? 0,
          documentId: result?.documentId,
          mediaImported: result?.mediaImported,
          mediaSkipped: result?.mediaSkipped,
          reviewEnqueued: result?.reviewEnqueue?.enqueued ?? 0,
          reviewWithHistory: result?.reviewEnqueue?.withHistory ?? 0,
          reviewSuspended: result?.reviewEnqueue?.suspended,
        };
      } catch (error) {
        const message = getErrorMessage(error) || i18n.t('flashcards:library.import.failed');
        set({ actionError: message });
        return { status: 'failed' as const, error: message };
      } finally {
        if (stagedPath && removeStaged) {
          // 临时落盘清理（best-effort；失败仅残留 tmp 文件，不影响导入结果）
          try {
            await removeStaged(stagedPath);
          } catch { /* ignore */ }
        }
        await cleanupMobileDialogPick(pickedDialogPath);
        set({ importPhase: null });
      }
    },

    importCsv: async (options) => {
      set({ importPhase: 'importing', actionError: null });
      let pickedDialogPath: string | null = null;
      const savedIds: string[] = [];
      let refreshedAfterSave = false;
      try {
        const [{ fileManager }, { invoke }, { ankiApiAdapter }, { parseFlashcardsFromCsv, csvReviewSlots }] =
          await Promise.all([
            import('@/utils/fileManager'),
            import('@tauri-apps/api/core'),
            import('@/services/ankiApiAdapter'),
            import('../library/csvFlashcards'),
          ]);

        let rawText: string | null = null;
        if (typeof options?.rawText === 'string') {
          rawText = options.rawText;
        } else if (options?.file) {
          rawText = typeof (options.file as { text?: unknown }).text === 'function'
            ? await options.file.text()
            : typeof FileReader !== 'undefined'
              ? await new Promise<string>((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
                  reader.onerror = () => reject(reader.error ?? new Error('Failed to read CSV file'));
                  reader.readAsText(options.file as Blob);
                })
              : await new Response(options.file).text();
        } else {
          const path = await fileManager.pickSingleFile({
            title: i18n.t('flashcards:library.import.csvPickTitle'),
            filters: [{ name: 'CSV / TSV', extensions: ['csv', 'tsv', 'txt'] }],
          });
          pickedDialogPath = path;
          if (!path) return { status: 'canceled' as const };
          rawText = await fileManager.readTextFile(path);
        }

        const parsed = parseFlashcardsFromCsv(rawText, options?.firstRowIsHeader);
        if (parsed.cards.length === 0) {
          const message = parsed.unclosedQuoteLine
            ? i18n.t('flashcards:library.import.csvQuote', { line: parsed.unclosedQuoteLine })
            : i18n.t('flashcards:library.import.csvEmpty');
          set({ actionError: message });
          return { status: 'failed' as const, error: message };
        }

        const fallbackTargetDeck = options?.targetDeck?.trim() || '';
        const groups = new Map<
          string,
          { deck: string; noteType: 'Basic' | 'Cloze'; cards: typeof parsed.cards }
        >();
        for (const card of parsed.cards) {
          const resolvedDeck = card.deck || fallbackTargetDeck;
          const key = `${resolvedDeck}\0${card.noteType}`;
          const existing = groups.get(key);
          if (existing) {
            existing.cards.push(card);
          } else {
            groups.set(key, { deck: resolvedDeck, noteType: card.noteType, cards: [card] });
          }
        }

        const reviewIds: string[] = [];
        for (const group of groups.values()) {
          // One new local key per exported sibling group, even when importing the file twice.
          const noteKeys = new Map<string, string>();
          for (const { noteGroup } of group.cards) {
            if (noteGroup && !noteKeys.has(noteGroup)) noteKeys.set(noteGroup, createNoteKey());
          }
          const cardsPayload = group.cards.map((card) =>
            card.noteType === 'Cloze'
              ? {
                  front: card.front,
                  back: card.back,
                  text: card.front,
                  extra_fields: {
                    ...(card.noteGroup ? { _note_key: noteKeys.get(card.noteGroup)! } : {}),
                    ...(card.clozeIndex === 'note'
                      ? { AnkiCardScope: 'note' }
                      : card.clozeIndex !== undefined
                        ? { AnkiCardOrd: String(card.clozeIndex - 1), AnkiCardScope: 'card' }
                        : {}),
                    Text: card.front,
                    ...(card.back ? { Extra: card.back } : {}),
                    _source_origin: 'csv_import',
                  },
                  tags: card.tags,
                  images: [] as string[],
                }
              : {
                  front: card.front,
                  back: card.back,
                  extra_fields: {
                    _source_origin: 'csv_import',
                  },
                  tags: card.tags,
                  images: [] as string[],
                },
          );

          const response = await ankiApiAdapter.saveAnkiCards({
            cards: cardsPayload,
            ...(group.deck
              ? {
                  options: {
                    deck_name: group.deck,
                    note_type: group.noteType,
                    enable_images: false,
                    max_cards_per_source: cardsPayload.length,
                    max_cards_per_mistake: cardsPayload.length,
                  },
                }
              : {}),
          });

          const groupIds = (
            response.savedIds?.length
              ? response.savedIds
              : response.cardIdMappings?.map((mapping) => mapping.persistedId) ?? []
          ).filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
          savedIds.push(...groupIds);
          const slots = group.cards.flatMap(csvReviewSlots);
          reviewIds.push(...groupIds.filter((_, i) => slots[i]));

          if (groupIds.length === 0 || response.failed?.length) {
            throw new Error(response.failed?.[0]?.error || i18n.t('flashcards:library.import.csvFailed'));
          }
        }

        if (savedIds.length === 0) {
          const message = i18n.t('flashcards:library.import.csvFailed');
          set({ actionError: message });
          return { status: 'failed' as const, error: message };
        }

        const enqueueResult = reviewIds.length
          ? await invoke<{ states?: unknown[] } | null>('fsrs_enqueue_cards', { ankiCardIds: reviewIds })
          : null;
        const reviewEnqueued = Array.isArray(enqueueResult?.states)
          ? enqueueResult.states.length
          : reviewIds.length;

        requestFlashcardsDueRefresh();
        await get().refresh();
        refreshedAfterSave = true;
        return {
          status: 'imported' as const,
          importedCards: savedIds.length,
          reviewEnqueued,
          skippedRows: parsed.skippedRows,
        };
      } catch (error) {
        const detail = getErrorMessage(error) || i18n.t('flashcards:library.import.csvFailed');
        const savedCards = savedIds.length;
        const message = savedCards > 0
          ? i18n.t('flashcards:library.import.csvPartial', { count: savedCards, detail })
          : detail;
        set({ actionError: message });
        return { status: 'failed' as const, error: message, savedCards };
      } finally {
        if (savedIds.length > 0 && !refreshedAfterSave) {
          requestFlashcardsDueRefresh();
          await get().refresh().catch(() => {});
        }
        await cleanupMobileDialogPick(pickedDialogPath);
        set({ importPhase: null });
      }
    },

    reset: () => {
      requestId += 1;
      session += 1;
      set({ ...initialState });
    },
  };
});
