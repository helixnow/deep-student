import i18n from '@/i18n';
import {
  COLUMNS_CLOSE,
  COLUMN_CLOSE,
  COLUMN_OPEN,
  columnsOpen,
  parseColumnsOpen,
} from '@/components/crepe/plugins/columns/format';
import {
  LEARNING_PROP_KEYS,
  updateNoteLearningProps,
  type LearningField,
  type NoteLearningProps,
} from './noteLearningProps';

export type NoteTemplateId =
  | 'lecture'
  | 'mistake'
  | 'exam'
  | 'daily-study'
  | 'meeting'
  | 'reading'
  | 'weekly'
  | 'cornell'
  | 'literature'
  | `personal:${string}`;

export interface NoteTemplate {
  id: NoteTemplateId;
  title: string;
  /** 模板卡片上的一句话摘要（内联面板预览用） */
  summary: string;
  markdown: string;
  learningPreset?: NoteLearningProps;
}

/**
 * 模板变量：应用模板时替换 `{{date}}` / `{{time}}` / `{{title}}`。
 * 未提供的变量回退为本地化的当前日期/时间与空标题，
 * 保证应用后不会残留 `{{…}}` 占位符。
 */
export interface NoteTemplateVariables {
  /** 替换 `{{date}}`；缺省为本地化的当天日期 */
  date?: string;
  /** 替换 `{{time}}`；缺省为本地化的当前时间（时:分） */
  time?: string;
  /** 替换 `{{title}}`；缺省为空字符串 */
  title?: string;
  /** 缺省日期/时间渲染所用 BCP-47 locale（如 `zh-CN`） */
  locale?: string;
  /** 时钟来源覆盖（测试用） */
  now?: Date;
}

function buildCornellTemplateMarkdown(labels: {
  cues: string;
  notes: string;
  summary: string;
}): string {
  return `${[
    '> {{date}}',
    columnsOpen('cornell'),
    COLUMN_OPEN,
    `## ${labels.cues}`,
    '- ',
    COLUMN_CLOSE,
    COLUMN_OPEN,
    `## ${labels.notes}`,
    '- ',
    COLUMN_CLOSE,
    COLUMNS_CLOSE,
    `## ${labels.summary}`,
  ].join('\n\n')}\n\n`;
}

const ZH_NOTE_TEMPLATES: readonly NoteTemplate[] = [
  {
    id: 'lecture',
    title: '听课笔记',
    summary: '目标、核心概念、例题推导与课后问题',
    markdown: '> {{date}}\n\n## 本节目标\n\n- \n\n## 核心概念\n\n\n## 例题与推导\n\n\n## 课后问题\n\n- [ ] ',
  },
  {
    id: 'mistake',
    title: '错题复盘',
    summary: '原题、错因分析与同类题提醒',
    markdown: '> {{date}}\n\n## 原题\n\n\n## 我的解法\n\n\n## 错因\n\n- \n\n## 正确思路\n\n\n## 同类提醒\n\n- [ ] ',
  },
  {
    id: 'exam',
    title: '应试整理',
    summary: '考查范围、高频考点与考前速记',
    markdown: '> {{date}}\n\n## 考查范围\n\n- \n\n## 高频考点\n\n- \n\n## 易错清单\n\n- [ ] \n\n## 时间分配\n\n\n## 考前速记\n\n',
  },
  {
    id: 'daily-study',
    title: '每日学习日志',
    summary: '今日重点、课程推进、卡点问题与晚间复盘',
    markdown: '# {{title}}\n\n> {{date}}\n\n## 今日重点\n\n- [ ] \n\n## 课程与推进记录\n\n- \n\n## 疑问与卡点\n\n- [ ] \n\n## 今日复盘与明日衔接\n\n',
  },
  {
    id: 'meeting',
    title: '会议记录',
    summary: '参会人、讨论要点、决议与行动项',
    markdown: '# {{title}}\n\n> {{date}} {{time}}\n\n## 参会人\n\n- \n\n## 议程\n\n1. \n\n## 讨论要点\n\n\n## 决议\n\n- \n\n## 行动项\n\n- [ ] ',
  },
  {
    id: 'reading',
    title: '读书笔记',
    summary: '核心观点、精彩摘录与个人思考',
    markdown: '# {{title}}\n\n> {{date}}\n\n## 书籍信息\n\n- 作者：\n- 章节：\n\n## 核心观点\n\n- \n\n## 精彩摘录\n\n> \n\n## 我的思考\n\n\n## 行动启发\n\n- [ ] ',
  },
  {
    id: 'weekly',
    title: '周计划',
    summary: '本周目标、重点任务与周末复盘',
    markdown: '> {{date}}\n\n## 本周目标\n\n- [ ] \n\n## 重点任务\n\n1. \n\n## 每日安排\n\n- 周一：\n- 周二：\n- 周三：\n- 周四：\n- 周五：\n- 周末：\n\n## 周末复盘\n\n',
  },
  {
    id: 'cornell',
    title: '康奈尔笔记',
    summary: '左栏线索提问、右栏课堂详记与底部通栏总结',
    markdown: buildCornellTemplateMarkdown({
      cues: '线索（Cues）',
      notes: '笔记（Notes）',
      summary: '总结（Summary）',
    }),
  },
  {
    id: 'literature',
    title: '文献笔记',
    summary: '文献信息、研究问题、方法与结论',
    markdown: '# {{title}}\n\n> {{date}}\n\n## 文献信息\n\n- 标题：\n- 作者：\n- 来源 / DOI：\n- 年份：\n\n## 研究问题\n\n\n## 方法\n\n\n## 关键结论\n\n- \n\n## 局限与疑问\n\n- \n\n## 与我的研究关联\n\n',
  },
] as const;

const EN_NOTE_TEMPLATES: readonly NoteTemplate[] = [
  {
    id: 'lecture',
    title: 'Lecture notes',
    summary: 'Goals, core concepts, derivations, follow-ups',
    markdown: '> {{date}}\n\n## Learning goals\n\n- \n\n## Core concepts\n\n\n## Examples and derivations\n\n\n## Follow-up questions\n\n- [ ] ',
  },
  {
    id: 'mistake',
    title: 'Mistake review',
    summary: 'Original problem, root cause, reminders',
    markdown: '> {{date}}\n\n## Original problem\n\n\n## My approach\n\n\n## Root cause\n\n- \n\n## Correct approach\n\n\n## Reminder for similar problems\n\n- [ ] ',
  },
  {
    id: 'exam',
    title: 'Exam review',
    summary: 'Scope, high-frequency topics, final review',
    markdown: '> {{date}}\n\n## Scope\n\n- \n\n## High-frequency topics\n\n- \n\n## Common mistakes\n\n- [ ] \n\n## Time allocation\n\n\n## Final review\n\n',
  },
  {
    id: 'daily-study',
    title: 'Daily study log',
    summary: 'Focus goals, course progress, blockers, reflection',
    markdown: '# {{title}}\n\n> {{date}}\n\n## Focus today\n\n- [ ] \n\n## Course progress\n\n- \n\n## Questions and blockers\n\n- [ ] \n\n## Reflection and next steps\n\n',
  },
  {
    id: 'meeting',
    title: 'Meeting notes',
    summary: 'Attendees, discussion, decisions, actions',
    markdown: '# {{title}}\n\n> {{date}} {{time}}\n\n## Attendees\n\n- \n\n## Agenda\n\n1. \n\n## Discussion\n\n\n## Decisions\n\n- \n\n## Action items\n\n- [ ] ',
  },
  {
    id: 'reading',
    title: 'Reading notes',
    summary: 'Key ideas, highlights, personal thoughts',
    markdown: '# {{title}}\n\n> {{date}}\n\n## Book info\n\n- Author: \n- Chapter: \n\n## Key ideas\n\n- \n\n## Highlights\n\n> \n\n## My thoughts\n\n\n## Takeaways\n\n- [ ] ',
  },
  {
    id: 'weekly',
    title: 'Weekly plan',
    summary: 'Weekly goals, focus tasks, retrospective',
    markdown: '> {{date}}\n\n## Goals this week\n\n- [ ] \n\n## Focus tasks\n\n1. \n\n## Daily schedule\n\n- Mon: \n- Tue: \n- Wed: \n- Thu: \n- Fri: \n- Weekend: \n\n## Retrospective\n\n',
  },
  {
    id: 'cornell',
    title: 'Cornell notes',
    summary: 'Two-column cues and lecture notes with full-width summary',
    markdown: buildCornellTemplateMarkdown({
      cues: 'Cues',
      notes: 'Notes',
      summary: 'Summary',
    }),
  },
  {
    id: 'literature',
    title: 'Literature notes',
    summary: 'Source info, question, method, findings',
    markdown: '# {{title}}\n\n> {{date}}\n\n## Source\n\n- Title: \n- Authors: \n- Venue / DOI: \n- Year: \n\n## Research question\n\n\n## Method\n\n\n## Key findings\n\n- \n\n## Limitations and questions\n\n- \n\n## Relevance to my work\n\n',
  },
] as const;

export function getNoteTemplates(language?: string): readonly NoteTemplate[] {
  return language?.toLowerCase().startsWith('zh') ? ZH_NOTE_TEMPLATES : EN_NOTE_TEMPLATES;
}

export function getNoteTemplateById(
  id: NoteTemplateId,
  language?: string,
): NoteTemplate | undefined {
  return getNoteTemplates(language).find((item) => item.id === id);
}

/** Detect whether a Markdown body contains root-level `ds-columns` layout directives. */
export function containsColumnsMarkdown(markdown: string): boolean {
  let inFence: { char: string; len: number } | null = null;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const seq = fenceMatch[1];
      if (!inFence) {
        inFence = { char: seq[0], len: seq.length };
      } else if (seq[0] === inFence.char && seq.length >= inFence.len && trimmed === seq) {
        inFence = null;
      }
      continue;
    }
    if (!inFence && parseColumnsOpen(trimmed) !== null) {
      return true;
    }
  }
  return false;
}

/**
 * Strip `ds-columns` wrapper directives outside fenced code blocks into linear Markdown.
 * Used when applying a multi-column template onto a legacy page where `ds-columns-v1` is not enabled.
 */
export function flattenColumnsMarkdown(markdown: string): string {
  const lines = markdown.split('\n');
  const kept: string[] = [];
  let inFence: { char: string; len: number } | null = null;

  for (const line of lines) {
    const trimmed = line.replace(/\r$/, '').trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const seq = fenceMatch[1];
      if (!inFence) {
        inFence = { char: seq[0], len: seq.length };
      } else if (seq[0] === inFence.char && seq.length >= inFence.len && trimmed === seq) {
        inFence = null;
      }
      kept.push(line);
      continue;
    }
    if (
      !inFence &&
      (parseColumnsOpen(trimmed) !== null ||
        trimmed === COLUMN_OPEN ||
        trimmed === COLUMN_CLOSE ||
        trimmed === COLUMNS_CLOSE)
    ) {
      continue;
    }
    kept.push(line);
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n');
}

function formatDefaultDate(locale: string | undefined, now: Date): string {
  try {
    return now.toLocaleDateString(locale || undefined, { year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return now.toLocaleDateString();
  }
}

function formatDefaultTime(locale: string | undefined, now: Date): string {
  try {
    return now.toLocaleTimeString(locale || undefined, { hour: '2-digit', minute: '2-digit' });
  } catch {
    return now.toLocaleTimeString();
  }
}

/** 只替换模板正文中的已知变量；用户已有笔记内容不做任何替换。 */
export function renderNoteTemplate(
  templateMarkdown: string,
  variables: NoteTemplateVariables = {},
): string {
  const now = variables.now ?? new Date();
  const values: Record<'date' | 'time' | 'title', string> = {
    date: variables.date ?? formatDefaultDate(variables.locale, now),
    time: variables.time ?? formatDefaultTime(variables.locale, now),
    title: variables.title ?? '',
  };
  return normalizeEmptyTaskItems(templateMarkdown.replace(
    /\{\{\s*(date|time|title)\s*\}\}/g,
    (_match, key: 'date' | 'time' | 'title') => values[key],
  ));
}

/**
 * GFM 不把无文字的 `- [ ]` 识别为任务项（会渲染成字面「[ ]」）。模板里的空待办
 * 补成与编辑器自身序列化一致的 `- [ ] <br />`，应用后即为真正的空复选框。
 */
export function normalizeEmptyTaskItems(markdown: string): string {
  return markdown.replace(/^(\s*[-*+] \[[ xX]\])[ \t]*$/gm, '$1 <br />');
}

export function applyNoteTemplate(
  currentMarkdown: string,
  templateMarkdown: string,
  variables?: NoteTemplateVariables,
  mode: 'append' | 'replace' = 'append',
): string {
  const template = renderNoteTemplate(templateMarkdown, variables).trim();
  if (!template) return currentMarkdown;
  if (mode === 'replace') return `${template}\n`;
  if (!currentMarkdown.trim()) return `${template}\n`;
  const separator = currentMarkdown.endsWith('\n') ? '\n---\n\n' : '\n\n---\n\n';
  return `${currentMarkdown}${separator}${template}\n`;
}

/** Host integration seam: snapshot must contain the full document, including unsaved edits. */
export interface NoteTemplateDocument {
  noteId: string;
  revision: number;
  markdown: string;
}

export interface NoteTemplateDocumentHost {
  getDocument: () => NoteTemplateDocument;
  /** Must enforce the supplied baseline and persist through the normal editor save path. */
  replaceDocument: (markdown: string, baseline: NoteTemplateDocument) => Promise<NoteTemplateDocument | boolean | void>;
  /** Capture the editor's remembered selection before panel inputs take focus. Positions are host-native. */
  getInsertionPoint?: () => { from: number; to: number };
  /** Insert at the captured position, enforcing baseline and using the normal save path. */
  insertDocument?: (markdown: string, baseline: NoteTemplateDocument, position: { from: number; to: number }) => Promise<NoteTemplateDocument | boolean | void>;
  /** Optional capability opt-in hook before writing `ds-columns` into an existing legacy note. */
  ensureColumnsCapability?: () => Promise<boolean>;
  variables?: NoteTemplateVariables;
}

/** Optional metadata host, independent of the document revision/save channel. */
export interface NoteTemplateLearningPropsHost {
  getProps: () => { noteId: string; props: Record<string, unknown> };
  saveProps: (next: Record<string, unknown>, baseline: { noteId: string; props: Record<string, unknown> }) => Promise<void>;
}

export function fillUnsetTemplateLearningProps(props: Record<string, unknown>, preset: NoteLearningProps): Record<string, unknown> {
  const changes: Partial<Record<LearningField, string>> = {};
  for (const field of Object.keys(preset) as LearningField[]) {
    if (!Object.keys(props).some((key) => key.trim().toLowerCase() === LEARNING_PROP_KEYS[field])) changes[field] = preset[field];
  }
  return updateNoteLearningProps(props, changes);
}

function isUnmutatedBaseline(host: NoteTemplateDocumentHost, baseline: NoteTemplateDocument): boolean {
  try {
    const live = host.getDocument();
    return live.noteId === baseline.noteId
      && live.revision === baseline.revision
      && live.markdown === baseline.markdown;
  } catch {
    return false;
  }
}

export type NoteTemplateApplyMode = 'insert' | 'append' | 'replace';
/** All three operations consume the exact preview text, not a newly rendered template. */
export async function applyPreviewedNoteTemplate(
  host: NoteTemplateDocumentHost, baseline: NoteTemplateDocument, rendered: string,
  mode: NoteTemplateApplyMode, position?: { from: number; to: number },
): Promise<void> {
  const current = host.getDocument();
  if (current.noteId !== baseline.noteId || current.revision !== baseline.revision || current.markdown !== baseline.markdown) {
    throw new Error(i18n.t('notes:personalTemplates.errors.note_changed'));
  }
  if (!rendered.trim()) throw new Error(i18n.t('notes:personalTemplates.errors.empty_body'));

  const hasColumns = containsColumnsMarkdown(rendered);
  let effectiveRendered = rendered;
  if (hasColumns && host.ensureColumnsCapability) {
    const granted = await host.ensureColumnsCapability();
    if (!granted) effectiveRendered = flattenColumnsMarkdown(rendered);
  }

  if (mode === 'insert') {
    if (!host.insertDocument || !position) throw new Error(i18n.t('notes:personalTemplates.errors.no_selection', { defaultValue: '请先在编辑器中选择插入位置，再重新预览。' }));
    try {
      const inserted = await host.insertDocument(effectiveRendered, baseline, position);
      if (inserted === false) throw new Error(i18n.t('notes:personalTemplates.errors.not_applied'));
      return;
    } catch (error) {
      if (hasColumns && effectiveRendered === rendered && isUnmutatedBaseline(host, baseline)) {
        const fallback = flattenColumnsMarkdown(rendered);
        if (await host.insertDocument(fallback, baseline, position) === false) {
          throw new Error(i18n.t('notes:personalTemplates.errors.not_applied'));
        }
        return;
      }
      throw error;
    }
  }

  const composeBody = (body: string) => {
    const text = body.trim();
    return mode === 'replace' || !baseline.markdown.trim()
      ? `${text}\n`
      : `${baseline.markdown}${baseline.markdown.endsWith('\n') ? '\n---\n\n' : '\n\n---\n\n'}${text}\n`;
  };

  // Do not re-render {{variables}} here: the preview may contain literal user-authored tokens.
  try {
    if (await host.replaceDocument(composeBody(effectiveRendered), baseline) === false) {
      throw new Error(i18n.t('notes:personalTemplates.errors.not_applied'));
    }
  } catch (error) {
    if (hasColumns && effectiveRendered === rendered && isUnmutatedBaseline(host, baseline)) {
      const fallback = flattenColumnsMarkdown(rendered);
      if (await host.replaceDocument(composeBody(fallback), baseline) === false) {
        throw new Error(i18n.t('notes:personalTemplates.errors.not_applied'));
      }
      return;
    }
    throw error;
  }
}

/** Previewed replacement fails closed after editing or switching notes. */
export async function replaceWithNoteTemplate(
  host: NoteTemplateDocumentHost,
  baseline: NoteTemplateDocument,
  renderedMarkdown: string,
): Promise<void> {
  const current = host.getDocument();
  if (current.noteId !== baseline.noteId || current.revision !== baseline.revision || current.markdown !== baseline.markdown) {
    throw new Error(i18n.t('notes:personalTemplates.errors.note_changed'));
  }
  if (!renderedMarkdown.trim()) throw new Error(i18n.t('notes:personalTemplates.errors.empty_body'));

  const hasColumns = containsColumnsMarkdown(renderedMarkdown);
  let effective = renderedMarkdown;
  if (hasColumns && host.ensureColumnsCapability) {
    const granted = await host.ensureColumnsCapability();
    if (!granted) effective = flattenColumnsMarkdown(renderedMarkdown);
  }

  try {
    const result = await host.replaceDocument(effective, baseline);
    if (result === false) throw new Error(i18n.t('notes:personalTemplates.errors.not_applied'));
  } catch (error) {
    if (hasColumns && effective === renderedMarkdown && isUnmutatedBaseline(host, baseline)) {
      const fallback = flattenColumnsMarkdown(renderedMarkdown);
      const result = await host.replaceDocument(fallback, baseline);
      if (result === false) throw new Error(i18n.t('notes:personalTemplates.errors.not_applied'));
      return;
    }
    throw error;
  }
}
