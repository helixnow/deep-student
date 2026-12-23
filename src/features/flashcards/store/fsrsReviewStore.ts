/**
 * FSRS 复习会话最小 store（M3）
 *
 * - 支持今日 due / Chat 批次（ankiCardIds）两种入口
 * - invoke `fsrs_get_due` / `fsrs_enqueue_cards` / `fsrs_rate`，失败时保留显式错误供用户重试
 * - `ReviewCard.id` = fsrs_card_states.id（评分用 cardStateId）；`ankiCardId` 为内容侧 id
 */
import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import i18n from '@/i18n';
import { provideStudySpaceReview } from '@/shared/study-space/reviewBridge';
import type { AnkiCard, FsrsStats } from '@/types';
import { parseSchedulerConfig } from '../schedulerConfig';
import { requestFlashcardsDueRefresh } from '../events';
import {
  applyReviewCardEdit,
  isClozeReviewCard,
  type ReviewEditTemplate,
} from '../reviewCardEditFields';
import { hasValidCloze } from '../cloze';
import {
  DEFAULT_FSRS_DAY_ROLLOVER_HOUR,
  formatLocalDateKey,
  formatLogicalDateKey,
  msUntilNextDayBoundary,
  sanitizeRolloverHour,
} from './localDate';

export {
  DEFAULT_FSRS_DAY_ROLLOVER_HOUR,
  formatLocalDateKey,
  formatLogicalDateKey,
  msUntilNextDayBoundary,
} from './localDate';

export type FlashcardsScreen = 'today' | 'library' | 'settings' | 'scheduler' | 'session';

export type FsrsRating = 1 | 2 | 3 | 4;

/** 供跨模块监听者（如 todayLearningStore）同步首页待复习计数的 DOM 事件名。 */
export const FSRS_DUE_REFRESH_EVENT = 'fsrs:due-refresh';

function emitDueRefresh(): void {
  requestFlashcardsDueRefresh();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(FSRS_DUE_REFRESH_EVENT));
  }
}

const FSRS_DIAGNOSTIC_CARD_NOT_REVIEWABLE = 'fsrs_diagnostic_card_not_reviewable';

/**
 * 学习步「稍后重现」窗口：评分后 due 落在未来且 ≤ 该窗口内的学习/重学卡
 * 保留在本轮会话队尾（Anki 学习步语义：同轮重复直到毕业出队），
 * 轮到时允许提前展示，而不是掉出本轮等待下次刷新。
 */
export const LEARNING_STEP_REQUEUE_WINDOW_MS = 15 * 60_000;

export type RatingPreview = {
  dueMs: number;
  scheduledDays: number;
  intervalMs: number;
};

export type RatingPreviews = Partial<Record<FsrsRating, RatingPreview>>;

export interface ReviewCard {
  /** The review menu resolves the full library reference only on demand. */
  sourcePage?: number;
  /** fsrs_card_states.id — 传给 fsrs_rate 的 cardStateId */
  id: string;
  /** anki_cards.id */
  ankiCardId?: string;
  front: string;
  back: string;
  /** Cloze 原文（保留 {{cN::...}} 标记） */
  text?: string;
  tags?: string[];
  images?: string[];
  templateId?: string | null;
  extraFields?: Record<string, string>;
  isErrorCard?: boolean;
  errorContent?: string | null;
  /** 当前调度状态是否暂停；活动 session 会跳过暂停卡。 */
  suspended?: boolean;
  /** 本轮内被埋藏（手动或兄弟卡埋藏，明天再出现）；活动 session 跳过。 */
  buried?: boolean;
  /** 本轮尚待作答时被同笔记评分延后的卡。仅供反馈，不参与调度。 */
  deferredByLogId?: string;
  /** 评分 CAS：进入队列时的 last_review_ms（null=从未评过） */
  lastReviewMs?: number | null;
  /** 学习步的真实到期时间，包括从「今日」重新载入的提前学习卡。 */
  learningDueMs?: number | null;
}

export type FsrsAgentReviewAction = 'undo_last_review' | 'set_suspended';

export interface FsrsAgentReviewStateChange {
  ankiCardId: string;
  cardStateId: string;
  suspended: boolean;
  dueMs?: number;
}

export interface ReviewReceipt {
  logId: string;
  cardStateId: string;
  queueIndex: number;
  /** 评分前队列快照，供 Again 回插后 undo 还原顺序 */
  queueSnapshot?: ReviewCard[];
  /** 本次评分顺带埋藏的同笔记兄弟卡 stateId，undo 时同步解埋 */
  buriedSiblingIds?: string[];
  rating?: FsrsRating;
  /** 评分时间戳（ms）；持久化恢复的撤销回执用于展示评分时间 */
  reviewedAtMs?: number;
  /** 关联内容卡 ID（持久化恢复时由后端返回，用于撤回后把该卡带回队列） */
  ankiCardId?: string;
  /** true 表示该回执来自跨刷新/冷启动持久化查询（fsrs_get_last_undoable_review） */
  persisted?: boolean;
  previousStreak?: number;
  previousBestStreak?: number;
}

/** 持久化撤销默认窗口：冷启动/刷新/切回后 30 分钟内的最近一次误评仍可撤回 */
export const PERSISTED_UNDO_WINDOW_MS = 30 * 60 * 1000;

/** 会话内撤销栈深度上限（Anki 为无限撤销；这里按快照内存开销取有界值） */
export const REVIEW_UNDO_LIMIT = 20;

/** 单次作答用时默认上限（Anki 默认 60 秒）；调度设置的 maxAnswerSeconds 可覆盖。挂机不应污染用时统计。 */
export const MAX_ANSWER_DURATION_MS = 60_000;

function pushReviewReceipt(history: ReviewReceipt[], receipt: ReviewReceipt): ReviewReceipt[] {
  const next = [...history, receipt];
  return next.length > REVIEW_UNDO_LIMIT ? next.slice(next.length - REVIEW_UNDO_LIMIT) : next;
}

/** 生成后端幂等所需的合规 UUID（无 crypto.randomUUID 时手动构造 v4）。 */
function createClientOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface SuspendedReviewReceipt {
  cardStateId: string;
  queueIndex: number;
  /** 来源：缺省=用户手动暂停；'leech'=达到 lapse 阈值被后端自动暂停；'bury'=手动埋藏到明天 */
  reason?: 'leech' | 'bury';
}

export type ReviewSessionErrorKind =
  | 'prepare'
  | 'rate'
  | 'undo'
  | 'edit'
  | 'suspend'
  | 'resume';

/** 本轮各评分次数（前端会话统计，undo 时回滚） */
export type SessionRatingCounts = Record<FsrsRating, number>;

function emptyRatingCounts(): SessionRatingCounts {
  return { 1: 0, 2: 0, 3: 0, 4: 0 };
}

export interface FlashcardsLaunchPayload {
  screen?: FlashcardsScreen;
  mode?: 'due' | 'batch';
  /** anki_cards.id 列表（Chat「复习这批」） */
  cardIds?: string[];
  /** 调用方已持有的卡片正文，避免再次扫描卡片库。 */
  cards?: ReviewCard[];
}

export interface BatchReviewRequest {
  cardIds: string[];
  cards?: ReviewCard[];
}

interface QueuedReviewCard extends ReviewCard {
  /** 评分回包丢失时随本轮卡片保留，跳过并评完其他卡后仍能幂等重试。 */
  unconfirmedRating?: NonNullable<FsrsReviewState['pendingRateOp']>;
}

interface FsrsReviewState {
  screen: FlashcardsScreen;
  /** 当前会话入口：今日到期 / Chat 批次；null=无活动会话 */
  sessionMode: 'due' | 'batch' | null;
  dueCards: ReviewCard[];
  /** 后端统计的真实到期总数（可能大于本轮 dueCards.length） */
  dueTotal: number;
  /** 同一批读取的统计和每日上限，供今日页展示，避免额外扫描复习记录。 */
  dueStats: FsrsStats | null;
  dailyNewLimit: number | null;
  /** FSRS 逻辑日切小时（0-23，来自调度设置，默认 4 点） */
  dayRolloverHour: number;
  /** 最近一次成功加载到期队列时的本地日历日（YYYY-MM-DD） */
  dueDateKey: string | null;
  /** 最近一次成功加载到期队列时的 FSRS 逻辑学习日（YYYY-MM-DD） */
  dueLogicalDayKey: string | null;
  dueTimezoneOffset: number | null;
  learnAheadMinutes: number;
  /** 单次作答用时上限（毫秒，来自调度设置 maxAnswerSeconds） */
  maxAnswerMs: number;
  queue: QueuedReviewCard[];
  queueIndex: number;
  flipped: boolean;
  /** 翻到背面的时刻（ms）；收面/评分后清空 */
  flippedAtMs: number | null;
  loading: boolean;
  ratingBusy: boolean;
  error: string | null;
  errorKind: ReviewSessionErrorKind | null;
  lastRated: FsrsRating | null;
  /** 撤销栈栈顶（保留字段名兼容既有 UI 消费方；与 reviewHistory 末元素同步） */
  lastReview: ReviewReceipt | null;
  /** 会话内评分回执栈（多级撤销；上限 REVIEW_UNDO_LIMIT） */
  reviewHistory: ReviewReceipt[];
  lastSuspended: SuspendedReviewReceipt | null;
  retryBatchRequest: BatchReviewRequest | null;
  sessionRatedCount: number;
  sessionAgainCount: number;
  /** 本轮评过「重来」(Again) 的卡片 stateId 列表（去重，供完成小结「再刷一遍遗忘卡 / 问 AI」） */
  sessionAgainCardIds: string[];
  /** 本轮各评分（Again/Hard/Good/Easy）次数，供完成态分布图 */
  sessionRatingCounts: SessionRatingCounts;
  /** 当前连续非 Again 评分次数 */
  sessionStreak: number;
  /** 本轮最长连击 */
  sessionBestStreak: number;
  /** 会话开始时间（前端计时；null=无活动会话） */
  sessionStartedAtMs: number | null;
  remainingDueAfterSession: number | null;
  ratingPreviews: RatingPreviews | null;
  lastSchedule: { dueMs: number; scheduledDays: number } | null;
  /** 本窗近期成功评分的 logId，用于忽略域事件回声（含延迟回声） */
  recentLocalLogIds: string[];
  /** ratingBusy 期间暂存的外部已评卡，rate 结束后再 reconcile */
  pendingExternalRateIds: string[];
  /** 与 pendingExternalRateIds 配套保留的 logId 配对，避免延迟 flush 丢失回声识别 */
  pendingExternalRatePairs: Array<{ cardStateId: string; logId: string }>;
  /**
   * F11：一次用户评分尝试的稳定 clientOpId。评分失败重试时复用同一 ID，使后端
   * 幂等去重生效，避免「主事务已提交但补偿报错」时重试产生二次评分。评分成功或
   * 会话切换后清空。
   */
  pendingRateOp: {
    cardStateId: string;
    opId: string;
    rating: FsrsRating;
    durationMs: number | null;
    enforceExpectedLastReview: boolean;
    expectedLastReviewMs: number | null;
  } | null;
  /** 完成态 stats 拉取代数，防止乱序覆盖 */
  statsFetchGen: number;
  sessionGeneration: number;
  dueLoadGeneration: number;
  navigationGeneration: number;

  setScreen: (screen: FlashcardsScreen) => void;
  applyLaunchPayload: (payload: unknown) => void;
  loadDue: (options?: { silent?: boolean }) => Promise<boolean>;
  /** 跨本地午夜或 FSRS 日切小时时自动刷新到期队列与计数，避免残留前一日桶。 */
  refreshIfDayRolledOver: (now?: Date) => Promise<boolean>;
  startDueSession: (startCardId?: string, scope?: 'queue' | 'single') => void;
  startBatchSession: (cardIds: string[], cards?: ReviewCard[]) => Promise<boolean>;
  /** 将本轮标记「重来」(Again) 的遗忘卡重新组成一轮巩固会话 */
  startAgainCardsSession: () => Promise<boolean>;
  retryBatchSession: () => Promise<void>;
  /**
   * ACR R1-15：复习 session 进行中 append-only 入队。
   * 仅 screen==='session' 时生效；按 id 去重；不重置活动卡或翻面状态。
   * 已完成的 session 可越过新追加队列开头的暂停卡。
   * @returns 实际新加入的卡片数
   */
  appendToQueue: (cards: ReviewCard[]) => number;
  /** 将 ChatAnki Agent 写入的调度状态合并进正在进行的复习 session。 */
  reconcileAgentReviewChange: (
    action: FsrsAgentReviewAction,
    changes: FsrsAgentReviewStateChange[],
  ) => void;
  /** Merge Agent card-content mutations without replacing FSRS state IDs. */
  reconcileAgentCardContent: (cards: ReviewCard[]) => void;
  /**
   * 多窗 / 他端已评分：从本会话队列移除对应卡，避免重复评分。
   * 本窗 logId 回声与 lastReview 匹配的卡不会被移除。
   */
  reconcileExternalRate: (
    cardStateIds: string[],
    options?: {
      logIds?: string[];
      cardLogPairs?: Array<{ cardStateId: string; logId: string }>;
    },
  ) => void;
  flip: () => void;
  loadRatingPreviews: () => Promise<void>;
  rate: (
    rating: FsrsRating,
    answerDurationMs?: number,
    onStateChanged?: (change: 'rated' | 'restored') => void,
  ) => Promise<void>;
  /** 冷启动/刷新/切回后向后端查询窗口内最近一条可撤销评分并填充可撤销态（静默降级） */
  hydrateLastUndoableReview: (windowMs?: number) => Promise<ReviewReceipt | null>;
  undoLastReview: () => Promise<boolean>;
  updateCurrentCard: (
    front: string,
    back: string,
    template?: ReviewEditTemplate | null,
    options?: {
      cardStateId?: string;
      tags?: string[];
      templateFields?: Record<string, string>;
      forceCloze?: boolean;
    },
  ) => Promise<boolean>;
  suspendCurrent: () => Promise<boolean>;
  /** 埋藏当前卡到明天（Anki bury）；可用 resumeLastSuspended 取消。 */
  buryCurrent: () => Promise<boolean>;
  resumeLastSuspended: () => Promise<boolean>;
  /**
   * 跳过当前卡：移到本轮队列末尾稍后再练（纯前端队列操作，不触碰调度状态）。
   * 当前卡已是最后一张可复习卡时仅收起背面。
   */
  skipCurrent: () => void;
  endSession: () => void;
  resetFlip: () => void;
}

/** 完成态：队列非空且下标已越过末尾 */
export function isReviewSessionDone(state: Pick<FsrsReviewState, 'queue' | 'queueIndex' | 'loading'>): boolean {
  return !state.loading && state.queue.length > 0 && state.queueIndex >= state.queue.length;
}

/** 空队列：无卡可练（非完成态） */
export function isReviewSessionEmpty(state: Pick<FsrsReviewState, 'queue' | 'loading'>): boolean {
  return !state.loading && state.queue.length === 0;
}

/** 将间隔毫秒格式化为短文案：`<1m` / `10m` / `3d` / `1.2mo` */
export function formatInterval(intervalMs: number): string {
  if (!Number.isFinite(intervalMs) || intervalMs < 60_000) return '<1m';
  const minutes = Math.round(intervalMs / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.round(intervalMs / 3_600_000);
  if (hours < 24) return `${Math.max(1, hours)}h`;
  const days = Math.round(intervalMs / 86_400_000);
  if (days < 30) return `${Math.max(1, days)}d`;
  const months = intervalMs / (30 * 86_400_000);
  if (months < 10) {
    const rounded = Math.round(months * 10) / 10;
    return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}mo`;
  }
  return `${Math.max(1, Math.round(months))}mo`;
}

function parseLaunchPayload(payload: unknown): FlashcardsLaunchPayload | null {
  if (!payload || typeof payload !== 'object') return null;
  return payload as FlashcardsLaunchPayload;
}

function parseStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((value): value is string => typeof value === 'string');
}

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return Object.fromEntries(entries);
}

function readAliasedValue(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): unknown {
  if (row[camelKey] !== undefined) return row[camelKey];
  return row[snakeKey];
}

function isPersistedId(value: string): boolean {
  const id = value.trim();
  return (
    id.length > 0 &&
    !id.startsWith('anki_synthetic_') &&
    !id.startsWith('chat-batch-')
  );
}

function hasReviewContent(
  card: Pick<ReviewCard, 'front' | 'back' | 'text' | 'extraFields'>,
): boolean {
  return (
    card.front.trim().length > 0 ||
    card.back.trim().length > 0 ||
    (typeof card.text === 'string' && card.text.trim().length > 0) ||
    Object.values(card.extraFields ?? {}).some((value) => value.trim().length > 0)
  );
}

function isHiddenInSession(card: ReviewCard | undefined): boolean {
  return card?.suspended === true || card?.buried === true;
}

function nextReviewableIndex(queue: ReviewCard[], start: number): number {
  let index = Math.max(0, start);
  while (index < queue.length && isHiddenInSession(queue[index])) index += 1;
  return index;
}

/** Preserve the order of ready cards. Only early learning steps wait behind them, soonest first. */
function readyBeforeEarly<T extends ReviewCard>(cards: T[]): T[] {
  const now = Date.now();
  const ready: T[] = [];
  const early: T[] = [];
  for (const card of cards) {
    if (card.learningDueMs != null && card.learningDueMs > now) early.push(card);
    else ready.push(card);
  }
  early.sort((a, b) => a.learningDueMs! - b.learningDueMs!);
  return ready.concat(early);
}

function matchesReviewChange(card: ReviewCard, change: FsrsAgentReviewStateChange): boolean {
  return card.id === change.cardStateId || card.ankiCardId === change.ankiCardId;
}

/** 解析 fsrs_get_due / enqueue states 行 → ReviewCard */
export function mapFsrsRow(row: Record<string, unknown>): ReviewCard | null {
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  if (!isPersistedId(id)) return null;
  const rawAnkiCardId = readAliasedValue(row, 'ankiCardId', 'anki_card_id');
  const ankiCardId = typeof rawAnkiCardId === 'string'
    ? rawAnkiCardId.trim()
    : undefined;
  const text = typeof row.text === 'string' ? row.text : '';
  const front = typeof row.front === 'string' ? row.front : '';
  const back = typeof row.back === 'string' ? row.back : '';
  const rawTemplateId = readAliasedValue(row, 'templateId', 'template_id');
  const templateId = typeof rawTemplateId === 'string'
    ? rawTemplateId.trim() || null
    : rawTemplateId === null
      ? null
      : undefined;
  const rawErrorContent = readAliasedValue(row, 'errorContent', 'error_content');
  const errorContent = typeof rawErrorContent === 'string'
    ? rawErrorContent
    : rawErrorContent === null
      ? null
      : undefined;
  const rawIsErrorCard = readAliasedValue(row, 'isErrorCard', 'is_error_card');
  const rawSuspended = row.suspended;
  const state = readFiniteNumber(row, 'state', 'state');
  const dueMs = readFiniteNumber(row, 'dueMs', 'due_ms');
  const rawLastReviewMs = readAliasedValue(row, 'lastReviewMs', 'last_review_ms');
  let lastReviewMs: number | null | undefined;
  if (rawLastReviewMs === null) lastReviewMs = null;
  else if (typeof rawLastReviewMs === 'number' && Number.isFinite(rawLastReviewMs)) {
    lastReviewMs = rawLastReviewMs;
  } else if (typeof rawLastReviewMs === 'string' && rawLastReviewMs.trim()) {
    const parsed = Number(rawLastReviewMs);
    if (Number.isFinite(parsed)) lastReviewMs = parsed;
  }
  return {
    id,
    ankiCardId,
    front,
    back,
    ...(text ? { text } : {}),
    tags: parseStringArray(row.tags),
    images: parseStringArray(row.images),
    templateId,
    ...(typeof row.sourcePage === 'number' && Number.isSafeInteger(row.sourcePage) && row.sourcePage > 0
      ? { sourcePage: row.sourcePage } : {}),
    extraFields: parseStringRecord(readAliasedValue(row, 'extraFields', 'extra_fields')),
    ...(typeof rawIsErrorCard === 'boolean' ? { isErrorCard: rawIsErrorCard } : {}),
    errorContent,
    ...(typeof rawSuspended === 'boolean' ? { suspended: rawSuspended } : {}),
    ...((state === 1 || state === 3) && dueMs != null && dueMs > Date.now() ? { learningDueMs: dueMs } : {}),
    ...(lastReviewMs !== undefined ? { lastReviewMs } : {}),
  };
}

function isDiagnosticReviewCard(card: ReviewCard): boolean {
  return card.isErrorCard === true;
}

const RECENT_LOCAL_LOG_LIMIT = 32;

function pushRecentLocalLogId(ids: string[], logId: string): string[] {
  const next = ids.filter((id) => id !== logId);
  next.push(logId);
  if (next.length > RECENT_LOCAL_LOG_LIMIT) {
    return next.slice(next.length - RECENT_LOCAL_LOG_LIMIT);
  }
  return next;
}

function mergeReviewContent(mapped: ReviewCard, content: ReviewCard | undefined, hasStoredCard: boolean): ReviewCard {
  if (!content || typeof content !== 'object') return mapped;
  const row = content as unknown as Record<string, unknown>;
  // Chat holds a snapshot from generation time. A joined library row may have
  // been edited since then. Never mix a different template or stale Cloze text into it.
  const stored = hasStoredCard && hasReviewContent(mapped);
  const rawTemplateId = readAliasedValue(row, 'templateId', 'template_id');
  if (stored && mapped.templateId !== undefined && rawTemplateId !== undefined && rawTemplateId !== mapped.templateId) {
    return mapped;
  }
  const next: ReviewCard = { ...mapped };
  if ((!stored || (!mapped.front.trim() && !mapped.text)) && typeof row.front === 'string' && row.front.trim()) next.front = row.front;
  if ((!stored || (!mapped.back.trim() && !mapped.text)) && typeof row.back === 'string' && row.back.trim()) next.back = row.back;
  if (!stored && typeof row.text === 'string') next.text = row.text;
  if ((!stored || !mapped.tags) && Array.isArray(row.tags)) next.tags = parseStringArray(row.tags);
  if ((!stored || !mapped.images) && Array.isArray(row.images)) {
    const mergedImages = parseStringArray(row.images);
    if (mergedImages.length > 0 || !next.images || next.images.length === 0) {
      next.images = mergedImages;
    }
  }

  if ((!stored || mapped.templateId === undefined) && (typeof rawTemplateId === 'string' || rawTemplateId === null)) {
    next.templateId = typeof rawTemplateId === 'string'
      ? rawTemplateId.trim() || null
      : null;
  }
  const rawExtraFields = readAliasedValue(row, 'extraFields', 'extra_fields');
  if ((!stored || !mapped.extraFields) && rawExtraFields && typeof rawExtraFields === 'object' && !Array.isArray(rawExtraFields)) {
    next.extraFields = parseStringRecord(rawExtraFields);
  }
  if (stored) return next;
  const rawIsErrorCard = readAliasedValue(row, 'isErrorCard', 'is_error_card');
  if (typeof rawIsErrorCard === 'boolean') next.isErrorCard = rawIsErrorCard;
  const rawErrorContent = readAliasedValue(row, 'errorContent', 'error_content');
  if (typeof rawErrorContent === 'string') next.errorContent = rawErrorContent;
  else if (rawErrorContent === null) next.errorContent = null;
  return next;
}

function reviewContentAnkiId(card: ReviewCard): string {
  const row = card as unknown as Record<string, unknown>;
  const raw = readAliasedValue(row, 'ankiCardId', 'anki_card_id');
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return typeof row.id === 'string' ? row.id.trim() : '';
}

export const DUE_BATCH_LIMIT = 50;

async function fetchDueFromBackend(): Promise<ReviewCard[]> {
  const result = await invoke<unknown>('fsrs_get_due', { limit: DUE_BATCH_LIMIT });
  if (!Array.isArray(result)) {
    throw new Error(i18n.t('flashcards:today.errors.invalidResponse'));
  }
  const cards: ReviewCard[] = [];
  for (const item of result) {
    if (!item || typeof item !== 'object') continue;
    const mapped = mapFsrsRow(item as Record<string, unknown>);
    if (mapped) cards.push(mapped);
  }
  return cards;
}

interface SessionSchedulerConfig {
  dailyNewLimit: number | null;
  learnAheadMinutes: number;
  maxAnswerMs: number;
  dayRolloverHour: number;
}

async function fetchSessionConfig(): Promise<SessionSchedulerConfig> {
  // No confirmed setting: wait until learning cards are actually due.
  const config: SessionSchedulerConfig = {
    dailyNewLimit: null,
    learnAheadMinutes: 0,
    maxAnswerMs: MAX_ANSWER_DURATION_MS,
    dayRolloverHour: DEFAULT_FSRS_DAY_ROLLOVER_HOUR,
  };
  try {
    const result = await invoke<Record<string, unknown>>('fsrs_get_scheduler_config');
    config.dailyNewLimit = parseSchedulerConfig(result)?.newPerDay ?? null;
    const minutes = result?.learnAheadMinutes ?? result?.learn_ahead_minutes;
    if (typeof minutes === 'number' && Number.isInteger(minutes) && minutes >= 0 && minutes <= 60) {
      config.learnAheadMinutes = minutes;
    }
    const seconds = result?.maxAnswerSeconds ?? result?.max_answer_seconds;
    if (typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600) {
      config.maxAnswerMs = seconds * 1000;
    }
    const rollover = result?.dayRolloverHour ?? result?.day_rollover_hour;
    if (typeof rollover === 'number' && Number.isInteger(rollover) && rollover >= 0 && rollover <= 23) {
      config.dayRolloverHour = rollover;
    }
  } catch { /* Older backends may not expose scheduler configuration. */ }
  return config;
}

function readCount(row: Record<string, unknown>, camelKey: string, snakeKey: string): number | null {
  const raw = row[camelKey] !== undefined ? row[camelKey] : row[snakeKey];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return null;
}

function parseFsrsStats(raw: unknown): FsrsStats | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const total = readCount(row, 'total', 'total');
  const due = readCount(row, 'due', 'due_count');
  const dueReview = readCount(row, 'dueReview', 'due_review');
  const dueLearning = readCount(row, 'dueLearning', 'due_learning');
  const dueNew = readCount(row, 'dueNew', 'due_new');
  const newCount = readCount(row, 'newCount', 'new_count');
  const learning = readCount(row, 'learning', 'learning');
  const review = readCount(row, 'review', 'review');
  const relearning = readCount(row, 'relearning', 'relearning');
  const suspended = readCount(row, 'suspended', 'suspended');
  const reviewsToday = readCount(row, 'reviewsToday', 'reviews_today');
  const currentStreak = readCount(row, 'currentStreak', 'current_streak');
  const backlog = readCount(row, 'backlog', 'backlog');
  const backlogReview = readCount(row, 'backlogReview', 'backlog_review');
  const backlogNew = readCount(row, 'backlogNew', 'backlog_new');
  const learningWaiting = readCount(row, 'learningWaiting', 'learning_waiting');
  if (
    total == null || due == null || newCount == null || learning == null
    || review == null || relearning == null || suspended == null || reviewsToday == null
  ) {
    return null;
  }
  return {
    total,
    due,
    ...(dueReview != null ? { dueReview } : {}),
    ...(dueLearning != null ? { dueLearning } : {}),
    ...(dueNew != null ? { dueNew } : {}),
    newCount,
    learning,
    review,
    relearning,
    suspended,
    reviewsToday,
    ...(currentStreak != null ? { currentStreak } : {}),
    ...(backlog != null ? { backlog } : {}),
    ...(backlogReview != null ? { backlogReview } : {}),
    ...(backlogNew != null ? { backlogNew } : {}),
    ...(learningWaiting != null ? { learningWaiting } : {}),
  };
}

function parseDueTotalFromStats(result: unknown): number | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  return readCount(result as Record<string, unknown>, 'due', 'due_count');
}

async function fetchDueStats(includeStreak = false): Promise<unknown> {
  try {
    return includeStreak
      ? await invoke<unknown>('fsrs_get_stats', { includeStreak: true })
      : await invoke<unknown>('fsrs_get_stats');
  } catch {
    return null;
  }
}

async function fetchDueTotalFromStats(): Promise<number | null> {
  return parseDueTotalFromStats(await fetchDueStats());
}

function readFiniteNumber(row: Record<string, unknown>, camelKey: string, snakeKey: string): number | null {
  const raw = readAliasedValue(row, camelKey, snakeKey);
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseRatingPreviews(result: unknown): RatingPreviews | null {
  if (!result || typeof result !== 'object') return null;
  const root = result as Record<string, unknown>;
  const source =
    (root.previews && typeof root.previews === 'object' ? root.previews : null)
    ?? (root.intervals && typeof root.intervals === 'object' ? root.intervals : null)
    ?? root;

  const previews: RatingPreviews = {};
  const ingest = (rating: FsrsRating, row: Record<string, unknown>) => {
    const dueMs = readFiniteNumber(row, 'dueMs', 'due_ms');
    const scheduledDays = readFiniteNumber(row, 'scheduledDays', 'scheduled_days');
    let intervalMs = readFiniteNumber(row, 'intervalMs', 'interval_ms');
    if (intervalMs == null && dueMs != null) {
      intervalMs = Math.max(0, dueMs - Date.now());
    }
    if (dueMs == null || scheduledDays == null || intervalMs == null) return;
    previews[rating] = { dueMs, scheduledDays, intervalMs };
  };

  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const ratingRaw = readAliasedValue(row, 'rating', 'rating');
      const rating = typeof ratingRaw === 'number' ? ratingRaw : Number(ratingRaw);
      if (rating === 1 || rating === 2 || rating === 3 || rating === 4) {
        ingest(rating, row);
      }
    }
  } else if (source && typeof source === 'object') {
    for (const key of ['1', '2', '3', '4'] as const) {
      const rating = Number(key) as FsrsRating;
      const entry = (source as Record<string, unknown>)[key]
        ?? (source as Record<string, unknown>)[rating];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        ingest(rating, entry as Record<string, unknown>);
      }
    }
  }

  return Object.keys(previews).length > 0 ? previews : null;
}

/**
 * 批次入口：先 enqueue（anki_card_id → fsrs state），再用返回的 state.id 作为评分 id。
 * 联表返回的卡片包含卡库最新正文。旧版仅返回调度状态时由调用方补足卡片。
 */
async function enqueueBatchForReview(
  ankiCardIds: string[],
  contentByAnkiId?: Map<string, ReviewCard>,
): Promise<ReviewCard[]> {
  if (ankiCardIds.length === 0) return [];
  const result = await invoke<unknown>('fsrs_enqueue_cards', { ankiCardIds });
  if (!result || typeof result !== 'object') {
    throw new Error(i18n.t('flashcards:session.errors.invalidEnqueueResponse'));
  }
  const response = result as { states?: unknown; reviewCards?: unknown };
  const stateRows = Array.isArray(response.states)
    ? response.states as Array<Record<string, unknown>>
    : null;
  const reviewRows = Array.isArray(response.reviewCards)
    ? response.reviewCards as Array<Record<string, unknown>>
    : null;
  const states = reviewRows ?? stateRows;
  if (!states) {
    throw new Error(i18n.t('flashcards:session.errors.invalidEnqueueResponse'));
  }
  if (states.length === 0) {
    throw new Error(i18n.t('flashcards:session.errors.emptyEnqueueResponse'));
  }

  // Pair by state ID. A null lastReviewMs means never rated and must still
  // participate in the optimistic check on the first fsrs_rate call.
  const schedulingByStateId = new Map<string, Record<string, unknown>>();
  for (const row of stateRows ?? []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    if (typeof row.id === 'string' && row.id.trim()) {
      schedulingByStateId.set(row.id.trim(), row);
    }
  }

  const requestedIds = new Set(ankiCardIds);
  const returnedIds = new Set<string>();
  const cards: ReviewCard[] = [];
  for (const row of states) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(i18n.t('flashcards:session.errors.invalidReviewState'));
    }
    const stateId = typeof row.id === 'string' ? row.id.trim() : '';
    const scheduling = schedulingByStateId.get(stateId);
    const lastReviewMs = scheduling && readAliasedValue(scheduling, 'lastReviewMs', 'last_review_ms');
    const mapped = mapFsrsRow({
      ...row,
      ...(scheduling ? {
        state: scheduling.state ?? row.state,
        dueMs: readAliasedValue(scheduling, 'dueMs', 'due_ms') ?? row.dueMs,
      } : {}),
      ...(typeof scheduling?.suspended === 'boolean' ? { suspended: scheduling.suspended } : {}),
      ...(lastReviewMs !== undefined ? { lastReviewMs } : {}),
    });
    if (!mapped || !mapped.ankiCardId || !isPersistedId(mapped.ankiCardId)) {
      throw new Error(i18n.t('flashcards:session.errors.invalidReviewState'));
    }
    if (!requestedIds.has(mapped.ankiCardId) || returnedIds.has(mapped.ankiCardId)) {
      throw new Error(i18n.t('flashcards:session.errors.mismatchedReviewStates'));
    }
    const content = contentByAnkiId?.get(mapped.ankiCardId);
    const card = mergeReviewContent(mapped, content, reviewRows !== null && scheduling !== undefined);
    if (!hasReviewContent(card)) {
      throw new Error(i18n.t('flashcards:session.errors.reviewContentUnavailable', {
        cardId: mapped.ankiCardId,
      }));
    }
    returnedIds.add(mapped.ankiCardId);
    cards.push(card);
  }
  if (returnedIds.size !== requestedIds.size) {
    throw new Error(i18n.t('flashcards:session.errors.incompleteEnqueueResponse'));
  }
  return cards;
}

function structuredErrorDetails(error: unknown): Record<string, unknown> | null {
  let payload = error;
  const serialized = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : null;
  if (serialized) {
    try {
      payload = JSON.parse(serialized) as unknown;
    } catch {
      // Plain backend messages continue through the existing fallback path.
    }
  }
  if (!payload || typeof payload !== 'object') return null;
  const details = (payload as Record<string, unknown>).details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  return details as Record<string, unknown>;
}

function localizeFsrsBackendMessage(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return trimmed;
  // Match both legacy English and zh conflict copy from undo_last_review.
  if (
    /review log is stale/i.test(trimmed)
    || trimmed.includes('已不是最近一次评分')
    || trimmed.includes('复习记录已过期')
  ) {
    return i18n.t('flashcards:session.errors.undoStale');
  }
  return trimmed;
}

function errorMessage(error: unknown, fallback: string): string {
  if (structuredErrorDetails(error)?.errorCode === FSRS_DIAGNOSTIC_CARD_NOT_REVIEWABLE) {
    return i18n.t('flashcards:session.errors.diagnosticCardNotReviewable');
  }
  if (error instanceof Error && error.message.trim()) {
    return localizeFsrsBackendMessage(error.message);
  }
  if (typeof error === 'string' && error.trim()) {
    return localizeFsrsBackendMessage(error);
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) {
      return localizeFsrsBackendMessage(message);
    }
  }
  return fallback;
}

type StoreSet = (
  partial: Partial<FsrsReviewState> | ((state: FsrsReviewState) => Partial<FsrsReviewState>),
) => void;
type StoreGet = () => FsrsReviewState;

/** 暂停 / 埋藏当前卡：后端写入成功后在本轮队列内隐藏，并记下可撤回的回执。 */
async function hideCurrentCard(
  set: StoreSet,
  get: StoreGet,
  kind: 'suspend' | 'bury',
): Promise<boolean> {
  const sessionGeneration = get().sessionGeneration;
  const { queue, queueIndex, ratingBusy } = get();
  if (ratingBusy) return false;
  const current = queue[queueIndex];
  if (!current) return false;

  set({ ratingBusy: true, error: null, errorKind: null });
  try {
    const result = await invoke<unknown>(kind === 'bury' ? 'fsrs_bury_card' : 'fsrs_suspend_card', {
      cardStateId: current.id,
    });
    if (get().sessionGeneration !== sessionGeneration) {
      emitDueRefresh();
      return false;
    }
    if (!result || typeof result !== 'object') {
      throw new Error(i18n.t('flashcards:session.errors.invalidSuspendResponse'));
    }
    const resultRow = result as Record<string, unknown>;
    const state = resultRow.state;
    const stateId = state && typeof state === 'object'
      ? (state as Record<string, unknown>).id
      : undefined;
    if (stateId !== current.id || typeof resultRow.changed !== 'boolean') {
      throw new Error(i18n.t('flashcards:session.errors.mismatchedSuspendResponse'));
    }
    set((state) => {
      // await 期间队列可能被外部 reconcile 调整；按 id 定位而不是沿用旧下标
      const liveIndex = state.queue.findIndex((card) => card.id === current.id);
      const baseIndex = liveIndex >= 0 ? liveIndex : Math.min(queueIndex, state.queue.length);
      const queue = state.queue.map((card) => (
        card.id !== current.id
          ? card
          : kind === 'bury' ? { ...card, buried: true } : { ...card, suspended: true }
      ));
      return {
        queue,
        queueIndex: nextReviewableIndex(queue, baseIndex + (liveIndex >= 0 ? 1 : 0)),
        flipped: false,
        flippedAtMs: null,
        ratingBusy: false,
        lastRated: null,
        ratingPreviews: null,
        lastSuspended: resultRow.changed
          ? {
            cardStateId: current.id,
            queueIndex: baseIndex,
            ...(kind === 'bury' ? { reason: 'bury' as const } : {}),
          }
          : null,
        error: null,
        errorKind: null,
      };
    });
    emitDueRefresh();
    return true;
  } catch (error) {
    if (get().sessionGeneration !== sessionGeneration) return false;
    set({
      ratingBusy: false,
      error: errorMessage(error, i18n.t('flashcards:session.errors.suspendFailed')),
      errorKind: 'suspend',
    });
    return false;
  } finally {
    if (get().sessionGeneration === sessionGeneration) flushPendingExternalRates();
  }
}

let latestPreviewRequest = 0;

export const useFsrsReviewStore = create<FsrsReviewState>((set, get) => ({
  screen: 'today',
  sessionMode: null,
  dayRolloverHour: DEFAULT_FSRS_DAY_ROLLOVER_HOUR,
  dueDateKey: null,
  dueLogicalDayKey: null,
  dueTimezoneOffset: null,
  learnAheadMinutes: LEARNING_STEP_REQUEUE_WINDOW_MS / 60_000,
  maxAnswerMs: MAX_ANSWER_DURATION_MS,
  dueCards: [],
  dueTotal: 0,
  dueStats: null,
  dailyNewLimit: null,
  queue: [],
  queueIndex: 0,
  flipped: false,
  flippedAtMs: null,
  loading: false,
  ratingBusy: false,
  error: null,
  errorKind: null,
  lastRated: null,
  lastReview: null,
  reviewHistory: [],
  lastSuspended: null,
  retryBatchRequest: null,
  sessionRatedCount: 0,
  sessionAgainCount: 0,
  sessionAgainCardIds: [],
  sessionRatingCounts: emptyRatingCounts(),
  sessionStreak: 0,
  sessionBestStreak: 0,
  sessionStartedAtMs: null,
  remainingDueAfterSession: null,
  ratingPreviews: null,
  lastSchedule: null,
  recentLocalLogIds: [],
  pendingExternalRateIds: [],
  pendingExternalRatePairs: [],
  pendingRateOp: null,
  statsFetchGen: 0,
  sessionGeneration: 0,
  dueLoadGeneration: 0,
  navigationGeneration: 0,

  setScreen: (screen) => {
    // Deep links and search can navigate without the review screen's exit button.
    if (get().screen === 'session' && screen !== 'session') get().endSession();
    // An explicit navigation supersedes a pending launch, even if the learner
    // returns to the same tab. The background count refresh can still finish.
    set(state => ({ screen, navigationGeneration: state.navigationGeneration + 1 }));
  },

  applyLaunchPayload: (payload) => {
    const parsed = parseLaunchPayload(payload);
    if (!parsed) return;
    if (parsed.screen === 'session' && parsed.mode === 'batch' && Array.isArray(parsed.cardIds)) {
      void get().startBatchSession(
        parsed.cardIds,
        Array.isArray(parsed.cards) ? parsed.cards : undefined,
      );
      return;
    }
    if (parsed.screen === 'session' && parsed.mode === 'due') {
      const { screen: origin, navigationGeneration } = get();
      void get()
        .loadDue()
        .then((loaded) => {
          const current = get();
          if (loaded && current.screen === origin && current.navigationGeneration === navigationGeneration) {
            current.startDueSession();
          }
        });
      return;
    }
    if (parsed.screen && parsed.screen !== 'session') {
      get().setScreen(parsed.screen);
    }
  },

  loadDue: async (options) => {
    const fetchStartedAt = new Date();
    const timezoneOffset = fetchStartedAt.getTimezoneOffset();
    const {
      dueTotal: previousDueTotal,
      dueDateKey: previousDueDateKey,
      dueLogicalDayKey: previousDueLogicalDayKey,
      sessionGeneration,
    } = get();
    const dueLoadGeneration = get().dueLoadGeneration + 1;
    const isCurrent = () => get().sessionGeneration === sessionGeneration
      && get().dueLoadGeneration === dueLoadGeneration;
    set({ dueLoadGeneration, loading: !options?.silent, error: null, errorKind: null });
    try {
      const [fromBackend, rawStats, sessionConfig] = await Promise.all([
        fetchDueFromBackend(),
        fetchDueStats(get().screen === 'today'),
        fetchSessionConfig(),
      ]);
      const dueTotal = parseDueTotalFromStats(rawStats);
      // stats 失败时：仅在同一本地/逻辑日内且本批打满上限时保留上次诚实总数，
      // 跨午夜或跨日切边界后绝不把昨日计数带入新的一天。
      if (!isCurrent()) return false;
      const rolloverHour = sanitizeRolloverHour(sessionConfig.dayRolloverHour);
      // A foreground launch owns its loading state. Re-read a batch that
      // straddled a day boundary instead of launching yesterday's questions.
      const now = new Date();
      if (timezoneOffset !== now.getTimezoneOffset()
        || formatLocalDateKey(fetchStartedAt) !== formatLocalDateKey(now)
        || formatLogicalDateKey(fetchStartedAt, rolloverHour) !== formatLogicalDateKey(now, rolloverHour)) {
        return get().loadDue(options);
      }
      const loadedDateKey = formatLocalDateKey(fetchStartedAt);
      const loadedLogicalDayKey = formatLogicalDateKey(fetchStartedAt, rolloverHour);
      const sameDay = previousDueDateKey === loadedDateKey
        && get().dueTimezoneOffset === timezoneOffset
        && previousDueLogicalDayKey === loadedLogicalDayKey;
      let resolvedTotal = dueTotal ?? fromBackend.length;
      if (
        sameDay
        && dueTotal == null
        && fromBackend.length >= DUE_BATCH_LIMIT
        && previousDueTotal > fromBackend.length
      ) {
        resolvedTotal = previousDueTotal;
      }
      set({
        dueCards: fromBackend,
        learnAheadMinutes: sessionConfig.learnAheadMinutes,
        maxAnswerMs: sessionConfig.maxAnswerMs,
        dayRolloverHour: rolloverHour,
        dueDateKey: loadedDateKey,
        dueLogicalDayKey: loadedLogicalDayKey,
        dueTimezoneOffset: timezoneOffset,
        dueTotal: resolvedTotal,
        dueStats: parseFsrsStats(rawStats),
        dailyNewLimit: sessionConfig.dailyNewLimit,
        loading: false,
      });
      scheduleFsrsDayRolloverTimer(rolloverHour);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      set({
        dueCards: [],
        dueTotal: 0,
        dueStats: null,
        loading: false,
        error: errorMessage(error, i18n.t('flashcards:today.loadFailed')),
        errorKind: 'prepare',
      });
      return false;
    }
  },

  refreshIfDayRolledOver: async (now: Date = new Date()) => {
    const state = get();
    const rolloverHour = sanitizeRolloverHour(state.dayRolloverHour);
    const currentDateKey = formatLocalDateKey(now);
    const currentLogicalDayKey = formatLogicalDateKey(now, rolloverHour);
    const calendarChanged = state.dueDateKey !== null && state.dueDateKey !== currentDateKey;
    const logicalChanged =
      state.dueLogicalDayKey !== null && state.dueLogicalDayKey !== currentLogicalDayKey;
    const timezoneChanged = state.dueTimezoneOffset !== null && state.dueTimezoneOffset !== now.getTimezoneOffset();
    if (!calendarChanged && !logicalChanged && !timezoneChanged) return false;
    // Do not invalidate Continue or an explicit due launch while its caller is
    // awaiting loadDue(). Batch preparation has a separate request lifecycle.
    if (state.loading && !state.retryBatchRequest) return false;
    if (inFlightDayRolloverRefresh) return inFlightDayRolloverRefresh;

    const task = (async (): Promise<boolean> => {
      const dueLoadGeneration = get().dueLoadGeneration + 1;
      set({ dueLoadGeneration });
      try {
        const [fromBackend, rawStats, sessionConfig] = await Promise.all([
          fetchDueFromBackend(),
          fetchDueStats(get().screen === 'today'),
          fetchSessionConfig(),
        ]);
        const dueTotal = parseDueTotalFromStats(rawStats);
        if (get().dueLoadGeneration !== dueLoadGeneration) return false;
        const nextRolloverHour = sanitizeRolloverHour(sessionConfig.dayRolloverHour);
        const refreshedDateKey = formatLocalDateKey(now);
        const refreshedLogicalDayKey = formatLogicalDateKey(now, nextRolloverHour);
        const resolvedTotal = dueTotal ?? fromBackend.length;
        const live = get();
        const inSession = live.screen === 'session';
        const sessionDone = inSession && live.queue.length > 0 && live.queueIndex >= live.queue.length;

        set({
          dueCards: fromBackend,
          dueTotal: resolvedTotal,
          dueStats: parseFsrsStats(rawStats),
          dailyNewLimit: sessionConfig.dailyNewLimit,
          learnAheadMinutes: sessionConfig.learnAheadMinutes,
          maxAnswerMs: sessionConfig.maxAnswerMs,
          dayRolloverHour: nextRolloverHour,
          dueDateKey: refreshedDateKey,
          dueLogicalDayKey: refreshedLogicalDayKey,
          dueTimezoneOffset: now.getTimezoneOffset(),
          ...(inSession
            ? (sessionDone ? { remainingDueAfterSession: resolvedTotal } : {})
            : { loading: false, error: null, errorKind: null }),
        });
        scheduleFsrsDayRolloverTimer(nextRolloverHour);
        emitDueRefresh();
        return true;
      } catch {
        // 后台跨午夜刷新失败时保留现有卡片/计数并维持旧 dateKey，等待下次聚焦重试，绝不错误清零
        scheduleFsrsDayRolloverTimer(rolloverHour);
        return false;
      } finally {
        if (inFlightDayRolloverRefresh === task) {
          inFlightDayRolloverRefresh = null;
        }
      }
    })();

    inFlightDayRolloverRefresh = task;
    return task;
  },

  startDueSession: (startCardId, scope = 'queue') => {
    const { dueCards, error } = get();
    if (error) return;
    const targetId = typeof startCardId === 'string' ? startCardId.trim() : '';
    const target = targetId ? dueCards.find((card) => card.id === targetId || card.ankiCardId === targetId) : undefined;
    if (scope === 'single' && !target) return;
    set((state) => ({
      sessionGeneration: state.sessionGeneration + 1,
      statsFetchGen: state.statsFetchGen + 1,
      ratingBusy: false,
      loading: false,
    }));
    if (dueCards.length === 0) {
      // 无到期卡时不要进入假完成会话
      set({
        screen: 'today',
        sessionMode: null,
        queue: [],
        queueIndex: 0,
        flipped: false,
        flippedAtMs: null,
        lastRated: null,
        lastReview: null,
        reviewHistory: [],
        lastSuspended: null,
        sessionRatedCount: 0,
        sessionAgainCount: 0,
        sessionAgainCardIds: [],
        sessionRatingCounts: emptyRatingCounts(),
        sessionStreak: 0,
        sessionBestStreak: 0,
        sessionStartedAtMs: null,
        remainingDueAfterSession: null,
        ratingPreviews: null,
        lastSchedule: null,
        pendingExternalRateIds: [],
        pendingExternalRatePairs: [],
        pendingRateOp: null,
        error: null,
        errorKind: null,
        retryBatchRequest: null,
      });
      return;
    }
    const orderedDue = !target ? dueCards : scope === 'single'
      ? [target]
      : [target, ...dueCards.filter((card) => card !== target)];
    set({
      queue: orderedDue,
      queueIndex: nextReviewableIndex(orderedDue, 0),
      // A single-card batch must not replenish itself from the global due queue.
      sessionMode: scope === 'single' ? 'batch' : 'due',
      flipped: false,
      flippedAtMs: null,
      lastRated: null,
      lastReview: null,
      reviewHistory: [],
      lastSuspended: null,
      sessionRatedCount: 0,
      sessionAgainCount: 0,
      sessionAgainCardIds: [],
      sessionRatingCounts: emptyRatingCounts(),
      sessionStreak: 0,
      sessionBestStreak: 0,
      sessionStartedAtMs: Date.now(),
      remainingDueAfterSession: null,
      ratingPreviews: null,
      lastSchedule: null,
      pendingExternalRateIds: [],
      pendingExternalRatePairs: [],
      pendingRateOp: null,
      screen: 'session',
      error: null,
      errorKind: null,
      retryBatchRequest: null,
    });
  },

  startBatchSession: async (cardIds, cards) => {
    const sessionGeneration = get().sessionGeneration + 1;
    const ankiIds = [
      ...new Set(
        cardIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim()),
      ),
    ];
    const request: BatchReviewRequest = {
      cardIds: [...ankiIds],
      ...(cards && cards.length > 0 ? { cards: [...cards] } : {}),
    };
    set({
      loading: true,
      error: null,
      errorKind: null,
      screen: 'session',
      sessionMode: 'batch',
      sessionGeneration,
      statsFetchGen: get().statsFetchGen + 1,
      ratingBusy: false,
      queue: [],
      queueIndex: 0,
      flipped: false,
      flippedAtMs: null,
      lastReview: null,
      reviewHistory: [],
      lastSuspended: null,
      sessionRatedCount: 0,
      sessionAgainCount: 0,
      sessionAgainCardIds: [],
      sessionRatingCounts: emptyRatingCounts(),
      sessionStreak: 0,
      sessionBestStreak: 0,
      sessionStartedAtMs: null,
      remainingDueAfterSession: null,
      ratingPreviews: null,
      lastSchedule: null,
      pendingExternalRateIds: [],
      pendingExternalRatePairs: [],
      pendingRateOp: null,
      retryBatchRequest: request,
    });

    try {
      if (ankiIds.length === 0) {
        throw new Error(i18n.t('flashcards:session.errors.noValidCardIds'));
      }
      if (ankiIds.some((id) => !isPersistedId(id))) {
        throw new Error(i18n.t('flashcards:session.errors.persistedCardIdsOnly'));
      }
      const contentByAnkiId =
        cards && cards.length > 0
          ? new Map(
              cards.map((card) => [reviewContentAnkiId(card), card] as const),
            )
          : undefined;

      const cardsToReview = await enqueueBatchForReview(ankiIds, contentByAnkiId);
      if (get().sessionGeneration !== sessionGeneration) return false;
      const sessionConfig = await fetchSessionConfig();
      if (get().sessionGeneration !== sessionGeneration) return false;
      const enqueued = readyBeforeEarly(cardsToReview);
      set({
        queue: enqueued,
        learnAheadMinutes: sessionConfig.learnAheadMinutes,
        maxAnswerMs: sessionConfig.maxAnswerMs,
        queueIndex: nextReviewableIndex(enqueued, 0),
        flipped: false,
        flippedAtMs: null,
        lastRated: null,
        lastReview: null,
        reviewHistory: [],
        lastSuspended: null,
        sessionRatedCount: 0,
        sessionAgainCount: 0,
        sessionAgainCardIds: [],
        sessionRatingCounts: emptyRatingCounts(),
        sessionStreak: 0,
        sessionBestStreak: 0,
        sessionStartedAtMs: Date.now(),
        remainingDueAfterSession: null,
        ratingPreviews: null,
        lastSchedule: null,
        loading: false,
        error: null,
        errorKind: null,
        retryBatchRequest: null,
      });
      return true;
    } catch (error) {
      if (get().sessionGeneration !== sessionGeneration) return false;
      set({
        queue: [],
        queueIndex: 0,
        flipped: false,
        flippedAtMs: null,
        loading: false,
        error: errorMessage(error, i18n.t('flashcards:session.prepareFailed')),
        errorKind: 'prepare',
        retryBatchRequest: request,
      });
      return false;
    }
  },

  startAgainCardsSession: async () => {
    const { queue, sessionAgainCardIds } = get();
    if (sessionAgainCardIds.length === 0) return false;
    const byId = new Map(queue.map((card) => [card.id, card] as const));
    const againCards = sessionAgainCardIds
      .map((id) => byId.get(id))
      .filter((card): card is ReviewCard => Boolean(card) && !isHiddenInSession(card));
    if (againCards.length === 0) return false;

    const ankiIds = againCards
      .map((card) => card.ankiCardId?.trim() ?? '')
      .filter((id) => isPersistedId(id));
    if (ankiIds.length === againCards.length) {
      return get().startBatchSession(ankiIds, againCards);
    }

    const nextQueue = againCards.map((card) => ({
      ...card,
      learningDueMs: null,
      unconfirmedRating: undefined,
    }));
    set((state) => ({
      sessionGeneration: state.sessionGeneration + 1,
      statsFetchGen: state.statsFetchGen + 1,
      screen: 'session',
      sessionMode: 'batch',
      queue: nextQueue,
      queueIndex: nextReviewableIndex(nextQueue, 0),
      flipped: false,
      flippedAtMs: null,
      loading: false,
      ratingBusy: false,
      lastRated: null,
      lastReview: null,
      reviewHistory: [],
      lastSuspended: null,
      sessionRatedCount: 0,
      sessionAgainCount: 0,
      sessionAgainCardIds: [],
      sessionRatingCounts: emptyRatingCounts(),
      sessionStreak: 0,
      sessionBestStreak: 0,
      sessionStartedAtMs: Date.now(),
      remainingDueAfterSession: null,
      ratingPreviews: null,
      lastSchedule: null,
      pendingExternalRateIds: [],
      pendingExternalRatePairs: [],
      pendingRateOp: null,
      error: null,
      errorKind: null,
      retryBatchRequest: null,
    }));
    return true;
  },

  retryBatchSession: async () => {
    const request = get().retryBatchRequest;
    if (!request) return;
    await get().startBatchSession(request.cardIds, request.cards);
  },

  /**
   * ACR R1-15：session 中 append-only 入队（铁律：不重置活动卡 / flipped）。
   * 见 docs/dev/acr/DESIGN.md §5.4。
   */
  appendToQueue: (cards) => {
    const state = get();
    if (state.screen !== 'session') return 0;
    if (!Array.isArray(cards) || cards.length === 0) return 0;

    const existing = new Set(state.queue.map((c) => c.id));
    const toAdd: ReviewCard[] = [];
    for (const card of cards) {
      if (!card || typeof card.id !== 'string' || !card.id) continue;
      if (isDiagnosticReviewCard(card)) continue;
      if (existing.has(card.id)) continue;
      existing.add(card.id);
      toAdd.push(card);
    }
    if (toAdd.length === 0) return 0;

    const queue = [...state.queue, ...toAdd];
    set({
      queue,
      // A completed session has no current card to preserve. If newly appended
      // cards begin with suspended rows, advance to the first reviewable row.
      queueIndex: state.queueIndex >= state.queue.length
        ? nextReviewableIndex(queue, state.queueIndex)
        : state.queueIndex,
    });
    return toAdd.length;
  },

  reconcileAgentReviewChange: (action, changes) => {
    if (changes.length === 0) return;
    set((state) => {
      if (state.screen !== 'session') return state;

      const affected = state.queue
        .map((card, index) => {
          const change = changes.find((item) => matchesReviewChange(card, item));
          return change ? { card, change, index } : null;
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
      if (affected.length === 0) return state;

      let queue = state.queue.map((card) => {
        const change = changes.find((item) => matchesReviewChange(card, item));
        return change ? { ...card, suspended: change.suspended } : card;
      });
      const reopened = new Set<string>();
      let queueIndex = state.queueIndex;
      let flipped = state.flipped;
      let lastRated = state.lastRated;
      // 外部（Agent）动过的卡，其本窗撤销回执已过期：整体从撤销栈剔除
      let reviewHistory = state.reviewHistory;
      let lastSuspended = state.lastSuspended;

      for (const { card, change, index } of affected) {
        const wasSuspended = card.suspended === true;
        const affectsLastReview = reviewHistory.some(
          (receipt) => receipt.cardStateId === change.cardStateId,
        );
        const affectsLastSuspended = lastSuspended?.cardStateId === change.cardStateId;

        if (action === 'undo_last_review') {
          if (!isHiddenInSession(queue[index]) && index <= state.queueIndex) {
            if (index < state.queueIndex) reopened.add(card.id);
            flipped = false;
            lastRated = null;
          }
          if (affectsLastReview) {
            reviewHistory = reviewHistory.filter(
              (receipt) => receipt.cardStateId !== change.cardStateId,
            );
            lastRated = null;
          }
          continue;
        }

        if (affectsLastReview) {
          reviewHistory = reviewHistory.filter(
            (receipt) => receipt.cardStateId !== change.cardStateId,
          );
          lastRated = null;
        }
        if (change.suspended) {
          if (index === queueIndex) {
            queueIndex = nextReviewableIndex(queue, index + 1);
            flipped = false;
            lastRated = null;
            lastSuspended = { cardStateId: change.cardStateId, queueIndex: index };
          }
        } else {
          if (affectsLastSuspended) lastSuspended = null;
          const isDue = typeof change.dueMs !== 'number' || change.dueMs <= Date.now();
          if (wasSuspended && isDue && index < state.queueIndex && !isHiddenInSession(queue[index])) {
            reopened.add(card.id);
            flipped = false;
            lastRated = null;
          }
        }
      }

      // Bring back only affected questions. Rewinding the cursor over the
      // completed prefix would offer all intervening ratings a second time.
      if (reopened.size > 0) {
        const prefix = queue.slice(0, state.queueIndex);
        const completed = prefix.filter(card => !reopened.has(card.id));
        queue = [...completed, ...prefix.filter(card => reopened.has(card.id)), ...queue.slice(state.queueIndex)];
        queueIndex = completed.length;
      }
      queueIndex = nextReviewableIndex(queue, queueIndex);
      return {
        queue,
        queueIndex,
        flipped,
        ...(flipped === state.flipped ? {} : { flippedAtMs: null }),
        ...(queueIndex !== state.queueIndex ? { ratingPreviews: null } : {}),
        lastRated,
        lastReview: reviewHistory[reviewHistory.length - 1] ?? null,
        reviewHistory,
        lastSuspended,
      };
    });
  },

  reconcileAgentCardContent: (cards) => {
    if (cards.length === 0) return;
    const byAnkiCardId = new Map(
      cards
        .filter((card) => typeof card.ankiCardId === 'string' && card.ankiCardId.trim().length > 0)
        .map((card) => [card.ankiCardId!.trim(), card] as const),
    );
    if (byAnkiCardId.size === 0) return;
    set((state) => {
      if (state.screen !== 'session') return state;
      let changed = false;
      const queue = state.queue.map((card) => {
        const update = card.ankiCardId ? byAnkiCardId.get(card.ankiCardId) : undefined;
        if (!update) return card;
        changed = true;
        return {
          ...card,
          front: update.front,
          back: update.back,
          text: update.text,
          tags: update.tags,
          images: update.images,
          templateId: update.templateId,
          extraFields: update.extraFields,
          isErrorCard: update.isErrorCard,
          errorContent: update.errorContent,
        };
      });
      return changed ? { queue } : state;
    });
  },

  reconcileExternalRate: (cardStateIds, options) => {
    const idSet = new Set(
      cardStateIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim()),
    );
    if (idSet.size === 0) return;

    const localLogIds = new Set(get().recentLocalLogIds);
    const pendingOp = get().pendingRateOp;
    if (pendingOp?.opId) localLogIds.add(pendingOp.opId);
    for (const card of get().queue) {
      if (card.unconfirmedRating) localLogIds.add(card.unconfirmedRating.opId);
    }
    const pairByCard = new Map<string, string>();
    // 本窗 log 回声：按 logId↔card 配对忽略（含 in-flight rate 与 lastReview 已切换后的延迟回声）。
    for (const pair of options?.cardLogPairs ?? []) {
      if (typeof pair?.cardStateId !== 'string' || typeof pair?.logId !== 'string') continue;
      const cardId = pair.cardStateId.trim();
      const logId = pair.logId.trim();
      if (!cardId || !logId) continue;
      if (localLogIds.has(logId)) {
        idSet.delete(cardId);
      } else {
        pairByCard.set(cardId, logId);
      }
    }
    const providedLogIds = (options?.logIds ?? [])
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim());
    if (providedLogIds.length > 0 && providedLogIds.every((id) => localLogIds.has(id))) {
      idSet.clear();
    }
    const last = get().lastReview;
    if (!options?.cardLogPairs?.length && !providedLogIds.length
      && last && idSet.has(last.cardStateId) && localLogIds.has(last.logId)) {
      idSet.delete(last.cardStateId);
    }
    if (idSet.size === 0) return;

    const busy = get().ratingBusy;
    if (busy) {
      const current = get().queue[get().queueIndex];
      const deferred: string[] = [];
      const deferredPairs: Array<{ cardStateId: string; logId: string }> = [];
      for (const id of idSet) {
        if ((current && id === current.id) || (pendingOp && id === pendingOp.cardStateId)) {
          deferred.push(id);
          const pairLogId = pairByCard.get(id);
          if (pairLogId) deferredPairs.push({ cardStateId: id, logId: pairLogId });
          idSet.delete(id);
        }
      }
      if (deferred.length > 0) {
        set((state) => {
          const mergedPairs = new Map(
            state.pendingExternalRatePairs.map((pair) => [`${pair.cardStateId}:${pair.logId}`, pair] as const),
          );
          for (const pair of deferredPairs) {
            mergedPairs.set(`${pair.cardStateId}:${pair.logId}`, pair);
          }
          return {
            pendingExternalRateIds: Array.from(
              new Set([...state.pendingExternalRateIds, ...deferred]),
            ),
            pendingExternalRatePairs: Array.from(mergedPairs.values()),
          };
        });
      }
      if (idSet.size === 0) return;
    }

    set((state) => {
      if (state.screen !== 'session') return state;

      let removedBefore = 0;
      let removedCurrent = false;
      const queue = state.queue.filter((card, index) => {
        if (!idSet.has(card.id)) return true;
        if (index < state.queueIndex) removedBefore += 1;
        if (index === state.queueIndex) removedCurrent = true;
        return false;
      });
      if (queue.length === state.queue.length) return state;

      let queueIndex = Math.max(0, state.queueIndex - removedBefore);
      let flipped = state.flipped;
      let lastRated = state.lastRated;
      let ratingPreviews = state.ratingPreviews;
      // 他端已评的卡：本窗回执过期，从撤销栈剔除；其余回执的快照也剔掉该卡，
      // 防止后续 undo 用旧快照把已评卡"复活"回本轮队列
      const reviewHistory = state.reviewHistory
        .filter((receipt) => !idSet.has(receipt.cardStateId))
        .map((receipt) => (
          receipt.queueSnapshot
            ? { ...receipt, queueSnapshot: receipt.queueSnapshot.filter((card) => !idSet.has(card.id)) }
            : receipt
        ));
      if (removedCurrent) {
        flipped = false;
        lastRated = null;
        ratingPreviews = null;
      }
      queueIndex = nextReviewableIndex(queue, queueIndex);
      const sessionDone = queue.length > 0 && queueIndex >= queue.length;
      // If the batch is already complete, a late peer update must not subtract
      // the same reviews again before the pending stats response arrives.
      const estimatedDue = state.remainingDueAfterSession ?? Math.max(0, state.dueTotal - state.sessionRatedCount);
      return {
        queue,
        queueIndex,
        flipped,
        ...(removedCurrent ? { flippedAtMs: null } : {}),
        ...(state.pendingRateOp && idSet.has(state.pendingRateOp.cardStateId) ? { pendingRateOp: null } : {}),
        ...(removedCurrent && state.errorKind === 'rate' ? { error: null, errorKind: null } : {}),
        lastRated,
        lastReview: reviewHistory[reviewHistory.length - 1] ?? null,
        reviewHistory,
        ratingPreviews,
        ...(state.lastSuspended && idSet.has(state.lastSuspended.cardStateId) ? { lastSuspended: null } : {}),
        ...(sessionDone ? { remainingDueAfterSession: estimatedDue, dueTotal: estimatedDue } : {}),
      };
    });

    const latest = get();
    if (
      latest.screen === 'session'
      && latest.queue.length > 0
      && latest.queueIndex >= latest.queue.length
    ) {
      const gen = latest.statsFetchGen + 1;
      set({ statsFetchGen: gen });
      void fetchDueTotalFromStats().then((total) => {
        if (total == null) return;
        const live = get();
        if (
          live.statsFetchGen !== gen
          || live.screen !== 'session'
          || live.queue.length === 0
          || live.queueIndex < live.queue.length
        ) {
          return;
        }
        set({ remainingDueAfterSession: total, dueTotal: total });
      });
    }
  },

  flip: () => {
    const nextFlipped = !get().flipped;
    if (!nextFlipped) {
      set({ flipped: false, flippedAtMs: null, ratingPreviews: null });
      return;
    }
    // 翻面状态独立于从题面开始的作答计时。
    const { queue, queueIndex, error } = get();
    const unconfirmed = queue[queueIndex]?.unconfirmedRating;
    set({
      flipped: true,
      flippedAtMs: Date.now(),
      ...(unconfirmed && !error ? {
        error: i18n.t('flashcards:session.errors.retryOriginalRating'),
        errorKind: 'rate' as const,
        lastRated: unconfirmed.rating,
      } : {}),
    });
    void get().loadRatingPreviews();
  },

  loadRatingPreviews: async () => {
    const request = ++latestPreviewRequest;
    const { queue, queueIndex, sessionGeneration } = get();
    const current = queue[queueIndex];
    if (!current) {
      set({ ratingPreviews: null });
      return;
    }
    let previews: RatingPreviews | null = null;
    try {
      const result = await invoke<unknown>('fsrs_preview_intervals', {
        cardStateId: current.id,
      });
      previews = parseRatingPreviews(result);
    } catch {
      // Missing predictions must not block rating.
    }
    // The same card can be revealed again after a learning step or undo.
    const latest = get();
    if (latestPreviewRequest !== request || latest.sessionGeneration !== sessionGeneration
      || !latest.flipped || latest.queue[latest.queueIndex]?.id !== current.id) return;
    set({ ratingPreviews: previews });
  },

  rate: async (rating, answerDurationMs, onStateChanged) => {
    const sessionGeneration = get().sessionGeneration;
    const { queue, queueIndex, ratingBusy, flipped } = get();
    if (ratingBusy || !flipped) return;
    const current = queue[queueIndex];
    if (!current) return;

    // 卡面提供从题目展示到评分的有效用时；没有测量值时不猜测。
    const durationMs = typeof answerDurationMs === 'number' && Number.isFinite(answerDurationMs)
      ? Math.round(Math.min(Math.max(0, answerDurationMs), get().maxAnswerMs))
      : null;

    // 同一次用户作答的失败重试复用同一 clientOpId：后端按 log id 幂等去重，
    // 即使主事务已提交而返回值异常，重试也不会写入第二条评分。
    const pendingOp = current.unconfirmedRating ?? get().pendingRateOp;
    if (pendingOp?.cardStateId === current.id && pendingOp.rating !== rating) {
      set({ error: i18n.t('flashcards:session.errors.retryOriginalRating'), errorKind: 'rate', lastRated: pendingOp.rating });
      return;
    }
    const operation = pendingOp?.cardStateId === current.id ? pendingOp : {
      cardStateId: current.id,
      opId: createClientOpId(),
      rating,
      durationMs,
      enforceExpectedLastReview: current.lastReviewMs !== undefined,
      expectedLastReviewMs: current.lastReviewMs ?? null,
    };
    set((state) => ({
      ratingBusy: true,
      lastRated: rating,
      error: null,
      errorKind: null,
      pendingRateOp: operation,
      // Pre-register operation.opId (which becomes backend logId) BEFORE invoking fsrs_rate
      // so an early fsrs://changed self-echo arriving while invoke is in-flight is ignored immediately.
      recentLocalLogIds: pushRecentLocalLogId(state.recentLocalLogIds, operation.opId),
    }));

    try {
      const result = await invoke<unknown>('fsrs_rate', {
        cardStateId: current.id,
        rating: operation.rating,
        durationMs: operation.durationMs,
        clientOpId: operation.opId,
        enforceExpectedLastReview: operation.enforceExpectedLastReview,
        expectedLastReviewMs: operation.expectedLastReviewMs,
      });
      if (get().sessionGeneration !== sessionGeneration) {
        emitDueRefresh();
        return;
      }
      if (!result || typeof result !== 'object') {
        throw new Error(i18n.t('flashcards:session.errors.invalidRateResponse'));
      }
      const row = result as Record<string, unknown>;
      const rawLogId = readAliasedValue(row, 'logId', 'log_id');
      const logId = typeof rawLogId === 'string' ? rawLogId.trim() : '';
      if (!logId) {
        throw new Error(i18n.t('flashcards:session.errors.invalidRateLogId'));
      }
      const dueMs = readFiniteNumber(row, 'dueMs', 'due_ms');
      const scheduledDays = readFiniteNumber(row, 'scheduledDays', 'scheduled_days');
      const cardState = row.cardState ?? row.card_state;
      const ratedLastReviewMs = cardState && typeof cardState === 'object'
        ? readFiniteNumber(cardState as Record<string, unknown>, 'lastReviewMs', 'last_review_ms')
        : null;
      const ratedState = cardState && typeof cardState === 'object'
        ? readFiniteNumber(cardState as Record<string, unknown>, 'state', 'state')
        : null;
      // F04：leech 自动暂停发生在后端同一事务内。必须消费返回状态，否则触发
      // leech 的 Again 仍处于 Relearning 回插窗口，会被错误地当作可复习卡再次
      // 展示，下一次评分直接被后端以 «card is suspended» 拒绝。
      const ratedSuspended = cardState && typeof cardState === 'object'
        ? (cardState as Record<string, unknown>).suspended === true
        : false;
      // 后端在同一事务里把同笔记的兄弟卡埋藏到明天：本轮不再出现
      const rawBuried = readAliasedValue(row, 'buriedSiblings', 'buried_siblings');
      const buriedSiblingIds = new Set(
        Array.isArray(rawBuried) ? rawBuried.filter((id): id is string => typeof id === 'string') : [],
      );
      const now = Date.now();
      // 学习步「稍后重现」：评分后仍处于 Learning/Relearning 且 due 落在
      // ≤LEARNING_STEP_REQUEUE_WINDOW_MS 的未来窗口内的卡保留在本轮队尾
      // （轮到时可提前展示）；毕业（Review 状态）或 due 更远的卡照常出队，
      // 由下次到期刷新带回。已到期（dueMs <= now）的卡与历史行为一致回插。
      const stillLearning = ratedState != null
        ? ratedState === 1 || ratedState === 3
        // 老响应缺 cardState.state 时的保守回退：Again/Hard 视为仍在学习步
        : rating <= 2;
      const isLearningStepDue = dueMs != null
        && dueMs > now
        && dueMs - now <= get().learnAheadMinutes * 60_000
        && stillLearning;
      const shouldRequeue = !ratedSuspended && ((dueMs != null && dueMs <= now) || isLearningStepDue);

      // Only consult the next global batch when the remaining queue is all early
      // learning cards. Keep the committed rating even if this read fails.
      let extraDue: ReviewCard[] = [];
      let allowEarly = true;
      const tail = get().queue.slice(get().queueIndex + 1).filter((card) => !isHiddenInSession(card));
      const hasEarly = isLearningStepDue || tail.some((card) => (card.learningDueMs ?? 0) > now);
      const hasDue = tail.some((card) => (card.learningDueMs ?? 0) <= now)
        || (shouldRequeue && !isLearningStepDue);
      if (get().sessionMode === 'due' && hasEarly && !hasDue) {
        try {
          extraDue = await fetchDueFromBackend();
        } catch {
          allowEarly = false;
        }
        if (get().sessionGeneration !== sessionGeneration) {
          emitDueRefresh();
          return;
        }
      }

      // 队列耗尽时保持 screen=session，让 ReviewSessionScreen 展示完成态；
      // 不直接跳回 today（由用户点「返回今日」/退出）。
      // 不在此处 loadDue：其 loading 会盖住完成态；返回今日时 TodayScreen 会自行刷新。
      set((state) => {
        const liveIndex = state.queue.findIndex((card) => card.id === current.id);
        const baseIndex = state.queueIndex;
        // The agent can suspend the rated card or reopen an earlier question
        // during the request. Snapshot the live order for undo, keeping the
        // submitted question first so newly reopened cards remain pending.
        const alreadyAdvanced = liveIndex < baseIndex;
        const queueSnapshot = state.queue.map(card => ({ ...card }));
        // A successful retry must not resurrect its old op when undone.
        if (liveIndex >= 0) delete queueSnapshot[liveIndex].unconfirmedRating;
        if (liveIndex > baseIndex) {
          const [submitted] = queueSnapshot.splice(liveIndex, 1);
          queueSnapshot.splice(baseIndex, 0, submitted);
        }
        let nextQueue = queueSnapshot;
        let nextIndex: number;
        if (alreadyAdvanced) {
          nextIndex = baseIndex;
        } else if (ratedSuspended) {
          // leech 自动暂停：不再回插，就地标记 suspended 使活动队列跳过，
          // 并通过 lastSuspended 暴露「恢复学习」入口。
          nextQueue = queueSnapshot.map((card, index) => (
            index === baseIndex
              ? {
                  ...card,
                  suspended: true,
                  lastReviewMs: ratedLastReviewMs ?? card.lastReviewMs,
                  learningDueMs: null,
                }
              : card
          ));
          nextIndex = nextReviewableIndex(nextQueue, baseIndex);
        } else if (shouldRequeue) {
          nextQueue = [...queueSnapshot];
          const [moved] = nextQueue.splice(baseIndex, 1);
          if (moved) {
            nextQueue.push({
              ...moved,
              lastReviewMs: ratedLastReviewMs ?? moved.lastReviewMs ?? null,
              learningDueMs: isLearningStepDue ? dueMs : null,
            });
          }
          nextIndex = nextReviewableIndex(nextQueue, baseIndex);
        } else {
          nextQueue = queueSnapshot.map((card, index) => (
            index === baseIndex
              ? {
                  ...card,
                  lastReviewMs: ratedLastReviewMs ?? card.lastReviewMs,
                  learningDueMs: null,
                }
              : card
          ));
          nextIndex = nextReviewableIndex(nextQueue, baseIndex + 1);
        }

        if (buriedSiblingIds.size > 0) {
          nextQueue = nextQueue.map((card, index) => {
            if (!buriedSiblingIds.has(card.id)) return card;
            // 宿主同时返回队外和已评分的兄弟卡。只解释本次从待答队列中移走的卡。
            const pending = index >= nextIndex && !isHiddenInSession(card) && card.id !== current.id;
            return { ...card, buried: true, ...(pending ? { deferredByLogId: logId } : {}) };
          });
          nextIndex = nextReviewableIndex(nextQueue, nextIndex);
        }
        const remaining = nextQueue.slice(nextIndex);
        const activeIds = new Set(remaining.map((card) => card.id));
        const dueCards = extraDue.filter((card) => !isHiddenInSession(card) && !activeIds.has(card.id));
        const replenishedIds = new Set(dueCards.map((card) => card.id));
        const completed = nextQueue.slice(0, nextIndex).filter((card) => !replenishedIds.has(card.id));
        nextQueue = [...completed, ...readyBeforeEarly([...remaining, ...dueCards])];
        nextIndex = allowEarly ? nextReviewableIndex(nextQueue, completed.length) : nextQueue.length;

        const sessionRatedCount = state.sessionRatedCount + 1;
        const sessionAgainCount =
          rating === 1 ? state.sessionAgainCount + 1 : state.sessionAgainCount;
        const sessionAgainCardIds = rating === 1
          ? (state.sessionAgainCardIds.includes(current.id)
            ? state.sessionAgainCardIds
            : [...state.sessionAgainCardIds, current.id])
          : state.sessionAgainCardIds;
        const sessionRatingCounts: SessionRatingCounts = { ...state.sessionRatingCounts };
        sessionRatingCounts[rating] += 1;
        const sessionStreak = rating === 1 ? 0 : state.sessionStreak + 1;
        const sessionBestStreak = Math.max(state.sessionBestStreak, sessionStreak);
        const sessionDone = nextIndex >= nextQueue.length && nextQueue.length > 0;
        // 先用粗估；下方再以 fsrs_get_stats.due 校正，避免学习回插导致虚高剩余。
        const remainingDueAfterSession = sessionDone
          ? Math.max(0, state.dueTotal - sessionRatedCount)
          : state.remainingDueAfterSession;

        const receipt: ReviewReceipt = {
          logId,
          cardStateId: current.id,
          queueIndex: baseIndex,
          queueSnapshot,
          ...(buriedSiblingIds.size > 0 ? { buriedSiblingIds: Array.from(buriedSiblingIds) } : {}),
          rating,
          previousStreak: state.sessionStreak,
          previousBestStreak: state.sessionBestStreak,
        };
        const reviewHistory = alreadyAdvanced
          ? state.reviewHistory
          : pushReviewReceipt(state.reviewHistory, receipt);

        return {
          queue: nextQueue,
          queueIndex: nextIndex,
          ratingBusy: false,
          flipped: false,
          flippedAtMs: null,
          ratingPreviews: null,
          lastRated: null,
          lastReview: reviewHistory.at(-1) ?? null,
          reviewHistory,
          lastSuspended: alreadyAdvanced
            ? state.lastSuspended
            : ratedSuspended ? { cardStateId: current.id, queueIndex: baseIndex, reason: 'leech' } : null,
          lastSchedule:
            dueMs != null && scheduledDays != null
              ? { dueMs, scheduledDays }
              : null,
          sessionRatedCount,
          sessionAgainCount,
          sessionAgainCardIds,
          sessionRatingCounts,
          sessionStreak,
          sessionBestStreak,
          remainingDueAfterSession,
          ...(sessionDone && remainingDueAfterSession !== null ? { dueTotal: remainingDueAfterSession } : {}),
          recentLocalLogIds: pushRecentLocalLogId(state.recentLocalLogIds, logId),
          pendingRateOp: null,
        };
      });
      emitDueRefresh();

      // Domain echo deferred while ratingBusy must not empty the queue after
      // the last card — that wiped SessionSummary (empty=true, no stats).
      const pending = get().pendingExternalRateIds;
      const pendingPairs = get().pendingExternalRatePairs;
      if (pending.length > 0 || pendingPairs.length > 0) {
        const localLogs = new Set(get().recentLocalLogIds);
        const justRatedId = get().lastReview?.cardStateId;
        const survivingPairs = pendingPairs.filter((pair) => !localLogs.has(pair.logId));
        const foreignPairCardIds = new Set(survivingPairs.map((pair) => pair.cardStateId));
        const remaining = pending.filter((id) => (
          id !== justRatedId || foreignPairCardIds.has(id)
        ));
        set({ pendingExternalRateIds: [], pendingExternalRatePairs: [] });
        if (remaining.length > 0) {
          get().reconcileExternalRate(
            remaining,
            survivingPairs.length > 0 ? { cardLogPairs: survivingPairs } : undefined,
          );
        }
      }

      const afterRate = get();
      if (
        afterRate.queue.length > 0
        && afterRate.queueIndex >= afterRate.queue.length
      ) {
        const gen = afterRate.statsFetchGen + 1;
        set({ statsFetchGen: gen });
        void fetchDueTotalFromStats().then((total) => {
          if (total == null) return;
          const live = get();
          if (
            live.statsFetchGen !== gen
            || live.screen !== 'session'
            || live.queue.length === 0
            || live.queueIndex < live.queue.length
          ) {
            return;
          }
          set({ remainingDueAfterSession: total, dueTotal: total });
          emitDueRefresh();
        });
      }
    } catch (err) {
      if (get().sessionGeneration !== sessionGeneration) return;
      const details = structuredErrorDetails(err);
      const rawLatest = details?.lastReviewMs;
      const latest = rawLatest === null ? null
        : typeof rawLatest === 'number' && Number.isFinite(rawLatest) ? rawLatest : undefined;
      if (
        details?.errorCode === 'fsrs_review_state_changed'
        && details.cardStateId === current.id
        && latest !== undefined
        && latest !== operation.expectedLastReviewMs
      ) {
        // A peer may have rated this card or undone its latest review. Do not
        // replay this answer against either the new version or the next card.
        const restored = latest === null
          || (operation.expectedLastReviewMs !== null && latest < operation.expectedLastReviewMs);
        set((state) => {
          const history = state.reviewHistory.filter(item => item.cardStateId !== current.id);
          return {
            ratingBusy: false, pendingRateOp: null, lastRated: null, error: null, errorKind: null,
            flipped: false, flippedAtMs: null, ratingPreviews: null,
            reviewHistory: history, lastReview: history.at(-1) ?? null,
            pendingExternalRateIds: state.pendingExternalRateIds.filter(id => id !== current.id),
            pendingExternalRatePairs: state.pendingExternalRatePairs.filter(pair => pair.cardStateId !== current.id),
            ...(restored ? {
              queue: state.queue.map(card => card.id === current.id
                ? { ...card, lastReviewMs: latest, unconfirmedRating: undefined } : card),
            } : {}),
          };
        });
        if (!restored) get().reconcileExternalRate([current.id]);
        flushPendingExternalRates();
        emitDueRefresh();
        onStateChanged?.(restored ? 'restored' : 'rated');
        return;
      }
      set((state) => ({
        ratingBusy: false,
        queue: state.queue.map(card => card.id === current.id ? { ...card, unconfirmedRating: operation } : card),
        ...(state.queue[state.queueIndex]?.id === current.id ? {
          error: errorMessage(err, i18n.t('flashcards:session.errors.rateFailed')),
          errorKind: 'rate' as const,
          lastRated: operation.rating,
        } : {}),
      }));
      const pending = get().pendingExternalRateIds;
      const pendingPairs = get().pendingExternalRatePairs;
      if (pending.length > 0 || pendingPairs.length > 0) {
        set({ pendingExternalRateIds: [], pendingExternalRatePairs: [] });
        if (pending.length > 0) {
          get().reconcileExternalRate(
            pending,
            pendingPairs.length > 0 ? { cardLogPairs: pendingPairs } : undefined,
          );
        }
      }
    }
  },

  hydrateLastUndoableReview: async (windowMs = PERSISTED_UNDO_WINDOW_MS) => {
    const initial = get();
    if (initial.lastReview !== null || initial.ratingBusy) {
      return initial.lastReview;
    }
    const sessionGeneration = initial.sessionGeneration;
    try {
      const raw = await invoke<unknown>('fsrs_get_last_undoable_review', { windowMs });
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
      }
      const row = raw as Record<string, unknown>;
      const rawLogId = readAliasedValue(row, 'reviewLogId', 'review_log_id');
      const reviewLogId = typeof rawLogId === 'string' ? rawLogId.trim() : '';
      const rawCardStateId = readAliasedValue(row, 'cardStateId', 'card_state_id');
      const cardStateId = typeof rawCardStateId === 'string' ? rawCardStateId.trim() : '';
      const rawAnkiCardId = readAliasedValue(row, 'ankiCardId', 'anki_card_id');
      const ankiCardId = typeof rawAnkiCardId === 'string' ? rawAnkiCardId.trim() : '';
      const ratingNum = readFiniteNumber(row, 'rating', 'rating');
      const reviewedAtMs = readFiniteNumber(row, 'reviewedAtMs', 'reviewed_at_ms');
      if (
        !reviewLogId ||
        !cardStateId ||
        (ratingNum !== 1 && ratingNum !== 2 && ratingNum !== 3 && ratingNum !== 4) ||
        reviewedAtMs == null
      ) {
        return null;
      }
      if (windowMs > 0 && Date.now() - reviewedAtMs > windowMs) {
        return null;
      }
      const live = get();
      if (
        live.sessionGeneration !== sessionGeneration ||
        live.lastReview !== null ||
        live.ratingBusy
      ) {
        return live.lastReview;
      }
      const existingIndex = live.queue.findIndex((card) => card.id === cardStateId);
      const receipt: ReviewReceipt = {
        logId: reviewLogId,
        cardStateId,
        ...(ankiCardId ? { ankiCardId } : {}),
        queueIndex: existingIndex >= 0 ? existingIndex : Math.max(0, live.queueIndex),
        rating: ratingNum,
        reviewedAtMs,
        persisted: true,
      };
      set((state) => {
        if (state.sessionGeneration !== sessionGeneration || state.lastReview !== null) {
          return state;
        }
        return {
          lastReview: receipt,
          reviewHistory: [receipt],
        };
      });
      return receipt;
    } catch {
      // 后端未注册或临时异常时优雅降级，不打断复习流程
      return null;
    }
  },

  undoLastReview: async () => {
    const sessionGeneration = get().sessionGeneration;
    const { lastReview, ratingBusy } = get();
    if (!lastReview || ratingBusy) return false;

    set({ ratingBusy: true, error: null, errorKind: null });
    try {
      const result = await invoke<unknown>('fsrs_undo_last_review', {
        expectedLogId: lastReview.logId,
        cardStateId: lastReview.cardStateId,
      });
      if (get().sessionGeneration !== sessionGeneration) {
        emitDueRefresh();
        return false;
      }
      if (!result || typeof result !== 'object') {
        throw new Error(i18n.t('flashcards:session.errors.invalidUndoResponse'));
      }
      const row = result as Record<string, unknown>;
      const rawUndoneLogId = readAliasedValue(row, 'undoneLogId', 'undone_log_id');
      const state = row.state;
      const stateId = state && typeof state === 'object'
        ? (state as Record<string, unknown>).id
        : undefined;
      if (
        row.changed !== true ||
        rawUndoneLogId !== lastReview.logId ||
        stateId !== lastReview.cardStateId
      ) {
        throw new Error(i18n.t('flashcards:session.errors.mismatchedUndoResponse'));
      }
      const restoredState = state && typeof state === 'object'
        ? state as Record<string, unknown>
        : null;
      const restoredLastReviewMs = restoredState
        ? (() => {
            const raw = readAliasedValue(restoredState, 'lastReviewMs', 'last_review_ms');
            if (raw === null) return null;
            if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
            return undefined;
          })()
        : undefined;
      const restoredSuspended = restoredState && typeof restoredState.suspended === 'boolean'
        ? restoredState.suspended
        : undefined;
      let recoveredCard: ReviewCard | null = null;
      const hasCardInMemory =
        get().queue.some((card) => card.id === lastReview.cardStateId) ||
        Boolean(lastReview.queueSnapshot?.some((card) => card.id === lastReview.cardStateId));
      if (lastReview.persisted && !hasCardInMemory) {
        try {
          if (lastReview.ankiCardId && isPersistedId(lastReview.ankiCardId)) {
            const enqueued = await enqueueBatchForReview([lastReview.ankiCardId]);
            recoveredCard =
              enqueued.find((card) => card.id === lastReview.cardStateId) ?? enqueued[0] ?? null;
          }
          if (!recoveredCard) {
            const due = await fetchDueFromBackend();
            recoveredCard = due.find((card) => card.id === lastReview.cardStateId) ?? null;
          }
        } catch {
          // 撤回事务已落库；若卡片正文拉取失败则仍正常完成撤销状态清理
          recoveredCard = null;
        }
        if (get().sessionGeneration !== sessionGeneration) {
          emitDueRefresh();
          return false;
        }
      }
      const buriedSiblingSet = new Set(lastReview.buriedSiblingIds ?? []);
      set((s) => {
        const liveCards = new Map(s.queue.map((card) => [card.id, card]));
        const savedQueue = lastReview.queueSnapshot ?? s.queue;
        const savedIds = new Set(savedQueue.map((card) => card.id));
        const snapshot = [
          ...savedQueue.flatMap((card) => {
            const live = liveCards.get(card.id);
            if (card.id === lastReview.cardStateId) {
              // Always restore the undone card even if an external reconcile/echo removed it from live queue.
              const base: QueuedReviewCard = live ?? card;
              return [{
                ...base,
                // Foreground hydration can recover a committed rating whose reply was lost.
                // Undoing that receipt also resolves its local retry.
                ...(base.unconfirmedRating?.opId === lastReview.logId ? { unconfirmedRating: undefined } : {}),
                suspended: restoredSuspended !== undefined ? restoredSuspended : card.suspended,
                buried: card.buried,
                learningDueMs: card.learningDueMs,
                lastReviewMs: restoredLastReviewMs !== undefined ? restoredLastReviewMs : card.lastReviewMs,
              }];
            }
            if (!live) return [];
            if (buriedSiblingSet.has(card.id)) {
              return [{ ...live, buried: card.buried, deferredByLogId: card.deferredByLogId }];
            }
            return [live];
          }),
          ...s.queue.filter((card) => !savedIds.has(card.id)),
        ];
        if (recoveredCard && !snapshot.some((card) => card.id === recoveredCard.id)) {
          const insertAt = Math.min(Math.max(0, s.queueIndex), snapshot.length);
          snapshot.splice(insertAt, 0, {
            ...recoveredCard,
            suspended: restoredSuspended !== undefined ? restoredSuspended : false,
            buried: false,
            learningDueMs: null,
            lastReviewMs: restoredLastReviewMs !== undefined ? restoredLastReviewMs : recoveredCard.lastReviewMs,
          });
        }
        let restoredIndex = snapshot.findIndex((card) => card.id === lastReview.cardStateId);
        // A restored receipt has no queue snapshot. Bring just that card to
        // the cursor, leaving every other pending question in its live order.
        if (lastReview.persisted && restoredIndex >= 0 && restoredIndex !== s.queueIndex) {
          const [restored] = snapshot.splice(restoredIndex, 1);
          restoredIndex = s.queueIndex - (restoredIndex < s.queueIndex ? 1 : 0);
          snapshot.splice(restoredIndex, 0, restored);
        }
        const queueIndex = restoredIndex >= 0
          ? restoredIndex
          : nextReviewableIndex(snapshot, Math.min(s.queueIndex, snapshot.length));
        const sessionRatingCounts = { ...s.sessionRatingCounts };
        if (!lastReview.persisted && lastReview.rating != null) {
          sessionRatingCounts[lastReview.rating] =
            Math.max(0, sessionRatingCounts[lastReview.rating] - 1);
        }
        // 弹栈：按 logId 剔除本次撤销的回执（await 期间 reconcile 可能已改栈），
        // 新栈顶成为下一次可撤销的评分（多级撤销）。
        const reviewHistory = s.reviewHistory.filter(
          (receipt) => receipt.logId !== lastReview.logId,
        );
        const stillRatedAgain = reviewHistory.some(
          (receipt) => receipt.cardStateId === lastReview.cardStateId && receipt.rating === 1,
        );
        const sessionAgainCardIds = !lastReview.persisted && lastReview.rating === 1 && !stillRatedAgain
          ? s.sessionAgainCardIds.filter((id) => id !== lastReview.cardStateId)
          : s.sessionAgainCardIds;
        return {
          queue: snapshot,
          queueIndex,
          flipped: false,
          flippedAtMs: null,
          ratingBusy: false,
          lastRated: null,
          lastReview: reviewHistory[reviewHistory.length - 1] ?? null,
          reviewHistory,
          // 撤销会还原评分前状态（含 leech 自动暂停），清除同一张卡的恢复入口
          lastSuspended: s.lastSuspended?.cardStateId === lastReview.cardStateId
            ? null
            : s.lastSuspended,
          lastSchedule: null,
          remainingDueAfterSession: null,
          ratingPreviews: null,
          pendingRateOp: null,
          sessionRatedCount: lastReview.persisted
            ? s.sessionRatedCount
            : Math.max(0, s.sessionRatedCount - 1),
          sessionAgainCount:
            !lastReview.persisted && lastReview.rating === 1
              ? Math.max(0, s.sessionAgainCount - 1)
              : s.sessionAgainCount,
          sessionAgainCardIds,
          sessionRatingCounts,
          // 撤销打断连续性；持久化撤销不影响本轮尚未产生的连击计数
          sessionStreak: lastReview.persisted ? s.sessionStreak : (lastReview.previousStreak ?? 0),
          sessionBestStreak: lastReview.persisted
            ? s.sessionBestStreak
            : (lastReview.previousBestStreak ?? s.sessionBestStreak),
          error: null,
          errorKind: null,
        };
      });
      emitDueRefresh();
      const gen = get().statsFetchGen + 1;
      set({ statsFetchGen: gen });
      void fetchDueTotalFromStats().then((total) => {
        if (total == null) return;
        const live = get();
        if (live.sessionGeneration !== sessionGeneration || live.statsFetchGen !== gen) return;
        set({ dueTotal: total });
      });
      return true;
    } catch (error) {
      if (get().sessionGeneration !== sessionGeneration) return false;
      set({
        ratingBusy: false,
        error: errorMessage(error, i18n.t('flashcards:session.errors.undoFailed')),
        errorKind: 'undo',
      });
      return false;
    } finally {
      if (get().sessionGeneration === sessionGeneration) flushPendingExternalRates();
    }
  },

  updateCurrentCard: async (front, back, template, options) => {
    const sessionGeneration = get().sessionGeneration;
    const { queue, queueIndex, dueCards, ratingBusy } = get();
    if (ratingBusy) return false;
    const target = options?.cardStateId
      ? (queue.find((card) => card.id === options.cardStateId)
        ?? dueCards.find((card) => card.id === options.cardStateId)
        ?? null)
      : queue[queueIndex];
    if (!target?.ankiCardId || !isPersistedId(target.ankiCardId)) {
      set({
        error: i18n.t('flashcards:session.errors.missingAnkiId'),
        errorKind: 'edit',
      });
      return false;
    }
    const baseIsCloze = isClozeReviewCard(target, template);
    const isCloze = options?.forceCloze !== undefined ? options.forceCloze : baseIsCloze;
    if (target.templateId && isCloze !== baseIsCloze) {
      set({ error: i18n.t('flashcards:session.templateModeLocked'), errorKind: 'edit' });
      return false;
    }
    if (!front.trim() || (!isCloze && !back.trim())) {
      set({
        error: i18n.t('flashcards:session.errors.emptyBasicFields'),
        errorKind: 'edit',
      });
      return false;
    }
    if (isCloze && !hasValidCloze(front)) {
      set({
        error: i18n.t('flashcards:session.invalidClozeEdit'),
        errorKind: 'edit',
      });
      return false;
    }

    const modeChanged = options?.forceCloze !== undefined && options.forceCloze !== baseIsCloze;
    const effectiveTemplate: ReviewEditTemplate | null | undefined = modeChanged
      ? {
          fields: template?.fields ?? [],
          note_type: isCloze ? 'Cloze' : 'Basic',
        }
      : template;
    const edit = applyReviewCardEdit(target, { front, back }, effectiveTemplate, options?.templateFields);
    if (modeChanged && !isCloze) {
      // 切回 Basic 时清除残留的 Cloze 原文，避免重新打开又被判成挖空卡
      edit.text = undefined;
      for (const key of Object.keys(edit.extraFields)) {
        if (key.trim().toLowerCase() === 'text') {
          delete edit.extraFields[key];
        }
      }
    }
    const nextTags = options?.tags !== undefined ? [...options.tags] : [...(target.tags ?? [])];
    const payload: AnkiCard = {
      id: target.ankiCardId,
      front: edit.front,
      back: edit.back,
      ...(edit.text !== undefined ? { text: edit.text } : {}),
      tags: nextTags,
      images: [...(target.images ?? [])],
      extra_fields: edit.extraFields,
      template_id: target.templateId ?? null,
      is_error_card: target.isErrorCard ?? false,
      error_content: target.errorContent ?? null,
    };

    set({ ratingBusy: true, error: null, errorKind: null });
    try {
      await invoke('update_anki_card', { card: payload });
      if (get().sessionGeneration !== sessionGeneration) {
        emitDueRefresh();
        return false;
      }
      const updated = {
        front: edit.front,
        back: edit.back,
        text: edit.text,
        tags: nextTags,
        extraFields: edit.extraFields,
      };
      set((state) => ({
        // await 期间队列可能变化；按 id 定位目标卡，避免旧下标写错行
        queue: state.queue.map((card) => (card.id === target.id ? { ...card, ...updated } : card)),
        dueCards: state.dueCards.map((card) => (
          card.id === target.id || card.ankiCardId === target.ankiCardId ? { ...card, ...updated } : card
        )),
        ratingBusy: false,
        error: null,
        errorKind: null,
      }));
      emitDueRefresh();
      return true;
    } catch (error) {
      if (get().sessionGeneration !== sessionGeneration) return false;
      set({
        ratingBusy: false,
        error: errorMessage(error, i18n.t('flashcards:session.errors.saveFailed')),
        errorKind: 'edit',
      });
      return false;
    } finally {
      if (get().sessionGeneration === sessionGeneration) flushPendingExternalRates();
    }
  },

  suspendCurrent: () => hideCurrentCard(set, get, 'suspend'),

  buryCurrent: () => hideCurrentCard(set, get, 'bury'),

  resumeLastSuspended: async () => {
    const sessionGeneration = get().sessionGeneration;
    const { lastSuspended, ratingBusy } = get();
    if (!lastSuspended || ratingBusy) return false;

    set({ ratingBusy: true, error: null, errorKind: null });
    try {
      const result = await invoke<unknown>(
        lastSuspended.reason === 'bury' ? 'fsrs_unbury_card' : 'fsrs_unsuspend_card',
        { cardStateId: lastSuspended.cardStateId },
      );
      if (get().sessionGeneration !== sessionGeneration) {
        emitDueRefresh();
        return false;
      }
      if (!result || typeof result !== 'object') {
        throw new Error(i18n.t('flashcards:session.errors.invalidResumeResponse'));
      }
      const resultRow = result as Record<string, unknown>;
      const state = resultRow.state;
      const stateId = state && typeof state === 'object'
        ? (state as Record<string, unknown>).id
        : undefined;
      if (stateId !== lastSuspended.cardStateId || typeof resultRow.changed !== 'boolean') {
        throw new Error(i18n.t('flashcards:session.errors.mismatchedResumeResponse'));
      }
      set((state) => {
        const queue = state.queue.map((card) => (
          card.id === lastSuspended.cardStateId ? { ...card, suspended: false, buried: false } : card
        ));
        // Never rewind to an unrelated (possibly completed) card if a peer
        // removed the target while the resume request was in flight.
        const liveIndex = queue.findIndex((card) => card.id === lastSuspended.cardStateId);
        if (liveIndex < 0) {
          return { ratingBusy: false, lastSuspended: null };
        }
        return {
          queue,
          queueIndex: liveIndex,
          flipped: false,
          flippedAtMs: null,
          ratingPreviews: null,
          ratingBusy: false,
          lastSuspended: null,
          error: null,
          errorKind: null,
        };
      });
      emitDueRefresh();
      return true;
    } catch (error) {
      if (get().sessionGeneration !== sessionGeneration) return false;
      set({
        ratingBusy: false,
        error: errorMessage(error, i18n.t('flashcards:session.errors.resumeFailed')),
        errorKind: 'resume',
      });
      return false;
    } finally {
      if (get().sessionGeneration === sessionGeneration) flushPendingExternalRates();
    }
  },

  skipCurrent: () => {
    const { queue, queueIndex, ratingBusy, errorKind } = get();
    if (ratingBusy) return;
    const current = queue[queueIndex];
    if (!current) return;
    // 已是最后一张：无处可挪，仅收起背面
    if (queueIndex >= queue.length - 1) {
      set({ flipped: false, flippedAtMs: null, ratingPreviews: null });
      return;
    }
    const next = [...queue];
    const [moved] = next.splice(queueIndex, 1);
    if (moved) next.push(moved);
    set({
      queue: next,
      queueIndex: nextReviewableIndex(next, queueIndex),
      ...(errorKind === 'rate' ? { error: null, errorKind: null } : {}),
      flipped: false,
      flippedAtMs: null,
      ratingPreviews: null,
      lastRated: null,
    });
  },

  endSession: () => {
    set({
      sessionGeneration: get().sessionGeneration + 1,
      statsFetchGen: get().statsFetchGen + 1,
      pendingExternalRateIds: [],
      pendingExternalRatePairs: [],
      pendingRateOp: null,
      screen: 'today',
      sessionMode: null,
      flipped: false,
      flippedAtMs: null,
      lastRated: null,
      ratingBusy: false,
      loading: false,
      error: null,
      errorKind: null,
      lastReview: null,
      reviewHistory: [],
      lastSuspended: null,
      retryBatchRequest: null,
      sessionRatedCount: 0,
      sessionAgainCount: 0,
      sessionAgainCardIds: [],
      sessionRatingCounts: emptyRatingCounts(),
      sessionStreak: 0,
      sessionBestStreak: 0,
      sessionStartedAtMs: null,
      remainingDueAfterSession: null,
      ratingPreviews: null,
      lastSchedule: null,
    });
    emitDueRefresh();
  },

  resetFlip: () => set({ flipped: false, flippedAtMs: null, ratingPreviews: null }),
}));

let fsrsDayRolloverTimer: ReturnType<typeof setTimeout> | null = null;
let inFlightDayRolloverRefresh: Promise<boolean> | null = null;

export function stopFsrsDayRolloverTimer(): void {
  if (fsrsDayRolloverTimer !== null) {
    clearTimeout(fsrsDayRolloverTimer);
    fsrsDayRolloverTimer = null;
  }
}

function scheduleFsrsDayRolloverTimer(dayRolloverHour: number): void {
  stopFsrsDayRolloverTimer();
  const delayMs = msUntilNextDayBoundary(new Date(), dayRolloverHour);
  fsrsDayRolloverTimer = setTimeout(() => {
    fsrsDayRolloverTimer = null;
    void useFsrsReviewStore.getState().refreshIfDayRolledOver();
  }, delayMs);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const handleDayRolloverWake = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    void useFsrsReviewStore.getState().refreshIfDayRolledOver();
  };
  window.addEventListener('focus', handleDayRolloverWake);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleDayRolloverWake);
  }
}

function flushPendingExternalRates(): void {
  const state = useFsrsReviewStore.getState();
  if (state.ratingBusy || (state.pendingExternalRateIds.length === 0 && state.pendingExternalRatePairs.length === 0)) {
    return;
  }
  const ids = state.pendingExternalRateIds;
  const pairs = state.pendingExternalRatePairs;
  useFsrsReviewStore.setState({ pendingExternalRateIds: [], pendingExternalRatePairs: [] });
  if (ids.length > 0) {
    state.reconcileExternalRate(ids, pairs.length > 0 ? { cardLogPairs: pairs } : undefined);
  }
}
provideStudySpaceReview(async (cardIds) => {
  const store = useFsrsReviewStore.getState();
  if (cardIds.length > 0) return store.startBatchSession(cardIds);
  store.setScreen('today');
  return false;
});
