/**
 * 记忆系统文件夹的显示名本地化（仅显示层）。
 *
 * 记忆服务（src-tauri/src/memory/**）以固定中文标题在 VFS `folders` 表中建目录：
 * 根目录「记忆」（config.rs DEFAULT_FOLDER_TITLE）、种子分类（category_manager.rs
 * SEED_CATEGORIES）、提取提示词/技能里的标准分类路径（auto_extractor.rs、
 * vfs-memory.ts、dstu-memory-orchestrator.ts）、每日学习日志（daily_log.rs）与
 * 画像目录 `__system__`（learner_profile.rs）。智能体工具按这些中文路径段寻址，
 * 所以**存储名不能改**；这里只在 UI 渲染时把已知系统名映射成当前语言的标签。
 *
 * 模型自由命名的子目录（提示词允许"使用新的分类路径"）不在映射表内，原样显示。
 * 只有位于记忆根目录之内的文件夹才做映射，避免误译用户自建的同名普通文件夹。
 * 重命名等编辑入口必须继续使用存储名。
 */
import type { TFunction } from 'i18next';
import { isInternalMemoryVfsName, isInternalMemoryVfsNode } from '@/dstu/naming';
import { groupCache } from '@/shared/study-space/groupCache';
import type { MemoryScopeBinding } from '@/api/memoryApi';

export { isInternalMemoryVfsName, isInternalMemoryVfsNode };

/** 记忆根目录默认标题（与 config.rs DEFAULT_FOLDER_TITLE 一致） */
export const MEMORY_ROOT_DEFAULT_TITLE = '记忆';

/** 附件根目录默认标题（与 host attachment-config.ts DEFAULT_ATTACHMENT_FOLDER_TITLE 一致） */
export const ATTACHMENT_ROOT_DEFAULT_TITLE = '附件';

/** 附件根目录显示名 i18n 键 */
export const ATTACHMENT_FOLDER_LABEL_KEY = 'learningHub:systemFolders.attachments';

/** 系统定义的记忆文件夹存储名 → i18n 键（learningHub:memoryFolders.*） */
const MEMORY_FOLDER_LABEL_KEYS: Readonly<Record<string, string>> = {
  [MEMORY_ROOT_DEFAULT_TITLE]: 'root',
  偏好: 'preferences',
  个人背景: 'personalBackground',
  工作环境: 'workEnvironment',
  经历: 'experience',
  学科状态: 'subjectStatus',
  时间节点: 'keyDates',
  项目: 'projects',
  学习日志: 'studyLog',
  __system__: 'system',
};

/** 系统定义的记忆文件夹存储名列表（测试/文档用） */
export const MEMORY_SYSTEM_FOLDER_TITLES: readonly string[] = Object.keys(MEMORY_FOLDER_LABEL_KEYS);

/** 已知系统名 → 完整 i18n 键；非系统名返回 null */
export function getMemoryFolderLabelKey(title: string | null | undefined): string | null {
  if (!title) return null;
  const key = MEMORY_FOLDER_LABEL_KEYS[title.trim()];
  return key ? `learningHub:memoryFolders.${key}` : null;
}

const MEMORY_SUBJECT_LABELS_ZH: Readonly<Record<string, string>> = {
  global: '全局',
  general: '通用',
  math: '数学',
  mathematics: '数学',
  english: '英语',
  chinese: '语文',
  physics: '物理',
  chemistry: '化学',
  biology: '生物',
  cs: '计算机',
  computer_science: '计算机',
  coding: '编程',
  programming: '编程',
  politics: '政治',
  history: '历史',
  geography: '地理',
  economics: '经济',
  finance: '金融',
  law: '法学',
  medicine: '医学',
  psychology: '心理学',
  philosophy: '哲学',
  art: '艺术',
  music: '音乐',
  essay: '作文批改',
  writing: '写作',
  translate: '翻译',
  translation: '翻译',
  exam: '测验',
  quiz: '测验',
  ielts: '雅思',
  toefl: '托福',
  cet4: '大学英语四级',
  cet6: '大学英语六级',
  kaoyan: '考研英语',
  gaokao: '高考作文',
  gre: 'GRE',
  sat: 'SAT',
};

const MEMORY_SUBJECT_LABELS_EN: Readonly<Record<string, string>> = {
  global: 'Global',
  general: 'General',
  math: 'Math',
  mathematics: 'Math',
  english: 'English',
  chinese: 'Chinese',
  physics: 'Physics',
  chemistry: 'Chemistry',
  biology: 'Biology',
  cs: 'Computer Science',
  computer_science: 'Computer Science',
  coding: 'Coding',
  programming: 'Programming',
  politics: 'Politics',
  history: 'History',
  geography: 'Geography',
  economics: 'Economics',
  finance: 'Finance',
  law: 'Law',
  medicine: 'Medicine',
  psychology: 'Psychology',
  philosophy: 'Philosophy',
  art: 'Art',
  music: 'Music',
  essay: 'Essay grading',
  writing: 'Writing',
  translate: 'Translation',
  translation: 'Translation',
  exam: 'Quiz',
  quiz: 'Quiz',
  ielts: 'IELTS',
  toefl: 'TOEFL',
  cet4: 'CET-4',
  cet6: 'CET-6',
  kaoyan: 'Kaoyan English',
  gaokao: 'Gaokao Essay',
  gre: 'GRE',
  sat: 'SAT',
};

function humanizeSlug(slug: string, isEn: boolean): string {
  const normalized = slug.replace(/[_-]+/g, ' ').trim();
  if (!normalized) return slug;
  if (!isEn) return normalized;
  return normalized.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

/**
 * 将记忆作用域或绑定标识（如 `space:<id>`、`topic:<原样标签>`、历史 `subject:math` / `mode:essay`）
 * 转换为面向学习者的展示标签；学习空间名与学习者自定义标签保持原样，不擅自翻译或篡改大小写。
 */
export function localizeMemorySubjectLabel(
  raw: string | null | undefined,
  language?: string,
): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const isEn = (language ?? '').toLowerCase().startsWith('en');
  const dict = isEn ? MEMORY_SUBJECT_LABELS_EN : MEMORY_SUBJECT_LABELS_ZH;

  const spaceMatch = trimmed.match(/^space\s*:\s*(.+)$/i);
  if (spaceMatch) {
    const spaceId = spaceMatch[1]!.trim();
    const cached = groupCache.get(spaceId);
    if (cached?.name?.trim()) return cached.name.trim();
    return spaceId;
  }

  const verbatimMatch = trimmed.match(/^topic\s*:\s*(.+)$/i);
  if (verbatimMatch) {
    return verbatimMatch[1]!.trim();
  }

  const entityMatch = trimmed.match(/^(?:workspace|folder)\s*:\s*(.+)$/i);
  if (entityMatch) {
    return entityMatch[1]!.trim();
  }

  const prefixMatch = trimmed.match(/^(?:subject|mode)\s*:\s*(.+)$/i);
  if (prefixMatch) {
    const slug = prefixMatch[1]!.trim();
    const mapped = dict[slug.toLowerCase()];
    if (mapped) return mapped;
    // Preserve learner-entered non-ASCII or custom labels verbatim
    if ([...slug].some((ch) => ch.charCodeAt(0) > 0x7f)) return slug;
    return humanizeSlug(slug, isEn);
  }

  const direct = dict[trimmed.toLowerCase()];
  if (direct) return direct;
  return trimmed;
}

/**
 * 格式化结构化记忆绑定标签：优先使用绑定携带的真实学习空间名或学习者原样输入标签。
 */
export function formatMemoryBindingLabel(
  rawScope: string | null | undefined,
  options?: {
    binding?: MemoryScopeBinding | null;
    spaceLabelsById?: ReadonlyMap<string, string>;
    language?: string;
  },
): string {
  const explicitLabel = options?.binding?.label?.trim();
  if (explicitLabel) return explicitLabel;

  const trimmed = (rawScope ?? '').trim();
  const spaceId = options?.binding?.kind === 'space' && options.binding.id
    ? options.binding.id
    : trimmed.match(/^space\s*:\s*(.+)$/i)?.[1]?.trim() ?? null;
  if (spaceId) {
    const mappedName = options?.spaceLabelsById?.get(spaceId)?.trim() ?? groupCache.get(spaceId)?.name?.trim();
    if (mappedName) return mappedName;
  }

  return localizeMemorySubjectLabel(trimmed, options?.language);
}

/** 本地化单个记忆文件夹标题（调用方需已确认该文件夹位于记忆根目录内） */
export function localizeMemoryFolderTitle(
  title: string,
  t: TFunction,
  language?: string,
): string {
  const trimmed = title.trim();
  if (/^(?:subject|mode)\s*:/i.test(trimmed)) {
    return localizeMemorySubjectLabel(trimmed, language);
  }
  const key = getMemoryFolderLabelKey(title);
  if (!key) return title;
  return String(t(key, { defaultValue: title }));
}

/** 本地化记忆相对路径（如 `经历/学科状态` 或 `subject:math`），逐段映射，分隔符保持原样 */
export function localizeMemoryFolderPath(
  path: string,
  t: TFunction,
  language?: string,
): string {
  if (!path) return path;
  return path
    .split(/(\s*[/／]\s*)/)
    .map((part, index) => (index % 2 === 1 ? part : localizeMemoryFolderTitle(part, t, language)))
    .join('');
}

export interface MemoryRootRef {
  /** 记忆根文件夹 ID（来自 memory_get_config） */
  id?: string | null;
  /** 记忆根文件夹标题（来自 memory_get_config；缺省回退默认标题） */
  title?: string | null;
}

function rootTitleOf(root: MemoryRootRef | null | undefined): string {
  return root?.title?.trim() || MEMORY_ROOT_DEFAULT_TITLE;
}

/**
 * 根据完整层级路径（DstuNode 文件夹 path，如 `/记忆/经历`）判断是否位于记忆根目录内。
 * 仅在拿不到祖先 ID 链时使用：要求首段等于记忆根标题。
 */
export function isPathInMemoryRoot(path: string | null | undefined, root?: MemoryRootRef | null): boolean {
  if (!path) return false;
  const first = path.split('/').map((segment) => segment.trim()).find(Boolean);
  return first === rootTitleOf(root);
}

/**
 * 判断文件夹是否是记忆根目录：优先按 ID；拿不到配置或文件夹无 ID 时，
 * 仅对顶层文件夹按记忆根标题回退。
 */
export function isMemoryRootFolder(
  folder: { id?: string | null; title: string },
  root?: MemoryRootRef | null,
  options?: { topLevel?: boolean },
): boolean {
  // 合成（按路径聚合、无 VFS id）的文件夹无法按 ID 比对，回退标题判定
  if (root?.id && folder.id) return folder.id === root.id;
  return options?.topLevel !== false && folder.title.trim() === rootTitleOf(root);
}

/**
 * 本地化面包屑：从记忆根目录（含）开始的各段若为系统名则翻译。
 * 记忆根 ID 未知时，回退为"首段标题等于记忆根标题"。
 */
export function localizeMemoryBreadcrumbs<T extends { id: string; name: string }>(
  crumbs: readonly T[],
  root: MemoryRootRef | null | undefined,
  t: TFunction,
): T[] {
  let inMemory = false;
  let changed = false;
  const next = crumbs.map((crumb, index) => {
    if (!inMemory) {
      inMemory = root?.id
        ? crumb.id === root.id
        : index === 0 && crumb.name.trim() === rootTitleOf(root);
    }
    if (!inMemory) return crumb;
    const name = localizeMemoryFolderTitle(crumb.name, t);
    if (name === crumb.name) return crumb;
    changed = true;
    return { ...crumb, name };
  });
  return changed ? next : (crumbs as T[]);
}
