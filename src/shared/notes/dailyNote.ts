import i18n from '@/i18n';
import { dstu, updatedAtToVersionToken, type DstuNode } from '@/dstu';
import { isWorkbenchHostEnabled, launchWorkbenchNote } from '@/shared/workbenchHost';
import { openSavedNote } from './saveTextAsNote';

/** System property key stamping a note's canonical local daily date (`YYYY-MM-DD`). */
export const DAILY_NOTE_DATE_PROP_KEY = '_daily_date' as const;

export type DailyNoteMasteryState = 'unstarted' | 'learning' | 'needs-review' | 'mastered';

const DAILY_MASTERY_STATES: readonly DailyNoteMasteryState[] = [
  'unstarted',
  'learning',
  'needs-review',
  'mastered',
];

const STUDY_PROP_KEYS = {
  course: 'study_course',
  chapter: 'study_chapter',
  mastery: 'study_mastery',
  reviewDate: 'study_review_date',
} as const;

const ZH_DAILY_STUDY_MARKDOWN =
  '# {{title}}\n\n> {{date}}\n\n## 今日重点\n\n- [ ] \n\n## 课程与推进记录\n\n- \n\n## 疑问与卡点\n\n- [ ] \n\n## 今日复盘与明日衔接\n\n';
const EN_DAILY_STUDY_MARKDOWN =
  '# {{title}}\n\n> {{date}}\n\n## Focus today\n\n- [ ] \n\n## Course progress\n\n- \n\n## Questions and blockers\n\n- [ ] \n\n## Reflection and next steps\n\n';

export interface OpenOrCreateDailyNoteOptions {
  /** Target folder ID when creating a new daily note (`null` / omitted = root). */
  folderId?: string | null;
  /** Override local clock (primarily for deterministic tests). */
  now?: Date;
  /** Explicit `YYYY-MM-DD` target date; defaults to `localCalendarDate(now)`. */
  date?: string;
  /** Optional locale override for rendering the daily template (`zh-CN` / `en-US`). */
  locale?: string;
  /** Optional course tag to pre-fill on newly created daily study notes. */
  course?: string;
  /** Optional initial mastery state for new daily notes; defaults to `'learning'`. */
  mastery?: DailyNoteMasteryState;
  /**
   * Explicit `YYYY-MM-DD` review date for newly created daily notes;
   * defaults to tomorrow (`+1` local calendar day) for spaced next-day recap.
   */
  reviewDate?: string;
  /** Optional cached workspace notes to check before listing storage. */
  existingNotes?: readonly DstuNode[];
}

export interface DailyNoteResolution {
  node: DstuNode;
  created: boolean;
  date: string;
}

const inFlightMap = new Map<string, Promise<DailyNoteResolution>>();

function localCalendarDate(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function addLocalCalendarDays(baseDate: Date, days: number): string {
  const next = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + days);
  return localCalendarDate(next);
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  return year > 0 && date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function learningPropsFromMetadata(metadata?: Record<string, unknown>): Record<string, unknown> {
  const props = metadata?.props;
  return props && typeof props === 'object' && !Array.isArray(props) ? (props as Record<string, unknown>) : {};
}

function validatePropString(raw: string): boolean {
  if (!raw.trim() || raw.length > 512) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(raw);
}

function buildDesiredDailyProps(
  dateKey: string,
  options: OpenOrCreateDailyNoteOptions,
  reviewDate: string,
): Record<string, unknown> {
  const mastery = options.mastery ?? 'learning';
  if (!DAILY_MASTERY_STATES.includes(mastery)) {
    throw new Error(i18n.t('notes:learning.errors.invalid_value'));
  }
  const props: Record<string, unknown> = {
    [DAILY_NOTE_DATE_PROP_KEY]: dateKey,
    [STUDY_PROP_KEYS.mastery]: mastery,
    [STUDY_PROP_KEYS.reviewDate]: reviewDate,
  };
  const trimmedCourse = options.course?.trim();
  if (trimmedCourse) {
    if (!validatePropString(trimmedCourse)) {
      throw new Error(i18n.t('notes:learning.errors.invalid_value'));
    }
    props[STUDY_PROP_KEYS.course] = trimmedCourse;
  }
  return props;
}

function mergeNotePropEdits(
  baseline: Record<string, unknown>,
  edited: Record<string, unknown>,
  latest: Record<string, unknown>,
): Record<string, unknown> {
  let next = { ...latest };
  const has = (value: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(value, key);
  const same = (a: Record<string, unknown>, b: Record<string, unknown>, key: string) =>
    has(a, key) === has(b, key) && Object.is(a[key], b[key]);
  for (const key of new Set([...Object.keys(baseline), ...Object.keys(edited)])) {
    if (same(baseline, edited, key)) continue;
    if (!same(baseline, latest, key) && !same(edited, latest, key)) {
      throw new Error(i18n.t('notes:learning.errors.concurrent_edit', { key }));
    }
    if (has(edited, key)) next = { ...next, [key]: edited[key] };
    else delete next[key];
  }
  return next;
}

function renderDailyStudyTemplate(dateKey: string, locale: string): string {
  const templateMarkdown = locale.toLowerCase().startsWith('zh')
    ? ZH_DAILY_STUDY_MARKDOWN
    : EN_DAILY_STUDY_MARKDOWN;
  return templateMarkdown
    .replace(/\{\{\s*(date|title)\s*\}\}/g, dateKey)
    .replace(/^(\s*[-*+] \[[ xX]\])[ \t]*$/gm, '$1 <br />');
}

function hasCompleteDailyProps(node: DstuNode, desiredProps: Record<string, unknown>): boolean {
  const actual = learningPropsFromMetadata(node.metadata);
  return Object.entries(desiredProps).every(([key, val]) => Object.is(actual[key], val));
}

/** Check whether a DSTU node represents the daily study note for `dateKey` (`YYYY-MM-DD`). */
export function isDailyNoteForDate(node: DstuNode, dateKey: string): boolean {
  if (node.type !== 'note') return false;
  const props = learningPropsFromMetadata(node.metadata);
  if (props[DAILY_NOTE_DATE_PROP_KEY] === dateKey) return true;
  return node.name.trim() === dateKey;
}

/** Pick the best matching daily note from a list of candidates. */
export function findMatchingDailyNote(
  nodes: readonly DstuNode[],
  dateKey: string,
  preferredFolderId?: string | null,
): DstuNode | undefined {
  const matches = nodes.filter((node) => isDailyNoteForDate(node, dateKey));
  if (matches.length === 0) return undefined;

  return [...matches].sort((left, right) => {
    const leftProps = learningPropsFromMetadata(left.metadata);
    const rightProps = learningPropsFromMetadata(right.metadata);
    const leftPropExact = leftProps[DAILY_NOTE_DATE_PROP_KEY] === dateKey ? 1 : 0;
    const rightPropExact = rightProps[DAILY_NOTE_DATE_PROP_KEY] === dateKey ? 1 : 0;
    if (leftPropExact !== rightPropExact) return rightPropExact - leftPropExact;

    if (preferredFolderId) {
      const leftFolderMatch = left.metadata?.folderId === preferredFolderId ? 1 : 0;
      const rightFolderMatch = right.metadata?.folderId === preferredFolderId ? 1 : 0;
      if (leftFolderMatch !== rightFolderMatch) return rightFolderMatch - leftFolderMatch;
    }

    return (right.updatedAt ?? 0) - (left.updatedAt ?? 0);
  })[0];
}

function resolveTargetDate(options: OpenOrCreateDailyNoteOptions): { baseDate: Date; dateKey: string } {
  const baseDate = options.now ?? new Date();
  if (options.date !== undefined) {
    const trimmed = options.date.trim();
    if (!isCalendarDate(trimmed)) {
      throw new Error(
        i18n.t('notes:dailyNote.errors.invalid_date', {
          defaultValue: '每日笔记日期格式无效，请使用 YYYY-MM-DD。',
        }),
      );
    }
    const [year, month, day] = trimmed.split('-').map(Number);
    const parsed = new Date(0);
    parsed.setFullYear(year, month - 1, day);
    parsed.setHours(baseDate.getHours(), baseDate.getMinutes(), baseDate.getSeconds(), baseDate.getMilliseconds());
    return { baseDate: parsed, dateKey: trimmed };
  }
  return { baseDate, dateKey: localCalendarDate(baseDate) };
}

async function persistDailyNoteMetadata(
  createdNode: DstuNode,
  desiredProps: Record<string, unknown>,
): Promise<DstuNode> {
  const fresh = await dstu.get(createdNode.path);
  if (!fresh.ok || !fresh.value) {
    throw new Error(
      fresh.ok
        ? i18n.t('notes:learning.errors.identity_changed', { defaultValue: '笔记身份已变化，请重新打开笔记。' })
        : fresh.error.toUserMessage(),
    );
  }
  if (fresh.value.id !== createdNode.id || fresh.value.type !== 'note') {
    throw new Error(
      i18n.t('notes:learning.errors.identity_changed', { defaultValue: '笔记身份已变化，请重新打开笔记。' }),
    );
  }
  const merged = mergeNotePropEdits(
    learningPropsFromMetadata(createdNode.metadata),
    desiredProps,
    learningPropsFromMetadata(fresh.value.metadata),
  );
  const version = updatedAtToVersionToken(fresh.value.updatedAt);
  if (!version) {
    throw new Error(
      i18n.t('notes:learning.errors.version_unavailable', { defaultValue: '无法确认笔记版本，请重新读取后重试。' }),
    );
  }
  const saved = await dstu.setMetadata(fresh.value.path, { props: merged }, version);
  if (!saved.ok) {
    throw new Error(saved.error.toUserMessage());
  }
  const reloaded = await dstu.get(fresh.value.path);
  if (!reloaded.ok || !reloaded.value) {
    throw new Error(
      reloaded.ok
        ? i18n.t('notes:learning.errors.identity_changed', { defaultValue: '笔记身份已变化，请重新打开笔记。' })
        : reloaded.error.toUserMessage(),
    );
  }
  return reloaded.value;
}

/**
 * Idempotently backfills missing `_daily_date` / `study_mastery` / `study_review_date` on an
 * existing `YYYY-MM-DD` note (such as a note created by legacy capture without `_daily_date`),
 * while preserving any existing user properties.
 */
async function repairExistingDailyNoteMetadataIfNeeded(
  existingNode: DstuNode,
  dateKey: string,
  baseDate: Date,
  options: OpenOrCreateDailyNoteOptions,
): Promise<DstuNode> {
  const existingProps = learningPropsFromMetadata(existingNode.metadata);
  if (
    existingProps[DAILY_NOTE_DATE_PROP_KEY] === dateKey &&
    typeof existingProps[STUDY_PROP_KEYS.mastery] === 'string' &&
    typeof existingProps[STUDY_PROP_KEYS.reviewDate] === 'string'
  ) {
    return existingNode;
  }

  const fallbackReviewDate = options.reviewDate?.trim() || addLocalCalendarDays(baseDate, 1);
  const repairedProps: Record<string, unknown> = {
    ...existingProps,
    [DAILY_NOTE_DATE_PROP_KEY]: dateKey,
    ...(typeof existingProps[STUDY_PROP_KEYS.mastery] === 'string' && existingProps[STUDY_PROP_KEYS.mastery]
      ? {}
      : { [STUDY_PROP_KEYS.mastery]: options.mastery ?? 'learning' }),
    ...(typeof existingProps[STUDY_PROP_KEYS.reviewDate] === 'string' && existingProps[STUDY_PROP_KEYS.reviewDate]
      ? {}
      : isCalendarDate(fallbackReviewDate)
        ? { [STUDY_PROP_KEYS.reviewDate]: fallbackReviewDate }
        : {}),
  };

  try {
    const fresh = await dstu.get(existingNode.path);
    if (!fresh?.ok || !fresh.value || fresh.value.id !== existingNode.id || fresh.value.type !== 'note') {
      return existingNode;
    }
    const version = updatedAtToVersionToken(fresh.value.updatedAt);
    if (!version) return existingNode;
    const latestProps = learningPropsFromMetadata(fresh.value.metadata);
    const nextProps = {
      ...repairedProps,
      ...latestProps,
      [DAILY_NOTE_DATE_PROP_KEY]: dateKey,
    };
    const saved = await dstu.setMetadata(fresh.value.path, { props: nextProps }, version);
    if (!saved?.ok) return existingNode;
    const reloaded = await dstu.get(fresh.value.path);
    return reloaded?.ok && reloaded.value ? reloaded.value : {
      ...fresh.value,
      metadata: { ...(fresh.value.metadata ?? {}), props: nextProps },
    };
  } catch {
    return existingNode;
  }
}

async function runOpenOrCreateDailyNote(
  options: OpenOrCreateDailyNoteOptions,
  baseDate: Date,
  dateKey: string,
): Promise<DailyNoteResolution> {
  // 1. Fast check against caller-supplied workspace cache, verified via dstu.get so trashed nodes never win.
  if (options.existingNotes && options.existingNotes.length > 0) {
    const cachedHit = findMatchingDailyNote(options.existingNotes, dateKey, options.folderId);
    if (cachedHit) {
      const verified = await dstu.get(cachedHit.path);
      if (verified?.ok && verified.value && verified.value.type === 'note') {
        const repaired = await repairExistingDailyNoteMetadataIfNeeded(
          verified.value,
          dateKey,
          baseDate,
          options,
        );
        return { node: repaired, created: false, date: dateKey };
      }
    }
  }

  // 2. Authoritative check against live note storage.
  const listed = await dstu.list('/', { typeFilter: 'note' });
  if (!listed.ok) {
    throw new Error(listed.error.toUserMessage());
  }
  const existing = findMatchingDailyNote(listed.value, dateKey, options.folderId);
  if (existing) {
    const repaired = await repairExistingDailyNoteMetadataIfNeeded(
      existing,
      dateKey,
      baseDate,
      options,
    );
    return { node: repaired, created: false, date: dateKey };
  }

  // 3. Atomic creation with the built-in daily study template, target folderId, and metadata.props.
  const locale = options.locale ?? i18n.resolvedLanguage ?? i18n.language ?? 'zh-CN';
  const content = renderDailyStudyTemplate(dateKey, locale);

  const reviewDate = options.reviewDate?.trim() || addLocalCalendarDays(baseDate, 1);
  if (!isCalendarDate(reviewDate)) {
    throw new Error(
      i18n.t('notes:learning.errors.invalid_value', {
        defaultValue: '学习属性格式无效，请检查状态、日期或文本长度。',
      }),
    );
  }

  const desiredProps = buildDesiredDailyProps(dateKey, options, reviewDate);

  const created = await dstu.create('/', {
    type: 'note',
    name: dateKey,
    content,
    metadata: {
      ...(options.folderId ? { folderId: options.folderId } : {}),
      props: desiredProps,
    },
  });
  if (!created.ok) {
    throw new Error(created.error.toUserMessage());
  }

  const finalNode = hasCompleteDailyProps(created.value, desiredProps)
    ? created.value
    : await persistDailyNoteMetadata(created.value, desiredProps);
  return { node: finalNode, created: true, date: dateKey };
}

/**
 * Resolve or atomically create the local daily study note (`YYYY-MM-DD`), returning metadata
 * alongside whether a new note was created. Concurrent calls for the same date share a single flight.
 */
export async function openOrCreateDailyNoteWithMeta(
  options: OpenOrCreateDailyNoteOptions = {},
): Promise<DailyNoteResolution> {
  const { baseDate, dateKey } = resolveTargetDate(options);
  const active = inFlightMap.get(dateKey);
  if (active) return active;

  const task = runOpenOrCreateDailyNote(options, baseDate, dateKey).finally(() => {
    if (inFlightMap.get(dateKey) === task) {
      inFlightMap.delete(dateKey);
    }
  });
  inFlightMap.set(dateKey, task);
  return task;
}

/**
 * Find today's (or `options.date`'s) study note by `YYYY-MM-DD` title or `props._daily_date`,
 * or atomically create it in `folderId` with the built-in daily study template and review date.
 */
export async function openOrCreateDailyNote(
  options: OpenOrCreateDailyNoteOptions = {},
): Promise<DstuNode> {
  const resolution = await openOrCreateDailyNoteWithMeta(options);
  return resolution.node;
}

export function getInFlightDailyNoteCount(): number {
  return inFlightMap.size;
}

export function resetDailyNoteInFlightForTests(): void {
  inFlightMap.clear();
}

/**
 * Resolve or create today's daily study note and navigate to it across all 3 shells:
 * - Workbench: launches/focuses the Notes workspace on the daily note via `workbenchHost`
 *   and `DSTU_OPEN_NOTE` (`source: 'save-as-note'`).
 * - Classic Desktop & Mobile: dispatches `DSTU_OPEN_NOTE` (`source: 'save-as-note'`) so
 *   `useCrossFeatureHandoffs` switches to `learning-hub` (including cold mount) and opens the tab.
 */
export async function openAndNavigateDailyNote(
  options: OpenOrCreateDailyNoteOptions = {},
): Promise<DailyNoteResolution> {
  const resolution = await openOrCreateDailyNoteWithMeta(options);
  const { node } = resolution;
  if (isWorkbenchHostEnabled()) {
    const launched = launchWorkbenchNote(node.id, node.name);
    if (!launched && typeof window !== 'undefined') {
      openSavedNote(node.id, 'save-as-note');
    }
  } else if (typeof window !== 'undefined') {
    openSavedNote(node.id, 'save-as-note');
  }
  return resolution;
}
