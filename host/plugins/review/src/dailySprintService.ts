import type { Context } from '@deepseek-ai/cordis';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { LlmRawPrompt } from '../../llm/api.ts';
import type { AnswerWriteOptions, QbankService } from '../../qbank/api.ts';
import type { Question, StudySpaceProfile, VfsReposService } from '../../vfs-repos/api.ts';
import type { MasteryService } from '../api.ts';
import * as examSprintRepo from '../repository/exam-sprint.ts';
import { loadSchedulerConfig } from '../repository/fsrs.ts';
import { utcNow } from './clock.ts';
import { appError, errorText } from './errors.ts';
import {
  DEFAULT_BASE_TARGET_RETENTION,
  compressIntervalForExamHorizon,
  computeDaysUntilExam,
  countSprintKinds,
  computeEffectiveTargetRetention,
  interleaveSprintQueue,
  logicalLocalDateKey,
  parseExamDateYmd,
  buildSprintQueueItem,
  selectExamHorizonCandidates,
  sanitizeBaseTargetRetention,
  sanitizeRolloverHour,
  sanitizeSprintBudgetMinutes,
  type BuildDailySprintRequest,
  type ClientMindmapReciteSignal,
  type ConceptMasteryDelta,
  type DailySprintPlan,
  type ExamHorizonConfig,
  type ExamHorizonConfigPatch,
  type ExamReadinessSnapshot,
  type FsrsTriageSignal,
  type GenerateMistakeVariantRequest,
  type GenerateMistakeVariantResult,
  type GetExamReadinessRequest,
  type MindmapTriageCandidate,
  type MistakeTriageCandidate,
  type SettleSprintSessionRequest,
  type SprintCompletedItemRecord,
  type SprintMindmapBlankRange,
  type SprintMistakeItem,
  type SprintQueueItem,
  type SprintSessionSettlement,
  type SprintSourceAnchor,
} from './examHorizonScheduler.ts';
import { buildFsrsChangedPayloadAfterWrite } from './fsrs-events.ts';
import { logicalDayBoundsMs } from './fsrs-scheduler.ts';
import { DEFAULT_DECK_ID, MS_PER_DAY } from './fsrs-types.ts';
import { localDateKey } from './local-date.ts';
import { mediaCitationSecondsFor } from './media-source.ts';
import {
  MistakeVariantGenerator,
  resolveVariantEligibility,
  type MistakeQuestionRecord,
} from './mistakeVariantGenerator.ts';
import { FsrsReviewService } from './review.ts';
import { ReviewPlanService, defaultReviewPlanConfig, questionStatusAfterReview } from './review-plan.ts';
import type { ReviewPlan } from './review-plan-types.ts';
import { studyTimeAdd } from './study-time.ts';

export interface RemoteCallMeta {
  signal?: AbortSignal;
}

interface SprintMistakeQuestionImagePayload {
  id: string;
  name: string;
  mime: string;
  hash: string;
  role?: 'question' | 'material' | 'option' | 'source' | 'answer' | null;
}

interface SprintMistakeMaterialPayload {
  id: string;
  content: string;
  images: SprintMistakeQuestionImagePayload[];
  version: number;
}

type EnrichedSprintMistakeItem = SprintMistakeItem & {
  images?: SprintMistakeQuestionImagePayload[];
  materials?: SprintMistakeMaterialPayload[];
};

const VALID_MISTAKE_IMAGE_ROLES = new Set(['question', 'material', 'option', 'source', 'answer']);

function sanitizeSprintMistakeImages(rawImages: unknown): SprintMistakeQuestionImagePayload[] {
  if (!Array.isArray(rawImages)) return [];
  const out: SprintMistakeQuestionImagePayload[] = [];
  for (const entry of rawImages) {
    if (!isPlainRecord(entry)) continue;
    const id = nullableTrimmed(typeof entry.id === 'string' ? entry.id : null);
    if (id === null) continue;
    const name = typeof entry.name === 'string' ? entry.name : '';
    const mime = typeof entry.mime === 'string' && entry.mime.trim().length > 0
      ? entry.mime.trim()
      : 'image/png';
    const hash = typeof entry.hash === 'string' ? entry.hash : '';
    const rawRole = typeof entry.role === 'string' ? entry.role.trim().toLowerCase() : null;
    const role = rawRole && VALID_MISTAKE_IMAGE_ROLES.has(rawRole)
      ? (rawRole as SprintMistakeQuestionImagePayload['role'])
      : undefined;
    out.push(role ? { id, name, mime, hash, role } : { id, name, mime, hash });
  }
  return out;
}

function sanitizeSprintMistakeMaterials(rawMaterials: unknown): SprintMistakeMaterialPayload[] {
  if (!Array.isArray(rawMaterials)) return [];
  const out: SprintMistakeMaterialPayload[] = [];
  for (const entry of rawMaterials) {
    if (!isPlainRecord(entry)) continue;
    const id = nullableTrimmed(typeof entry.id === 'string' ? entry.id : null);
    if (id === null) continue;
    const content = typeof entry.content === 'string' ? entry.content : '';
    const images = sanitizeSprintMistakeImages(entry.images);
    const version =
      typeof entry.version === 'number' && Number.isFinite(entry.version)
        ? Math.max(0, Math.trunc(entry.version))
        : 1;
    out.push({ id, content, images, version });
  }
  return out;
}

function loadFallbackGroupMaterials(
  vfsDb: SqlExecutor | null,
  groupId: string | null | undefined,
  debug: (message: string) => void,
): SprintMistakeMaterialPayload[] {
  const normalizedGroupId = nullableTrimmed(groupId);
  if (vfsDb === null || normalizedGroupId === null) return [];
  try {
    const rows = examSprintRepo.queryFallbackGroupMaterialRows(vfsDb, normalizedGroupId);
    const out: SprintMistakeMaterialPayload[] = [];
    for (const row of rows) {
      if (typeof row.id !== 'string' || typeof row.content !== 'string') continue;
      let parsedImages: unknown = [];
      if (typeof row.images_json === 'string' && row.images_json.trim().length > 0) {
        try {
          parsedImages = JSON.parse(row.images_json);
        } catch {
          parsedImages = [];
        }
      }
      out.push({
        id: row.id,
        content: row.content,
        images: sanitizeSprintMistakeImages(parsedImages),
        version:
          typeof row.local_version === 'number' && Number.isFinite(row.local_version)
            ? Math.max(0, Math.trunc(row.local_version))
            : 1,
      });
    }
    return out;
  } catch (error) {
    debug(`[exam-sprint] fallback group materials query skipped for ${normalizedGroupId}: ${errorText(error)}`);
    return [];
  }
}

const FULLWIDTH_CLOZE_MASK = '［ ？ ］';
const MAX_MINDMAPS_TO_HARVEST = 30;
const MAX_MINDMAP_NODES_TO_HARVEST = 500;
const MAX_SIBLING_HINTS = 4;
const MAX_SIBLING_HINT_CHARS = 36;
const MAX_CONCEPT_KEY_CHARS = 64;
const CLOZE_RE = /\{\{c\d+::/i;
const EXAM_TAG_RE = /(?:^|#|\s)(?:exam|重点|必考|核心|high[-_]?yield)(?:$|\s)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableTrimmed(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function round1(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round4(value: number): number {
  const rounded = Math.round(value * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function parseYmdUtcDayNumber(value: string | null | undefined): number | null {
  const parsed = parseExamDateYmd(value);
  if (parsed === null) return null;
  return Math.floor(Date.UTC(parsed.year, parsed.month - 1, parsed.day) / MS_PER_DAY);
}

function sanitizeWireJsonValue(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(sanitizeWireJsonValue);
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) {
        out[key] = sanitizeWireJsonValue(item);
      }
    }
    return out;
  }
  return null;
}

function normalizeAnchorKind(rawKind: string): SprintSourceAnchor['kind'] | null {
  const lower = rawKind.trim().toLowerCase();
  if (lower === 'pdf') return 'pdf';
  if (lower === 'media' || lower === 'video' || lower === 'audio' || lower === 'bilibili') {
    return 'media';
  }
  if (lower === 'note' || lower === 'markdown') return 'note';
  if (lower === 'mindmap') return 'mindmap';
  if (lower === 'qbank' || lower === 'question' || lower === 'exam') return 'qbank';
  return null;
}

const legacyAnchorKeys = new Map([
  ['p', 'page'], ['ms', 't'], ['startMs', 't'], ['endMs', 'end'],
  ['blockId', 'block'], ['nodeId', 'node'], ['question', 'q'], ['questionId', 'q'],
]);

function validResourceId(id: string): boolean {
  if (!id || id !== id.trim() || id === '.' || id.includes('..') || /[\\/]/.test(id)) return false;
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

const MAX_ANCHOR_URI_BYTES = 2048;
const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

function serializeValidatedQuery(params: URLSearchParams): string {
  const parts: string[] = [];
  for (const [k, v] of params) {
    // Match interop.ts serializeSemanticAnchor: keep rect commas raw and encode others via encodeURIComponent.
    parts.push(`${encodeURIComponent(k)}=${k === 'rect' ? v : encodeURIComponent(v)}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function fitAnchorUriBudget(head: string, params: URLSearchParams): string {
  let uri = `${head}${serializeValidatedQuery(params)}`;
  if (utf8ByteLength(uri) <= MAX_ANCHOR_URI_BYTES) return uri;
  const trimmed = new URLSearchParams(params);
  for (const key of ['label', 'quote'] as const) {
    const val = trimmed.get(key);
    if (!val) continue;
    const cps = Array.from(val);
    let lo = 0;
    let hi = cps.length;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (mid > 0) trimmed.set(key, cps.slice(0, mid).join(''));
      else trimmed.delete(key);
      if (utf8ByteLength(`${head}${serializeValidatedQuery(trimmed)}`) <= MAX_ANCHOR_URI_BYTES) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best > 0) trimmed.set(key, cps.slice(0, best).join(''));
    else trimmed.delete(key);
    uri = `${head}${serializeValidatedQuery(trimmed)}`;
    if (utf8ByteLength(uri) <= MAX_ANCHOR_URI_BYTES) return uri;
  }
  return uri;
}

function anchorParams(query: string): URLSearchParams | null {
  // Reject double-question-mark queries (`??...`): URLSearchParams strips one leading `?`
  // while raw query splitters do not, creating a parser differential.
  if (query.startsWith('?')) return null;
  // URLSearchParams silently replaces malformed UTF-8 and keeps duplicate keys.
  try {
    decodeURIComponent(query);
  } catch {
    return null;
  }
  const params = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(query)) {
    if (key.startsWith('?')) return null;
    const name = legacyAnchorKeys.get(key) ?? key;
    if (params.has(name) && params.get(name) !== value) return null;
    params.set(name, value);
  }
  for (const name of ['page', 't', 'end']) {
    const raw = params.get(name);
    if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))) return null;
  }
  if (params.has('page') && Number(params.get('page')) < 1) return null;
  if (params.has('end') && Number(params.get('end')) < Number(params.get('t'))) return null;
  if (params.has('rect')) {
    const parts = params.get('rect')!.split(',');
    const [x, y, w, h] = parts.map(Number) as [number, number, number, number];
    if (parts.length !== 4 || parts.some(part => !part.trim() || !Number.isFinite(Number(part)))
      || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.000001 || y + h > 1.000001) return null;
  }
  return params;
}

type SprintKind = SprintSourceAnchor['kind'];

function createSprintSources(
  db: SqlExecutor | null,
  aliases: VfsReposService['idAlias'] | undefined,
  debug: (message: string) => void,
) {
  // Cache only within this harvest. A subsequent plan must see new tombstones.
  const entities = new Map<string, ReturnType<typeof examSprintRepo.readSprintEntity>>();
  function target(id: string, kind: SprintKind | null) {
    if (!validResourceId(id)) return null;
    if (!db) return kind ? { id, kind } : null;
    if (!entities.has(id)) entities.set(id, examSprintRepo.readSprintEntity(db, id, aliases, debug));
    const live = entities.get(id);
    return live && validResourceId(live.id) && (!kind || kind === live.kind) ? live : null;
  }

  function parseDsAnchorUri(uri: string, fallbackLabel: string | null): SprintSourceAnchor | null {
    const prefix = 'ds-anchor://v1/';
    if (!uri.startsWith(prefix) || uri.includes('#')) return null;
    const rest = uri.slice(prefix.length);
    const separator = rest.indexOf('?');
    const path = separator < 0 ? rest : rest.slice(0, separator);
    const query = separator < 0 ? '' : rest.slice(separator + 1);
    const segments = path.split('/');
    if (segments.length !== 2) return null;
    const kind = normalizeAnchorKind(segments[0]!);
    if (!kind) return null;
    let id: string;
    try {
      id = decodeURIComponent(segments[1]!);
    } catch {
      return null;
    }
    const params = anchorParams(query);
    if (!params) return null;
    const live = target(id, kind);
    if (!live) return null;
    // Strip any secondary alias that does not resolve to the exact same canonical entity,
    // reconstructing directly from validated URLSearchParams within the 2048-byte URI budget.
    let strippedAlias = false;
    const suffix = separator < 0 ? '' : rest.slice(separator);
    const aliasParam = params.get('alias');
    if (aliasParam !== null) {
      const aliasLive = target(aliasParam, kind);
      if (!aliasLive || aliasLive.id !== live.id) {
        strippedAlias = true;
        params.delete('alias');
      }
    }
    const head = `${prefix}${kind}/${encodeURIComponent(live.id)}`;
    let anchorUri = !strippedAlias && live.id === id && kind === segments[0]
      ? uri : strippedAlias ? fitAnchorUriBudget(head, params) : `${head}${suffix}`;
    if (utf8ByteLength(anchorUri) > MAX_ANCHOR_URI_BYTES) {
      anchorUri = fitAnchorUriBudget(head, params);
    }
    return {
      anchorUri,
      kind, resourceId: live.id,
      label: nullableTrimmed(params.get('label')) ?? fallbackLabel,
      page: params.has('page') ? Number(params.get('page')) : null,
      startMs: params.has('t') ? Number(params.get('t')) : null,
      blockId: nullableTrimmed(params.get('block')),
      nodeId: nullableTrimmed(params.get('node')),
      questionId: nullableTrimmed(params.get('q')),
      quote: nullableTrimmed(params.get('quote')),
    };
  }

  function fromEdge(edge: examSprintRepo.OutboundAnchorEdgeRow): SprintSourceAnchor | null {
    const kind = normalizeAnchorKind(edge.targetKind);
    const live = kind && target(edge.targetResourceId, kind);
    if (!live) return null;
    const uri = edge.targetAnchorUri ?? `ds-anchor://v1/${kind}/${encodeURIComponent(live.id)}`;
    const parsed = parseDsAnchorUri(uri, edge.sourceLabel);
    if (!parsed || parsed.resourceId !== live.id || parsed.kind !== kind) return null;
    return withLocation(parsed, edge.targetPage, edge.targetStartMs);
  }

  function withLocation(anchor: SprintSourceAnchor, page: unknown, startMs: unknown) {
    if (!anchor.anchorUri) return anchor;
    const separator = anchor.anchorUri.includes('?') ? '&' : '?';
    if (anchor.kind === 'pdf' && anchor.page === null && typeof page === 'number') {
      return parseDsAnchorUri(`${anchor.anchorUri}${separator}page=${page}`, anchor.label);
    }
    if (anchor.kind === 'media' && anchor.startMs === null && typeof startMs === 'number') {
      return parseDsAnchorUri(`${anchor.anchorUri}${separator}t=${startMs}`, anchor.label);
    }
    return anchor;
  }

  function project(entry: unknown): unknown {
    if (typeof entry === 'string') return parseDsAnchorUri(entry, null)?.anchorUri ?? null;
    if (!isPlainRecord(entry)) return null;
    const kind = typeof entry.kind === 'string' ? normalizeAnchorKind(entry.kind) : null;
    if (entry.kind != null && !kind) return null;
    if (!kind && entry.anchorUri == null) return null;
    const parsed = typeof entry.anchorUri === 'string' ? parseDsAnchorUri(entry.anchorUri, null) : null;
    if (entry.anchorUri != null && !parsed) return null;
    const id = entry.resourceId ?? parsed?.resourceId;
    const live = typeof id === 'string' && target(id, kind ?? parsed?.kind ?? null);
    if (!live || (parsed && (parsed.resourceId !== live.id || parsed.kind !== live.kind))) return null;
    const next: Record<string, unknown> = {
      ...entry,
      kind: live.kind,
      resourceId: live.id,
      ...(parsed && { anchorUri: parsed.anchorUri }),
    };
    for (const aliasKey of ['aliasResourceId', 'alias'] as const) {
      if (aliasKey in next) {
        const aliasVal = next[aliasKey];
        const aliasLive = typeof aliasVal === 'string' ? target(aliasVal, live.kind) : null;
        if (!aliasLive || aliasLive.id !== live.id) delete next[aliasKey];
      }
    }
    return next;
  }

  function projectQuestionData(data: unknown): unknown {
    const result = sanitizeWireJsonValue(data);
    if (isPlainRecord(result)) {
      for (const key of ['sourceAnchors', 'anchors']) {
        const entries = result[key];
        if (Array.isArray(entries)) result[key] = entries.map(project).filter(entry => entry != null);
      }
    }
    return result;
  }

  return { target, parseDsAnchorUri, fromEdge, withLocation, project, projectQuestionData };
}

type SprintSources = ReturnType<typeof createSprintSources>;

function projectCardSources(
  fields: Record<string, string>, sources: SprintSources, label: string | null,
): SprintSourceAnchor | null {
  // Standalone players read these fields independently of the primary anchor.
  let primary: SprintSourceAnchor | null = null;
  for (const name of ['_source_anchor', 'SourceAnchorUri', 'source_anchor_uri']) {
    const uri = fields[name];
    if (uri === undefined) continue;
    const anchor = sources.parseDsAnchorUri(uri, label);
    if (!anchor?.anchorUri) delete fields[name];
    else {
      fields[name] = anchor.anchorUri;
      primary ??= anchor;
    }
  }

  for (const key of ['SourceAnchors', 'source_anchors', 'Anchors', 'anchors', '_source_anchors_extra', 'AnchorsJson',
    'Excerpts', 'excerpts']) {
    const raw = fields[key];
    if (!raw) continue;
    const excerpts = key === 'Excerpts' || key === 'excerpts';
    const plainUri = raw.trimStart().startsWith('ds-anchor://');
    let value: unknown;
    try {
      value = plainUri ? raw : JSON.parse(raw);
    } catch {
      continue; // Non-JSON custom fields are not anchor lists.
    }
    const entries = Array.isArray(value) ? value : [value];
    const clean = entries.map(entry => {
      if (!excerpts) return sources.project(entry);
      if (!isPlainRecord(entry)) return entry;
      const { anchor, anchorUri, ...content } = entry;
      const resolved = sources.project(anchor);
      const uri = typeof anchorUri === 'string' && sources.project(anchorUri);
      return { ...content, ...(resolved ? { anchor: resolved } : {}), ...(uri ? { anchorUri: uri } : {}) };
    }).filter(entry => entry != null);
    if (!clean.length) delete fields[key];
    else fields[key] = plainUri ? String(clean[0]) : JSON.stringify(Array.isArray(value) ? clean : clean[0]);
  }
  return primary;
}

function detectCardFormat(
  front: string,
  text: string | null,
  fields: Record<string, string>,
  templateId: string | null,
): 'qa' | 'cloze' | 'image_occlusion' {
  const hasOcclusionField =
    (typeof fields.ImageOcclusion === 'string' && fields.ImageOcclusion.trim().length > 0) ||
    (typeof fields.OcclusionMasks === 'string' && fields.OcclusionMasks.trim().length > 0) ||
    (typeof fields.Masks === 'string' &&
      typeof fields.Image === 'string' &&
      fields.Masks.trim().length > 0);
  if (
    hasOcclusionField ||
    front.includes('data-occlusion') ||
    (templateId !== null && templateId.toLowerCase().includes('occlusion'))
  ) {
    return 'image_occlusion';
  }
  const textField = fields.Text ?? text ?? '';
  if (CLOZE_RE.test(front) || CLOZE_RE.test(textField)) {
    return 'cloze';
  }
  return 'qa';
}

function resolveFsrsCardSourceAnchor(
  vfsDb: SqlExecutor | null,
  card: examSprintRepo.HydratedAnkiSprintCard,
  debug: (message: string) => void,
  sources: SprintSources,
): SprintSourceAnchor | null {
  // A task can span multiple nodes, time ranges or pages. Prefer the card's
  // own projection, then legacy card fields, its edge, task and finally origin.
  const primary = projectCardSources(card.extraFields, sources, card.originalDocumentName);
  if (primary) return primary;
  const edge = examSprintRepo.readOutboundAnchorForSource(vfsDb, 'flashcard', card.ankiCardId, '', debug);
  if (edge) {
    const resolved = sources.fromEdge(edge);
    if (resolved) return resolved;
  }

  let ref: unknown = null;
  if (card.sourceRefJson) {
    try {
      ref = JSON.parse(card.sourceRefJson);
    } catch (error) {
      debug(`[exam-sprint] card source_ref parse skipped for ${card.ankiCardId}: ${errorText(error)}`);
    }
  }
  const task = typeof ref === 'string' ? sources.parseDsAnchorUri(ref, card.originalDocumentName)
    : isPlainRecord(ref) ? resolveTaskSource(ref, card, sources) : null;
  if (task) return task;

  const type = card.sourceType?.toLowerCase() ?? '';
  const kind = normalizeAnchorKind(type);
  if (!kind && !['resource', 'file', 'textbook', 'document', ''].includes(type)) return null;
  const origin = sources.target(card.sourceId ?? card.documentId, kind);
  return origin ? sources.parseDsAnchorUri(
    `ds-anchor://v1/${origin.kind}/${encodeURIComponent(origin.id)}`, card.originalDocumentName,
  ) : null;
}

function resolveTaskSource(
  ref: Record<string, unknown>, card: examSprintRepo.HydratedAnkiSprintCard, sources: SprintSources,
): SprintSourceAnchor | null {
  const str = (value: unknown) => typeof value === 'string' ? nullableTrimmed(value) : null;
  const rawKind = (str(ref.kind) ?? str(ref.type) ?? '').toLowerCase();
  const declared = normalizeAnchorKind(rawKind);
  const label = str(ref.title) ?? card.originalDocumentName;
  const quote = str(ref.quote);
  const uri = ref.anchorUri ?? ref.anchor_uri;
  const anchor = typeof uri === 'string' ? sources.parseDsAnchorUri(uri, label) : null;
  if (uri != null && !anchor) return null;
  if (declared && anchor && declared !== anchor.kind) return null;
  if (!declared && !['resource', 'textbook', 'file', 'document', ''].includes(rawKind)) return null;

  // Compare all supplied handles after alias resolution, never just the raw IDs.
  const ids = [ref.id, ref.resourceId, ref.source_id].filter((id): id is string => typeof id === 'string' && !!id);
  let live = anchor ? { id: anchor.resourceId, kind: anchor.kind } : null;
  for (const id of ids) {
    const target = sources.target(id, declared ?? live?.kind ?? null);
    if (!target || (live && (live.id !== target.id || live.kind !== target.kind))) return null;
    live = target;
  }
  if (!live) return null;
  if (anchor) {
    const located = sources.withLocation(anchor, ref.page, ref.startMs);
    return located && { ...located, quote: located.quote ?? quote };
  }
  const { kind, id: resourceId } = live;
  const cue = kind === 'media'
    ? mediaCitationSecondsFor([card.front, card.back, card.text].join('\n'), resourceId) : null;
  const startMs = cue !== null ? cue * 1000 : ref.startMs;
  return {
    anchorUri: null, kind, resourceId, label, quote,
    page: kind === 'pdf' && typeof ref.page === 'number' && Number.isSafeInteger(ref.page) && ref.page > 0
      ? ref.page : null,
    startMs: kind === 'media' && typeof startMs === 'number' && Number.isSafeInteger(startMs) && startMs >= 0
      ? startMs : null,
    blockId: kind === 'note' ? str(ref.blockId) : null,
    nodeId: kind === 'mindmap' ? str(ref.nodeId) : null,
    questionId: kind === 'qbank' ? str(ref.questionId) : null,
  };
}

function resolveQuestionSourceAnchor(
  vfsDb: SqlExecutor,
  question: Question,
  examName: string | null,
  debug: (message: string) => void,
  sources: SprintSources,
): SprintSourceAnchor | null {
  const edge = examSprintRepo.readOutboundAnchorForSource(vfsDb, 'qbank', question.id, '', debug);
  const linked = edge && sources.fromEdge(edge);
  if (linked) return linked;

  for (const ref of question.source_refs ?? []) {
    const live = ref.source_id && sources.target(ref.source_id, null);
    if (!live) continue;
    const page = live.kind === 'pdf' && ref.page != null ? `?page=${ref.page}` : '';
    const anchor = sources.parseDsAnchorUri(`ds-anchor://v1/${live.kind}/${encodeURIComponent(live.id)}${page}`, examName);
    if (anchor) return anchor;
  }
  return sources.parseDsAnchorUri(
    `ds-anchor://v1/qbank/${encodeURIComponent(question.exam_id)}?q=${encodeURIComponent(question.id)}`, examName,
  );
}

function sanitizeAndMergeBlankRanges(
  rawRanges: unknown,
  textLength: number,
): SprintMindmapBlankRange[] {
  if (!Array.isArray(rawRanges) || textLength <= 0) return [];
  const valid: SprintMindmapBlankRange[] = [];
  for (const entry of rawRanges) {
    if (!isPlainRecord(entry)) continue;
    const rawStart = typeof entry.start === 'number' ? Math.trunc(entry.start) : -1;
    const rawEnd = typeof entry.end === 'number' ? Math.trunc(entry.end) : -1;
    const start = Math.max(0, Math.min(textLength, rawStart));
    const end = Math.max(0, Math.min(textLength, rawEnd));
    if (end > start) {
      valid.push({ start, end });
    }
  }
  if (valid.length <= 1) return valid;
  valid.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SprintMindmapBlankRange[] = [valid[0]!];
  for (let i = 1; i < valid.length; i += 1) {
    const prev = merged[merged.length - 1]!;
    const curr = valid[i]!;
    if (curr.start <= prev.end) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function computeAutoMaskRange(fullText: string): SprintMindmapBlankRange[] {
  if (fullText.length === 0) return [];
  const delimiters = ['：', ':', '—', '--', '='];
  for (const delim of delimiters) {
    const idx = fullText.indexOf(delim);
    if (idx >= 0) {
      let start = idx + delim.length;
      while (start < fullText.length && /\s/.test(fullText[start]!)) {
        start += 1;
      }
      if (start < fullText.length) {
        return [{ start, end: fullText.length }];
      }
    }
  }
  if (fullText.length <= 4) {
    return [{ start: 0, end: fullText.length }];
  }
  const start = Math.max(1, Math.floor(fullText.length * 0.4));
  return [{ start, end: fullText.length }];
}

function buildMaskedText(fullText: string, ranges: readonly SprintMindmapBlankRange[]): string {
  if (ranges.length === 0) return fullText;
  let cursor = 0;
  const parts: string[] = [];
  for (const range of ranges) {
    if (range.start > cursor) {
      parts.push(fullText.slice(cursor, range.start));
    }
    parts.push(FULLWIDTH_CLOZE_MASK);
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < fullText.length) {
    parts.push(fullText.slice(cursor));
  }
  return parts.join('');
}

interface RawMindmapNodeShape {
  id: string;
  text: string;
  note: string | null;
  href: string | null;
  priority: number | null;
  blankedRanges: SprintMindmapBlankRange[];
  refs: Array<{ sourceId: string; type: string; name: string | null }>;
  children: RawMindmapNodeShape[];
}

function decodeMindmapNode(raw: unknown, budget: { remaining: number }): RawMindmapNodeShape | null {
  if (budget.remaining <= 0) return null;
  if (!isPlainRecord(raw)) return null;
  const id = nullableTrimmed(typeof raw.id === 'string' ? raw.id : null);
  if (id === null) return null;
  budget.remaining -= 1;
  // Blank ranges use offsets into the original text, including its whitespace.
  const text = typeof raw.text === 'string' ? raw.text : '';
  const note = nullableTrimmed(typeof raw.note === 'string' ? raw.note : null);
  const href = nullableTrimmed(typeof raw.href === 'string' ? raw.href : null);
  const priority =
    typeof raw.priority === 'number' && Number.isFinite(raw.priority)
      ? Math.trunc(raw.priority)
      : null;
  const blankedRanges = sanitizeAndMergeBlankRanges(raw.blankedRanges, text.length);

  const refs: Array<{ sourceId: string; type: string; name: string | null }> = [];
  if (Array.isArray(raw.refs)) {
    for (const refEntry of raw.refs) {
      if (!isPlainRecord(refEntry)) continue;
      const sourceId = nullableTrimmed(
        typeof refEntry.sourceId === 'string' ? refEntry.sourceId : null,
      );
      const refType = nullableTrimmed(typeof refEntry.type === 'string' ? refEntry.type : null);
      if (sourceId !== null && refType !== null) {
        refs.push({
          sourceId,
          type: refType,
          name: nullableTrimmed(typeof refEntry.name === 'string' ? refEntry.name : null),
        });
      }
    }
  }

  const children: RawMindmapNodeShape[] = [];
  if (Array.isArray(raw.children)) {
    for (const child of raw.children) {
      if (budget.remaining <= 0) break;
      const decoded = decodeMindmapNode(child, budget);
      if (decoded !== null) children.push(decoded);
    }
  }

  return {
    id,
    text,
    note,
    href,
    priority,
    blankedRanges,
    refs,
    children,
  };
}

function parseMindmapRootNode(rawContent: string | null, nodeLimit: number): RawMindmapNodeShape | null {
  if (rawContent === null || rawContent.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(rawContent);
    if (!isPlainRecord(parsed)) return null;
    const budget = { remaining: nodeLimit };
    if (isPlainRecord(parsed.root)) {
      return decodeMindmapNode(parsed.root, budget);
    }
    return decodeMindmapNode(parsed, budget);
  } catch {
    return null;
  }
}

function normalizeConceptTag(raw: string): string | null {
  const trimmed = rustTrim(raw);
  if (trimmed.length === 0) return null;
  return trimmed.length <= MAX_CONCEPT_KEY_CHARS
    ? trimmed
    : trimmed.slice(0, MAX_CONCEPT_KEY_CHARS);
}

export function sm2QualityFromSprintRating(rating: 1 | 2 | 3 | 4, passed: boolean): number {
  if (rating === 1) return 1;
  if (!passed) return rating === 2 ? 2 : 1;
  if (rating === 2) return 3;
  if (rating === 3) return 4;
  return 5;
}

export class DailySprintService {
  private readonly ctx: Context;
  private readonly variantGenerator: MistakeVariantGenerator;

  constructor(ctx: Context, variantGenerator?: MistakeVariantGenerator) {
    this.ctx = ctx;
    this.variantGenerator =
      variantGenerator ??
      new MistakeVariantGenerator({
        getVfsDb: () => this.tryVfsDb(),
        getVfsRepos: () => this.tryVfsRepos(),
        getRawPrompt: () => (this.ctx.get('llmRawPrompt') as LlmRawPrompt | undefined) ?? null,
        getQbank: () => (this.ctx.get('qbank') as QbankService | undefined) ?? null,
        debug: (message) => this.ctx.logger('review').debug(message),
      });
  }

  private logger(): ReturnType<Context['logger']> {
    return this.ctx.logger('review');
  }

  private mistakesDb(): DatabaseHandle {
    return this.ctx.storage.database('mistakes');
  }

  private tryVfsDb(): DatabaseHandle | null {
    try {
      return this.ctx.storage.database('vfs');
    } catch (error) {
      this.logger().debug(`[exam-sprint] vfs database unavailable: ${errorText(error)}`);
      return null;
    }
  }

  private tryVfsRepos(): VfsReposService | null {
    return (this.ctx.get('vfsRepo') as VfsReposService | undefined) ?? null;
  }

  private tryMastery(): MasteryService | null {
    return (this.ctx.get('mastery') as MasteryService | undefined) ?? null;
  }

  private fsrsService(): FsrsReviewService {
    const log = this.logger();
    return new FsrsReviewService(
      this.mistakesDb(),
      (msg) => log.warn(msg),
      (msg) => log.info(msg),
      (msg) => log.debug(msg),
    );
  }

  private reviewPlanService(): ReviewPlanService | null {
    const vfsDb = this.tryVfsDb();
    const repos = this.tryVfsRepos();
    if (vfsDb === null || repos === null) return null;
    const log = this.logger();
    return new ReviewPlanService(
      vfsDb,
      repos,
      this.tryMastery(),
      defaultReviewPlanConfig(),
      (msg) => log.warn(msg),
      (msg) => log.info(msg),
    );
  }

  getExamHorizonConfig(
    spaceId: string | null = null,
    _call?: RemoteCallMeta,
  ): ExamHorizonConfig {
    const normalizedSpaceId = nullableTrimmed(spaceId);
    const mistakesDb = this.mistakesDb();
    const vfsDb = this.tryVfsDb();
    const log = this.logger();

    let dayRolloverHour = 4;
    try {
      const scheduler = loadSchedulerConfig(mistakesDb, DEFAULT_DECK_ID, (msg) => log.warn(msg));
      dayRolloverHour = sanitizeRolloverHour(scheduler.dayRolloverHour);
    } catch (error) {
      log.debug(`[exam-sprint] Default deck config fallback: ${errorText(error)}`);
    }

    const profileRow = examSprintRepo.readStudySpaceProfileRow(
      vfsDb,
      normalizedSpaceId,
      (msg) => log.debug(msg),
    );
    const persisted = examSprintRepo.readPersistedExamHorizonEntry(
      mistakesDb,
      normalizedSpaceId,
      (msg) => log.debug(msg),
    );

    if (normalizedSpaceId !== null && persisted?.profileSyncPending) {
      this.syncPendingProfile(normalizedSpaceId, persisted, vfsDb);
    }
    // A pending local edit stays visible until its profile write succeeds. Otherwise the
    // space profile owns the shared fields, including explicit clears from other editors.
    const profile = persisted?.profileSyncPending ? null : profileRow;
    const rootFolderId = persisted?.rootFolderId === null
      ? null : (profile?.rootFolderId ?? persisted?.rootFolderId ?? null);
    const examDate = parseExamDateYmd(profile ? profile.examDate : persisted?.examDate)?.normalized ?? null;
    const sprintBudgetMinutes = sanitizeSprintBudgetMinutes(
      profile ? profile.dailyBudgetMinutes : persisted?.sprintBudgetMinutes,
    );
    const baseTargetRetention = sanitizeBaseTargetRetention(
      profile ? profile.targetRetention : persisted?.baseTargetRetention, DEFAULT_BASE_TARGET_RETENTION,
    );
    const defaultDeckId = profile ? profile.defaultDeckId : (persisted?.defaultDeckId ?? null);

    return {
      spaceId: normalizedSpaceId,
      rootFolderId,
      examDate,
      sprintBudgetMinutes,
      baseTargetRetention,
      defaultDeckId,
      dayRolloverHour,
    };
  }

  private syncPendingProfile(
    spaceId: string, entry: examSprintRepo.PersistedExamHorizonEntry, vfsDb: DatabaseHandle | null,
  ): void {
    const spaces = this.tryVfsRepos()?.studySpaces;
    try {
      if (!spaces || !vfsDb) throw new Error('Study Space profile service unavailable');
      const existing = spaces.getProfile(vfsDb, spaceId);
      const rootFolderId = entry.rootFolderId ?? existing?.rootFolderId;
      if (!rootFolderId) throw new Error('Study Space has no root folder');
      spaces.upsertProfile(vfsDb, {
        spaceId, rootFolderId, examDate: entry.examDate, dailyBudgetMinutes: entry.sprintBudgetMinutes,
        targetRetention: entry.baseTargetRetention, defaultDeckId: entry.defaultDeckId,
        workbenchLayoutPreset: existing?.workbenchLayoutPreset ?? 'chat_focus',
        memoryScope: existing?.memoryScope ?? 'space_and_global',
      });
      const { profileSyncPending: _pending, ...synced } = entry;
      this.mistakesDb().transaction(tx => {
        examSprintRepo.writePersistedExamHorizonEntry(tx, spaceId, synced, utcNow().rfc);
      }, { behavior: 'immediate' });
    } catch (error) {
      this.logger().warn(`[exam-sprint] Study Space profile sync pending for ${spaceId}: ${errorText(error)}`);
    }
  }

  updateExamHorizonConfig(
    patch: ExamHorizonConfigPatch,
    _call?: RemoteCallMeta,
  ): ExamHorizonConfig {
    const safePatch: ExamHorizonConfigPatch = isPlainRecord(patch) ? patch : {};
    const spaceId = nullableTrimmed(safePatch.spaceId);
    const current = this.getExamHorizonConfig(spaceId);

    const nextRootFolderId =
      safePatch.rootFolderId !== undefined
        ? nullableTrimmed(safePatch.rootFolderId)
        : current.rootFolderId;
    const nextExamDate =
      safePatch.examDate !== undefined
        ? (parseExamDateYmd(safePatch.examDate)?.normalized ?? null)
        : current.examDate;
    const nextBudget =
      safePatch.sprintBudgetMinutes !== undefined
        ? sanitizeSprintBudgetMinutes(safePatch.sprintBudgetMinutes)
        : current.sprintBudgetMinutes;
    const nextRetention =
      safePatch.baseTargetRetention !== undefined
        ? sanitizeBaseTargetRetention(safePatch.baseTargetRetention, current.baseTargetRetention)
        : current.baseTargetRetention;
    const nextDeckId =
      safePatch.defaultDeckId !== undefined
        ? nullableTrimmed(safePatch.defaultDeckId)
        : current.defaultDeckId;

    this.mistakesDb().transaction(tx => {
      examSprintRepo.writePersistedExamHorizonEntry(tx, spaceId, {
        ...(spaceId !== null && { profileSyncPending: true }),
        rootFolderId: nextRootFolderId,
        examDate: nextExamDate,
        sprintBudgetMinutes: nextBudget,
        baseTargetRetention: nextRetention,
        defaultDeckId: nextDeckId,
      }, utcNow().rfc);
    }, { behavior: 'immediate' });
    return this.getExamHorizonConfig(spaceId);
  }

  /**
   * Keeps any legacy `mistakes.db` horizon override aligned when `vfs_study_space_profiles`
   * is updated via VFS commands or Study Space tools, preventing stale overrides from shadowing edits.
   */
  reconcileProfileHorizon(profile: StudySpaceProfile): void {
    const spaceId = nullableTrimmed(profile.spaceId);
    if (spaceId === null) return;
    const mistakesDb = this.mistakesDb();
    const log = this.logger();
    const existing = examSprintRepo.readPersistedExamHorizonEntry(
      mistakesDb,
      spaceId,
      (msg) => log.debug(msg),
    );
    if (existing === null) return;
    examSprintRepo.writePersistedExamHorizonEntry(
      mistakesDb,
      spaceId,
      {
        rootFolderId: nullableTrimmed(profile.rootFolderId) ?? existing.rootFolderId,
        examDate: parseExamDateYmd(profile.examDate)?.normalized ?? null,
        sprintBudgetMinutes: sanitizeSprintBudgetMinutes(profile.dailyBudgetMinutes),
        baseTargetRetention: sanitizeBaseTargetRetention(
          profile.targetRetention,
          DEFAULT_BASE_TARGET_RETENTION,
        ),
        defaultDeckId: nullableTrimmed(profile.defaultDeckId),
      },
      utcNow().rfc,
      (msg) => log.debug(msg),
    );
  }

  private resolveEffectiveConfig(
    request: {
      spaceId: string | null;
      rootFolderId?: string | null;
      examDateOverride?: string | null;
      sprintBudgetMinutesOverride?: number | null;
      defaultDeckIdOverride?: string | null;
    },
  ): ExamHorizonConfig {
    const base = this.getExamHorizonConfig(request.spaceId ?? null);
    const rootFolderId =
      request.rootFolderId !== undefined && request.rootFolderId !== null
        ? nullableTrimmed(request.rootFolderId)
        : base.rootFolderId;
    const examDate =
      request.examDateOverride !== undefined && request.examDateOverride !== null
        ? (parseExamDateYmd(request.examDateOverride)?.normalized ?? base.examDate)
        : base.examDate;
    const sprintBudgetMinutes =
      request.sprintBudgetMinutesOverride !== undefined &&
      request.sprintBudgetMinutesOverride !== null
        ? sanitizeSprintBudgetMinutes(request.sprintBudgetMinutesOverride)
        : base.sprintBudgetMinutes;
    const defaultDeckId =
      request.defaultDeckIdOverride !== undefined && request.defaultDeckIdOverride !== null
        ? nullableTrimmed(request.defaultDeckIdOverride)
        : base.defaultDeckId;

    return {
      ...base,
      rootFolderId,
      examDate,
      sprintBudgetMinutes,
      defaultDeckId,
    };
  }

  private lookupConceptMasteryScore(
    conceptTags: readonly string[],
    cache: Map<string, number | null>,
  ): number | null {
    const mastery = this.tryMastery();
    if (mastery === null) return null;
    const primary = conceptTags.map(rustTrim).find((tag) => tag.length > 0);
    if (primary === undefined) return null;
    if (cache.has(primary)) {
      return cache.get(primary) ?? null;
    }
    let score: number | null = null;
    try {
      score = mastery.getState(primary)?.score ?? null;
    } catch (error) {
      this.logger().debug(`[exam-sprint] mastery lookup skipped for ${primary}: ${errorText(error)}`);
      score = null;
    }
    cache.set(primary, score);
    return score;
  }

  private harvestFsrsCandidates(params: {
    config: ExamHorizonConfig;
    nowMs: number;
    nextDayStartMs: number;
    folderScope: examSprintRepo.FolderScopeResourceIds | null;
    masteryCache: Map<string, number | null>;
  }): FsrsTriageSignal[] {
    const log = this.logger();
    const fsrsSvc = this.fsrsService();
    try {
      fsrsSvc.ensureMemoryStatesCurrent();
    } catch (error) {
      log.warn(`[exam-sprint] FSRS memory state check warning: ${errorText(error)}`);
    }

    const mistakesDb = this.mistakesDb();
    const schedulerConfig = loadSchedulerConfig(mistakesDb, DEFAULT_DECK_ID, (msg) => log.warn(msg));
    const learnAheadHorizonMs =
      params.nowMs + Math.max(0, schedulerConfig.learnAheadMinutes) * 60_000;
    const rows = examSprintRepo.iterateActiveFsrsSprintRows(mistakesDb);
    const durations = examSprintRepo.readFsrsHistoricalDurations(
      mistakesDb,
      (msg) => log.debug(msg),
    );

    const deckFilter =
      params.config.defaultDeckId !== null &&
      params.config.defaultDeckId !== DEFAULT_DECK_ID &&
      params.config.defaultDeckId.toLowerCase() !== 'default'
        ? params.config.defaultDeckId
        : null;

    const out: FsrsTriageSignal[] = [];
    for (const row of rows) {
      const { state, card } = row;
      const deckMatches =
        deckFilter !== null &&
        (card.deckName === deckFilter ||
          (card.deckName !== null && card.deckName.startsWith(`${deckFilter}::`)) ||
          state.deckId === deckFilter);

      const inFolderScope =
        params.folderScope !== null &&
        (params.folderScope.itemIds.has(card.ankiCardId) ||
          (card.sourceId !== null && params.folderScope.itemIds.has(card.sourceId)) ||
          params.folderScope.itemIds.has(card.documentId));

      if (params.config.rootFolderId !== null && deckFilter !== null) {
        if (!inFolderScope && !deckMatches) continue;
      } else if (deckFilter !== null) {
        if (!deckMatches) continue;
      } else if (params.config.rootFolderId !== null) {
        if (!inFolderScope) continue;
      }

      const isBuried = state.buriedUntilMs !== null && state.buriedUntilMs > params.nowMs;
      let isDue = false;
      if (!isBuried && state.state !== 0) {
        if (state.state === 1 || state.state === 3) {
          isDue = state.dueMs <= learnAheadHorizonMs;
        } else if (state.state === 2) {
          isDue = state.dueMs < params.nextDayStartMs;
        }
      }

      const daysSinceLastReview =
        state.lastReviewMs !== null
          ? Math.max(0, (params.nowMs - state.lastReviewMs) / MS_PER_DAY)
          : Math.max(0, state.elapsedDays);
      const daysOverdue = isDue ? Math.max(0, (params.nowMs - state.dueMs) / MS_PER_DAY) : 0;

      const rawTags = card.tags
        .map(normalizeConceptTag)
        .filter((tag): tag is string => tag !== null);
      const fallbackDocTag =
        rawTags.length === 0 &&
        card.originalDocumentName !== null &&
        card.originalDocumentName.toLowerCase() !== 'default'
          ? normalizeConceptTag(card.originalDocumentName)
          : null;
      const conceptTags =
        rawTags.length > 0 ? rawTags : fallbackDocTag !== null ? [fallbackDocTag] : [];

      const cardFormat = detectCardFormat(card.front, card.text, card.extraFields, card.templateId);
      const hist = durations.get(state.id);
      const conceptMasteryScore = this.lookupConceptMasteryScore(conceptTags, params.masteryCache);

      out.push({
        kind: 'fsrs_card',
        cardStateId: state.id,
        ankiCardId: card.ankiCardId,
        deckName: card.deckName,
        cardFormat,
        state: state.state,
        lapses: state.lapses,
        reps: state.reps,
        stability: state.stability,
        difficulty: state.difficulty,
        isDue,
        isBuried,
        daysSinceLastReview,
        daysOverdue,
        historicalMeanSeconds: hist?.meanSeconds ?? null,
        historicalReviewCount: hist?.reviewCount ?? 0,
        conceptMasteryScore,
        inActiveSpaceScope: deckMatches || inFolderScope,
        hasExamPriorityTag: card.tags.some((t) => EXAM_TAG_RE.test(t)),
        conceptTags,
      });
    }

    return out;
  }

  private loadQuestionByIdMap(
    vfsDb: SqlExecutor,
    repos: VfsReposService,
    questionIds: readonly string[],
  ): Map<string, Question> {
    const map = new Map<string, Question>();
    if (questionIds.length === 0) return map;
    const unique = [...new Set(questionIds)];

    if (typeof repos.questions?.getQuestionsByIds === 'function') {
      try {
        const loaded = repos.questions.getQuestionsByIds(vfsDb, unique);
        for (const q of loaded) {
          map.set(q.id, q);
        }
        return map;
      } catch (error) {
        this.logger().debug(
          `[exam-sprint] getQuestionsByIds fallback to getQuestion: ${errorText(error)}`,
        );
      }
    }

    if (typeof repos.questions?.getQuestion === 'function') {
      for (const id of unique) {
        try {
          const q = repos.questions.getQuestion(vfsDb, id);
          if (q !== null) {
            map.set(id, q);
          }
        } catch (error) {
          this.logger().debug(`[exam-sprint] Question lookup skipped for ${id}: ${errorText(error)}`);
        }
      }
    }
    return map;
  }

  private harvestMistakeCandidates(params: {
    config: ExamHorizonConfig;
    nowMs: number;
    logicalTodayKey: string;
    folderScope: examSprintRepo.FolderScopeResourceIds | null;
    masteryCache: Map<string, number | null>;
  }): {
    candidates: MistakeTriageCandidate[];
    plansById: Map<string, ReviewPlan>;
    questionsById: Map<string, Question>;
  } {
    const vfsDb = this.tryVfsDb();
    const repos = this.tryVfsRepos();
    const plansById = new Map<string, ReviewPlan>();
    const questionsById = new Map<string, Question>();
    if (vfsDb === null || repos === null || typeof repos.reviewPlans?.listDueReviews !== 'function') {
      return { candidates: [], plansById, questionsById };
    }

    const log = this.logger();
    const sources = createSprintSources(vfsDb, repos.idAlias, msg => log.debug(msg));
    const activePlans: ReviewPlan[] = [];
    try {
      let offset = 0;
      for (;;) {
        const page = repos.reviewPlans.listDueReviews(vfsDb, {
          until_date: '9999-12-31', limit: 1500, offset,
        });
        activePlans.push(...page.plans);
        if (!page.has_more || page.plans.length === 0) break;
        offset += page.plans.length;
      }
    } catch (error) {
      log.warn(`[exam-sprint] listDueReviews failed: ${errorText(error)}`);
      return { candidates: [], plansById, questionsById };
    }

    const scopedPlans =
      params.folderScope !== null
        ? activePlans.filter((plan) => params.folderScope!.itemIds.has(plan.exam_id))
        : activePlans;

    if (scopedPlans.length === 0) {
      return { candidates: [], plansById, questionsById };
    }

    const loadedQuestions = this.loadQuestionByIdMap(
      vfsDb,
      repos,
      scopedPlans.map((p) => p.question_id),
    );
    for (const [qid, q] of loadedQuestions.entries()) {
      questionsById.set(qid, q);
    }

    const examNameCache = new Map<string, string | null>();
    const resolveExamName = (examId: string): string | null => {
      if (examNameCache.has(examId)) return examNameCache.get(examId) ?? null;
      let name: string | null = null;
      if (typeof repos.exams?.getExamSheet === 'function') {
        try {
          name = nullableTrimmed(repos.exams.getExamSheet(vfsDb, examId)?.examName);
        } catch (error) {
          log.debug(`[exam-sprint] getExamSheet skipped for ${examId}: ${errorText(error)}`);
        }
      }
      examNameCache.set(examId, name);
      return name;
    };

    const durations = examSprintRepo.readReviewPlanHistoricalDurations(
      vfsDb,
      (msg) => log.debug(msg),
    );
    const logicalTodayDayNum = parseYmdUtcDayNumber(params.logicalTodayKey);
    const calendarTodayDayNum = parseYmdUtcDayNumber(localDateKey(new Date(params.nowMs)));
    // review_plans.next_review_date 由 vfs-repos 按本地日历日期（todayLocal）写入；
    // 在 00:00~dayRolloverHour 之间 logicalTodayKey 仍停留在前一天，取两者较大值避免
    // 刚加入复习或今日日历到期的错题在凌晨被误判为「明天才到期」。
    const todayDayNum =
      logicalTodayDayNum !== null && calendarTodayDayNum !== null
        ? Math.max(logicalTodayDayNum, calendarTodayDayNum)
        : (logicalTodayDayNum ?? calendarTodayDayNum ?? Math.floor(params.nowMs / MS_PER_DAY));

    const candidates: MistakeTriageCandidate[] = [];
    for (const plan of scopedPlans) {
      if (plan.status === 'suspended') continue;
      const question = questionsById.get(plan.question_id);
      if (question === undefined) continue;
      plansById.set(plan.id, plan);

      const nextDayNum = parseYmdUtcDayNumber(plan.next_review_date);
      const isDue = nextDayNum === null ? true : nextDayNum <= todayDayNum;
      const daysOverdue =
        nextDayNum !== null && isDue ? Math.max(0, todayDayNum - nextDayNum) : 0;
      const lastDayNum = parseYmdUtcDayNumber(plan.last_review_date);
      const daysSinceLastReview =
        lastDayNum !== null ? Math.max(0, todayDayNum - lastDayNum) : null;

      const rawTags = Array.isArray(question.tags)
        ? question.tags
            .map(normalizeConceptTag)
            .filter((tag): tag is string => tag !== null)
        : [];
      const examName = resolveExamName(plan.exam_id);
      const fallbackTag =
        rawTags.length === 0 && examName !== null ? normalizeConceptTag(examName) : null;
      const conceptTags =
        rawTags.length > 0 ? rawTags : fallbackTag !== null ? [fallbackTag] : [];

      const hist = durations.get(plan.id);
      const conceptMasteryScore = this.lookupConceptMasteryScore(conceptTags, params.masteryCache);
      const failureCount = Math.max(
        plan.consecutive_failures,
        Math.max(0, plan.total_reviews - plan.total_correct),
      );
      const options =
        Array.isArray(question.options) && question.options.length > 0
          ? question.options.map((opt) => ({
              key: String(opt.key),
              content: String(opt.content),
            }))
          : null;
      const sourceAnchor = resolveQuestionSourceAnchor(
        vfsDb,
        question,
        examName,
        (msg) => log.debug(msg),
        sources,
      );

      candidates.push({
        kind: 'mistake_question',
        planId: plan.id,
        examId: plan.exam_id,
        examName,
        questionId: question.id,
        originalQuestionId: question.id,
        isVariant: false,
        variantBadgeReason: null,
        questionType: question.question_type ?? 'other',
        content: question.content ?? '',
        options,
        answer: question.answer ?? null,
        explanation: question.explanation ?? null,
        structuredData: sources.projectQuestionData(question.structured_data),
        originalPromptPreview: null,
        originalAnswerPreview: null,
        status: plan.status,
        lapsesCount: failureCount,
        consecutiveFailures: plan.consecutive_failures,
        isDifficult: plan.is_difficult,
        repetitions: plan.repetitions,
        intervalDays: plan.interval_days,
        easeFactor: plan.ease_factor,
        isDue,
        daysSinceLastReview,
        daysOverdue,
        historicalMeanSeconds: hist?.meanSeconds ?? null,
        historicalReviewCount: hist?.reviewCount ?? 0,
        conceptMasteryScore,
        inActiveSpaceScope:
          params.folderScope !== null && params.folderScope.itemIds.has(plan.exam_id),
        hasExamPriorityTag:
          Array.isArray(question.tags) && question.tags.some((t) => EXAM_TAG_RE.test(t)),
        conceptTags,
        sourceAnchor,
      });
    }

    return { candidates, plansById, questionsById };
  }

  private resolveMindmapNodeAnchor(
    vfsDb: SqlExecutor,
    mindmapId: string,
    mindmapTitle: string,
    node: RawMindmapNodeShape,
    sources: SprintSources,
  ): SprintSourceAnchor | null {
    const edge = examSprintRepo.readOutboundAnchorForSource(
      vfsDb, 'mindmap', mindmapId, node.id, (msg) => this.logger().debug(msg),
    );
    const linked = edge && sources.fromEdge(edge);
    if (linked) return linked;
    const href = node.href && sources.parseDsAnchorUri(node.href, mindmapTitle);
    if (href) return href;
    for (const ref of node.refs) {
      const kind = normalizeAnchorKind(ref.type);
      if (!kind) continue;
      const location = kind === 'mindmap' ? `?node=${encodeURIComponent(node.id)}` : '';
      const uri = `ds-anchor://v1/${kind}/${encodeURIComponent(ref.sourceId)}${location}`;
      const anchor = sources.parseDsAnchorUri(uri, ref.name ?? mindmapTitle);
      if (anchor) return anchor;
    }
    return sources.parseDsAnchorUri(
      `ds-anchor://v1/mindmap/${encodeURIComponent(mindmapId)}?node=${encodeURIComponent(node.id)}`, mindmapTitle,
    );
  }

  private harvestMindmapCandidates(params: {
    nowMs: number;
    folderScope: examSprintRepo.FolderScopeResourceIds | null;
    clientSignals: readonly ClientMindmapReciteSignal[] | null | undefined;
    masteryCache: Map<string, number | null>;
  }): MindmapTriageCandidate[] {
    const vfsDb = this.tryVfsDb();
    const repos = this.tryVfsRepos();
    if (vfsDb === null || repos === null || typeof repos.mindmaps?.listMindmaps !== 'function') {
      return [];
    }

    const log = this.logger();
    const sources = createSprintSources(vfsDb, repos.idAlias, msg => log.debug(msg));
    let mindmaps: ReturnType<VfsReposService['mindmaps']['listMindmaps']> = [];
    try {
      mindmaps = repos.mindmaps.listMindmaps(vfsDb);
    } catch (error) {
      log.debug(`[exam-sprint] listMindmaps skipped: ${errorText(error)}`);
      return [];
    }

    const scopedMindmaps =
      params.folderScope !== null
        ? mindmaps.filter(
            (mm) =>
              params.folderScope!.itemIds.has(mm.id) ||
              params.folderScope!.itemIds.has(mm.resourceId),
          )
        : mindmaps;

    const signalMap = new Map<string, ClientMindmapReciteSignal>();
    if (Array.isArray(params.clientSignals)) {
      for (const sig of params.clientSignals) {
        if (typeof sig !== 'object' || sig === null) continue;
        const mmId = nullableTrimmed(sig.mindmapId);
        const nId = nullableTrimmed(sig.nodeId);
        if (mmId === null || nId === null) continue;
        const attemptsVal = typeof sig.attempts === 'number' && Number.isFinite(sig.attempts)
          ? Math.max(0, Math.trunc(sig.attempts))
          : 0;
        const missesVal = typeof sig.misses === 'number' && Number.isFinite(sig.misses)
          ? Math.max(0, Math.trunc(sig.misses))
          : 0;
        const lastMsVal =
          typeof sig.lastReviewedAtMs === 'number' && Number.isFinite(sig.lastReviewedAtMs)
            ? sig.lastReviewedAtMs
            : null;
        signalMap.set(`${mmId}:${nId}`, {
          mindmapId: mmId,
          nodeId: nId,
          attempts: attemptsVal,
          misses: missesVal,
          lastReviewedAtMs: lastMsVal,
        });
      }
    }

    const out: MindmapTriageCandidate[] = [];
    let visitedNodes = 0;

    const selectedMindmaps = scopedMindmaps.slice(0, MAX_MINDMAPS_TO_HARVEST);
    for (const mm of selectedMindmaps) {
      if (visitedNodes >= MAX_MINDMAP_NODES_TO_HARVEST) break;
      let rawJson: string | null = null;
      try {
        rawJson = repos.mindmaps.getMindmapContent(vfsDb, mm.id);
      } catch (error) {
        log.debug(`[exam-sprint] getMindmapContent skipped for ${mm.id}: ${errorText(error)}`);
        continue;
      }
      const rootNode = parseMindmapRootNode(rawJson, MAX_MINDMAP_NODES_TO_HARVEST - visitedNodes);
      if (rootNode === null) continue;

      const mindmapTitle = nullableTrimmed(mm.title) ?? '思维导图';
      const inScope =
        params.folderScope !== null &&
        (params.folderScope.itemIds.has(mm.id) || params.folderScope.itemIds.has(mm.resourceId));

      const walk = (
        node: RawMindmapNodeShape,
        ancestors: readonly string[],
        siblings: readonly RawMindmapNodeShape[],
      ): void => {
        if (visitedNodes >= MAX_MINDMAP_NODES_TO_HARVEST) return;
        visitedNodes += 1;

        const fullText = node.text;
        const signal = signalMap.get(`${mm.id}:${node.id}`);
        const hasExplicitBlanks = node.blankedRanges.length > 0;
        const hasSignalHistory =
          signal !== undefined && (signal.misses > 0 || signal.attempts > 0);
        const isHighPriorityTarget =
          (node.priority === 1 || node.priority === 2) && fullText.length >= 6;

        if (fullText.length > 0 && (hasExplicitBlanks || hasSignalHistory || isHighPriorityTarget)) {
          const effectiveRanges = hasExplicitBlanks
            ? node.blankedRanges
            : computeAutoMaskRange(fullText);
          const maskedText = buildMaskedText(fullText, effectiveRanges);
          const siblingHints = siblings
            .filter((sib) => sib.id !== node.id && sib.text.length > 0)
            .slice(0, MAX_SIBLING_HINTS)
            .map((sib) =>
              sib.text === fullText
                ? FULLWIDTH_CLOZE_MASK
                : truncateText(sib.text, MAX_SIBLING_HINT_CHARS),
            );

          const attempts = signal?.attempts ?? 0;
          const misses = Math.min(attempts, signal?.misses ?? 0);
          const daysSinceLastReview =
            signal?.lastReviewedAtMs !== null && signal?.lastReviewedAtMs !== undefined
              ? Math.max(0, (params.nowMs - signal.lastReviewedAtMs) / MS_PER_DAY)
              : 0;

          const parentConcept = ancestors.length > 0 ? ancestors[ancestors.length - 1]! : mindmapTitle;
          const normalizedConcept = normalizeConceptTag(parentConcept);
          const conceptTags = normalizedConcept !== null ? [normalizedConcept] : [];
          const conceptMasteryScore = this.lookupConceptMasteryScore(
            conceptTags,
            params.masteryCache,
          );

          const smoothedError = (misses + 1) / (attempts + 2);
          const isWeakCandidate =
            smoothedError >= 0.45 ||
            (attempts === 0 && (hasExplicitBlanks || isHighPriorityTarget));

          const sourceAnchor = this.resolveMindmapNodeAnchor(vfsDb, mm.id, mindmapTitle, node, sources);
          if (sourceAnchor) out.push({
            kind: 'mindmap_cloze',
            mindmapId: mm.id,
            mindmapTitle,
            nodeId: node.id,
            ancestorPath: [...ancestors],
            siblingHints,
            fullText,
            maskedText,
            blankedRanges: effectiveRanges,
            noteExcerpt: node.note !== null ? truncateText(node.note, 200) : null,
            attempts,
            misses,
            daysSinceLastReview,
            priority: node.priority,
            isWeakCandidate,
            historicalMeanSeconds: null,
            historicalReviewCount: 0,
            conceptMasteryScore,
            inActiveSpaceScope: inScope,
            hasExamPriorityTag: isHighPriorityTarget,
            conceptTags,
            sourceAnchor,
          });
        }

        const nextAncestors = fullText.length > 0 ? [...ancestors, fullText] : ancestors;
        for (const child of node.children) {
          if (visitedNodes >= MAX_MINDMAP_NODES_TO_HARVEST) break;
          walk(child, nextAncestors, node.children);
        }
      };

      walk(rootNode, [], []);
    }

    return out;
  }

  private evaluateTriageState(params: {
    config: ExamHorizonConfig;
    clientMindmapSignals?: readonly ClientMindmapReciteSignal[] | null;
  }) {
    const nowMs = utcNow().ms;
    const mistakesDb = this.mistakesDb();
    const vfsDb = this.tryVfsDb();
    const log = this.logger();

    const [dayStartMs, nextDayStartMs] = logicalDayBoundsMs(nowMs, params.config.dayRolloverHour);
    let deckNewPerDay = 20;
    let newIntroducedToday = 0;
    let fsrsParams: number[] = [];
    try {
      const summary = examSprintRepo.loadDefaultDeckSchedulerSummary(
        mistakesDb,
        dayStartMs,
        nextDayStartMs,
        (msg) => log.warn(msg),
      );
      deckNewPerDay = summary.newPerDay;
      newIntroducedToday = summary.newIntroducedToday;
      fsrsParams = summary.fsrsParams;
    } catch (error) {
      log.debug(`[exam-sprint] Deck scheduler summary fallback: ${errorText(error)}`);
    }

    const folderScope = examSprintRepo.readFolderResourceIds(
      vfsDb,
      params.config.rootFolderId,
      (msg) => log.debug(msg),
    );
    const masteryCache = new Map<string, number | null>();
    const logicalTodayKey = logicalLocalDateKey(nowMs, params.config.dayRolloverHour);

    const fsrsCandidates = this.harvestFsrsCandidates({
      config: params.config,
      nowMs,
      nextDayStartMs,
      folderScope,
      masteryCache,
    });
    const mistakeHarvest = this.harvestMistakeCandidates({
      config: params.config,
      nowMs,
      logicalTodayKey,
      folderScope,
      masteryCache,
    });
    const mindmapCandidates = this.harvestMindmapCandidates({
      nowMs,
      folderScope,
      clientSignals: params.clientMindmapSignals,
      masteryCache,
    });

    const candidates = [
      ...fsrsCandidates,
      ...mistakeHarvest.candidates,
      ...mindmapCandidates,
    ];

    const triage = selectExamHorizonCandidates({
      config: params.config,
      nowMs,
      candidates,
      fsrsParams,
      deckNewPerDay,
      newIntroducedToday,
    });

    return {
      snapshot: triage.snapshot,
      selected: triage.selected,
      plansById: mistakeHarvest.plansById,
      questionsById: mistakeHarvest.questionsById,
    };
  }

  getExamReadiness(
    spaceIdOrRequest: string | null | GetExamReadinessRequest = null,
    _call?: RemoteCallMeta,
  ): ExamReadinessSnapshot {
    let requestObj: GetExamReadinessRequest;
    if (spaceIdOrRequest === null) {
      requestObj = { spaceId: null };
    } else if (typeof spaceIdOrRequest === 'string') {
      requestObj = { spaceId: spaceIdOrRequest };
    } else {
      requestObj = spaceIdOrRequest;
    }

    const config = this.resolveEffectiveConfig(requestObj);
    return this.evaluateTriageState({
      config,
      clientMindmapSignals: requestObj.clientMindmapSignals ?? null,
    }).snapshot;
  }

  async buildDailySprintPlan(
    request: BuildDailySprintRequest,
    call?: RemoteCallMeta,
  ): Promise<DailySprintPlan> {
    const safeReq: BuildDailySprintRequest = isPlainRecord(request)
      ? request
      : { spaceId: null };
    const config = this.resolveEffectiveConfig(safeReq);
    const evaluated = this.evaluateTriageState({
      config,
      clientMindmapSignals: safeReq.clientMindmapSignals ?? null,
    });

    const enableAiVariants = safeReq.enableAiVariants !== false;
    const maxLiveVariants = Number.isFinite(safeReq.maxLiveVariants)
      ? Math.max(0, Math.min(10, Math.trunc(safeReq.maxLiveVariants ?? 2)))
      : 2;

    let liveGenerated = 0;
    let generatedVariantsCount = 0;
    // Bodies and source anchors affect playback and sibling ordering only. Never
    // resolve them for the whole library on a background readiness refresh.
    const cards = examSprintRepo.readAnkiCardsForSprint(
      this.mistakesDb(),
      evaluated.selected.flatMap(({ input }) => input.kind === 'fsrs_card' ? [input.ankiCardId] : []),
    );
    const vfsDb = this.tryVfsDb();
    const debugLog = (msg: string) => this.logger().debug(msg);
    const sources = createSprintSources(vfsDb, this.tryVfsRepos()?.idAlias, debugLog);
    const queue: SprintQueueItem[] = [];
    for (const entry of evaluated.selected) {
      const signal = entry.input;
      if (signal.kind !== 'fsrs_card') {
        queue.push(buildSprintQueueItem({ ...entry, input: signal }));
        continue;
      }
      const card = cards.get(signal.ankiCardId);
      if (!card) continue; // The card or its parent may have been deleted since selection.
      const fields = card.extraFields;
      fields.Front ??= card.front;
      fields.Back ??= card.back;
      if (card.text !== null) fields.Text ??= card.text;
      queue.push(buildSprintQueueItem({
        ...entry,
        input: {
          ...signal, front: card.front, back: card.back, templateId: card.templateId, fields,
          sourceAnchor: resolveFsrsCardSourceAnchor(vfsDb, card, debugLog, sources),
        },
      }));
    }
    let items = interleaveSprintQueue(queue);

    if (enableAiVariants) {
      for (let i = 0; i < items.length; i += 1) {
        const currentItem = items[i]!;
        if (currentItem.kind !== 'mistake_question') continue;

        const plan = evaluated.plansById.get(currentItem.planId) ?? null;
        const originalQuestion = evaluated.questionsById.get(currentItem.originalQuestionId);
        if (originalQuestion === undefined) continue;

        const eligibility = resolveVariantEligibility(plan, originalQuestion);
        if (!eligibility.eligible) continue;

        const cachedVariant = this.variantGenerator.getCachedVariant(originalQuestion);
        if (cachedVariant !== null) {
          const updatedItem: SprintMistakeItem = {
            ...currentItem,
            questionId: cachedVariant.id,
            variantUpdatedAt: cachedVariant.updated_at,
            originalQuestionId: originalQuestion.id,
            isVariant: true,
            variantBadgeReason: eligibility.badgeReason,
            questionType: cachedVariant.question_type,
            content: cachedVariant.content,
            options:
              Array.isArray(cachedVariant.options) && cachedVariant.options.length > 0
                ? cachedVariant.options.map((opt) => ({
                    key: String(opt.key),
                    content: String(opt.content),
                  }))
                : null,
            answer: cachedVariant.answer ?? null,
            explanation: cachedVariant.explanation ?? null,
            structuredData: sources.projectQuestionData(cachedVariant.structured_data),
            originalPromptPreview: truncateText(originalQuestion.content, 180),
            originalAnswerPreview: originalQuestion.answer ?? null,
          };
          items[i] = updatedItem;
          generatedVariantsCount += 1;
          continue;
        }

        if (liveGenerated >= maxLiveVariants || call?.signal?.aborted) {
          continue;
        }

        const resolved = await this.variantGenerator.resolveOrGenerateVariant({
          originalQuestion,
          plan,
          forceRegenerate: false,
          allowLiveGeneration: true,
          signal: call?.signal,
        });
        // The limit bounds attempts, not just successful generations (timeouts cost time too).
        liveGenerated += 1;

        if (resolved.isVariant) {
          generatedVariantsCount += 1;
          const updatedItem: SprintMistakeItem = {
            ...currentItem,
            questionId: resolved.variantQuestionId,
            variantUpdatedAt: resolved.variantUpdatedAt,
            originalQuestionId: originalQuestion.id,
            isVariant: true,
            variantBadgeReason: eligibility.badgeReason,
            questionType: resolved.questionType,
            content: resolved.content,
            options: resolved.options,
            answer: resolved.answer,
            explanation: resolved.explanation,
            structuredData: sources.projectQuestionData(resolved.structuredData),
            originalPromptPreview: truncateText(originalQuestion.content, 180),
            originalAnswerPreview: originalQuestion.answer ?? null,
          };
          items[i] = updatedItem;
        }
      }

      if (generatedVariantsCount > 0) {
        items = interleaveSprintQueue(items);
      }
    }

    // A choice mistake takes longer after becoming a variant. Repack before publishing
    // the plan so the displayed duration and deferred count describe the actual queue.
    let estimatedSeconds = 0;
    const budgetSeconds = config.sprintBudgetMinutes * 60;
    items = items.map((item) => {
      if (item.kind === 'mistake_question' && item.isVariant) {
        const seconds = Math.max(50, item.triage.estimatedSeconds);
        item.triage = { ...item.triage, estimatedSeconds: seconds,
          utilityScore: item.triage.utilityScore * item.triage.estimatedSeconds / seconds };
      }
      return item;
    }).sort((a, b) => b.triage.utilityScore - a.triage.utilityScore || a.sprintItemId.localeCompare(b.sprintItemId))
      .filter((item) => {
        if (estimatedSeconds + item.triage.estimatedSeconds > budgetSeconds) return false;
        estimatedSeconds += item.triage.estimatedSeconds;
        return true;
      });
    items = interleaveSprintQueue(items);

    const vfsDbForMaterials = this.tryVfsDb();
    const groupMaterialsCache = new Map<string, SprintMistakeMaterialPayload[]>();
    items = items.map((item) => {
      if (item.kind !== 'mistake_question') return item;
      const originalQuestion = evaluated.questionsById.get(item.originalQuestionId);
      if (originalQuestion === undefined) return item;
      const images = item.isVariant
        ? []
        : sanitizeSprintMistakeImages(originalQuestion.images);
      let materials = sanitizeSprintMistakeMaterials(originalQuestion.materials);
      if (materials.length === 0 && originalQuestion.group_id) {
        const cached = groupMaterialsCache.get(originalQuestion.group_id);
        if (cached !== undefined) {
          materials = cached;
        } else {
          materials = loadFallbackGroupMaterials(
            vfsDbForMaterials,
            originalQuestion.group_id,
            debugLog,
          );
          groupMaterialsCache.set(originalQuestion.group_id, materials);
        }
      }
      const enriched: EnrichedSprintMistakeItem = {
        ...item,
        originalUpdatedAt: originalQuestion.updated_at,
        planUpdatedAt: evaluated.plansById.get(item.planId)?.updated_at ?? null,
        images,
        materials,
      };
      return enriched;
    });

    const selectedDueCount = items.filter((item) => item.kind !== 'fsrs_card' || item.state !== 0).length;
    const before = evaluated.snapshot;
    const deferredBacklogCount = Math.max(0,
      before.breakdown.fsrsDueCount + before.breakdown.mistakeDueCount + before.breakdown.mindmapWeakCount - selectedDueCount);
    const readinessBefore = {
      ...before,
      selectedSprintCount: items.length,
      selectedByKind: countSprintKinds(items),
      selectedNewCardCount: items.length - selectedDueCount,
      estimatedSprintSeconds: estimatedSeconds,
      estimatedSprintMinutes: items.length === 0 ? 0 : Math.max(1, Math.round(estimatedSeconds / 60)),
      deferredBacklogCount,
    };
    generatedVariantsCount = items.filter((item) => item.kind === 'mistake_question' && item.isVariant).length;

    return {
      planSessionId: `sprint_${globalThis.crypto.randomUUID()}`,
      config,
      readinessBefore,
      items,
      deferredBacklogCount,
      generatedVariantsCount,
      createdAtMs: utcNow().ms,
    };
  }

  async generateMistakeVariant(
    request: GenerateMistakeVariantRequest,
    call?: RemoteCallMeta,
  ): Promise<GenerateMistakeVariantResult> {
    if (!isPlainRecord(request) || typeof request.questionId !== 'string' || request.questionId.trim().length === 0) {
      throw appError('Validation', 'questionId must be a non-empty string');
    }
    const questionId = request.questionId.trim();
    const qbank = (this.ctx.get('qbank') as QbankService | undefined) ?? null;
    const vfsDb = this.tryVfsDb();
    const repos = this.tryVfsRepos();

    const sources = createSprintSources(vfsDb, repos?.idAlias, msg => this.logger().debug(msg));
    let originalQuestion: MistakeQuestionRecord | null = null;
    if (qbank !== null) {
      try {
        originalQuestion = qbank.getQuestion(questionId);
      } catch (error) {
        this.logger().debug(`[exam-sprint] qbank.getQuestion fallback: ${errorText(error)}`);
      }
    }
    if (originalQuestion === null && vfsDb !== null && repos !== null) {
      originalQuestion = repos.questions.getQuestion(vfsDb, questionId);
    }
    if (originalQuestion === null) {
      throw appError('NotFound', `Question not found: ${questionId}`);
    }

    let plan: ReviewPlan | null = null;
    if (vfsDb !== null && repos !== null && typeof repos.reviewPlans?.getPlan === 'function') {
      const requestedPlanId = nullableTrimmed(request.planId);
      try {
        plan =
          requestedPlanId !== null
            ? repos.reviewPlans.getPlan(vfsDb, requestedPlanId)
            : repos.reviewPlans.getPlanByQuestion(vfsDb, originalQuestion.id);
      } catch (error) {
        this.logger().debug(`[exam-sprint] Plan lookup skipped for ${questionId}: ${errorText(error)}`);
      }
    }

    const hasImages =
      (Array.isArray(originalQuestion.images) && originalQuestion.images.length > 0) ||
      (Array.isArray(originalQuestion.materials) &&
        originalQuestion.materials.some(
          (mat) => Array.isArray(mat.images) && mat.images.length > 0,
        ));
    if (hasImages) {
      return {
        variantQuestionId: originalQuestion.id,
        originalQuestionId: originalQuestion.id,
        isVariant: false,
        fromCache: false,
        content: originalQuestion.content,
        options:
          Array.isArray(originalQuestion.options) && originalQuestion.options.length > 0
            ? originalQuestion.options.map((opt) => ({
                key: String(opt.key),
                content: String(opt.content),
              }))
            : null,
        answer: originalQuestion.answer ?? null,
        explanation: originalQuestion.explanation ?? null,
        structuredData: sources.projectQuestionData(originalQuestion.structured_data),
        questionType: originalQuestion.question_type,
        fallbackReason: 'image_question_unsupported',
      };
    }

    const resolved = await this.variantGenerator.resolveOrGenerateVariant({
      originalQuestion,
      plan,
      forceRegenerate: request.forceRegenerate === true,
      allowLiveGeneration: true,
      signal: call?.signal,
    });

    return {
      ...resolved,
      structuredData: sources.projectQuestionData(resolved.structuredData),
    };
  }

  private inlineSprintVerdict(
    item: SprintCompletedItemRecord, operationId: string, vfsDb: DatabaseHandle | null, repos: VfsReposService | null,
  ): boolean | null {
    if (item.kind === 'fsrs_card') {
      if (!item.cardStateId) return null;
      const rating = examSprintRepo.readSprintCardRating(this.mistakesDb(), operationId, item.cardStateId, item.ankiCardId);
      return rating === null ? null : rating > 1;
    }
    if (!vfsDb) return null;
    if (item.kind === 'mistake_question') {
      const questionId = item.questionId ?? item.originalQuestionId;
      if (!questionId) return null;
      const answer = repos?.questions.getSubmissionByClientRequest?.(vfsDb, questionId, operationId);
      if (answer) return answer.is_correct === true;
      return examSprintRepo.readSprintQuestionVerdict(vfsDb, operationId, questionId);
    }
    if (!item.mindmapId || !item.nodeId || item.sprintItemId !== `mindmap:${item.mindmapId}:${item.nodeId}`) return null;
    const signal = examSprintRepo.readSprintMindmapSignal(vfsDb, operationId, item.sprintItemId);
    return signal === null ? null : signal > 0;
  }

  /** Compare the displayed revisions before either service can write. A retry
   * can see newer revisions from its own previously committed operation. */
  private checkQuestionForSettlement(
    item: SprintCompletedItemRecord, choice: string | null, operationId: string,
    db: DatabaseHandle | null, repos: VfsReposService | null,
  ): 'changed' | 'current' | { passed: boolean } {
    const { originalQuestionId, questionId } = item;
    if (!db || !repos || !originalQuestionId || !questionId) return 'changed';
    const submitted = repos.questions.getSubmissionByClientRequest?.(db, questionId, operationId);
    if (submitted) return { passed: item.passed && submitted.is_correct !== false };
    const reviewed = examSprintRepo.readSprintQuestionVerdict(db, operationId, originalQuestionId);
    if (reviewed !== null && !choice) return { passed: reviewed };

    // Legacy checkpoints only retain a plan rating and have no option to grade.
    const legacyRating = item.choiceAnswer === undefined && !choice && item.originalUpdatedAt === undefined;
    const original = repos.questions.getQuestion(db, originalQuestionId);
    if (!original || (!legacyRating && original.updated_at !== item.originalUpdatedAt)) return 'changed';
    if (item.isVariant) {
      const variant = repos.questions.getQuestion(db, questionId);
      if (!variant || variant.parent_id !== originalQuestionId
          || (!legacyRating && variant.updated_at !== item.variantUpdatedAt)) return 'changed';
    } else if (questionId !== originalQuestionId) return 'changed';

    const plan = repos.reviewPlans.getPlanByQuestion(db, originalQuestionId);
    if (!plan) return !item.planId && item.planUpdatedAt === null ? 'current' : 'changed';
    if (plan.id !== item.planId || plan.status === 'suspended') return 'changed';
    // A plan receipt without a submission means an interrupted write. Its
    // version already advanced, and processReview reuses the exact receipt.
    return legacyRating || reviewed !== null || plan.updated_at === item.planUpdatedAt ? 'current' : 'changed';
  }

  settleSprintSession(
    request: SettleSprintSessionRequest,
    _call?: RemoteCallMeta,
  ): SprintSessionSettlement {
    const log = this.logger();
    const replay = examSprintRepo.readSprintSettlement(this.mistakesDb(), request.planSessionId);
    if (replay !== null) return replay;
    const config = this.resolveEffectiveConfig({
      spaceId: request.spaceId ?? null,
      rootFolderId: request.rootFolderId ?? null,
      examDateOverride: request.examDateOverride ?? null,
      sprintBudgetMinutesOverride: request.sprintBudgetMinutesOverride ?? null,
      defaultDeckIdOverride: request.defaultDeckIdOverride ?? null,
    });

    const now = utcNow();
    const daysUntilExam = computeDaysUntilExam(now.ms, config.examDate);
    const effectiveTargetRetention = computeEffectiveTargetRetention(
      daysUntilExam,
      config.baseTargetRetention,
    );

    const fsrsSvc = this.fsrsService();
    const reviewPlanSvc = this.reviewPlanService();
    const mastery = this.tryMastery();
    const vfsDb = this.tryVfsDb();
    const repos = this.tryVfsRepos();

    let passedCount = 0;
    let firstRatingPassedCount = 0;
    const aiHelpItems = Array.isArray(request.aiHelpItemIds) ? new Set(request.aiHelpItemIds) : null;
    let aiHelpOpenedCount = 0;
    let firstRatingWithoutAiCount = 0;
    let againCount = 0;
    let masteryEventsWritten = 0;
    const byKind = {
      fsrsCards: 0,
      mistakes: 0,
      variantsSolved: 0,
      mindmapNodes: 0,
    };

    const conceptTracker = new Map<
      string,
      { scoreBefore: number | null; hadPass: boolean; hadFail: boolean }
    >();
    const trackConceptBefore = (rawTag: string, passed: boolean): string | null => {
      const concept = normalizeConceptTag(rawTag);
      if (concept === null) return null;
      let existing = conceptTracker.get(concept);
      if (existing === undefined) {
        let before: number | null = null;
        if (mastery !== null) {
          try {
            before = mastery.getState(concept)?.score ?? null;
          } catch (error) {
            log.debug(`[exam-sprint] mastery.getState before failed for ${concept}: ${errorText(error)}`);
          }
        }
        existing = { scoreBefore: before, hadPass: false, hadFail: false };
        conceptTracker.set(concept, existing);
      }
      if (passed) existing.hadPass = true;
      else existing.hadFail = true;
      return concept;
    };

    const changedFsrsCards: Array<readonly [string, string]> = [];
    const changedFsrsLogIds: Array<string | null> = [];
    const changedExamIds = new Set<string>();

    const rawCompletedItems = Array.isArray(request.completedItems) ? request.completedItems : [];
    const againByItem = new Map<string, number>();
    const lastChoice = new Map<string, SprintCompletedItemRecord>();
    const dedupedMap = new Map<string, (typeof rawCompletedItems)[number]>();
    for (const rawItem of rawCompletedItems) {
      if (rawItem.rating === 1) {
        againByItem.set(rawItem.sprintItemId, (againByItem.get(rawItem.sprintItemId) ?? 0) + 1);
      }
      if (rawItem.kind === 'mistake_question' && nullableTrimmed(rawItem.choiceAnswer)) {
        lastChoice.set(rawItem.sprintItemId, rawItem);
      }
      dedupedMap.set(rawItem.sprintItemId, rawItem);
    }
    const confirmedItems: SprintCompletedItemRecord[] = [];
    for (const item of dedupedMap.values()) {
      const operationId = `sprint:${request.planSessionId}:${item.sprintItemId}`;
      const rating = item.rating;
      if (!item.alreadyCommittedInline && ![1, 2, 3, 4].includes(rating)) continue;
      const passed = Boolean(item.passed);
      let confirmedPass: boolean | null = null;

      const rawConceptTags = Array.isArray(item.conceptTags) ? item.conceptTags : [];
      // A retry without a selection still has a final rating. Only a later
      // selection of the same question and version may replace a real choice.
      const selected = lastChoice.get(item.sprintItemId);
      if (selected && (selected.questionId !== item.questionId || selected.variantUpdatedAt !== item.variantUpdatedAt
          || selected.originalUpdatedAt !== item.originalUpdatedAt)) continue;
      const choiceAnswer = nullableTrimmed(selected?.choiceAnswer);
      const questionCheck = item.kind === 'mistake_question' && !item.alreadyCommittedInline
        ? this.checkQuestionForSettlement(item, choiceAnswer, operationId, vfsDb, repos)
        : 'current';
      if (questionCheck === 'changed') continue;

      if (questionCheck !== 'current') {
        confirmedPass = questionCheck.passed;
      } else if (item.alreadyCommittedInline) {
        confirmedPass = this.inlineSprintVerdict(item, operationId, vfsDb, repos);
      } else if (item.kind === 'fsrs_card') {
        if (item.cardStateId) {
          try {
            const stateBefore = fsrsSvc.getCardState(item.cardStateId);
            const ankiCardId = item.ankiCardId ?? stateBefore?.ankiCardId ?? null;
            const dbTags = ankiCardId !== null ? fsrsSvc.getCardConceptTags(ankiCardId) : [];
            const mergedTags = [...new Set([...rawConceptTags, ...dbTags])]
              .map(normalizeConceptTag)
              .filter((t): t is string => t !== null);
            for (const tag of mergedTags) {
              trackConceptBefore(tag, rating >= 3);
            }
            const preConcept = mergedTags[0] ?? null;
            const preScore =
              preConcept !== null && mastery !== null
                ? (mastery.getState(preConcept)?.score ?? null)
                : null;

            const durationMs = Number.isFinite(item.elapsedMs)
              ? Math.max(100, Math.round(item.elapsedMs))
              : null;
            const compressInterval = (
              scheduledDays: number,
              stabilityAfter: number,
              fsrsParams: readonly number[],
            ) =>
              compressIntervalForExamHorizon({
                scheduledDays,
                stabilityAfter,
                daysUntilExam,
                effectiveTargetRetention,
                fsrsParams,
              });
            if (againByItem.has(item.sprintItemId) && rating >= 2) {
              const lapseRated = fsrsSvc.rateWithMasteryBias(
                item.cardStateId,
                1,
                durationMs,
                preScore,
                null,
                {
                  operationId: `${operationId}:lapse`,
                  desiredRetention: effectiveTargetRetention,
                  compressInterval,
                },
              );
              changedFsrsLogIds.push(lapseRated.logId);
            }
            const rated = fsrsSvc.rateWithMasteryBias(
              item.cardStateId,
              rating,
              durationMs,
              preScore,
              null,
              {
                operationId,
                desiredRetention: effectiveTargetRetention,
                compressInterval,
              },
            );

            confirmedPass = rating > 1;
            changedFsrsCards.push([item.cardStateId, rated.cardState.ankiCardId]);
            changedFsrsLogIds.push(rated.logId);

            if (mastery !== null) {
              const tagsForMastery =
                mergedTags.length > 0
                  ? mergedTags
                  : [`card:${rated.cardState.ankiCardId}`];
              trackConceptBefore(tagsForMastery[0]!, rating >= 3);
              const mState = mastery.recordFsrsRatingForLog(
                rated.logId,
                rated.cardState.ankiCardId,
                tagsForMastery,
                rating,
              );
              fsrsSvc.markMasteryReviewSynced(rated.logId);
              if (mState !== null) {
                masteryEventsWritten += 1;
              }
            }
          } catch (error) {
            log.warn(
              `[exam-sprint] Failed to settle FSRS item ${item.sprintItemId}: ${errorText(error)}`,
            );
            throw error;
          }
        }
      } else if (item.kind === 'mistake_question') {
        const resolvedPlanId =
          nullableTrimmed(item.planId) ??
          (item.originalQuestionId !== null && reviewPlanSvc !== null
            ? (reviewPlanSvc.getPlanByQuestion(item.originalQuestionId)?.id ?? null)
            : null);
        const qbank = this.ctx.get('qbank') as QbankService | undefined;
        let completedReview: AnswerWriteOptions | undefined;
        let rootQuestionId = item.originalQuestionId ?? item.questionId;

        if (resolvedPlanId !== null && reviewPlanSvc !== null) {
          try {
            const quality = sm2QualityFromSprintRating(rating, passed);
            const spentSecs = Number.isFinite(item.elapsedMs)
              ? Math.max(1, Math.round(item.elapsedMs / 1000))
              : null;
            if (vfsDb !== null && repos !== null) {
              const existingPlan = repos.reviewPlans.getPlan(vfsDb, resolvedPlanId);
              if (existingPlan !== null) {
                rootQuestionId = existingPlan.question_id;
                const rootQ = repos.questions.getQuestion(vfsDb, existingPlan.question_id);
                if (rootQ !== null) {
                  for (const tag of rootQ.tags) {
                    trackConceptBefore(tag, passed);
                  }
                }
              }
            }
            // The plan belongs to the original. A variant's choices are meaningful only on the variant.
            const planAnswer = !item.isVariant && item.questionId === rootQuestionId
              ? nullableTrimmed(item.choiceAnswer) : null;
            const questionSubmissionPending = choiceAnswer !== null && typeof qbank?.submitAnswer === 'function';
            const reviewed = reviewPlanSvc.processReview(resolvedPlanId, quality, planAnswer, spentSecs, operationId,
              { questionSubmissionPending });
            completedReview = {
              reviewedQuestionId: reviewed.plan.question_id,
              reviewStatus: questionStatusAfterReview(reviewed.plan.status, reviewed.passed),
            };
            changedExamIds.add(reviewed.plan.exam_id);
            if ((!item.isVariant && (!item.questionId || reviewed.history.question_id === item.questionId))
                || (item.isVariant && !questionSubmissionPending && reviewed.history.question_id === item.originalQuestionId)) {
              confirmedPass = reviewed.passed;
            }
            masteryEventsWritten += 1;
          } catch (error) {
            log.warn(
              `[exam-sprint] Failed to advance ReviewPlan ${resolvedPlanId}: ${errorText(error)}`,
            );
            throw error;
          }
        }

        if (item.questionId !== null && typeof qbank?.submitAnswer === 'function' && choiceAnswer) {
          // Grade the choice independently of confidence. A correct answer rated Again
          // remains correct in QBank but still needs another review.
          const submitted = qbank.submitAnswer(item.questionId, choiceAnswer, null, operationId, completedReview);
          changedExamIds.add(submitted.updated_question.exam_id);
          const submissionId = nullableTrimmed(submitted.submission_id);
          if (submissionId !== null) confirmedPass = passed && submitted.is_correct !== false;
        }

        if (mastery !== null && !completedReview && typeof qbank?.submitAnswer !== 'function') {
          const targetQid = nullableTrimmed(item.questionId) ?? nullableTrimmed(rootQuestionId);
          if (targetQid !== null &&
              (vfsDb && repos ? repos.questions.getQuestion(vfsDb, targetQid) : qbank?.getQuestion(targetQid)) != null) {
            try {
              const tags = rawConceptTags
                .map(normalizeConceptTag)
                .filter((t): t is string => t !== null);
              if (tags[0] !== undefined) {
                trackConceptBefore(tags[0], passed);
              } else {
                trackConceptBefore(`item:${targetQid}`, passed);
              }
              mastery.recordEvent('qbank', tags[0] ?? `item:${targetQid}`, targetQid,
                passed ? 'correct' : 'wrong', `${operationId}:question`);
              confirmedPass = vfsDb ? examSprintRepo.readSprintQuestionVerdict(vfsDb, operationId, targetQid) : null;
              masteryEventsWritten += 1;
            } catch (error) {
              log.warn(
                `[exam-sprint] Failed to record qbank mastery for ${targetQid}: ${errorText(error)}`,
              );
              throw error;
            }
          }
        }
      } else if (item.kind === 'mindmap_cloze') {
        if (item.mindmapId && item.nodeId && item.sprintItemId === `mindmap:${item.mindmapId}:${item.nodeId}` && mastery !== null) {
          const normalizedTags = [
            ...new Set(
              rawConceptTags
                .map(normalizeConceptTag)
                .filter((t): t is string => t !== null),
            ),
          ];
          const conceptsToRecord = normalizedTags.length ? normalizedTags : [item.mindmapId];

          for (const conceptKey of conceptsToRecord) {
            trackConceptBefore(conceptKey, rating >= 3);
            try {
              const state = mastery.recordEvent('insight', conceptKey, item.sprintItemId, {
                rating,
              }, `${operationId}:concept:${conceptKey}`);
              try {
                mastery.syncLearnerProfile(state);
              } catch (syncError) {
                log.debug(
                  `[exam-sprint] Learner profile sync skipped for ${conceptKey}: ${errorText(syncError)}`,
                );
              }
              masteryEventsWritten += 1;
            } catch (error) {
              log.warn(
                `[exam-sprint] Failed to record insight mastery for ${conceptKey}: ${errorText(error)}`,
              );
              throw error;
            }
          }
          confirmedPass = this.inlineSprintVerdict(item, operationId, vfsDb, repos);
        }
      }

      if (confirmedPass === null) continue;
      confirmedItems.push(item);
      if (confirmedPass) {
        passedCount += 1;
        // Only Again triggers a retry. Its eventual pass is not a first-rating pass.
        if (!againByItem.has(item.sprintItemId)) {
          firstRatingPassedCount += 1;
          if (aiHelpItems && !aiHelpItems.has(item.sprintItemId)) firstRatingWithoutAiCount += 1;
        }
      }
      if (aiHelpItems?.has(item.sprintItemId)) aiHelpOpenedCount += 1;
      againCount += againByItem.get(item.sprintItemId) ?? 0;
      if (item.kind === 'fsrs_card') byKind.fsrsCards += 1;
      if (item.kind === 'mindmap_cloze') byKind.mindmapNodes += 1;
      if (item.kind === 'mistake_question') {
        byKind.mistakes += 1;
        if (item.isVariant) byKind.variantsSolved += 1;
      }
    }

    const totalElapsedSeconds = Number.isFinite(request.totalElapsedSeconds)
      ? Math.max(0, Math.round(request.totalElapsedSeconds))
      : 0;
    let studyTimeRecordedSeconds = 0;
    // The presence clock already accounts for eligible seconds, even across
    // midnight. Only legacy callers without a tracker need the elapsed fallback.
    if (request.studyTimeSource !== 'presence' && confirmedItems.length > 0 && totalElapsedSeconds >= 5) {
      let remaining = totalElapsedSeconds;
      while (remaining > 0) {
        const chunk = Math.min(3600, remaining);
        try {
          studyTimeAdd(this.ctx, chunk, null);
          studyTimeRecordedSeconds += chunk;
        } catch (error) {
          log.warn(`[exam-sprint] studyTimeAdd failed: ${errorText(error)}`);
          break;
        }
        remaining -= chunk;
      }
    }

    if (changedFsrsCards.length > 0) {
      const payload = buildFsrsChangedPayloadAfterWrite(
        true,
        'user',
        'rate',
        changedFsrsCards,
        [],
        changedFsrsLogIds,
      );
      if (payload !== null) {
        try {
          this.ctx.backendEvents.emit('fsrs://changed', payload);
        } catch (error) {
          log.debug(`[exam-sprint] fsrs://changed emit skipped: ${errorText(error)}`);
        }
      }
    }

    const mergedMindmapSignals = new Map<string, ClientMindmapReciteSignal>();
    if (Array.isArray(request.clientMindmapSignalsAfter)) {
      for (const sig of request.clientMindmapSignalsAfter) {
        if (typeof sig !== 'object' || sig === null) continue;
        const mmId = nullableTrimmed(sig.mindmapId);
        const nId = nullableTrimmed(sig.nodeId);
        if (mmId !== null && nId !== null) {
          mergedMindmapSignals.set(`${mmId}:${nId}`, sig);
        }
      }
    }
    const settledAtMs = utcNow().ms;
    for (const item of confirmedItems) {
      if (item.kind !== 'mindmap_cloze') continue;
      const mmId = nullableTrimmed(item.mindmapId);
      const nId = nullableTrimmed(item.nodeId);
      if (mmId === null || nId === null) continue;
      const key = `${mmId}:${nId}`;
      if (!mergedMindmapSignals.has(key)) {
        mergedMindmapSignals.set(key, {
          mindmapId: mmId,
          nodeId: nId,
          attempts: 1,
          misses: item.rating <= 2 ? 1 : 0,
          lastReviewedAtMs: settledAtMs,
        });
      }
    }

    const readinessAfter = this.getExamReadiness({
      spaceId: request.spaceId ?? null,
      rootFolderId: request.rootFolderId ?? null,
      examDateOverride: request.examDateOverride ?? null,
      sprintBudgetMinutesOverride: request.sprintBudgetMinutesOverride ?? null,
      defaultDeckIdOverride: request.defaultDeckIdOverride ?? null,
      clientMindmapSignals: [...mergedMindmapSignals.values()],
    });

    const beforePred = request.readinessBefore?.predictedExamRetrievability ?? null;
    const afterPred = readinessAfter.predictedExamRetrievability;
    const readinessDeltaPctPoints =
      beforePred !== null &&
      afterPred !== null &&
      Number.isFinite(beforePred) &&
      Number.isFinite(afterPred)
        ? round1((afterPred - beforePred) * 100)
        : null;

    const conceptDeltas: ConceptMasteryDelta[] = [];
    if (mastery !== null) {
      for (const [concept, info] of conceptTracker.entries()) {
        if (conceptDeltas.length >= 5) break;
        let scoreAfter: number | null = null;
        try {
          scoreAfter = mastery.getState(concept)?.score ?? null;
        } catch (error) {
          log.debug(`[exam-sprint] mastery.getState after failed for ${concept}: ${errorText(error)}`);
        }
        if (scoreAfter === null || !Number.isFinite(scoreAfter)) continue;
        const outcome: ConceptMasteryDelta['outcome'] =
          scoreAfter < 0.50 || (info.hadFail && !info.hadPass)
            ? 'needs_reinforce'
            : info.scoreBefore === null
              ? info.hadPass
                ? 'improved'
                : 'steady'
              : scoreAfter > info.scoreBefore + 0.005 || (info.hadPass && !info.hadFail)
                ? 'improved'
                : 'steady';
        conceptDeltas.push({
          concept,
          scoreAfter: round4(scoreAfter),
          outcome,
        });
      }
    }

    const settlement: SprintSessionSettlement = {
      planSessionId: request.planSessionId,
      readinessBefore: request.readinessBefore,
      readinessAfter,
      readinessDeltaPctPoints,
      totalCompleted: confirmedItems.length,
      unconfirmedCount: dedupedMap.size - confirmedItems.length,
      passedCount,
      firstRatingPassedCount,
      ...(aiHelpItems ? { aiHelpOpenedCount, firstRatingWithoutAiCount } : {}),
      againCount,
      totalElapsedSeconds,
      studyTimeRecordedSeconds,
      masteryEventsWritten,
      byKind,
      conceptDeltas,
    };
    this.mistakesDb().transaction((tx) => examSprintRepo.writeSprintSettlement(tx, settlement, utcNow().rfc), { behavior: 'immediate' });
    // Notify open review queues and question banks only after the session commits.
    // A recovered session may contain only receipts, with no new writes here.
    if (byKind.mistakes > 0) {
      try {
        this.ctx.backendEvents.emit('review://changed', { action: 'submit', reason: 'sprint_settled' });
      } catch (error) {
        log.debug(`[exam-sprint] review://changed emit skipped: ${errorText(error)}`);
      }
      for (const examId of changedExamIds.size ? changedExamIds : [null]) {
        try {
          this.ctx.backendEvents.emit('qbank://changed', { exam_id: examId, reason: 'sprint_settled' });
        } catch (error) {
          log.debug(`[exam-sprint] qbank://changed emit skipped: ${errorText(error)}`);
        }
      }
    }
    return settlement;
  }
}
