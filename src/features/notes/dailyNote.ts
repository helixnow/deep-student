import i18n from '@/i18n';
import { dstu, updatedAtToVersionToken, type DstuNode } from '@/dstu';
import {
  addLocalCalendarDays,
  isCalendarDate,
  learningPropsFromMetadata,
  localCalendarDate,
  updateNoteLearningProps,
  type MasteryState,
} from './noteLearningProps';
import { mergeNotePropEdits } from './notePropEdits';
import { getNoteTemplateById, renderNoteTemplate } from './noteTemplates';

/** System property key stamping a note's canonical local daily date (`YYYY-MM-DD`). */
export const DAILY_NOTE_DATE_PROP_KEY = '_daily_date' as const;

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
  mastery?: MasteryState;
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
      if (verified.ok && verified.value && verified.value.type === 'note') {
        return { node: verified.value, created: false, date: dateKey };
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
    return { node: existing, created: false, date: dateKey };
  }

  // 3. Atomic creation with the built-in daily study template and target folderId.
  const locale = options.locale ?? i18n.resolvedLanguage ?? i18n.language ?? 'zh-CN';
  const template = getNoteTemplateById('daily-study', locale);
  const content = template
    ? renderNoteTemplate(template.markdown, {
        title: dateKey,
        date: dateKey,
        locale,
        now: baseDate,
      })
    : `# ${dateKey}\n\n`;

  const reviewDate = options.reviewDate?.trim() || addLocalCalendarDays(baseDate, 1);
  if (!isCalendarDate(reviewDate)) {
    throw new Error(
      i18n.t('notes:learning.errors.invalid_value', {
        defaultValue: '学习属性格式无效，请检查状态、日期或文本长度。',
      }),
    );
  }

  const desiredProps = updateNoteLearningProps(
    { [DAILY_NOTE_DATE_PROP_KEY]: dateKey },
    {
      mastery: options.mastery ?? 'learning',
      reviewDate,
      ...(options.course?.trim() ? { course: options.course.trim() } : {}),
    },
  );

  const created = await dstu.create('/', {
    type: 'note',
    name: dateKey,
    content,
    metadata: options.folderId ? { folderId: options.folderId } : {},
  });
  if (!created.ok) {
    throw new Error(created.error.toUserMessage());
  }

  const finalNode = await persistDailyNoteMetadata(created.value, desiredProps);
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
