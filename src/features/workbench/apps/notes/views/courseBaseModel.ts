import i18n from '@/i18n';
import { dstu, updatedAtToVersionToken, type DstuNode } from '@/dstu';
import { splitNoteTags } from '@/features/notes/noteInputLimits';
import {
  COURSE_BASE_REVIEW_INTERVALS,
  MASTERY_STATES,
  addLocalCalendarDays,
  compareInferredNotePropValues,
  extractUserCustomProps,
  isCalendarDate,
  learningPropsFromMetadata,
  localCalendarDate,
  readNoteLearningProps,
  sameNoteLearningMetadata,
  updateNoteLearningProps,
  type CourseBaseReviewInterval,
  type LearningField,
  type MasteryState,
} from '@/features/notes/noteLearningProps';

export { COURSE_BASE_REVIEW_INTERVALS, MASTERY_STATES };
export type { CourseBaseReviewInterval, MasteryState };

export const UNCATEGORIZED_COURSE_VALUE = '__uncategorized__' as const;
export const COURSE_BASE_PREFS_STORAGE_PREFIX = 'ds:notes:course-base:v1' as const;

export type CourseBaseViewMode = 'table' | 'kanban' | 'review';
export type CourseBaseSortField =
  | 'name'
  | 'course'
  | 'chapter'
  | 'mastery'
  | 'reviewDate'
  | 'updatedAt'
  | `prop:${string}`;
export type CourseBaseSortOrder = 'asc' | 'desc';

export type CourseBaseReviewFilter =
  | 'all'
  | 'due-today-or-overdue'
  | 'overdue'
  | 'today'
  | 'upcoming-7d'
  | 'unscheduled';

export type CourseBaseReviewBucket =
  | 'overdue'
  | 'today'
  | 'upcoming'
  | 'unscheduled'
  | 'later';

export type ActiveReviewBucketKey = Exclude<CourseBaseReviewBucket, 'later'>;
export const ACTIVE_REVIEW_BUCKETS: readonly ActiveReviewBucketKey[] = [
  'overdue',
  'today',
  'upcoming',
  'unscheduled',
] as const;

export interface CourseBaseFilterState {
  keyword: string;
  course: string;
  mastery: MasteryState | 'all' | 'unset';
  reviewFilter: CourseBaseReviewFilter;
  tag: string;
}

export const DEFAULT_COURSE_BASE_FILTERS: CourseBaseFilterState = {
  keyword: '',
  course: '',
  mastery: 'all',
  reviewFilter: 'all',
  tag: '',
};

export interface CourseBasePreferences {
  viewMode: CourseBaseViewMode;
  sortBy: CourseBaseSortField;
  sortOrder: CourseBaseSortOrder;
  groupByCourse: boolean;
  collapsedGroups: string[];
  activeCustomPropKey: string;
}

export const DEFAULT_COURSE_BASE_PREFERENCES: CourseBasePreferences = {
  viewMode: 'table',
  sortBy: 'updatedAt',
  sortOrder: 'desc',
  groupByCourse: false,
  collapsedGroups: [],
  activeCustomPropKey: '',
};

export interface CourseBasePropPatch {
  course?: string;
  chapter?: string;
  mastery?: MasteryState | '';
  reviewDate?: string;
  customProps?: Record<string, string | null>;
}

export interface CourseBaseRow {
  node: DstuNode;
  id: string;
  name: string;
  course: string;
  chapter: string;
  mastery?: MasteryState;
  effectiveMastery: MasteryState;
  reviewDate?: string;
  reviewBucket: CourseBaseReviewBucket;
  tags: string[];
  customProps: Record<string, string>;
  rawProps: Record<string, unknown>;
  updatedAt: number;
}

export interface CourseBaseFacets {
  courses: string[];
  hasUncategorizedCourse: boolean;
  tags: string[];
  customPropKeys: string[];
}

export interface CourseBaseCourseGroup {
  groupKey: string;
  course: string;
  isUncategorized: boolean;
  rows: CourseBaseRow[];
  masteredCount: number;
}

export interface CourseBaseSummary {
  totalCount: number;
  courseCount: number;
  masteredCount: number;
  masteredPercent: number;
  dueTodayOrOverdueCount: number;
  overdueCount: number;
  todayCount: number;
  upcomingCount: number;
  unscheduledCount: number;
}

const MASTERY_SORT_RANK: Record<MasteryState, number> = {
  unstarted: 0,
  learning: 1,
  'needs-review': 2,
  mastered: 3,
};

export function buildCourseBaseStorageKey(scopeId = 'default'): string {
  const normalized = scopeId.trim() || 'default';
  return `${COURSE_BASE_PREFS_STORAGE_PREFIX}:${normalized}`;
}

function isValidViewMode(raw: unknown): raw is CourseBaseViewMode {
  return raw === 'table' || raw === 'kanban' || raw === 'review';
}

function isValidSortField(raw: unknown): raw is CourseBaseSortField {
  if (typeof raw !== 'string') return false;
  if (
    raw === 'name' ||
    raw === 'course' ||
    raw === 'chapter' ||
    raw === 'mastery' ||
    raw === 'reviewDate' ||
    raw === 'updatedAt'
  ) {
    return true;
  }
  return raw.startsWith('prop:') && raw.length > 5 && raw.length <= 70;
}

export function loadCourseBasePreferences(scopeId = 'default'): CourseBasePreferences {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_COURSE_BASE_PREFERENCES };
    const raw = localStorage.getItem(buildCourseBaseStorageKey(scopeId));
    if (!raw) return { ...DEFAULT_COURSE_BASE_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<Record<keyof CourseBasePreferences, unknown>>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_COURSE_BASE_PREFERENCES };

    return {
      viewMode: isValidViewMode(parsed.viewMode)
        ? parsed.viewMode
        : DEFAULT_COURSE_BASE_PREFERENCES.viewMode,
      sortBy: isValidSortField(parsed.sortBy)
        ? parsed.sortBy
        : DEFAULT_COURSE_BASE_PREFERENCES.sortBy,
      sortOrder: parsed.sortOrder === 'asc' || parsed.sortOrder === 'desc'
        ? parsed.sortOrder
        : DEFAULT_COURSE_BASE_PREFERENCES.sortOrder,
      groupByCourse: typeof parsed.groupByCourse === 'boolean'
        ? parsed.groupByCourse
        : DEFAULT_COURSE_BASE_PREFERENCES.groupByCourse,
      collapsedGroups: Array.isArray(parsed.collapsedGroups)
        ? parsed.collapsedGroups.filter((item): item is string => typeof item === 'string').slice(0, 128)
        : [],
      activeCustomPropKey: typeof parsed.activeCustomPropKey === 'string'
        ? parsed.activeCustomPropKey.trim().slice(0, 64)
        : '',
    };
  } catch {
    return { ...DEFAULT_COURSE_BASE_PREFERENCES };
  }
}

export function saveCourseBasePreferences(
  prefs: CourseBasePreferences,
  scopeId = 'default',
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(buildCourseBaseStorageKey(scopeId), JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode restrictions without breaking view transitions.
  }
}

export function classifyReviewBucket(
  reviewDate: string | undefined,
  mastery: MasteryState | undefined,
  now = new Date(),
): CourseBaseReviewBucket {
  if (!reviewDate || !isCalendarDate(reviewDate)) {
    return mastery === 'mastered' ? 'later' : 'unscheduled';
  }
  const today = localCalendarDate(now);
  if (reviewDate < today) return 'overdue';
  if (reviewDate === today) return 'today';
  const through7d = addLocalCalendarDays(now, 7);
  if (reviewDate <= through7d) return 'upcoming';
  return 'later';
}

// Keep snapshot invalidation alongside the fields used for projection and navigation.
export function sameCourseBaseSource(left: DstuNode, right: DstuNode): boolean {
  return left.id === right.id
    && left.type === right.type
    && left.name === right.name
    && left.path === right.path
    && left.updatedAt === right.updatedAt
    && sameNoteLearningMetadata(left.metadata, right.metadata);
}

export function projectCourseBaseRows(
  nodes: readonly DstuNode[],
  now = new Date(),
): CourseBaseRow[] {
  const rows: CourseBaseRow[] = [];
  for (const node of nodes) {
    if (node.type !== 'note') continue;
    const rawProps = learningPropsFromMetadata(node.metadata);
    const learning = readNoteLearningProps(rawProps);
    const { userTags } = splitNoteTags(Array.isArray(node.metadata?.tags) ? node.metadata.tags : []);
    const customProps = extractUserCustomProps(rawProps);

    rows.push({
      node,
      id: node.id,
      name: node.name,
      course: learning.course?.trim() ?? '',
      chapter: learning.chapter?.trim() ?? '',
      mastery: learning.mastery,
      effectiveMastery: learning.mastery ?? 'unstarted',
      reviewDate: learning.reviewDate,
      reviewBucket: classifyReviewBucket(learning.reviewDate, learning.mastery, now),
      tags: userTags,
      customProps,
      rawProps,
      updatedAt: Number.isFinite(node.updatedAt) ? node.updatedAt : 0,
    });
  }
  return rows;
}

export function collectCourseBaseFacets(
  rows: readonly CourseBaseRow[],
  locale?: string,
): CourseBaseFacets {
  const courses = new Set<string>();
  const tags = new Set<string>();
  const customPropKeys = new Set<string>();
  let hasUncategorizedCourse = false;

  for (const row of rows) {
    if (row.course) courses.add(row.course);
    else hasUncategorizedCourse = true;
    for (const tag of row.tags) tags.add(tag);
    for (const key of Object.keys(row.customProps)) customPropKeys.add(key);
  }

  const sortStrings = (items: Iterable<string>) =>
    [...items].sort((a, b) => a.localeCompare(b, locale, { numeric: true, sensitivity: 'base' }));

  return {
    courses: sortStrings(courses),
    hasUncategorizedCourse,
    tags: sortStrings(tags),
    customPropKeys: sortStrings(customPropKeys),
  };
}

export function hasActiveCourseBaseFilters(filters: CourseBaseFilterState): boolean {
  return (
    filters.keyword.trim().length > 0 ||
    filters.course !== '' ||
    filters.mastery !== 'all' ||
    filters.reviewFilter !== 'all' ||
    filters.tag !== ''
  );
}

export function filterCourseBaseRows(
  rows: readonly CourseBaseRow[],
  filters: CourseBaseFilterState,
): CourseBaseRow[] {
  const keyword = filters.keyword.trim().toLowerCase();

  return rows.filter((row) => {
    if (filters.course === UNCATEGORIZED_COURSE_VALUE) {
      if (row.course !== '') return false;
    } else if (filters.course !== '' && row.course !== filters.course) {
      return false;
    }

    if (filters.mastery === 'unset') {
      if (row.mastery !== undefined) return false;
    } else if (filters.mastery !== 'all' && row.effectiveMastery !== filters.mastery) {
      return false;
    }

    if (filters.reviewFilter !== 'all') {
      if (filters.reviewFilter === 'due-today-or-overdue') {
        if (row.reviewBucket !== 'overdue' && row.reviewBucket !== 'today') return false;
      } else if (filters.reviewFilter === 'overdue') {
        if (row.reviewBucket !== 'overdue') return false;
      } else if (filters.reviewFilter === 'today') {
        if (row.reviewBucket !== 'today') return false;
      } else if (filters.reviewFilter === 'upcoming-7d') {
        if (row.reviewBucket !== 'upcoming') return false;
      } else if (filters.reviewFilter === 'unscheduled') {
        if (row.reviewBucket !== 'unscheduled') return false;
      }
    }

    if (filters.tag !== '' && !row.tags.includes(filters.tag)) {
      return false;
    }

    if (keyword) {
      const matchesTitle = row.name.toLowerCase().includes(keyword);
      const matchesCourse = row.course.toLowerCase().includes(keyword);
      const matchesChapter = row.chapter.toLowerCase().includes(keyword);
      const matchesTag = row.tags.some((tag) => tag.toLowerCase().includes(keyword));
      const matchesCustom = Object.entries(row.customProps).some(
        ([k, v]) => k.toLowerCase().includes(keyword) || v.toLowerCase().includes(keyword),
      );
      if (!matchesTitle && !matchesCourse && !matchesChapter && !matchesTag && !matchesCustom) {
        return false;
      }
    }

    return true;
  });
}

function compareEmptyLastStrings(
  left: string,
  right: string,
  direction: CourseBaseSortOrder,
  locale?: string,
): number {
  if (!left && !right) return 0;
  if (!left) return 1;
  if (!right) return -1;
  const cmp = left.localeCompare(right, locale, { numeric: true, sensitivity: 'base' });
  return direction === 'asc' ? cmp : -cmp;
}

export function sortCourseBaseRows(
  rows: readonly CourseBaseRow[],
  sortBy: CourseBaseSortField,
  sortOrder: CourseBaseSortOrder,
  locale?: string,
): CourseBaseRow[] {
  const dir = sortOrder === 'asc' ? 1 : -1;

  return [...rows].sort((a, b) => {
    let primary = 0;

    if (sortBy === 'name') {
      primary = a.name.localeCompare(b.name, locale, { numeric: true, sensitivity: 'base' }) * dir;
    } else if (sortBy === 'course') {
      primary = compareEmptyLastStrings(a.course, b.course, sortOrder, locale);
    } else if (sortBy === 'chapter') {
      primary = compareEmptyLastStrings(a.chapter, b.chapter, sortOrder, locale);
    } else if (sortBy === 'mastery') {
      const rankA = a.mastery ? MASTERY_SORT_RANK[a.mastery] : -1;
      const rankB = b.mastery ? MASTERY_SORT_RANK[b.mastery] : -1;
      if (rankA === -1 && rankB === -1) primary = 0;
      else if (rankA === -1) primary = 1;
      else if (rankB === -1) primary = -1;
      else primary = (rankA - rankB) * dir;
    } else if (sortBy === 'reviewDate') {
      primary = compareEmptyLastStrings(a.reviewDate ?? '', b.reviewDate ?? '', sortOrder, locale);
    } else if (sortBy === 'updatedAt') {
      primary = (a.updatedAt - b.updatedAt) * dir;
    } else if (sortBy.startsWith('prop:')) {
      const propKey = sortBy.slice(5);
      primary = compareInferredNotePropValues(a.rawProps[propKey], b.rawProps[propKey], {
        direction: sortOrder,
        locale,
        emptyLast: true,
      });
    }

    if (primary !== 0) return primary;
    return a.name.localeCompare(b.name, locale, { numeric: true, sensitivity: 'base' }) || a.id.localeCompare(b.id);
  });
}

export function groupCourseBaseRowsByCourse(
  rows: readonly CourseBaseRow[],
  locale?: string,
): CourseBaseCourseGroup[] {
  const map = new Map<string, CourseBaseRow[]>();

  for (const row of rows) {
    const key = row.course || UNCATEGORIZED_COURSE_VALUE;
    const bucket = map.get(key);
    if (bucket) bucket.push(row);
    else map.set(key, [row]);
  }

  const keys = [...map.keys()].sort((left, right) => {
    if (left === UNCATEGORIZED_COURSE_VALUE) return 1;
    if (right === UNCATEGORIZED_COURSE_VALUE) return -1;
    return left.localeCompare(right, locale, { numeric: true, sensitivity: 'base' });
  });

  return keys.map((key) => {
    const groupRows = map.get(key) ?? [];
    const isUncategorized = key === UNCATEGORIZED_COURSE_VALUE;
    return {
      groupKey: key,
      course: isUncategorized ? '' : key,
      isUncategorized,
      rows: groupRows,
      masteredCount: groupRows.filter((item) => item.mastery === 'mastered').length,
    };
  });
}

export function buildMasteryKanbanColumns(
  rows: readonly CourseBaseRow[],
): Record<MasteryState, CourseBaseRow[]> {
  const columns: Record<MasteryState, CourseBaseRow[]> = {
    unstarted: [],
    learning: [],
    'needs-review': [],
    mastered: [],
  };
  for (const row of rows) {
    columns[row.effectiveMastery].push(row);
  }
  return columns;
}

export function buildReviewScheduleBuckets(
  rows: readonly CourseBaseRow[],
  locale?: string,
): Record<ActiveReviewBucketKey, CourseBaseRow[]> {
  const buckets: Record<ActiveReviewBucketKey, CourseBaseRow[]> = {
    overdue: [],
    today: [],
    upcoming: [],
    unscheduled: [],
  };

  for (const row of rows) {
    if (row.reviewBucket === 'later') continue;
    buckets[row.reviewBucket].push(row);
  }

  const byDateAsc = (a: CourseBaseRow, b: CourseBaseRow) =>
    (a.reviewDate ?? '').localeCompare(b.reviewDate ?? '') ||
    a.name.localeCompare(b.name, locale, { numeric: true, sensitivity: 'base' });

  buckets.overdue.sort(byDateAsc);
  buckets.today.sort(byDateAsc);
  buckets.upcoming.sort(byDateAsc);
  buckets.unscheduled.sort(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      a.name.localeCompare(b.name, locale, { numeric: true, sensitivity: 'base' }),
  );

  return buckets;
}

export function summarizeCourseBaseRows(rows: readonly CourseBaseRow[]): CourseBaseSummary {
  const courses = new Set<string>();
  let masteredCount = 0;
  let overdueCount = 0;
  let todayCount = 0;
  let upcomingCount = 0;
  let unscheduledCount = 0;

  for (const row of rows) {
    if (row.course) courses.add(row.course);
    if (row.mastery === 'mastered') masteredCount += 1;
    if (row.reviewBucket === 'overdue') overdueCount += 1;
    else if (row.reviewBucket === 'today') todayCount += 1;
    else if (row.reviewBucket === 'upcoming') upcomingCount += 1;
    else if (row.reviewBucket === 'unscheduled') unscheduledCount += 1;
  }

  const totalCount = rows.length;
  return {
    totalCount,
    courseCount: courses.size,
    masteredCount,
    masteredPercent: totalCount > 0 ? Math.round((masteredCount / totalCount) * 100) : 0,
    dueTodayOrOverdueCount: overdueCount + todayCount,
    overdueCount,
    todayCount,
    upcomingCount,
    unscheduledCount,
  };
}

export function buildReviewCheckinPatch(
  row: Pick<CourseBaseRow, 'mastery'>,
  days: CourseBaseReviewInterval | null,
  now = new Date(),
): CourseBasePropPatch {
  if (days === null) {
    return {
      reviewDate: '',
      mastery: 'mastered',
    };
  }
  const nextDate = addLocalCalendarDays(now, days);
  const promoteToLearning = !row.mastery || row.mastery === 'unstarted';
  return {
    reviewDate: nextDate,
    ...(promoteToLearning ? { mastery: 'learning' } : {}),
  };
}

export function applyCourseBasePropPatch(
  currentProps: Record<string, unknown>,
  patch: CourseBasePropPatch,
): Record<string, unknown> {
  const learningChanges: Partial<Record<LearningField, string>> = {};
  if (patch.course !== undefined) learningChanges.course = patch.course.trim();
  if (patch.chapter !== undefined) learningChanges.chapter = patch.chapter.trim();
  if (patch.mastery !== undefined) learningChanges.mastery = patch.mastery;
  if (patch.reviewDate !== undefined) learningChanges.reviewDate = patch.reviewDate.trim();

  let next =
    Object.keys(learningChanges).length > 0
      ? updateNoteLearningProps(currentProps, learningChanges)
      : { ...currentProps };

  if (patch.customProps) {
    next = { ...next };
    for (const [rawKey, rawVal] of Object.entries(patch.customProps)) {
      const key = rawKey.trim();
      if (!key) continue;
      if (rawVal === null || rawVal === '') {
        delete next[key];
      } else {
        next[key] = rawVal;
      }
    }
  }
  return next;
}

/** Default CAS writer for hosts that persist course base edits straight through DSTU. */
export async function persistCourseBaseNoteProps(
  node: DstuNode,
  patch: CourseBasePropPatch,
): Promise<DstuNode> {
  const fresh = await dstu.get(node.path);
  if (!fresh.ok || !fresh.value) {
    throw new Error(
      fresh.ok
        ? i18n.t('notes:learning.errors.identity_changed', { defaultValue: '笔记身份已变化，请重新打开笔记。' })
        : fresh.error.toUserMessage(),
    );
  }
  const nextProps = applyCourseBasePropPatch(
    learningPropsFromMetadata(fresh.value.metadata),
    patch,
  );
  const version = updatedAtToVersionToken(fresh.value.updatedAt);
  if (!version) {
    throw new Error(
      i18n.t('notes:learning.errors.version_unavailable', { defaultValue: '无法确认笔记版本，请重新读取后重试。' }),
    );
  }
  const saved = await dstu.setMetadata(fresh.value.path, { props: nextProps }, version);
  if (!saved.ok) {
    throw new Error(saved.error.toUserMessage());
  }
  const reloaded = await dstu.get(fresh.value.path);
  if (!reloaded.ok || !reloaded.value) {
    return {
      ...fresh.value,
      metadata: { ...fresh.value.metadata, props: nextProps },
    };
  }
  return reloaded.value;
}
