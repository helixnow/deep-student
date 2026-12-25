/**
 * 记录级冲突列表面板
 *
 * 展示所有数据库 `__sync_conflicts` 表里未解决的冲突。
 * 每条冲突用 side-by-side 展示 local / cloud 两份数据，让用户选择：
 * - 保留本地：云端值被丢弃（落败方保留在冲突表做留痕）
 * - 采用云端：本地值被覆盖
 * - 手动合并：默认展示人类可读的字段级差异对比表（支持逐字段点选采用本机/云端值，
 *   以及一键全部保留本机/全部采用云端），原始 JSON 编辑器折叠进 `<details>` 高级区，
 *   非对象或非法 JSON 时自动展开回退。
 *
 * 这是 简洁风格"冲突副本"的替代方案——在行级 LWW 架构下
 * 让用户能看到并手动决策原本会被 LWW 丢弃的数据。
 */

import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { CheckCircle, PencilSimple, CircleNotch, Trash, CaretRight } from '@phosphor-icons/react';
import * as DataGovernanceApi from '@/api/dataGovernance';
import type { RecordConflictRow, SyncSnapshotBatchRow } from '@/api/dataGovernance';
import { getDatabaseDisplayName, getSyncTableDisplayName as getConflictTableDisplayName } from '@/types/dataGovernance';
import { DsButton } from '@/components/ui/DsButton';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Textarea } from '@/components/ui/shad/Textarea';
import { GroupTitle } from '../settingsTabPrimitives';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { notifyLearningSync, onLearningSync } from '@/events/learningSync';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import { isWebUiShell } from '@/utils/platform';
import { getErrorDetails, getErrorMessage } from '@/utils/errorUtils';
import { cn } from '@/lib/utils';
import {
  conflictIds, conflictKey, conflictPageSize, pairKey, readConflictWindow, sameConflict, withoutResolved,
  type ConflictGroup,
} from './recordConflictQueue';
import {
  dbJsonEquals, isJsonObject, JsonFloat, stringifyJsonLossless, type DbJson,
} from '../../../../../host/platform/util/lossless-json';
import { parseJsonDocument, type JsonNode } from '../../../../../host/platform/util/json-exact';

type TranslateFn = (key: string, opts?: Record<string, unknown>) => string;

export { getConflictTableDisplayName };

export function getConflictFieldDisplayName(fieldKey: string, t: TranslateFn): string {
  const key = `data:governance.conflict_field_labels.${fieldKey}`;
  const translated = t(key, { defaultValue: fieldKey });
  return translated === key ? fieldKey : translated;
}

const changedMergeBaselineCode = '[E_SYNC_MERGE_LOCAL_UPDATED]';

// The host reports this only after the record transaction commits.
function profileRefreshFailed(error: unknown) {
  const { code, message } = getErrorDetails(error);
  return code === 'E_SYNC_PROFILE_REFRESH' || message?.startsWith('[E_SYNC_PROFILE_REFRESH]');
}

function formatConflictError(
  error: unknown,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const raw = getErrorMessage(error);
  if (isOutdatedDecision(error)) return t('data:governance.conflict_changed');
  if (raw.includes('E_SYNC_NOTE_FORMAT_CONFLICT')) return t('data:governance.note_format_conflict');
  if (raw.includes('E_SYNC_CASCADE_DELETE_CONFLICT')) return t('data:governance.cascade_delete_conflict');
  if (profileRefreshFailed(error)) return t('data:governance.profile_refresh');
  if (raw.includes('E_SYNC_PENDING_RECORD_DECISION')) return t('data:governance.pending_record_decision');
  if (raw.includes('E_SYNC_FILE_PURGE_DECISION_REQUIRED')) return t('data:governance.file_purge_decision_required');
  if (raw.includes(changedMergeBaselineCode)) {
    return t('data:governance.merge_local_updated');
  }
  if (
    /command\s+[a-z0-9_.-]+\s+not\s+allowed(?:\s+by\s+ACL|\s+on\b[^\n]*)?/i.test(raw) ||
    /not\s+allowed\s+by\s+ACL/i.test(raw)
  ) {
    return t('data:governance.acl_permission_denied', {
      defaultValue: '当前环境暂无权执行该同步操作，请检查应用权限或版本配置后重试。',
    });
  }
  return raw;
}

const PRIMARY_CONTENT_KEYS: readonly string[] = [
  'title',
  'name',
  'file_name',
  'front',
  'question',
  'prompt',
  'subject',
  'topic',
  'content_md',
  'content',
  'data',
  'body',
  'markdown',
  'text',
  'back',
  'answer',
  'description',
  'tags',
];

const METADATA_KEYS: ReadonlySet<string> = new Set([
  'id',
  'resource_id',
  'source_id',
  'source_table',
  'hash',
  'external_hash',
  'content_hash',
  'sha256',
  'blob_hash',
  'storage_mode',
  'created_at',
  'updated_at',
  'deleted_at',
  'device_id',
  'local_version',
  'sync_version',
  'ref_count',
  'props',
  'metadata_json',
  'status',
  'type',
  'mime_type',
  'size',
  'is_favorite',
]);

interface ConflictPreviewContext {
  title?: string;
  content?: string;
  noteId?: string;
  resourceId?: string;
}

const BODY_STRING_KEYS = new Set(['content_md', 'content', 'data', 'body', 'markdown', 'text']);

function extractStringField(
  obj: Record<string, unknown> | null | undefined,
  keys: readonly string[],
  allowWhitespaceOnly = false,
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && ((allowWhitespaceOnly && BODY_STRING_KEYS.has(key)) ? true : val.trim().length > 0)) {
      return val;
    }
  }
  return undefined;
}

function summarizeReadableTitle(
  primaryObj: Record<string, unknown> | null | undefined,
  secondaryObj: Record<string, unknown> | null | undefined,
  fetched?: ConflictPreviewContext,
): string | undefined {
  const explicit =
    extractStringField(primaryObj, ['title', 'name', 'file_name', 'original_document_name', 'front', 'question', 'prompt', 'subject', 'topic']) ??
    extractStringField(secondaryObj, ['title', 'name', 'file_name', 'original_document_name', 'front', 'question', 'prompt', 'subject', 'topic']) ??
    fetched?.title;
  if (explicit) return explicit.trim();

  const body =
    extractStringField(primaryObj, ['content_md', 'content', 'data', 'body', 'markdown', 'text']) ??
    extractStringField(secondaryObj, ['content_md', 'content', 'data', 'body', 'markdown', 'text']) ??
    fetched?.content;
  if (!body) return undefined;
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  return firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine;
}

interface ConflictPair extends ConflictGroup {
  decision?: ConflictDecision;
  answers?: { local: AnswerTotals; cloud: AnswerTotals };
}

interface AnswerTotals {
  attempts: number;
  correct: number;
  answer?: string;
  verdict?: 'correct' | 'incorrect';
}

function answerTotals(row: Record<string, unknown> | null): AnswerTotals | undefined {
  if (!row || row.deleted_at != null || typeof row.attempt_count !== 'number' || typeof row.correct_count !== 'number') return;
  return {
    attempts: row.attempt_count, correct: row.correct_count,
    answer: typeof row.user_answer === 'string' ? row.user_answer : undefined,
    verdict: row.is_correct === 1 ? 'correct' : row.is_correct === 0 ? 'incorrect' : undefined,
  };
}

interface ReviewProgress {
  reps: number;
  lastReview: number | null;
}

type ConflictDecision =
  | { kind: 'grade'; relatedIds: number[]; activity?: { mode: 'continued' | 'edited' | 'reset' | 'changed'; baseline: string; attempts?: number; canUseCloud: boolean } }
  | { kind: 'cascade'; active: ResolutionSide; trash: boolean; retainedInTrash: boolean; taskCount?: number; tables: { name: string; count: number }[]; pending: number }
  | { kind: 'file'; page?: number; bookmarks: { page: number; title: string }[] }
  | { kind: 'review'; local: ReviewProgress | null; cloud: ReviewProgress | null };

function cascadeMessages(decision: Extract<ConflictDecision, { kind: 'cascade' }>) {
  if (decision.taskCount && decision.trash) return {
    explanation: 'data:governance.task_tree_trash_choice',
    title: 'data:governance.confirm_trash_choice',
    description: 'data:governance.confirm_task_tree_trash',
  };
  if (decision.taskCount) {
    const tree = decision.taskCount > 1;
    const trashChoice = tree ? 'data:governance.retain_task_tree_choice' : 'data:governance.retain_task_choice';
    const activeChoice = tree ? 'data:governance.keep_task_tree_choice' : 'data:governance.keep_task_choice';
    return {
      explanation: decision.retainedInTrash ? trashChoice : activeChoice,
      title: 'data:governance.confirm_purge_task_title',
      description: tree ? 'data:governance.confirm_purge_task_tree' : 'data:governance.confirm_purge_task',
    };
  }
  if (decision.retainedInTrash) return {
    explanation: 'data:governance.retain_trash_choice',
    title: 'data:governance.confirm_purge_title',
    description: 'data:governance.confirm_purge_both',
  };
  if (decision.trash) return {
    explanation: 'data:governance.related_trash_choice',
    title: 'data:governance.confirm_trash_choice',
    description: 'data:governance.confirm_related_trash',
  };
  return {
    explanation: 'data:governance.related_delete_choice',
    title: 'data:governance.confirm_purge_title',
    description: 'data:governance.confirm_related_deletion',
  };
}

function objectField(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function previewBookmarks(value: unknown): { page: number; title: string }[] {
  // Some clients send a JSON column and others a decoded array.
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const bookmark = objectField(entry);
    return typeof bookmark?.page === 'number' && typeof bookmark.title === 'string'
      ? [{ page: bookmark.page, title: bookmark.title }] : [];
  });
}

function cascadeDecision(pair: ConflictPair, local: string, cloud: string): ConflictDecision | undefined {
  const left = parseConflictPlainObject(local);
  const right = parseConflictPlainObject(cloud);
  const deleted = (row: typeof left, json: string) =>
    json.trim() === 'null' || row?.deleted_at != null ||
    (pair.tableName === 'chat_v2_sessions' && row?.persist_status === 'deleted');
  const bothDeleted = deleted(left, local) && deleted(right, cloud);
  // A normal note edited on one side and deleted on the other still uses
  // the note editor and copy flow. Only the Trash vs purge decision is grouped.
  if (pair.tableName === 'notes' && !bothDeleted) return;
  // A soft-deleted copy can still be kept when the other side was purged.
  const localDeleted = bothDeleted ? local.trim() === 'null' : deleted(left, local);
  const cloudDeleted = bothDeleted ? cloud.trim() === 'null' : deleted(right, cloud);
  if (localDeleted === cloudDeleted) return;
  const live = localDeleted ? right : left;
  if (live?.id !== pair.recordId) return;
  const marker = objectField(live.__sync_cascade_delete);
  if (marker?.version !== 1 || typeof marker.pending !== 'number' || !Array.isArray(marker.tables)) return;
  const tables = marker.tables.flatMap(value => {
    const row = objectField(value);
    return typeof row?.table_name === 'string' && typeof row.count === 'number' && row.count > 0
      ? [{ name: row.table_name, count: row.count }] : [];
  });
  const removed = localDeleted ? left : right;
  const inTrash = (row: typeof left) => ((pair.tableName === 'todo_lists' || pair.tableName === 'todo_items' || pair.tableName === 'notes')
    && typeof row?.deleted_at === 'string' && row.deleted_at !== '')
    || (pair.tableName === 'chat_v2_sessions' && row?.persist_status === 'deleted' && row.deleted_at == null);
  if (bothDeleted && !inTrash(live)) return;
  return { kind: 'cascade', active: localDeleted ? 'keep_cloud' : 'keep_local',
    trash: inTrash(removed), retainedInTrash: bothDeleted, tables, pending: marker.pending,
    taskCount: pair.tableName === 'todo_items' ? tables.find(table => table.name === 'todo_items')?.count : undefined };
}

/** Only the repository's verified conflict snapshots have these projections.
 * The file ID in the local snapshot can be an alias of the removed record. */
function conflictDecision(pair: ConflictPair): ConflictDecision | undefined {
  if (pair.databaseName === 'vfs' && pair.tableName === 'questions' && pair.locals.length === 1 && pair.clouds.length === 1) {
    const data = parseConflictPlainObject(pair.locals[0].data_json);
    const ids = data?.__sync_answer_decision;
    if (Array.isArray(ids) && ids.length === 4 && ids.every(Number.isSafeInteger)) {
      const activity = objectField(data?.__sync_answer_activity);
      const mode = activity?.mode;
      if (activity && typeof activity.baseline === 'string' &&
          (mode === 'continued' || mode === 'edited' || mode === 'reset' || mode === 'changed')) {
        return { kind: 'grade', relatedIds: ids, activity: { mode, baseline: activity.baseline,
          canUseCloud: activity.canUseCloud === true, attempts: typeof activity.attempts === 'number' ? activity.attempts : undefined } };
      }
      return { kind: 'grade', relatedIds: ids };
    }
  }
  const isFile = pair.databaseName === 'vfs' && pair.tableName === 'files';
  const isCard = pair.databaseName === 'mistakes' && pair.tableName === 'anki_cards';
  const isParent = (pair.databaseName === 'mistakes' && pair.tableName === 'document_tasks')
    || (pair.databaseName === 'vfs' && (pair.tableName === 'todo_lists' || pair.tableName === 'todo_items' || pair.tableName === 'notes'))
    || (pair.databaseName === 'chat_v2' && pair.tableName === 'chat_v2_sessions');
  if ((!isFile && !isCard && !isParent) || !pair.locals.length || !pair.clouds.length) return;
  const local = pair.locals[pair.locals.length - 1].data_json;
  const cloud = pair.clouds[pair.clouds.length - 1].data_json;
  if (isParent) return cascadeDecision(pair, local, cloud);
  if (isFile) {
    const file = parseConflictPlainObject(local);
    const marker = objectField(file?.__sync_file_purge);
    if (marker?.removed_id !== pair.recordId || cloud.trim() !== 'null') return;
    const page = file?.last_page;
    return {
      kind: 'file',
      page: typeof page === 'number' && page > 0 ? page : undefined,
      bookmarks: previewBookmarks(file?.bookmarks_json),
    };
  }
  const side = (json: string): ReviewProgress | null | undefined => {
    const card = parseConflictPlainObject(json);
    if (json.trim() === 'null' || card?.deleted_at != null) return null;
    const saved = objectField(card?.__sync_card_review);
    if (typeof saved?.reps !== 'number') return;
    const last = saved.last_review_ms;
    return { reps: saved.reps, lastReview: typeof last === 'number' && Number.isFinite(new Date(last).getTime()) ? last : null };
  };
  const left = side(local);
  const right = side(cloud);
  if (left !== undefined && right !== undefined && (left || right)) {
    return { kind: 'review', local: left, cloud: right };
  }
}

type ResolutionSide = 'keep_local' | 'keep_cloud';

function isOutdatedDecision(error: unknown) {
  const raw = getErrorMessage(error);
  return raw.includes('E_SYNC_CONFLICT_CHANGED') || raw.includes('旧决策未执行');
}

export interface ConflictFieldDiffRow {
  key: string;
  localPresent: boolean;
  localValue: unknown;
  cloudPresent: boolean;
  cloudValue: unknown;
  mergedPresent: boolean;
  mergedValue: unknown;
  hasDiff: boolean;
  matchesLocal: boolean;
  matchesCloud: boolean;
  selectedSource: 'local' | 'cloud' | 'both' | 'custom';
}

function groupConflicts(rows: RecordConflictRow[]) {
  const byKey = new Map<string, ConflictPair>();
  for (const r of rows) {
    const key = conflictKey(r.database_name, r.table_name, r.record_id);
    const pair = byKey.get(key) ?? {
      databaseName: r.database_name,
      tableName: r.table_name,
      recordId: r.record_id,
      locals: [],
      clouds: [],
    };
    if (r.side === 'local') pair.locals.push(r);
    else pair.clouds.push(r);
    byKey.set(key, pair);
  }
  for (const pair of byKey.values()) {
    pair.locals.sort((a, b) => a.id - b.id);
    pair.clouds.sort((a, b) => a.id - b.id);
    pair.decision = conflictDecision(pair);
    if (pair.databaseName === 'vfs' && pair.tableName === 'questions') {
      const left = parseConflictPlainObject(pair.locals.at(-1)?.data_json);
      const right = parseConflictPlainObject(pair.clouds.at(-1)?.data_json);
      const local = answerTotals(left);
      const cloud = answerTotals(right);
      if (local && cloud && (local.attempts !== cloud.attempts || local.correct !== cloud.correct
        || left?.last_attempt_at !== right?.last_attempt_at || left?.user_answer !== right?.user_answer
        || left?.is_correct !== right?.is_correct)) {
        pair.answers = { local, cloud };
      }
    }
  }
  return { pairs: Array.from(byKey.values()), pairsByKey: byKey };
}

// Some supported WebViews do not expose JSON.parse numeric source tokens.
// Losing a number can also hide a review/delete marker from the bulk filter.
function conflictValue(node: JsonNode): DbJson {
  switch (node.kind) {
    case 'null': return null;
    case 'bool':
    case 'string': return node.value;
    case 'object': return Object.fromEntries(node.members.map(({ key, value }) => [key, conflictValue(value)]));
    case 'array': return node.items.map(conflictValue);
    case 'number': {
      const { raw } = node.value;
      const value = Number(raw);
      if (/[.eE]/.test(raw)) return new JsonFloat(value, raw);
      return Number.isSafeInteger(value) ? value : BigInt(raw);
    }
  }
}

const parseConflictJson = (text: string) => conflictValue(parseJsonDocument(text));

// SQLite integers can exceed 2^53. Preserve numeric tokens through every
// structured edit, including edits to an unrelated field or note body.
function formatMergeJson(value: unknown): string {
  return stringifyJsonLossless(value as DbJson, true);
}

function tryFormatJson(s: string): string {
  try {
    return formatMergeJson(parseConflictJson(s));
  } catch {
    return s;
  }
}

/**
 * 尝试将 JSON 文本解析为普通键值对对象（排除 null、数组与原始类型）。
 */
export function parseConflictPlainObject(raw?: string | null): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = parseConflictJson(raw);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function areConflictFieldValuesEqual(
  aPresent: boolean,
  aValue: unknown,
  bPresent: boolean,
  bValue: unknown,
): boolean {
  if (aPresent !== bPresent) return false;
  if (!aPresent) return true;
  return dbJsonEquals(aValue as DbJson, bValue as DbJson);
}

export function formatConflictFieldValue(
  present: boolean,
  value: unknown,
  absentLabel: string,
  emptyLabel: string,
): string {
  if (!present) return absentLabel;
  if (value === null) return 'null';
  if (value === '') return emptyLabel;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return formatMergeJson(value);
  } catch {
    return String(value);
  }
}

/**
 * 构建本机版本、云端版本与当前合并对象之间的字段级差异行（差异字段置顶）。
 */
export function buildConflictFieldDiffs(
  localObj: Record<string, unknown> | undefined,
  cloudObj: Record<string, unknown> | undefined,
  mergedObj: Record<string, unknown>,
): ConflictFieldDiffRow[] {
  const keySet = new Set<string>();
  if (localObj) {
    for (const k of Object.keys(localObj)) keySet.add(k);
  }
  if (cloudObj) {
    for (const k of Object.keys(cloudObj)) keySet.add(k);
  }
  for (const k of Object.keys(mergedObj)) keySet.add(k);

  const rows: ConflictFieldDiffRow[] = Array.from(keySet).map((key) => {
    const localPresent = localObj ? Object.prototype.hasOwnProperty.call(localObj, key) : false;
    const localValue = localPresent && localObj ? localObj[key] : undefined;
    const cloudPresent = cloudObj ? Object.prototype.hasOwnProperty.call(cloudObj, key) : false;
    const cloudValue = cloudPresent && cloudObj ? cloudObj[key] : undefined;
    const mergedPresent = Object.prototype.hasOwnProperty.call(mergedObj, key);
    const mergedValue = mergedPresent ? mergedObj[key] : undefined;

    const hasDiff =
      localObj !== undefined && cloudObj !== undefined
        ? !areConflictFieldValuesEqual(localPresent, localValue, cloudPresent, cloudValue)
        : true;

    const matchesLocal =
      localObj !== undefined &&
      areConflictFieldValuesEqual(mergedPresent, mergedValue, localPresent, localValue);
    const matchesCloud =
      cloudObj !== undefined &&
      areConflictFieldValuesEqual(mergedPresent, mergedValue, cloudPresent, cloudValue);

    let selectedSource: ConflictFieldDiffRow['selectedSource'] = 'custom';
    if (matchesLocal && matchesCloud) {
      selectedSource = 'both';
    } else if (matchesLocal) {
      selectedSource = 'local';
    } else if (matchesCloud) {
      selectedSource = 'cloud';
    }

    return {
      key,
      localPresent,
      localValue,
      cloudPresent,
      cloudValue,
      mergedPresent,
      mergedValue,
      hasDiff,
      matchesLocal,
      matchesCloud,
      selectedSource,
    };
  });

  // 存在差异的字段优先排在顶部，方便学习者一眼定位冲突内容
  return rows.sort((a, b) => Number(b.hasDiff) - Number(a.hasDiff));
}

export function applyFieldChoiceToMergedObject(
  mergedObj: Record<string, unknown>,
  sourceObj: Record<string, unknown>,
  fieldKey: string,
): Record<string, unknown> {
  if (Object.prototype.hasOwnProperty.call(sourceObj, fieldKey)) {
    return { ...mergedObj, [fieldKey]: sourceObj[fieldKey] };
  }
  const next = { ...mergedObj };
  delete next[fieldKey];
  return next;
}

/**
 * 本地化展示冲突检出时间。
 *
 * `detected_at` 来自 SQLite `datetime('now')`，格式为不带时区标记的 UTC
 * （"YYYY-MM-DD HH:MM:SS"）。直接 `new Date()` 会被按本地时区解析，
 * 因此先补上 UTC 标记再转为用户本地时间。无法解析时原样返回。
 */
export function formatDetectedAt(detectedAt: string): string {
  const trimmed = detectedAt.trim();
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const normalized = hasTimezone ? trimmed : `${trimmed.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return detectedAt;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function getConflictCopyLabelForLocale(locale?: string | null): string {
  return typeof locale === 'string' && /^en(?:[-_]|$)/i.test(locale.trim())
    ? 'Conflict copy'
    : '本地冲突副本';
}

const snapshotKey = (batch: SyncSnapshotBatchRow) => JSON.stringify([batch.database_name, batch.batch_id]);
const sourcePageSize = 50;
const disclosureClass = 'cursor-pointer max-lg:min-h-[var(--touch-target-size)] max-lg:py-3 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]';
const wrapActionClass = '!h-auto min-w-0 max-w-full !whitespace-normal [overflow-wrap:anywhere] py-1.5 max-lg:min-h-[var(--touch-target-size)] lg:min-h-[var(--button-height-sm)]';

// React calls this stable ref only when the copyable field mounts. Let
// keyboard users continue there if removal of the editor left focus on body.
function focusDetachedDraft(field: HTMLTextAreaElement | null) {
  if (field && document.activeElement === document.body && !field.closest('[hidden], [inert]')) {
    field.focus();
  }
}

function RestoredSyncRecords({ batch }: { batch: SyncSnapshotBatchRow }) {
  const { t } = useTranslation(['data', 'common']);
  const [offset, setOffset] = useState<number | null>(null);
  const [rows, setRows] = useState<DataGovernanceApi.RestoredSyncRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (offset === null) return;
    let cancelled = false;
    DataGovernanceApi.listRestoredSyncRecords(batch.database_name, batch.batch_id, offset, sourcePageSize)
      .then(records => { if (!cancelled) setRows(records); })
      .catch(e => { if (!cancelled) setError(formatConflictError(e, t)); });
    return () => { cancelled = true; };
  }, [batch.batch_id, batch.database_name, offset, t]);

  const showPage = (next: number | null) => {
    setRows(null);
    setError(null);
    setOffset(next);
  };

  return (
    <>
      <DsButton
        variant="ghost"
        size="sm"
        aria-expanded={offset !== null}
        onClick={() => showPage(offset === null ? 0 : null)}
        className={cn(wrapActionClass, 'text-xs')}
      >
        {offset === null ? t('data:governance.snapshot_read_source') : t('data:governance.snapshot_hide_source')}
      </DsButton>
      {offset !== null && (
        <div className="w-full min-w-0 space-y-2 border-t border-border/40 pt-2 [overflow-wrap:anywhere]">
          <p className="text-muted-foreground">{t('data:governance.snapshot_source_hint')}</p>
          {error ? (
            <p role="alert">{t('data:governance.snapshot_load_failed', { error })}</p>
          ) : rows === null ? (
            <p role="status">{t('common:loading')}</p>
          ) : rows.length === 0 ? (
            <p role="status">{t('data:governance.snapshot_source_empty')}</p>
          ) : rows.map((row, index) => (
            <details key={offset + index} className="rounded border border-border/40 bg-background p-2">
              <summary className={cn(disclosureClass, "py-1")}>
                <span className="font-medium">{getConflictTableDisplayName(row.table_name, t)}</span>
                {' · '}{t(`data:governance.snapshot_source_${row.source}`)}
                {row.side === 'local' && <> · {t('data:governance.snapshot_source_local')}</>}
                {row.side === 'cloud' && <> · {t('data:governance.snapshot_source_cloud')}</>}
                <span className="block text-muted-foreground">{row.record_id} · {formatDetectedAt(row.created_at)}</span>
              </summary>
              <p className="mb-1 select-text text-muted-foreground">{[row.source_device_id, row.reason].filter(Boolean).join(' · ')}</p>
              <pre dir="auto" className="max-h-64 select-text overflow-auto whitespace-pre-wrap rounded bg-muted/50 p-2">
                {row.data_json ?? t('data:governance.snapshot_source_absent')}
              </pre>
            </details>
          ))}
          {batch.record_count > sourcePageSize && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <DsButton size="sm" variant="ghost" disabled={offset === 0}
                onClick={() => showPage(offset - sourcePageSize)}>{t('common:pagination.previous')}</DsButton>
              {rows && rows.length > 0 && (
                <span>{t('data:governance.snapshot_source_range', {
                  start: offset + 1, end: offset + rows.length, total: batch.record_count,
                })}</span>
              )}
              <DsButton size="sm" variant="ghost" disabled={!rows?.length || offset + rows.length >= batch.record_count}
                onClick={() => showPage(offset + sourcePageSize)}>{t('common:pagination.next')}</DsButton>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export const RecordConflictsPanel: React.FC<{
  refreshSignal?: string | number;
  onCountChange?: (totalGroups: number) => void;
  focusSignal?: number;
  localDeviceId?: string | null;
}> = ({ refreshSignal, onCountChange, focusSignal = 0, localDeviceId }) => {
  const { t, i18n } = useTranslation(['data', 'common', 'sync']);
  const [rows, setRows] = useState<RecordConflictRow[]>([]);
  const [totalGroups, setTotalGroups] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const openedLimit = useRef(conflictPageSize);
  // Block re-entry before React commits disabled buttons. A baseline read
  // may be superseded by a refresh, a write must complete on the host.
  const operationInFlight = useRef<'write' | { pair: ConflictPair } | null>(null);
  const [resolvingKey, setResolvingKey] = useState<string | null>(null);
  const [pendingKeepLocal, setPendingKeepLocal] = useState<ConflictPair | null>(null);
  const [mergeLocalData, setMergeLocalData] = useState<string | null>();
  const [answerMergeJson, setAnswerMergeJson] = useState<string>();
  const [mergeSource, setMergeSource] = useState<ConflictPair | null>(null);
  const [mergeNeedsRefresh, setMergeNeedsRefresh] = useState(false);
  const draftNumber = useRef(0);
  const [detachedDrafts, setDetachedDrafts] = useState<Array<{
    id: number; databaseName: string; tableName: string; recordId: string; text: string;
  }>>([]);
  const [mergeText, setMergeText] = useState('');
  const [rawJsonOpen, setRawJsonOpen] = useState(false);
  const [purging, setPurging] = useState(false);
  const [jumpHighlighted, setJumpHighlighted] = useState(false);
  // [R11-history] 自动快照批次（批量解决/库级策略覆盖前系统自动创建，可单批回退）
  const [snapshotBatches, setSnapshotBatches] = useState<SyncSnapshotBatchRow[]>([]);
  const [snapshotLimit, setSnapshotLimit] = useState(20);
  const [snapshotLoading, setSnapshotLoading] = useState(true);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const snapshotGeneration = useRef(0);
  const snapshotSection = useRef<HTMLDivElement>(null);
  const [rollingBackBatch, setRollingBackBatch] = useState<string | null>(null);
  const [pendingBulkResolution, setPendingBulkResolution] = useState<{
    resolution: ResolutionSide; targets: ConflictPair[];
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    pair: ConflictPair; resolution: ResolutionSide; label: string; title: string;
  } | null>(null);
  const [pendingRollbackBatch, setPendingRollbackBatch] = useState<SyncSnapshotBatchRow | null>(null);
  const [conflictPreviews, setConflictPreviews] = useState<Record<string, ConflictPreviewContext>>({});
  const requestGeneration = useRef(0);
  const sectionRef = useRef<HTMLElement | null>(null);
  const titleId = React.useId();
  const returnToConflict = useRef<string | null>(null);
  const keepLocalBar = useRef<HTMLDivElement>(null);
  const [deleteDialogExiting, setDeleteDialogExiting] = useState(false);
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    if (!focusSignal) return;
    const target = sectionRef.current;
    target?.focus({ preventScroll: true });
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    target?.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    setJumpHighlighted(true);
    const timer = window.setTimeout(() => setJumpHighlighted(false), 1800);
    return () => window.clearTimeout(timer);
  }, [focusSignal]);

  const { pairs, pairsByKey } = useMemo(() => groupConflicts(rows), [rows]);
  const mergeEditing = mergeSource && pairKey(mergeSource);
  const busy = resolvingKey !== null || rollingBackBatch !== null || purging;
  const decisionsDisabled = busy || loading || loadError !== null;
  const mergeConflictIds = useMemo(() => mergeSource ? conflictIds(mergeSource) : [], [mergeSource]);

  const closeMerge = useCallback(() => {
    setMergeSource(null);
    setMergeLocalData(undefined);
    setAnswerMergeJson(undefined);
    setMergeNeedsRefresh(false);
    setMergeText('');
    setRawJsonOpen(false);
  }, []);

  React.useLayoutEffect(() => {
    const isCurrent = (pair: ConflictPair) => {
      const current = pairsByKey.get(pairKey(pair));
      return current && sameConflict(current, pair);
    };
    const operation = operationInFlight.current;
    if (operation && operation !== 'write' && !isCurrent(operation.pair)) {
      operationInFlight.current = null;
      setResolvingKey(null);
      returnToConflict.current = pairKey(operation.pair);
    }
    if (pendingKeepLocal && !isCurrent(pendingKeepLocal)) setPendingKeepLocal(null);
    if ((pendingDelete && !isCurrent(pendingDelete.pair)) ||
        (pendingBulkResolution && !pendingBulkResolution.targets.every(isCurrent))) {
      setPendingDelete(null);
      setPendingBulkResolution(null);
      showGlobalNotification('warning', tRef.current('data:governance.conflict_changed'));
    }
    // A focus refresh can observe our own committed row before the write
    // reply arrives. Only detach the draft after that request has settled.
    if (!mergeSource || (operation === 'write' && resolvingKey === mergeEditing)) return;
    const current = pairsByKey.get(pairKey(mergeSource));
    if (!current || current.decision) {
      // Another device may have settled this group. Leave a copyable draft
      // without letting it lock other groups or attach to a future conflict.
      const { databaseName, tableName, recordId } = mergeSource;
      const draft = { id: ++draftNumber.current, databaseName, tableName, recordId, text: mergeText };
      setDetachedDrafts(current => [...current, draft]);
      closeMerge();
    } else if (!sameConflict(current, mergeSource)) {
      setMergeNeedsRefresh(true);
    }
  }, [pairsByKey, pendingKeepLocal, pendingDelete, pendingBulkResolution, mergeSource, mergeText, closeMerge, resolvingKey, mergeEditing]);

  useEffect(() => () => {
    ++requestGeneration.current;
    ++snapshotGeneration.current;
  }, []);

  React.useLayoutEffect(() => {
    if (deleteDialogExiting) return;
    const key = returnToConflict.current;
    if (key === null || resolvingKey !== null || loading) return;
    returnToConflict.current = null;
    const section = sectionRef.current;
    if (!section || section.closest('[hidden], [inert]')) return;
    const active = document.activeElement;
    // Never steal focus back from someone who moved on during a request.
    if (active && active !== document.body && active !== section) return;
    const card = Array.from(section.querySelectorAll<HTMLElement>('[data-conflict-key]'))
      .find(el => el.dataset.conflictKey === key);
    const target = card?.querySelector<HTMLElement>('[data-conflict-editor]') ?? card ?? section;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: 'start' });
  }, [deleteDialogExiting, loading, resolvingKey, mergeEditing, pendingKeepLocal]);

  React.useLayoutEffect(() => {
    if (!pendingKeepLocal) return;
    const bar = keepLocalBar.current;
    bar?.focus({ preventScroll: true });
    bar?.scrollIntoView?.({ block: 'nearest' });
  }, [pendingKeepLocal]);

  const siblingContextMap = useMemo(() => {
    const resourcesById = new Map<string, { local?: Record<string, unknown>; cloud?: Record<string, unknown> }>();
    const notesByResourceId = new Map<string, { noteId: string; local?: Record<string, unknown>; cloud?: Record<string, unknown> }>();

    for (const pair of pairs) {
      if (pair.databaseName !== 'vfs') continue;
      const latestLocal = pair.locals[pair.locals.length - 1];
      const latestCloud = pair.clouds[pair.clouds.length - 1];
      const localObj = latestLocal ? parseConflictPlainObject(latestLocal.data_json) ?? undefined : undefined;
      const cloudObj = latestCloud ? parseConflictPlainObject(latestCloud.data_json) ?? undefined : undefined;
      if (pair.tableName === 'resources') {
        resourcesById.set(pair.recordId, { local: localObj, cloud: cloudObj });
      } else if (pair.tableName === 'notes') {
        const resId =
          extractStringField(localObj, ['resource_id']) ??
          extractStringField(cloudObj, ['resource_id']);
        if (resId) {
          notesByResourceId.set(resId, { noteId: pair.recordId, local: localObj, cloud: cloudObj });
        }
      }
    }
    return { resourcesById, notesByResourceId };
  }, [pairs]);

  const refresh = useCallback(async (append?: { rows: RecordConflictRow[]; total: number }) => {
    if (!sectionRef.current) return;
    const generation = ++requestGeneration.current;
    setLoading(true);
    try {
      const result = await readConflictWindow(openedLimit.current, () => requestGeneration.current === generation, append);
      if (result && requestGeneration.current === generation) {
        const { list, counts, total: nextTotalGroups } = result;
        setRows(list);
        setLoadError(null);
        setTotalGroups(nextTotalGroups);
        onCountChangeRef.current?.(nextTotalGroups);
        useGlobalSyncStore?.getState?.()?.setUnresolvedConflictCount?.(
          nextTotalGroups,
          counts.per_database,
        );
        const canInvokeVfs =
          typeof window !== 'undefined' &&
          ('__TAURI_INTERNALS__' in window ||
            isWebUiShell() ||
            typeof (invoke as unknown as { mock?: unknown })?.mock === 'object');
        if (list.length > 0 && canInvokeVfs) {
          const noteIdsToFetch = new Set<string>();
          const resourceToNoteId = new Map<string, string>();
          const resourcesNeedingNoteLookup = new Set<string>();
          for (const row of list) {
            if (row.database_name !== 'vfs') continue;
            if (row.table_name === 'notes') {
              noteIdsToFetch.add(row.record_id);
            } else if (row.table_name === 'resources') {
              const parsed = parseConflictPlainObject(row.data_json);
              const srcId = extractStringField(parsed, ['source_id']);
              const srcTable = extractStringField(parsed, ['source_table']);
              const resType = extractStringField(parsed, ['type']);
              if (srcId && (srcTable === 'notes' || resType === 'note' || !srcTable)) {
                noteIdsToFetch.add(srcId);
                resourceToNoteId.set(row.record_id, srcId);
              } else if (!resourceToNoteId.has(row.record_id)) {
                resourcesNeedingNoteLookup.add(row.record_id);
              }
            }
          }
          if (noteIdsToFetch.size > 0 || resourcesNeedingNoteLookup.size > 0) {
            void (async () => {
              const previews: Record<string, ConflictPreviewContext> = {};
              if (resourcesNeedingNoteLookup.size > 0) {
                try {
                  const allNotes = await invoke<
                    Array<{ id: string; title?: string; resourceId?: string; resource_id?: string }>
                  >('vfs_list_notes', {});
                  if (Array.isArray(allNotes)) {
                    for (const note of allNotes) {
                      const resId = note.resourceId ?? note.resource_id;
                      if (resId && resourcesNeedingNoteLookup.has(resId)) {
                        resourceToNoteId.set(resId, note.id);
                        previews[conflictKey('vfs', 'resources', resId)] = {
                          noteId: note.id,
                          resourceId: resId,
                          ...(typeof note.title === 'string' && note.title ? { title: note.title } : {}),
                        };
                        if (!note.title) {
                          noteIdsToFetch.add(note.id);
                        }
                      }
                    }
                  }
                } catch {
                  // Best-effort fallback when vfs_list_notes is unavailable
                }
              }
              const fetchedByNoteId = new Map<string, ConflictPreviewContext>();
              await Promise.all(
                Array.from(noteIdsToFetch).map(async (noteId) => {
                  try {
                    const [noteMeta, noteContent] = await Promise.all([
                      invoke<{ title?: string; resourceId?: string; resource_id?: string } | null>('vfs_get_note', { id: noteId }),
                      invoke<string | null>('vfs_get_note_content', { id: noteId }),
                    ]);
                    const resId = noteMeta?.resourceId ?? noteMeta?.resource_id;
                    const entry: ConflictPreviewContext = {
                      noteId,
                      ...(typeof noteMeta?.title === 'string' && noteMeta.title ? { title: noteMeta.title } : {}),
                      ...(typeof noteContent === 'string' ? { content: noteContent } : {}),
                      ...(typeof resId === 'string' ? { resourceId: resId } : {}),
                    };
                    fetchedByNoteId.set(noteId, entry);
                    previews[conflictKey('vfs', 'notes', noteId)] = entry;
                    if (typeof resId === 'string' && resId) {
                      previews[conflictKey('vfs', 'resources', resId)] = {
                        ...previews[conflictKey('vfs', 'resources', resId)],
                        ...entry,
                      };
                    }
                  } catch {
                    // Best-effort per-note lookup
                  }
                }),
              );
              for (const [resId, noteId] of resourceToNoteId.entries()) {
                const entry = fetchedByNoteId.get(noteId);
                if (entry) {
                  previews[conflictKey('vfs', 'resources', resId)] = {
                    ...previews[conflictKey('vfs', 'resources', resId)],
                    ...entry,
                    resourceId: resId,
                  };
                }
              }
              if (requestGeneration.current === generation) {
                setConflictPreviews(previews);
              }
            })().catch(() => {
              // Preview enrichment is best-effort
            });
          } else {
            setConflictPreviews({});
          }
        } else {
          setConflictPreviews({});
        }
      }
    } catch (e: unknown) {
      if (requestGeneration.current !== generation) return;
      const message = tRef.current('data:governance.conflict_load_failed', { error: formatConflictError(e, tRef.current) });
      setLoadError(message);
      showGlobalNotification('error', message);
    } finally {
      if (requestGeneration.current === generation) setLoading(false);
    }
  }, []);

  const loadMore = () => {
    openedLimit.current = pairs.length + conflictPageSize;
    void refresh({ rows, total: totalGroups });
  };

  useEffect(() => {
    void refresh();
  }, [refresh, refreshSignal]);

  const refreshSnapshots = useCallback(async () => {
    if (!sectionRef.current) return;
    const generation = ++snapshotGeneration.current;
    setSnapshotLoading(true);
    try {
      const batches = await DataGovernanceApi.listSyncSnapshotBatches(snapshotLimit);
      if (snapshotGeneration.current !== generation) return;
      if (!Array.isArray(batches)) throw new Error(tRef.current('data:load_failed'));
      setSnapshotBatches(batches);
      setPendingRollbackBatch(pending => {
        if (!pending) return null;
        return batches.find(batch => snapshotKey(batch) === snapshotKey(pending) &&
          !batch.rolled_back_at && batch.reason === pending.reason && batch.record_count === pending.record_count) ?? null;
      });
      setSnapshotError(null);
    } catch (error) {
      if (snapshotGeneration.current !== generation) return;
      setSnapshotError(tRef.current('data:governance.snapshot_load_failed', { error: formatConflictError(error, tRef.current) }));
    } finally {
      if (snapshotGeneration.current === generation) setSnapshotLoading(false);
    }
  }, [snapshotLimit]);

  // Do not keep a write locked behind superseded reads. Each query owns
  // its loading state and accepts only its latest response.
  const selfSyncDispatchRef = useRef(false);
  const emitSelfLearningSync = useCallback((database?: string) => {
    selfSyncDispatchRef.current = true;
    try {
      notifyLearningSync(database);
    } finally {
      selfSyncDispatchRef.current = false;
    }
  }, []);

  const refreshAll = useCallback(() => {
    void refresh();
    void refreshSnapshots();
  }, [refresh, refreshSnapshots]);

  useEffect(() => {
    let disposed = false;
    let scheduled = false;
    const stop = onLearningSync(() => {
      if (disposed || selfSyncDispatchRef.current || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!disposed) refreshAll();
      });
    });
    return () => {
      disposed = true;
      stop();
    };
  }, [refreshAll]);

  const retire = useCallback((groups: ConflictPair[]) => {
    ++requestGeneration.current;
    setRows(current => withoutResolved(current, groups));
    setTotalGroups(current => Math.max(0, current - groups.length));
  }, []);

  const handleResolve = useCallback(
    async (
      p: ConflictPair,
      resolution: 'keep_local' | 'keep_cloud' | 'keep_both' | 'merged',
      merged?: string,
      options?: { confirmedCloudOnlyKeepLocal?: boolean; mergeAnswers?: boolean },
    ) => {
      if (operationInFlight.current || decisionsDisabled) return;
      const key = pairKey(p);
      // cloud-only 组（无 local 快照，典型为 LWW 门败方 DELETE/覆盖）的「保留本地」
      // 语义 = 驳回云端败方变更、保留本地当前业务表行（后端缺 local 侧时自动回退）。
      // 使用持久内联二次确认栏替代短暂 toast 确认窗口，避免慢速操作超过 8s 后反复重置确认。
      if (
        resolution === 'keep_local' &&
        p.locals.length === 0 &&
        !options?.confirmedCloudOnlyKeepLocal
      ) {
        setPendingKeepLocal(p);
        return;
      }
      setPendingKeepLocal(null);
      operationInFlight.current = 'write';
      setResolvingKey(key);
      returnToConflict.current = key;
      try {
        const expectedConflictIds = [
          ...conflictIds(p),
          ...(p.decision?.kind === 'grade' ? p.decision.relatedIds : []),
        ];
        if (p.decision?.kind === 'grade' && p.decision.activity) {
          await invoke<void>('data_governance_resolve_record_conflict', {
            databaseName: p.databaseName, tableName: p.tableName, recordId: p.recordId, resolution,
            expectedConflictIds, mergedDataJson: null, expectedLocalDataJson: p.decision.activity.baseline,
          });
        } else if (resolution === 'merged' && mergeLocalData !== undefined) {
          await invoke<void>('data_governance_resolve_record_conflict', {
            databaseName: p.databaseName,
            tableName: p.tableName,
            recordId: p.recordId,
            resolution: options?.mergeAnswers ? 'merge_answers' : resolution,
            expectedConflictIds: mergeConflictIds,
            mergedDataJson: merged,
            expectedLocalDataJson: mergeLocalData,
          });
        } else if (resolution === 'keep_both') {
          await DataGovernanceApi.resolveRecordConflict(
            p.databaseName,
            p.tableName,
            p.recordId,
            resolution,
            expectedConflictIds,
            merged,
            getConflictCopyLabelForLocale(i18n?.language),
          );
        } else {
          await DataGovernanceApi.resolveRecordConflict(
            p.databaseName,
            p.tableName,
            p.recordId,
            resolution,
            resolution === 'merged' ? mergeConflictIds : expectedConflictIds,
            merged,
          );
        }
        retire([p]);
        if (mergeEditing === key) closeMerge();
        if (resolution === 'keep_both') {
          showGlobalNotification('success', t('data:governance.conflict_resolved_keep_both'));
        } else {
          showGlobalNotification('success', t('data:governance.conflict_resolved', {
            table: getConflictTableDisplayName(p.tableName, t),
            record: conflictPreviews[key]?.title ?? p.recordId,
          }));
        }
        emitSelfLearningSync(p.databaseName);
        window.dispatchEvent(new CustomEvent('data-governance:local-change'));
        refreshAll();
        // Neither retaining a trashed note nor purging it publishes a new
        // editor body. Dispatching the old preview here could repopulate a tab.
        if (p.databaseName === 'vfs' && p.decision?.kind !== 'cascade'
            && (p.tableName === 'notes' || p.tableName === 'resources') && resolution !== 'keep_local') {
          const previewCtx = conflictPreviews[key];
          const latestCloudObj = p.clouds[p.clouds.length - 1]
            ? parseConflictPlainObject(p.clouds[p.clouds.length - 1].data_json)
            : null;
          const mergedObj = merged ? parseConflictPlainObject(merged) : null;
          const noteId = p.tableName === 'notes'
            ? p.recordId
            : previewCtx?.noteId ?? siblingContextMap.notesByResourceId.get(p.recordId)?.noteId;
          let resolvedContent: string | undefined;
          if (noteId) {
            try {
              const liveContent = await invoke<string | null>('vfs_get_note_content', { id: noteId });
              if (typeof liveContent === 'string') {
                resolvedContent = liveContent;
              }
            } catch {
              // Fallback below when host note reader is unavailable
            }
          }
          if (resolvedContent === undefined) {
            const winningObj = resolution === 'keep_cloud' || resolution === 'keep_both'
              ? latestCloudObj
              : mergedObj;
            resolvedContent = p.tableName === 'resources'
              ? extractStringField(winningObj, ['data', 'content_md', 'content', 'body'], true)
              : extractStringField(winningObj, ['content_md', 'content', 'data', 'body'], true) ?? previewCtx?.content;
          }
          if (noteId && typeof resolvedContent === 'string') {
            window.dispatchEvent(new CustomEvent('notes:external-updated', {
              detail: { noteId, content: resolvedContent },
            }));
          }
        }
      } catch (e: unknown) {
        if (profileRefreshFailed(e)) {
          retire([p]);
          if (mergeEditing === key) closeMerge();
          emitSelfLearningSync(p.databaseName);
          window.dispatchEvent(new CustomEvent('data-governance:local-change'));
          showGlobalNotification('warning', formatConflictError(e, t));
          refreshAll();
          return;
        }
        if (resolution === 'merged' && (getErrorMessage(e).includes(changedMergeBaselineCode) || isOutdatedDecision(e))) {
          setMergeNeedsRefresh(true);
        }
        if (isOutdatedDecision(e)) void refresh();
        showGlobalNotification('error', t('data:governance.conflict_resolve_failed', { error: formatConflictError(e, t) }));
      } finally {
        operationInFlight.current = null;
        setResolvingKey(null);
      }
    },
    [closeMerge, conflictPreviews, decisionsDisabled, i18n?.language, mergeConflictIds, mergeEditing, mergeLocalData, refresh, refreshAll, retire, siblingContextMap.notesByResourceId, t],
  );

  const loadMergeBaseline = useCallback(async (p: ConflictPair, keepDraft = false) => {
    if (operationInFlight.current || decisionsDisabled) return;
    const key = pairKey(p);
    const request = { pair: p };
    operationInFlight.current = request;
    setPendingKeepLocal(null);
    setResolvingKey(key);
    try {
      const snapshot = await invoke<{ data_json: string | null; answer_merge_json?: string } | null>('data_governance_get_record_conflict_local_data', {
        databaseName: p.databaseName,
        tableName: p.tableName,
        recordId: p.recordId,
      });
      if (!sectionRef.current || operationInFlight.current !== request) return;
      // The envelope distinguishes a deleted record from a bridge without a live snapshot.
      const currentLocal = snapshot?.data_json;
      if (keepDraft && currentLocal === undefined) throw new Error(t('data:governance.merge_local_updated'));
      setMergeLocalData(currentLocal);
      setAnswerMergeJson(snapshot?.answer_merge_json);
      setMergeSource(p);
      setMergeNeedsRefresh(false);
      if (!keepDraft) {
        const cloud = p.clouds[p.clouds.length - 1]?.data_json;
        const previousLocal = p.locals[p.locals.length - 1]?.data_json;
        // A new cloud-only row has no local candidate. Starting with null
        // would silently turn Write Back into a deletion of the only version.
        let sameLocal = currentLocal === undefined || (currentLocal === null && previousLocal === undefined);
        if (currentLocal !== undefined && previousLocal !== undefined) {
          try {
            sameLocal = dbJsonEquals(parseConflictJson(currentLocal ?? 'null'), parseConflictJson(previousLocal));
          } catch {
            // Keep an unparseable legacy snapshot available as raw text.
            sameLocal = (currentLocal ?? 'null') === previousLocal;
          }
        }
        setMergeText(sameLocal ? tryFormatJson(cloud ?? currentLocal ?? previousLocal ?? 'null') : currentLocal ?? 'null');
        setRawJsonOpen(false);
      }
      returnToConflict.current = key;
    } catch (error) {
      if (!sectionRef.current || operationInFlight.current !== request) return;
      returnToConflict.current = key;
      showGlobalNotification('error', t('data:governance.conflict_load_failed', { error: formatConflictError(error, t) }));
    } finally {
      if (operationInFlight.current === request) {
        operationInFlight.current = null;
        setResolvingKey(null);
      }
    }
  }, [decisionsDisabled, t]);

  // A deletion of review history or an independent file copy needs a
  // separate choice. Freeze the other groups and their IDs at confirmation.
  const bulkPairs = useMemo(() => pairs.filter(pair => !pair.decision && !pair.answers), [pairs]);
  const getBulkTargets = useCallback(
    (resolution: ResolutionSide) => resolution === 'keep_local'
      ? bulkPairs : bulkPairs.filter(pair => pair.clouds.length > 0),
    [bulkPairs],
  );

  const requestBulkResolve = useCallback(
    (resolution: 'keep_local' | 'keep_cloud') => {
      const targets = getBulkTargets(resolution);
      if (targets.length) setPendingBulkResolution({ resolution, targets });
    },
    [getBulkTargets],
  );

  const executeBulkResolve = useCallback(async (
    { resolution, targets }: { resolution: ResolutionSide; targets: ConflictPair[] },
  ) => {
    if (!targets.length || operationInFlight.current || decisionsDisabled || mergeEditing !== null) return;
    operationInFlight.current = 'write';
    setResolvingKey('bulk');
    const committed: ConflictPair[] = [];
    let profilePending = false;
    const failures: string[] = [];
    try {
      // 后端全局数据治理锁是单持有者；顺序执行避免 Promise 风暴和静默部分超时。
      for (const pair of targets) {
        const expectedConflictIds = conflictIds(pair);
        try {
          await DataGovernanceApi.resolveRecordConflict(
            pair.databaseName,
            pair.tableName,
            pair.recordId,
            resolution,
            expectedConflictIds,
            undefined,
          );
          committed.push(pair);
        } catch (error) {
          if (profileRefreshFailed(error)) {
            committed.push(pair);
            profilePending = true;
            continue;
          }
          failures.push(`${getDatabaseDisplayName(pair.databaseName, t)}/${getConflictTableDisplayName(pair.tableName, t)}/${pair.recordId}: ${formatConflictError(error, t)}`);
        }
      }
      const resolved = committed.length;
      if (resolved) retire(committed);
      if (failures.length > 0) {
        showGlobalNotification('warning', t('data:governance.conflict_bulk_partial', {
          resolved,
          failed: failures.length,
          error: failures[0],
        }));
      } else if (profilePending) {
        showGlobalNotification('warning', t('data:governance.profile_refresh'));
      } else {
        showGlobalNotification('success', t('data:governance.conflict_bulk_success', {
          count: resolved,
        }));
      }
      if (resolved) {
        emitSelfLearningSync();
        window.dispatchEvent(new CustomEvent('data-governance:local-change'));
      }
      refreshAll();
    } finally {
      operationInFlight.current = null;
      setResolvingKey(null);
    }
  }, [decisionsDisabled, mergeEditing, refreshAll, retire, t]);

  useRefreshOnReturn(refreshAll);

  useEffect(() => {
    void refreshSnapshots();
  }, [refreshSnapshots, refreshSignal]);

  // [R11-history] 单批回退：使用显式确认弹窗后按批次恢复记录到快照时的状态
  const executeRollbackBatch = useCallback(async (batch: SyncSnapshotBatchRow) => {
    if (batch.reason === 'restored_source' || batch.rolled_back_at || operationInFlight.current || snapshotLoading || snapshotError) return;
    operationInFlight.current = 'write';
    setRollingBackBatch(snapshotKey(batch));
    try {
      const outcome = await DataGovernanceApi.rollbackSyncSnapshotBatch(
        batch.database_name,
        batch.batch_id,
      );
      showGlobalNotification('success', t('data:governance.snapshot_rollback_success', {
        restored: outcome.restored,
        deleted: outcome.deleted,
        skipped: outcome.skipped,
      }));
    } catch (error) {
      if (!profileRefreshFailed(error)) {
        showGlobalNotification('error', t('data:governance.snapshot_rollback_failed', { error: formatConflictError(error, t) }));
        return;
      }
      emitSelfLearningSync(batch.database_name);
      showGlobalNotification('warning', formatConflictError(error, t));
    } finally {
      operationInFlight.current = null;
      setRollingBackBatch(null);
    }
    setSnapshotBatches(current => current.filter(item => snapshotKey(item) !== snapshotKey(batch)));
    window.dispatchEvent(new CustomEvent('data-governance:local-change'));
    refreshAll();
  }, [refreshAll, snapshotError, snapshotLoading, t]);

  const snapshotReasonLabel = useCallback((reason: string): string => {
    switch (reason) {
      case 'restored_source':
        return t('data:governance.snapshot_read_only');
      case 'conflict_resolve':
        return t('data:governance.snapshot_reason_conflict_resolve');
      case 'policy_override':
        return t('data:governance.snapshot_reason_policy_override');
      case 'rollback_undo':
        return t('data:governance.snapshot_reason_rollback_undo');
      default:
        return reason;
    }
  }, [t]);

  const handlePurgeResolved = useCallback(async () => {
    if (operationInFlight.current) return;
    operationInFlight.current = 'write';
    setPurging(true);
    try {
      const n = await DataGovernanceApi.purgeResolvedConflicts(30);
      showGlobalNotification('info', t('data:governance.conflict_purged', { count: n }));
      await refresh();
    } catch (e: unknown) {
      showGlobalNotification('error', t('data:governance.conflict_purge_failed', { error: formatConflictError(e, t) }));
    } finally {
      operationInFlight.current = null;
      setPurging(false);
    }
  }, [refresh, t]);

  const absentFieldLabel = t('data:governance.merge_field_absent');
  const emptyFieldLabel = t('data:governance.merge_field_empty');

  const renderSideSnapshotContent = (
    dataJson: string,
    counterpartJson?: string,
    extraPrimary?: { title?: string; body?: string; counterpartBody?: string; decision?: ConflictDecision; answers?: AnswerTotals },
  ) => {
    const parsedObj = parseConflictPlainObject(dataJson);
    const counterpartObj = counterpartJson ? parseConflictPlainObject(counterpartJson) : null;
    if (dataJson.trim() === 'null') return <span>{t('data:governance.conflict_deleted')}</span>;
    const keys = parsedObj
      ? Object.keys(parsedObj).filter(k => k !== '__sync_card_review' && k !== '__sync_file_purge' && k !== '__sync_cascade_delete' && k !== '__sync_answer_decision' && k !== '__sync_answer_activity')
      : [];

    if (keys.length === 0 && extraPrimary?.decision) return null;
    if (!parsedObj || keys.length === 0) {
      return (
        <pre className="whitespace-pre-wrap break-words">
          {tryFormatJson(dataJson)}
        </pre>
      );
    }

    const contentOrderMap = new Map(PRIMARY_CONTENT_KEYS.map((key, idx) => [key, idx]));
    const hasExplicitTitle = keys.some((k) => k === 'title' || k === 'name' || k === 'file_name'
      || (extraPrimary?.decision?.kind === 'review' && k === 'front')
      || (extraPrimary?.answers && k === 'content' && parsedObj.content === extraPrimary.title));
    const hasExplicitBody = keys.some((k) => k === 'content_md' || k === 'content' || k === 'data' || k === 'body' || k === 'markdown' || k === 'text');

    const primaryKeys = keys
      .filter((k) => contentOrderMap.has(k))
      .sort((a, b) => (contentOrderMap.get(a) ?? 999) - (contentOrderMap.get(b) ?? 999));
    const secondaryKeys = keys.filter((k) => !contentOrderMap.has(k) && !METADATA_KEYS.has(k));
    const metadataKeys = keys.filter((k) => !contentOrderMap.has(k) && METADATA_KEYS.has(k));

    // These decisions select the whole snapshot. Keep raw database columns available
    // in the disclosure without making users scroll through them to compare sides.
    const visibleKeys = extraPrimary?.answers
      ? ['user_answer', ...primaryKeys, ...secondaryKeys.filter(k =>
          !['user_answer', 'is_correct', 'attempt_count', 'correct_count'].includes(k)
            && (!counterpartObj || !areConflictFieldValuesEqual(true, parsedObj[k], k in counterpartObj, counterpartObj[k]))
        )].filter(k => parsedObj[k] != null && parsedObj[k] !== '')
      : extraPrimary?.decision
      ? primaryKeys.filter(k => parsedObj[k] != null && parsedObj[k] !== '')
      : primaryKeys.length > 0 || secondaryKeys.length > 0 || extraPrimary?.body !== undefined || Boolean(extraPrimary?.title)
        ? [...primaryKeys, ...secondaryKeys]
        : metadataKeys;
    const collapsedMetadataKeys = extraPrimary?.decision || extraPrimary?.answers
      ? keys.filter(k => !visibleKeys.includes(k))
      : visibleKeys === metadataKeys ? [] : metadataKeys;

    const displayValue = (key: string, val: unknown) => {
      if (key === 'last_attempt_at' && typeof val === 'string' && val) return formatDetectedAt(val);
      if (key === 'tags') {
        let tags = val;
        if (typeof tags === 'string') {
          const raw = tags;
          try { tags = JSON.parse(raw); }
          catch { return raw; }
        }
        if (Array.isArray(tags) && tags.every(tag => typeof tag === 'string')) return tags.join(' · ') || emptyFieldLabel;
      }
      return formatConflictFieldValue(true, val, absentFieldLabel, emptyFieldLabel);
    };
    const renderFieldRow = (fieldKey: string, val: unknown, isDiff: boolean) => (
      <div
        key={fieldKey}
        className={cn(
          'rounded px-1.5 py-1 text-xs leading-relaxed',
          isDiff ? 'bg-warning/12 text-foreground ring-1 ring-warning/25' : 'text-foreground/85',
        )}
      >
        <dt className="text-2xs font-medium text-muted-foreground [overflow-wrap:anywhere]" title={fieldKey}>
          {fieldKey === 'user_answer' && extraPrimary?.decision?.kind === 'grade' && extraPrimary.decision.activity?.mode === 'continued'
            ? t('data:governance.disputed_attempt')
            : fieldKey === 'answer' && extraPrimary?.answers ? t('data:governance.answer_reference')
            : getConflictFieldDisplayName(fieldKey, t)}
          {fieldKey === 'user_answer' && extraPrimary?.answers?.verdict && (
            <> · {t(`data:governance.answer_verdict_${extraPrimary.answers.verdict}`)}</>
          )}
        </dt>
        <dd className="whitespace-pre-wrap break-words" title={fieldKey === 'last_attempt_at' && typeof val === 'string' ? val : undefined}>
          {displayValue(fieldKey, val)}
        </dd>
      </div>
    );

    return (
      <div className="space-y-2">
        <dl className="space-y-1.5">
          {!hasExplicitTitle && extraPrimary?.title && (
            <div className="rounded bg-muted/40 px-1.5 py-1 text-xs leading-relaxed text-foreground">
              <dt className="text-2xs text-muted-foreground">{t('data:governance.conflict_note_title')}</dt>
              <dd className="font-medium break-words">{extraPrimary.title}</dd>
            </div>
          )}
          {visibleKeys.map((fieldKey) => {
            const val = parsedObj[fieldKey];
            const counterpartPresent = counterpartObj
              ? Object.prototype.hasOwnProperty.call(counterpartObj, fieldKey)
              : false;
            const isDiff = counterpartObj
              ? !areConflictFieldValuesEqual(true, val, counterpartPresent, counterpartObj[fieldKey])
              : false;
            return renderFieldRow(fieldKey, val, isDiff);
          })}
          {!hasExplicitBody && extraPrimary?.body !== undefined && !extraPrimary.decision && (
            <div
              className={cn(
                'rounded px-1.5 py-1 text-xs leading-relaxed',
                extraPrimary.counterpartBody !== undefined && extraPrimary.body !== extraPrimary.counterpartBody
                  ? 'bg-warning/12 text-foreground ring-1 ring-warning/25'
                  : 'text-foreground/85',
              )}
            >
              <dt className="text-2xs text-muted-foreground">{t('data:governance.conflict_note_body')}</dt>
              <dd className="whitespace-pre-wrap break-words">
                {extraPrimary.body || emptyFieldLabel}
              </dd>
            </div>
          )}
        </dl>
        {collapsedMetadataKeys.length > 0 && (
          <details className="rounded border border-border/30 bg-background/40 px-2 py-1">
            <summary className={cn(disclosureClass, 'select-none text-2xs text-muted-foreground hover:text-foreground')}>
              {t('data:governance.conflict_metadata_toggle', { count: collapsedMetadataKeys.length })}
            </summary>
            <dl className="mt-1.5 space-y-1">
              {collapsedMetadataKeys.map((fieldKey) => {
                const val = parsedObj[fieldKey];
                const counterpartPresent = counterpartObj
                  ? Object.prototype.hasOwnProperty.call(counterpartObj, fieldKey)
                  : false;
                const isDiff = counterpartObj
                  ? !areConflictFieldValuesEqual(true, val, counterpartPresent, counterpartObj[fieldKey])
                  : false;
                return renderFieldRow(fieldKey, val, isDiff);
              })}
            </dl>
          </details>
        )}
      </div>
    );
  };

  const deleteDecision = pendingDelete?.pair.decision;
  const cascade = deleteDecision?.kind === 'cascade' ? cascadeMessages(deleteDecision) : undefined;
  const deleteDescription = cascade?.description ?? (deleteDecision?.kind === 'file'
    ? 'data:governance.confirm_file_deletion'
    : 'data:governance.confirm_card_deletion');

  return (
    <section
      ref={sectionRef}
      id="record-conflicts-panel"
      aria-labelledby={titleId}
      data-testid="record-conflicts-panel"
      tabIndex={-1}
      className={cn(
        'min-w-0 scroll-mt-4 rounded-2xl transition-shadow duration-300',
        jumpHighlighted && 'ring-2 ring-warning/60 ring-offset-2 ring-offset-background',
      )}
    >
      <div className="mb-3">
        <GroupTitle
          title={
            <span id={titleId} className="tabular-nums">
              {/* 标题只报未解决冲突总数；「已加载 X/Y」的分页细节留给下方加载更多按钮 */}
              {t('sync:record_conflict_panel.title', {
                count: Math.max(totalGroups, pairs.length),
              })}
            </span>
          }
          description={
            <div className="space-y-0.5">
              <p>{t('data:governance.conflict_panel_desc')}</p>
              {bulkPairs.length !== pairs.length && <p>{t('data:governance.conflict_individual_only')}</p>}
              {/* [R11-history] 「可撤销」人话：批量/库级覆盖前自动快照，误操作可回退 */}
              <p>{t('sync:record_conflict_panel.undoable_hint')}</p>
            </div>
          }
        />
        <div className="flex min-w-0 flex-wrap justify-end gap-2 px-1">
          <DsButton
            variant="outline"
            size="sm"
            onClick={() => requestBulkResolve('keep_local')}
            disabled={decisionsDisabled || mergeEditing !== null || bulkPairs.length === 0}
            className={wrapActionClass}
          >
            {t('data:governance.conflict_bulk_keep_local')}
          </DsButton>
          <DsButton
            variant="outline"
            size="sm"
            onClick={() => requestBulkResolve('keep_cloud')}
            disabled={decisionsDisabled || mergeEditing !== null || bulkPairs.every((p) => p.clouds.length === 0)}
            className={wrapActionClass}
          >
            {t('data:governance.conflict_bulk_use_cloud')}
          </DsButton>
          <DsButton
            variant="outline"
            size="sm"
            onClick={handlePurgeResolved}
            disabled={busy}
            className={wrapActionClass}
            title={t('data:governance.conflict_purge_title')}
          >
            <Trash size={14} className="mr-1.5" />
            {t('data:governance.conflict_purge_button')}
          </DsButton>
        </div>
      </div>
      <div className="rounded-2xl bg-muted p-4 space-y-3">
        {loadError && (
          <div className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-3">
            <div role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">{loadError}</div>
            <DsButton size="sm" variant="ghost" disabled={loading || busy}
              onClick={() => { returnToConflict.current = mergeEditing ?? ''; void refresh(); }}>
              {t('common:actions.retry')}
            </DsButton>
          </div>
        )}
        {detachedDrafts.map(draft => (
          <div key={draft.id} role="group" aria-labelledby={`${titleId}-draft-${draft.id}`}
            className="space-y-2 rounded-md border border-warning/40 p-3 text-xs [overflow-wrap:anywhere]">
            <p id={`${titleId}-draft-${draft.id}`} className="font-medium">
              {getDatabaseDisplayName(draft.databaseName, t)} · {getConflictTableDisplayName(draft.tableName, t)} · {draft.recordId}
            </p>
            <p role="alert">{t('data:governance.conflict_changed')}</p>
            <Textarea ref={focusDetachedDraft} readOnly aria-label={t('data:governance.merge_raw_json_summary')}
              className="scroll-area--native h-32 w-full font-mono text-xs" value={draft.text} />
            <DsButton size="sm" variant="ghost" onClick={() => {
              sectionRef.current?.focus({ preventScroll: true });
              setDetachedDrafts(current => current.filter(item => item.id !== draft.id));
            }}>
              {t('common:actions.close')}
            </DsButton>
          </div>
        ))}
        {!pairs.length && loading && !loadError && <p role="status" className="text-sm text-muted-foreground">{t('common:loading')}</p>}
        {pairs.length === 0 && !loading && !loadError && totalGroups === 0 && (
          <div className="text-sm text-muted-foreground flex items-center gap-2 py-4">
            <CheckCircle size={16} className="text-success" />
            {t('data:governance.conflict_empty')}
          </div>
        )}
        {!loadError && pairs.length < totalGroups && (
          <DsButton
            variant="outline"
            size="sm"
            onClick={() => void loadMore()}
            disabled={loading || busy}
            className={cn(wrapActionClass, 'w-full')}
          >
            {loading && <CircleNotch size={14} className="mr-1.5 animate-spin" />}
            {t('data:governance.conflict_load_more', {
              shown: pairs.length,
              total: totalGroups,
            })}
          </DsButton>
        )}
        {pairs.map((p, index) => {
          const contextId = `${titleId}-context-${index}`;
          const databaseLabel = getDatabaseDisplayName(p.databaseName, t);
          const key = pairKey(p);
          const isEditing = !p.decision && mergeEditing === key;
          const latestLocal = p.locals[p.locals.length - 1];
          const latestCloud = p.clouds[p.clouds.length - 1];

          const rawLocalParsed = isEditing && mergeLocalData !== undefined ? parseConflictPlainObject(mergeLocalData)
            : latestLocal ? parseConflictPlainObject(latestLocal.data_json) : undefined;
          const rawCloudParsed = latestCloud ? parseConflictPlainObject(latestCloud.data_json) : undefined;
          const previewCtx = conflictPreviews[key];
          const siblingResource =
            p.databaseName === 'vfs' && p.tableName === 'notes'
              ? siblingContextMap.resourcesById.get(
                  extractStringField(rawLocalParsed, ['resource_id']) ??
                  extractStringField(rawCloudParsed, ['resource_id']) ??
                  previewCtx?.resourceId ??
                  '',
                )
              : undefined;
          const localSiblingRes =
            p.databaseName === 'vfs' && p.tableName === 'notes'
              ? siblingContextMap.resourcesById.get(
                  extractStringField(rawLocalParsed, ['resource_id']) ?? previewCtx?.resourceId ?? '',
                )
              : undefined;
          const cloudSiblingRes =
            p.databaseName === 'vfs' && p.tableName === 'notes'
              ? siblingContextMap.resourcesById.get(extractStringField(rawCloudParsed, ['resource_id']) ?? '')
              : undefined;
          const siblingNote =
            p.databaseName === 'vfs' && p.tableName === 'resources'
              ? siblingContextMap.notesByResourceId.get(p.recordId)
              : undefined;
          const friendlyTableName = getConflictTableDisplayName(p.tableName, t);
          const readableTitle =
            p.tableName === 'note_document_revisions'
              ? t('data:governance.conflict_table_note_revision', { defaultValue: '笔记历史版本' })
              : previewCtx?.title ??
                summarizeReadableTitle(
                  siblingNote?.local ?? rawLocalParsed,
                  siblingNote?.cloud ?? rawCloudParsed,
                  previewCtx,
                );
          const localBodyPreview =
            extractStringField(rawLocalParsed, ['content_md', 'content', 'data', 'body', 'markdown', 'text', 'back', 'answer'], true) ??
            (isEditing && mergeLocalData !== undefined ? undefined : (
              extractStringField(localSiblingRes?.local ?? siblingResource?.local, ['data', 'content_md', 'content', 'body'], true) ??
              previewCtx?.content
            ));
          const cloudBodyPreview =
            extractStringField(rawCloudParsed, ['content_md', 'content', 'data', 'body', 'markdown', 'text', 'back', 'answer'], true) ??
            extractStringField(cloudSiblingRes?.cloud ?? siblingResource?.cloud, ['data', 'content_md', 'content', 'body'], true);
          const localParsed =
            p.databaseName === 'vfs' && p.tableName === 'notes' && rawLocalParsed && rawLocalParsed.content_md === undefined && localBodyPreview !== undefined
              ? { ...rawLocalParsed, content_md: localBodyPreview }
              : rawLocalParsed;
          const cloudParsed =
            p.databaseName === 'vfs' && p.tableName === 'notes' && rawCloudParsed && rawCloudParsed.content_md === undefined && cloudBodyPreview !== undefined
              ? { ...rawCloudParsed, content_md: cloudBodyPreview }
              : rawCloudParsed;
          const mergedParsed = isEditing ? parseConflictPlainObject(mergeText) : null;
          const canUseStructuredDiff =
            isEditing &&
            localParsed !== null &&
            cloudParsed !== null &&
            Boolean(localParsed || cloudParsed) &&
            mergedParsed !== null;
          const fieldDiffRows =
            canUseStructuredDiff && mergedParsed
              ? buildConflictFieldDiffs(
                  localParsed ?? undefined,
                  cloudParsed ?? undefined,
                  mergedParsed,
                )
              : [];
          const diffCount = fieldDiffRows.filter((row) => row.hasDiff).length;
          const effectiveRawOpen = !canUseStructuredDiff || rawJsonOpen;
          const showContentDiffSummary =
            (localBodyPreview !== undefined || cloudBodyPreview !== undefined) &&
            localBodyPreview !== cloudBodyPreview;
          const cloudTrashedOrDeleted =
            Boolean(latestCloud) &&
            (rawCloudParsed === null ||
              (rawCloudParsed !== undefined && rawCloudParsed.deleted_at !== undefined && rawCloudParsed.deleted_at !== null));
          const localActiveWithEdits =
            Boolean(latestLocal) &&
            rawLocalParsed !== null &&
            (rawLocalParsed === undefined || rawLocalParsed.deleted_at === undefined || rawLocalParsed.deleted_at === null);
          const decision = p.decision;
          const activity = decision?.kind === 'grade' ? decision.activity : undefined;
          const answerPreview = isEditing && p.answers ? answerTotals(parseConflictPlainObject(answerMergeJson)) : undefined;
          const showTrashConflictHint = !decision && cloudTrashedOrDeleted && localActiveWithEdits;
          const canKeepBoth = Boolean(
            latestLocal &&
            latestCloud &&
            rawLocalParsed !== null &&
            rawLocalParsed !== undefined &&
            rawCloudParsed !== null &&
            rawCloudParsed !== undefined,
          );
          const bodyEditKey = mergedParsed
            ? (['content_md', 'content', 'data', 'body'] as const).find((k) => k in mergedParsed) ??
              (p.tableName === 'notes' ? 'content_md' : null)
            : null;
          const useCloudCandidateSuffix = t('data:governance.use_cloud_latest_candidate_suffix');
          const useCloudCountSuffix =
            p.clouds.length > 1
              ? t('data:governance.use_cloud_latest_count_suffix', { count: p.clouds.length })
              : '';

          const reviewSummary = (progress: ReviewProgress | null) => {
            if (!progress) return t('data:governance.conflict_deleted');
            if (!progress.lastReview) return t('data:governance.review_count', { reps: progress.reps });
            return t('data:governance.review_progress', {
              reps: progress.reps,
              time: formatDetectedAt(new Date(progress.lastReview).toISOString()),
            });
          };
          const removesContent = (resolution: ResolutionSide) => {
            if (decision?.kind === 'cascade') return decision.active !== resolution;
            if (decision?.kind === 'file') return resolution === 'keep_cloud';
            return decision?.kind === 'review' && !(resolution === 'keep_local' ? decision.local : decision.cloud);
          };
          const actionLabel = (side: ResolutionSide) => {
            const local = side === 'keep_local';
            if (activity?.mode === 'reset') return t(local ? 'data:governance.keep_reset' : 'data:governance.restore_cloud_answer');
            if (activity?.mode === 'changed' && local) return t('data:governance.keep_current_grade');
            if (decision?.kind === 'grade') return t(local ? 'data:governance.keep_local_grade' : 'data:governance.use_cloud_grade');
            if (decision?.kind === 'cascade' && decision.retainedInTrash) {
              return t(removesContent(side) ? 'data:governance.purge_both' : 'data:governance.retain_trash');
            }
            if (decision?.kind === 'cascade' && decision.taskCount && !decision.trash && removesContent(side)) {
              return t('data:governance.purge_both');
            }
            if (decision?.kind === 'cascade' && decision.trash && removesContent(side)) {
              return t(local ? 'data:governance.keep_local_trash' : 'data:governance.accept_cloud_trash');
            }
            if (removesContent(side)) return t(local ? 'data:governance.keep_local_delete' : 'data:governance.accept_cloud_delete');
            if (decision?.kind === 'cascade') return t(local ? 'data:governance.keep_local_related' : 'data:governance.use_cloud_related');
            if (decision?.kind === 'file') return t('data:governance.keep_local_file_copy');
            if (decision?.kind === 'review') return t(local ? 'data:governance.keep_local_reviews' : 'data:governance.use_cloud_reviews');
            return local ? t('data:governance.keep_local') : t('data:governance.use_cloud_latest', { suffix: useCloudCountSuffix });
          };
          const localLabel = actionLabel('keep_local');
          const cloudLabel = actionLabel('keep_cloud');
          const choose = (resolution: ResolutionSide) => {
            if (removesContent(resolution)) {
              setPendingDelete({
                pair: p, resolution, title: readableTitle ?? friendlyTableName,
                label: resolution === 'keep_local' ? localLabel : cloudLabel,
              });
            } else {
              void handleResolve(p, resolution);
            }
          };

          return (
            <div
              key={key}
              data-conflict-key={key}
              tabIndex={-1}
              role="group"
              aria-label={`${readableTitle ?? p.recordId} · ${databaseLabel} · ${friendlyTableName}`}
              data-testid={`conflict-card-${p.recordId}`}
              className="min-w-0 rounded-lg border border-border/50 bg-background/40 p-3 space-y-2.5 [overflow-wrap:anywhere] [container-type:inline-size] scroll-mt-4 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {/* 窄屏：标题行 + 操作按钮自动换行，避免 360px 横向溢出 */}
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-sm font-semibold text-foreground break-words">
                    {readableTitle ?? friendlyTableName}
                  </div>
                  <div id={contextId} className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <span title={p.databaseName}>
                      {databaseLabel}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span title={p.tableName}>{friendlyTableName}</span>
                    {latestCloud?.detected_at && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatDetectedAt(latestCloud.detected_at)}</span>
                      </>
                    )}
                  </div>
                  <details className="pt-0.5 text-2xs text-muted-foreground/80">
                    <summary className={cn(disclosureClass, 'select-none hover:text-foreground')}>
                      {t('data:governance.conflict_technical_id_label')}
                    </summary>
                    <div className="mt-0.5 font-mono break-all">
                      <span>{p.tableName}</span>
                      <span className="mx-1">·</span>
                      <span>{p.recordId}</span>
                    </div>
                  </details>
                </div>
                {p.answers && decision?.kind !== 'grade' && (
                  <div className="w-full space-y-1 rounded-md border border-border/60 bg-background/70 px-3 py-2 text-xs leading-relaxed">
                    <p className="font-medium">{t('data:governance.answer_comparison', {
                      local: p.answers.local.attempts, localCorrect: p.answers.local.correct,
                      cloud: p.answers.cloud.attempts, cloudCorrect: p.answers.cloud.correct,
                    })}</p>
                    <p>{t('data:governance.answer_choice')}</p>
                    {isEditing && !mergeNeedsRefresh && (answerPreview && answerMergeJson ? (
                      <div data-testid="answer-merge-preview" className="space-y-2 pt-1">
                        <p>{t('data:governance.answer_merge_preview', {
                          attempts: answerPreview.attempts, correct: answerPreview.correct,
                          rate: Math.round(answerPreview.correct / answerPreview.attempts * 100),
                        })}</p>
                        {answerPreview.answer !== undefined && (
                          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                            <strong>{t('data:governance.answer_merge_latest')}{answerPreview.verdict && (
                              <> · {t(`data:governance.answer_verdict_${answerPreview.verdict}`)}</>
                            )}</strong>
                            <span className="block">{answerPreview.answer || emptyFieldLabel}</span>
                          </p>
                        )}
                        <DsButton
                          size="sm"
                          variant="primary"
                          className={wrapActionClass}
                          disabled={decisionsDisabled}
                          onClick={() => void handleResolve(p, 'merged', answerMergeJson, { mergeAnswers: true })}
                        >
                          {t('data:governance.answer_merge_apply')}
                        </DsButton>
                      </div>
                    ) : <p>{t('data:governance.answer_merge_unavailable')}</p>)}
                  </div>
                )}
                {decision && (
                  <div
                    data-testid="conflict-decision"
                    className="w-full space-y-1 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-relaxed"
                  >
                    {decision.kind === 'grade' ? (
                      <>
                        <p className="font-medium">{t(activity ? `data:governance.grade_${activity.mode}` : 'data:governance.grade_disagreement',
                          { attempts: activity?.attempts })}</p>
                        {p.answers?.local.verdict && p.answers.cloud.verdict && <p>{t('data:governance.grade_comparison', {
                          local: t(`data:governance.answer_verdict_${p.answers.local.verdict}`),
                          cloud: t(`data:governance.answer_verdict_${p.answers.cloud.verdict}`),
                        })}</p>}
                        <p>{t(activity && !activity.canUseCloud ? 'data:governance.grade_keep_current_hint'
                          : activity?.mode === 'reset' ? 'data:governance.grade_reset_choice'
                          : activity?.mode === 'continued' ? 'data:governance.grade_continued_choice'
                          : 'data:governance.grade_choice')}</p>
                      </>
                    ) : decision.kind === 'cascade' ? (
                      <>
                        <p className="font-medium">
                          {decision.retainedInTrash
                            ? t(decision.active === 'keep_local' ? 'data:governance.only_local_trash' : 'data:governance.only_cloud_trash')
                            : decision.trash
                            ? t(decision.active === 'keep_local' ? 'data:governance.related_cloud_trash' : 'data:governance.related_local_trash')
                            : t(decision.active === 'keep_local' ? 'data:governance.related_local_active' : 'data:governance.related_cloud_active')}
                        </p>
                        {decision.tables.length > 0 && (
                          <p className="break-words">
                            {decision.tables.map(({ name, count }) =>
                              t('data:governance.related_table_count', { name: getConflictTableDisplayName(name, t), count })
                            ).join(' · ')}
                          </p>
                        )}
                        {decision.pending > 0 && <p>{t('data:governance.related_pending', { count: decision.pending })}</p>}
                        <p>{t(cascadeMessages(decision).explanation)}</p>
                      </>
                    ) : decision.kind === 'file' ? (
                      <>
                        {decision.page && <p className="font-medium">{t('data:governance.file_local_page', { page: decision.page })}</p>}
                        {decision.bookmarks.length > 0 && (
                          <details>
                            <summary className={disclosureClass}>
                              {t('data:governance.file_local_bookmarks', { count: decision.bookmarks.length })}
                            </summary>
                            <ul className="mt-1 space-y-1 break-words">
                              {decision.bookmarks.map(({ page, title }, index) => (
                                <li key={index}>{t('data:governance.file_local_bookmark', { page, title })}</li>
                              ))}
                            </ul>
                          </details>
                        )}
                        <p>{t('data:governance.file_purge_choice')}</p>
                      </>
                    ) : (
                      <>
                        <p className="font-medium">{t('data:governance.review_local', { progress: reviewSummary(decision.local) })}</p>
                        <p className="font-medium">{t('data:governance.review_cloud', { progress: reviewSummary(decision.cloud) })}</p>
                        <p>{t(decision.local && decision.cloud
                          ? 'data:governance.review_replace_choice'
                          : 'data:governance.review_delete_choice')}</p>
                      </>
                    )}
                  </div>
                )}
                <div
                  data-testid="conflict-card-actions"
                  className="grid min-w-0 w-full grid-cols-1 gap-2 [@container(min-width:26rem)]:grid-cols-2 sm:flex sm:flex-wrap"
                >
                  <DsButton
                    variant="outline"
                    size="sm"
                    aria-describedby={contextId}
                    onClick={() => choose('keep_local')}
                    aria-label={pairs.length > 1 || removesContent('keep_local')
                      ? `${localLabel} · ${readableTitle ?? p.recordId}` : undefined}
                    disabled={decisionsDisabled || isEditing}
                    className="!h-auto min-h-[44px] sm:min-h-[36px] min-w-0 max-w-full w-full sm:w-auto justify-center !whitespace-normal [overflow-wrap:anywhere] text-center leading-tight border border-border/60 bg-background/80 px-3 py-1.5 text-xs hover:bg-muted/60"
                    title={!latestLocal ? t('data:governance.conflict_cloud_only_hint') : undefined}
                  >
                    {localLabel}
                  </DsButton>
                  <DsButton
                    variant="outline"
                    size="sm"
                    aria-describedby={contextId}
                    onClick={() => choose('keep_cloud')}
                    aria-label={pairs.length > 1 || removesContent('keep_cloud')
                      ? `${cloudLabel} · ${readableTitle ?? p.recordId}` : undefined}
                    disabled={decisionsDisabled || isEditing || !latestCloud || activity?.canUseCloud === false}
                    className="!h-auto min-h-[44px] sm:min-h-[36px] min-w-0 max-w-full w-full sm:w-auto justify-center !whitespace-normal [overflow-wrap:anywhere] text-center leading-tight border border-border/60 bg-background/80 px-3 py-1.5 text-xs hover:bg-muted/60"
                    title={
                      p.clouds.length > 1
                        ? t('data:governance.use_cloud_latest', { suffix: useCloudCandidateSuffix })
                        : undefined
                    }
                  >
                    {cloudLabel}
                  </DsButton>
                  {!decision && (
                    <>
                      <DsButton
                        variant="primary"
                        size="sm"
                        aria-describedby={contextId}
                        data-testid="conflict-keep-both-button"
                        onClick={() => handleResolve(p, 'keep_both')}
                        disabled={decisionsDisabled || isEditing || !canKeepBoth}
                        className="!h-auto min-h-[44px] sm:min-h-[36px] min-w-0 max-w-full w-full sm:w-auto justify-center !whitespace-normal [overflow-wrap:anywhere] text-center leading-tight border border-primary/40 bg-primary/10 px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary/15"
                        title={
                          canKeepBoth
                            ? t('data:governance.keep_both_desc')
                            : t('data:governance.keep_both_unavailable_hint')
                        }
                      >
                        {t(p.answers ? 'data:governance.keep_both_questions' : 'data:governance.keep_both')}
                      </DsButton>
                      <DsButton
                        variant="outline"
                        size="sm"
                        aria-describedby={contextId}
                        onClick={() => void loadMergeBaseline(p)}
                        disabled={decisionsDisabled || mergeEditing !== null}
                        className="!h-auto min-h-[44px] sm:min-h-[36px] min-w-0 max-w-full w-full sm:w-auto justify-center !whitespace-normal [overflow-wrap:anywhere] text-center leading-tight border border-border/60 bg-background/80 px-3 py-1.5 text-xs hover:bg-muted/60"
                      >
                        <PencilSimple size={14} className="mr-1 shrink-0" />
                        {t(p.answers ? 'data:governance.compare_answers' : 'data:governance.manual_merge')}
                      </DsButton>
                    </>
                  )}
                </div>
              </div>
              {pendingKeepLocal && sameConflict(p, pendingKeepLocal) && !latestLocal && (
                <div
                  ref={keepLocalBar}
                  data-testid="conflict-keep-local-confirm-bar"
                  role="alertdialog"
                  tabIndex={-1}
                  aria-describedby={`${titleId}-confirm`}
                  aria-label={t('data:governance.keep_local')}
                  onKeyDown={event => {
                    if (event.key !== 'Escape' || busy) return;
                    event.stopPropagation();
                    returnToConflict.current = key;
                    setPendingKeepLocal(null);
                  }}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                >
                  <span id={`${titleId}-confirm`} className="min-w-0 grow basis-48 [overflow-wrap:anywhere]">
                    {t('data:governance.conflict_keep_local_cloud_only_confirm', {
                      table: p.tableName,
                      record: p.recordId,
                    })}
                  </span>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <DsButton
                      variant="outline"
                      size="sm"
                      disabled={decisionsDisabled}
                      onClick={() => void handleResolve(p, 'keep_local', undefined, { confirmedCloudOnlyKeepLocal: true })}
                      data-testid="conflict-keep-local-confirm-button"
                      className={cn(wrapActionClass, 'border-warning/50 bg-background text-xs font-medium')}
                    >
                      {t('data:governance.keep_local')} · {t('common:confirm')}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      disabled={decisionsDisabled}
                      onClick={() => {
                        returnToConflict.current = key;
                        setPendingKeepLocal(null);
                      }}
                      data-testid="conflict-keep-local-cancel-button"
                      className={cn(wrapActionClass, 'text-xs')}
                    >
                      {t('common:cancel')}
                    </DsButton>
                  </div>
                </div>
              )}
              {showTrashConflictHint && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs">
                  <span className="font-medium text-foreground">
                    {t('data:governance.conflict_local_kept_edits', { defaultValue: '本地保留编辑' })}
                  </span>
                  <span className="text-muted-foreground">vs</span>
                  <span className="font-medium text-warning">
                    {t('data:governance.conflict_remote_trashed', { defaultValue: '对端已移至回收站' })}
                  </span>
                </div>
              )}
              {showContentDiffSummary && (
                <div
                  data-testid="conflict-content-diff-summary"
                  className="rounded-md border border-warning/30 bg-warning/[0.06] p-2.5 text-xs space-y-1.5"
                >
                  <div className="font-medium text-foreground">
                    {t('data:governance.conflict_content_diff')}
                  </div>
                  <div className="grid grid-cols-1 gap-2 [@container(min-width:26rem)]:grid-cols-2">
                    <div className="min-w-0 rounded border border-border/30 bg-background/70 p-2">
                      <div className="mb-1 text-2xs font-medium text-muted-foreground">
                        {t('data:governance.local')}
                      </div>
                      <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
                        {localBodyPreview ?? emptyFieldLabel}
                      </pre>
                    </div>
                    <div className="min-w-0 rounded border border-border/30 bg-background/70 p-2">
                      <div className="mb-1 text-2xs font-medium text-muted-foreground">
                        {t('data:governance.cloud')}
                      </div>
                      <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
                        {cloudBodyPreview ?? emptyFieldLabel}
                      </pre>
                    </div>
                  </div>
                </div>
              )}
              {/* local/cloud 对比：<sm 上下堆叠，360px 下零横向溢出 */}
              <div className="grid grid-cols-1 gap-2 text-xs [@container(min-width:26rem)]:grid-cols-2">
                <div className="min-w-0 rounded border border-border/30 bg-muted/20 p-2">
                  <div className="mb-1 flex flex-wrap items-center gap-1.5 text-muted-foreground">
                    <span className="font-medium text-foreground">{t('data:governance.local')}</span>
                    <span aria-hidden="true">·</span>
                    <span title={localDeviceId ?? undefined}>
                      {t('data:governance.conflict_device_local')}
                    </span>
                    {latestLocal?.detected_at && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatDetectedAt(latestLocal.detected_at)}</span>
                      </>
                    )}
                  </div>
                  <CustomScrollArea fullHeight={false} className="md:max-h-72">
                    {latestLocal ? (
                      renderSideSnapshotContent(latestLocal.data_json, latestCloud?.data_json, {
                        decision,
                        answers: p.answers?.local,
                        title: readableTitle,
                        body: localBodyPreview,
                        counterpartBody: cloudBodyPreview,
                      })
                    ) : (
                      <pre className="whitespace-pre-wrap break-words">
                        {t('data:governance.none')}
                      </pre>
                    )}
                  </CustomScrollArea>
                  {!latestLocal && (
                    <div className="mt-1 text-muted-foreground">
                      {t('data:governance.conflict_cloud_only_hint')}
                    </div>
                  )}
                </div>
                <div className="min-w-0 space-y-2">
                  {p.clouds.length === 0 && (
                    <div className="rounded border border-border/30 bg-muted/20 p-2">
                      <div className="text-muted-foreground mb-1 font-medium">{t('data:governance.cloud')}</div>
                      <pre className="whitespace-pre-wrap break-words">{t('data:governance.none')}</pre>
                    </div>
                  )}
                  {p.clouds.map((cloud, index) => {
                    // Winner/loser indicate policy preference, not local/cloud.
                    const other = localDeviceId && (cloud.winning_device_id === localDeviceId
                      ? cloud.losing_device_id : cloud.losing_device_id === localDeviceId ? cloud.winning_device_id : null);
                    const remote = other && other !== localDeviceId ? other : undefined;
                    return (
                    <div key={cloud.id} className="min-w-0 rounded border border-border/30 bg-muted/20 p-2">
                      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {t('data:governance.cloud')}{p.clouds.length > 1 ? ` ${index + 1}/${p.clouds.length}` : ''}
                        </span>
                        {remote && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span title={remote}>
                              {t('data:governance.conflict_device_remote', { id: remote.slice(-8) })}
                            </span>
                          </>
                        )}
                        {cloud.detected_at && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{formatDetectedAt(cloud.detected_at)}</span>
                          </>
                        )}
                        {cloud.id === latestCloud?.id && p.clouds.length > 1 && (
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
                            {t('data:governance.latest')}
                          </span>
                        )}
                      </div>
                      <CustomScrollArea fullHeight={false} className="md:max-h-72">
                        {renderSideSnapshotContent(cloud.data_json, latestLocal?.data_json, {
                          decision,
                          answers: p.answers ? answerTotals(parseConflictPlainObject(cloud.data_json)) : undefined,
                          title: readableTitle,
                          body: extractStringField(parseConflictPlainObject(cloud.data_json), ['content_md', 'content', 'data', 'body', 'markdown', 'text', 'back', 'answer']) ?? cloudBodyPreview,
                          counterpartBody: localBodyPreview,
                        })}
                      </CustomScrollArea>
                    </div>
                    );
                  })}
                </div>
              </div>
              {isEditing && (
                <div data-conflict-editor role="group" tabIndex={-1}
                  aria-label={t(p.answers ? 'data:governance.compare_answers' : 'data:governance.manual_merge')}
                  aria-describedby={contextId}
                  className="space-y-3 scroll-mt-4 pt-2 border-t border-border/30 focus-visible:ring-2 focus-visible:ring-ring">
                  <div className="text-xs text-muted-foreground">
                    {t('data:governance.merge_hint')}
                  </div>
                  {mergeNeedsRefresh && (
                    <DsButton variant="ghost" size="sm" className={wrapActionClass} onClick={() => void loadMergeBaseline(p, true)} disabled={decisionsDisabled}>
                      {t('data:governance.merge_refresh_comparison')}
                    </DsButton>
                  )}

                  {canUseStructuredDiff && mergedParsed ? (
                    <div
                      className="min-w-0 rounded-lg border border-border/40 bg-background/60 p-3 space-y-2.5"
                      data-testid="conflict-field-diff-table"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-foreground">
                            <span>{t('data:governance.merge_diff_title')}</span>
                            <span
                              className={cn(
                                'rounded-full px-2 py-0.5 text-2xs font-medium',
                                diffCount > 0
                                  ? 'bg-warning/15 text-warning'
                                  : 'bg-success/15 text-success',
                              )}
                            >
                              {diffCount > 0
                                ? t('data:governance.merge_diff_count', { count: diffCount })
                                : t('data:governance.merge_all_same')}
                            </span>
                          </div>
                          <p className="text-2xs text-muted-foreground">
                            {t('data:governance.merge_diff_desc')}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <DsButton
                            variant="outline"
                            size="sm"
                            disabled={busy || !localParsed}
                            onClick={() => {
                              if (localParsed) {
                                setMergeText(formatMergeJson(localParsed));
                              }
                            }}
                            className={cn(wrapActionClass, 'text-xs')}
                          >
                            {t('data:governance.merge_select_all_local')}
                          </DsButton>
                          <DsButton
                            variant="outline"
                            size="sm"
                            disabled={busy || !cloudParsed}
                            onClick={() => {
                              if (cloudParsed) {
                                setMergeText(formatMergeJson(cloudParsed));
                              }
                            }}
                            className={cn(wrapActionClass, 'text-xs')}
                          >
                            {t('data:governance.merge_select_all_cloud')}
                          </DsButton>
                        </div>
                      </div>

                      {/* 响应式字段差异卡片（360px 竖向堆叠，sm+ 双列对比，彻底消除 3 列表格横向溢出） */}
                      <div className="space-y-2" data-testid="conflict-field-diff-cards">
                        {fieldDiffRows.map((fieldRow) => {
                          const friendlyFieldLabel = getConflictFieldDisplayName(fieldRow.key, t);
                          return (
                            <div
                              key={fieldRow.key}
                              data-testid={`conflict-diff-row-${fieldRow.key}`}
                              data-has-diff={fieldRow.hasDiff ? 'true' : 'false'}
                              className={cn(
                                'min-w-0 rounded-md border p-2.5 text-xs space-y-2',
                                fieldRow.hasDiff
                                  ? 'border-warning/35 bg-warning/[0.06]'
                                  : 'border-border/30 bg-background/40 opacity-85',
                              )}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span
                                  className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]"
                                  title={fieldRow.key}
                                >
                                  {friendlyFieldLabel}
                                </span>
                                <span
                                  className={cn(
                                    'rounded px-1.5 py-0.5 text-2xs font-medium',
                                    fieldRow.selectedSource === 'custom'
                                      ? 'bg-primary/15 text-primary'
                                      : fieldRow.hasDiff
                                        ? 'bg-warning/15 text-warning'
                                        : 'bg-muted text-muted-foreground',
                                  )}
                                >
                                  {fieldRow.selectedSource === 'custom'
                                    ? t('data:governance.merge_custom_badge')
                                    : fieldRow.hasDiff
                                      ? t('data:governance.merge_diff_badge')
                                      : t('data:governance.merge_same_badge')}
                                </span>
                              </div>
                              <div className="grid grid-cols-1 gap-2 [@container(min-width:26rem)]:grid-cols-2 min-w-0">
                                <DsButton
                                  type="button"
                                  variant="ghost"
                                  disabled={busy || !localParsed}
                                  aria-label={t('data:governance.merge_use_local_field', { field: friendlyFieldLabel })}
                                  aria-pressed={fieldRow.matchesLocal}
                                  onClick={() => {
                                    if (!localParsed) return;
                                    const next = applyFieldChoiceToMergedObject(
                                      mergedParsed,
                                      localParsed,
                                      fieldRow.key,
                                    );
                                    setMergeText(formatMergeJson(next));
                                  }}
                                  className={cn(
                                    '!h-auto min-w-0 w-full flex-col items-start justify-start gap-1 whitespace-normal rounded-md border px-2.5 py-2 text-left font-normal transition-colors',
                                    !localParsed && 'cursor-not-allowed opacity-50',
                                    fieldRow.matchesLocal
                                      ? 'border-primary/60 bg-primary/10 text-foreground'
                                      : 'border-border/30 bg-background/40 text-muted-foreground hover:border-border/60 hover:text-foreground',
                                  )}
                                >
                                  <div className="flex w-full flex-wrap items-center justify-between gap-1 text-2xs font-medium text-muted-foreground">
                                    <span>{t('data:governance.merge_local_col')}</span>
                                    {fieldRow.matchesLocal && (
                                      <span className="text-primary">{t('data:governance.merge_selected_badge')}</span>
                                    )}
                                  </div>
                                  <div className="w-full whitespace-pre-wrap break-words text-xs">
                                    {formatConflictFieldValue(
                                      fieldRow.localPresent,
                                      fieldRow.localValue,
                                      absentFieldLabel,
                                      emptyFieldLabel,
                                    )}
                                  </div>
                                </DsButton>
                                <DsButton
                                  type="button"
                                  variant="ghost"
                                  disabled={busy || !cloudParsed}
                                  aria-label={t('data:governance.merge_use_cloud_field', { field: friendlyFieldLabel })}
                                  aria-pressed={fieldRow.matchesCloud}
                                  onClick={() => {
                                    if (!cloudParsed) return;
                                    const next = applyFieldChoiceToMergedObject(
                                      mergedParsed,
                                      cloudParsed,
                                      fieldRow.key,
                                    );
                                    setMergeText(formatMergeJson(next));
                                  }}
                                  className={cn(
                                    '!h-auto min-w-0 w-full flex-col items-start justify-start gap-1 whitespace-normal rounded-md border px-2.5 py-2 text-left font-normal transition-colors',
                                    !cloudParsed && 'cursor-not-allowed opacity-50',
                                    fieldRow.matchesCloud
                                      ? 'border-primary/60 bg-primary/10 text-foreground'
                                      : 'border-border/30 bg-background/40 text-muted-foreground hover:border-border/60 hover:text-foreground',
                                  )}
                                >
                                  <div className="flex w-full flex-wrap items-center justify-between gap-1 text-2xs font-medium text-muted-foreground">
                                    <span>{t('data:governance.merge_cloud_col')}</span>
                                    {fieldRow.matchesCloud && (
                                      <span className="text-primary">{t('data:governance.merge_selected_badge')}</span>
                                    )}
                                  </div>
                                  <div className="w-full whitespace-pre-wrap break-words text-xs">
                                    {formatConflictFieldValue(
                                      fieldRow.cloudPresent,
                                      fieldRow.cloudValue,
                                      absentFieldLabel,
                                      emptyFieldLabel,
                                    )}
                                  </div>
                                </DsButton>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div
                      className="rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs text-warning"
                      data-testid="conflict-raw-json-fallback-hint"
                    >
                      {t('data:governance.merge_raw_json_fallback_hint')}
                    </div>
                  )}

                  {isEditing && mergedParsed && bodyEditKey && (
                    <div className="space-y-1.5 rounded-lg border border-border/40 bg-background/60 p-3">
                      <label htmlFor={`${titleId}-body`} className="text-xs font-medium text-foreground">
                        {t('data:governance.conflict_note_body')}
                      </label>
                      <Textarea
                        id={`${titleId}-body`}
                        readOnly={busy}
                        data-testid="conflict-manual-body-editor"
                        className="scroll-area--native min-h-24 w-full text-xs font-sans"
                        value={typeof mergedParsed[bodyEditKey] === 'string' ? (mergedParsed[bodyEditKey] as string) : ''}
                        onChange={(e) => {
                          setMergeText(formatMergeJson({ ...mergedParsed, [bodyEditKey]: e.target.value }));
                        }}
                      />
                    </div>
                  )}

                  <details
                    open={effectiveRawOpen}
                    data-testid="conflict-raw-json-details"
                    className="rounded-md border border-border/30 bg-muted/20 px-2.5 py-1.5"
                  >
                    <summary
                      onClick={(e) => {
                        e.preventDefault();
                        if (canUseStructuredDiff) {
                          setRawJsonOpen((prev) => !prev);
                        }
                      }}
                      className={cn(disclosureClass, 'flex list-none items-center gap-1.5 py-1 text-xs font-medium text-muted-foreground select-none hover:text-foreground')}
                    >
                      <CaretRight
                        size={12}
                        className={cn('transition-transform', effectiveRawOpen && 'rotate-90')}
                      />
                      <span>{t('data:governance.merge_raw_json_summary')}</span>
                    </summary>
                    <div className="pt-2 pb-1">
                      <Textarea
                        readOnly={busy}
                        aria-label={t('data:governance.merge_raw_json_summary')}
                        data-testid="conflict-raw-json-textarea"
                        className="scroll-area--native h-32 w-full text-xs font-mono"
                        value={mergeText}
                        onChange={(e) => setMergeText(e.target.value)}
                        spellCheck={false}
                      />
                    </div>
                  </details>

                  <div className="flex flex-wrap gap-2 justify-end">
                    <DsButton
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        returnToConflict.current = key;
                        closeMerge();
                      }}
                      className={cn(wrapActionClass, 'text-xs')}
                    >
                      {t('common:actions.cancel')}
                    </DsButton>
                    <DsButton
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        try {
                          JSON.parse(mergeText);
                        } catch (e: unknown) {
                          showGlobalNotification('error', t('data:governance.json_invalid', { error: getErrorMessage(e) }));
                          return;
                        }
                        void handleResolve(p, 'merged', mergeText);
                      }}
                      disabled={decisionsDisabled || mergeNeedsRefresh}
                      className={cn(wrapActionClass, 'text-xs')}
                    >
                      {t('data:governance.write_back')}
                    </DsButton>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {/* [R11-history] 撤销入口：自动快照批次列表 + 单批回退 */}
        <div ref={snapshotSection} tabIndex={-1} role="group" aria-label={t('data:governance.snapshot_section_title')}
          className="pt-3 border-t border-border/30 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium">
              {t('data:governance.snapshot_section_title')}
            </div>
          </div>
          <div className="text-xs text-muted-foreground">
            {t('data:governance.snapshot_section_desc')}
          </div>
          {snapshotError && (
            <div className="space-y-1 text-xs">
              <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{snapshotError}</p>
              <DsButton variant="ghost" size="sm" disabled={busy || snapshotLoading} onClick={() => {
                snapshotSection.current?.focus({ preventScroll: true });
                void refreshSnapshots();
              }}>
                {t('common:actions.retry')}
              </DsButton>
            </div>
          )}
          {!snapshotBatches.length && snapshotLoading && !snapshotError &&
            <p role="status" className="text-xs text-muted-foreground">{t('common:loading')}</p>}
          {snapshotBatches.length === 0 && !snapshotLoading && !snapshotError && (
            <div className="text-xs text-muted-foreground py-1">
              {t('data:governance.snapshot_empty')}
            </div>
          )}
          {snapshotBatches.map((batch) => {
            const isRollingBack = rollingBackBatch === snapshotKey(batch);
            const rolledBack = Boolean(batch.rolled_back_at);
            return (
              <div
                key={snapshotKey(batch)}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/30 bg-muted/20 p-2 text-xs"
              >
                <div className="min-w-0 space-x-2 break-all">
                  <span className="font-medium">{snapshotReasonLabel(batch.reason)}</span>
                  <span className="text-muted-foreground">{getDatabaseDisplayName(batch.database_name, t)}</span>
                  <span className="text-muted-foreground">{formatDetectedAt(batch.created_at)}</span>
                  <span className="text-muted-foreground">
                    {t('data:governance.snapshot_records_count', { count: batch.record_count })}
                  </span>
                  {rolledBack && (
                    <span className="text-muted-foreground">
                      {t('data:governance.snapshot_rolled_back_label')}
                    </span>
                  )}
                </div>
                {batch.reason === 'restored_source' ? <RestoredSyncRecords batch={batch} /> : (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    onClick={() => setPendingRollbackBatch(batch)}
                    disabled={rolledBack || snapshotLoading || snapshotError !== null || busy || mergeEditing !== null}
                    className={cn(wrapActionClass, 'text-xs')}
                    title={t('data:governance.snapshot_rollback_confirm', { count: batch.record_count })}
                  >
                    {isRollingBack && <CircleNotch size={12} className="mr-1 animate-spin" />}
                    {t('data:governance.snapshot_rollback_button')}
                  </DsButton>
                )}
              </div>
            );
          })}
          {snapshotBatches.length >= snapshotLimit && snapshotLimit < 500 && (
            <DsButton variant="ghost" size="sm" onClick={() => setSnapshotLimit(limit => limit + 20)}>
              {t('data:governance.snapshot_show_earlier')}
            </DsButton>
          )}
        </div>
      </div>

      {/* 显式批量冲突处理确认弹窗（替代短暂 toast 确认） */}
      <DsAlertDialog
        open={pendingDelete !== null}
        onExitComplete={() => setDeleteDialogExiting(false)}
        onOpenChange={open => { if (!open) setPendingDelete(null); }}
        title={t(cascade?.title ?? 'data:governance.confirm_conflict_deletion')}
        description={pendingDelete ? t(deleteDescription, { title: pendingDelete.title }) : undefined}
        confirmText={pendingDelete?.label ?? t('common:actions.confirm')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="danger"
        onConfirm={() => {
          const choice = pendingDelete;
          setDeleteDialogExiting(true);
          setPendingDelete(null);
          if (choice) void handleResolve(choice.pair, choice.resolution);
        }}
        disabled={decisionsDisabled}
      />
      <DsAlertDialog
        open={pendingBulkResolution !== null}
        onOpenChange={(open) => {
          if (!open) setPendingBulkResolution(null);
        }}
        title={t('data:governance.conflict_bulk_confirm_title')}
        description={
          pendingBulkResolution
            ? t('data:governance.conflict_bulk_confirm', {
                count: pendingBulkResolution.targets.length,
                action:
                  pendingBulkResolution.resolution === 'keep_local'
                    ? t('data:governance.keep_local')
                    : t('data:governance.use_cloud'),
              })
            : undefined
        }
        confirmText={t('data:governance.conflict_bulk_confirm_action')}
        cancelText={t('common:actions.cancel')}
        confirmVariant={pendingBulkResolution?.resolution === 'keep_cloud' ? 'danger' : 'warning'}
        onConfirm={() => {
          const action = pendingBulkResolution;
          setPendingBulkResolution(null);
          if (action) void executeBulkResolve(action);
        }}
        disabled={decisionsDisabled || mergeEditing !== null}
      />

      {/* 显式快照批次回退确认弹窗 */}
      <DsAlertDialog
        open={pendingRollbackBatch !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRollbackBatch(null);
        }}
        title={t('data:governance.snapshot_rollback_confirm_title')}
        description={
          pendingRollbackBatch
            ? t('data:governance.snapshot_rollback_confirm', {
                count: pendingRollbackBatch.record_count,
              })
            : undefined
        }
        confirmText={t('data:governance.snapshot_rollback_confirm_action')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="warning"
        onConfirm={() => {
          const target = pendingRollbackBatch;
          setPendingRollbackBatch(null);
          if (target) void executeRollbackBatch(target);
        }}
        disabled={snapshotLoading || snapshotError !== null || busy || mergeEditing !== null}
      />
    </section>
  );
};

export default RecordConflictsPanel;
