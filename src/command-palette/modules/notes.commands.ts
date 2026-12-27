/**
 * Notes commands shared by the legacy Learning Hub and the Workbench Notes app.
 */

import i18next from 'i18next';
import {
  CalendarCheck,
  Calculator,
  Code,
  EyeSlash,
  FileArchive,
  FileArrowDown,
  FilePlus,
  FloppyDisk,
  FolderPlus,
  GitBranch,
  Graph,
  Image,
  Kanban,
  Link,
  List,
  MagicWand,
  MagnifyingGlass,
  Package,
  SidebarSimple,
  SplitHorizontal,
  Table,
} from '@phosphor-icons/react';
import {
  getWorkspaceActiveResourceType,
  isWorkbenchHostEnabled,
  launchWorkbenchNote,
} from '@/shared/workbenchHost';
import { openOrCreateDailyNoteWithMeta } from '@/shared/notes';
import { getErrorMessage } from '@/utils/errorUtils';
import { dispatchTypedEvent } from '@/events/registry';
import { COMMAND_EVENTS, type CommandEventName } from '../hooks/useCommandEvents';
import type { Command, CommandView, DependencyResolver } from '../registry/types';

export const NOTES_WORKSPACE_COMMAND_EVENT = 'notes:workspace-command' as const;

// Learning Hub sends these directly. Workbench forwards them from the active Notes window.
export const NOTE_EDITOR_COMMAND_EVENTS = {
  'force-save': COMMAND_EVENTS.NOTES_FORCE_SAVE,
  'insert-math': COMMAND_EVENTS.NOTES_INSERT_MATH,
  'insert-table': COMMAND_EVENTS.NOTES_INSERT_TABLE,
  'insert-codeblock': COMMAND_EVENTS.NOTES_INSERT_CODEBLOCK,
  'insert-link': COMMAND_EVENTS.NOTES_INSERT_LINK,
  'insert-image': COMMAND_EVENTS.NOTES_INSERT_IMAGE,
} as const;

export type NotesWorkspaceCommandAction =
  | keyof typeof NOTE_EDITOR_COMMAND_EVENTS
  | 'create-note'
  | 'create-folder'
  | 'quick-switch'
  | 'search-content'
  | 'focus-search'
  | 'toggle-sidebar'
  | 'toggle-backlinks'
  | 'toggle-outline'
  | 'export-current'
  | 'export-library'
  | 'import-library'
  | 'open-daily'
  | 'open-course-base'
  | 'open-global-graph'
  | 'toggle-split-pane'
  | 'toggle-active-recall'
  | 'open-inline-copilot';

export interface NotesWorkspaceCommandDetail {
  action: NotesWorkspaceCommandAction;
}

const NOTES_COMMAND_VIEWS: CommandView[] = ['learning-hub', 'workbench'];

/** Helper: get localized keywords array for a given command key. */
const kw = (key: string): string[] =>
  i18next.t(`command_palette:keywords.${key}`, { returnObjects: true, defaultValue: [] }) as string[];

function isChineseLocale(): boolean {
  const active = (i18next.resolvedLanguage || i18next.language || '').toLowerCase();
  return active.startsWith('zh');
}

function tBilingual(key: string, zhDefault: string, enDefault: string): string {
  return i18next.t(key, {
    defaultValue: isChineseLocale() ? zhDefault : enDefault,
  });
}

function kwBilingual(
  key: string,
  zhKeywords: readonly string[],
  enKeywords: readonly string[],
): string[] {
  const fallback = isChineseLocale()
    ? [...zhKeywords, ...enKeywords]
    : [...enKeywords, ...zhKeywords];
  const resolved = i18next.t(`command_palette:keywords.${key}`, {
    returnObjects: true,
    defaultValue: fallback,
  });
  return Array.isArray(resolved) && resolved.length > 0
    ? (resolved as string[])
    : fallback;
}

function isNotesCommandEnabled(deps: DependencyResolver): boolean {
  const view = deps.getCurrentView();
  return view === 'learning-hub'
    || (view === 'workbench' && deps.getFocusedWorkbenchAppTypeId() === 'notes');
}

/** Finder shell commands: new-folder / search also work in workbench files. */
function isFinderShellCommandEnabled(deps: DependencyResolver): boolean {
  const view = deps.getCurrentView();
  if (view === 'learning-hub') return true;
  if (view !== 'workbench') return false;
  const app = deps.getFocusedWorkbenchAppTypeId();
  return app === 'files' || app === 'notes';
}

/** Commands that operate on the Markdown editor must not appear actionable for a mind map tab. */
function isNoteEditorCommandEnabled(deps: DependencyResolver): boolean {
  if (!isNotesCommandEnabled(deps)) return false;
  if (deps.getCurrentView() !== 'workbench') return true;
  return getWorkspaceActiveResourceType() === 'note';
}

function isWorkbenchNotesCommandEnabled(deps: DependencyResolver): boolean {
  return deps.getCurrentView() === 'workbench'
    && deps.getFocusedWorkbenchAppTypeId() === 'notes';
}

function isMindMapCommandEnabled(deps: DependencyResolver): boolean {
  if (deps.getCurrentView() !== 'workbench') return false;
  const appType = deps.getFocusedWorkbenchAppTypeId();
  return appType === 'mindmap'
    || (appType === 'notes' && getWorkspaceActiveResourceType() === 'mindmap');
}

const learningHubEvents: Partial<Record<NotesWorkspaceCommandAction, CommandEventName>> = {
  ...NOTE_EDITOR_COMMAND_EVENTS,
  'create-note': COMMAND_EVENTS.NOTES_CREATE_NEW,
  'create-folder': COMMAND_EVENTS.NOTES_CREATE_FOLDER,
  'search-content': COMMAND_EVENTS.NOTES_FOCUS_SEARCH,
  'toggle-sidebar': COMMAND_EVENTS.NOTES_TOGGLE_SIDEBAR,
  'toggle-outline': COMMAND_EVENTS.NOTES_TOGGLE_OUTLINE,
  'toggle-active-recall': COMMAND_EVENTS.NOTES_TOGGLE_ACTIVE_RECALL,
  'open-inline-copilot': COMMAND_EVENTS.NOTES_OPEN_INLINE_COPILOT,
  'export-current': COMMAND_EVENTS.NOTES_EXPORT_CURRENT,
};

function dispatchWorkspaceCommand(action: NotesWorkspaceCommandAction): void {
  dispatchTypedEvent(NOTES_WORKSPACE_COMMAND_EVENT, { action } satisfies NotesWorkspaceCommandDetail);
}

function notesCommand(action: Exclude<NotesWorkspaceCommandAction, 'open-daily'>): Command['execute'] {
  return (deps) => {
    const view = deps.getCurrentView();
    if (view === 'learning-hub') {
      const event = learningHubEvents[action];
      if (event) dispatchTypedEvent(event);
      return;
    }
    if (view !== 'workbench') return;
    const app = deps.getFocusedWorkbenchAppTypeId();
    if (app === 'notes') {
      dispatchWorkspaceCommand(action);
    } else if (app === 'files') {
      // Files reuses the Learning Hub sidebar, which listens to Finder events.
      if (action === 'create-folder') dispatchTypedEvent('learningHub:create-folder');
      else if (action === 'search-content' || action === 'focus-search') dispatchTypedEvent('learningHub:focus-search');
    }
  };
}

async function executeOpenDailyNoteCommand(deps: DependencyResolver): Promise<void> {
  const view = deps.getCurrentView();
  if (view === 'workbench' && deps.getFocusedWorkbenchAppTypeId() === 'notes') {
    dispatchWorkspaceCommand('open-daily');
    return;
  }

  // A mounted host can claim the request synchronously before the palette opens a note.
  const claimableEvent = new CustomEvent(COMMAND_EVENTS.NOTES_OPEN_DAILY, { cancelable: true });
  const unclaimed = window.dispatchEvent(claimableEvent);
  if (!unclaimed || claimableEvent.defaultPrevented) {
    return;
  }

  try {
    const { node } = await openOrCreateDailyNoteWithMeta();
    if (deps.signal?.aborted || deps.getCurrentView() !== view) return;
    const useWorkbench = view === 'workbench' || isWorkbenchHostEnabled();
    if (useWorkbench && launchWorkbenchNote(node.id, node.name)) return;
    const { openFileFromPalette } = await import('../hooks/useResourceSearch');
    if (deps.signal?.aborted || deps.getCurrentView() !== view) return;
    await openFileFromPalette(deps, node);
  } catch (error) {
    const hasRawMessage = !(error instanceof Error && !error.message.trim());
    deps.showNotification(
      'error',
      error && hasRawMessage
        ? getErrorMessage(error)
        : tBilingual(
            'notes:dailyNote.openFailed',
            '无法打开今日学习日记',
            'Could not open daily study note',
          ),
    );
  }
}

const notesCommandScope = {
  visibleInViews: NOTES_COMMAND_VIEWS,
  workbenchApps: ['notes'],
  isEnabled: isNotesCommandEnabled,
};

const finderShellCommandScope = {
  visibleInViews: NOTES_COMMAND_VIEWS,
  workbenchApps: ['files', 'notes'],
  isEnabled: isFinderShellCommandEnabled,
};

const noteEditorCommandScope = {
  visibleInViews: NOTES_COMMAND_VIEWS,
  workbenchApps: ['notes'],
  isEnabled: isNoteEditorCommandEnabled,
};

const workbenchNotesCommandScope = {
  visibleInViews: ['workbench'] satisfies CommandView[],
  workbenchApps: ['notes'],
  isEnabled: isWorkbenchNotesCommandEnabled,
};

export const notesCommands: Command[] = [
  {
    id: 'notes.new',
    get name() { return i18next.t('command_palette:commands.notes.new', 'New Note'); },
    get description() { return i18next.t('command_palette:descriptions.notes.new', 'Create a new note'); },
    category: 'notes',
    shortcut: 'mod+n',
    icon: FilePlus,
    get keywords() { return kw('notes.new'); },
    priority: 100,
    ...notesCommandScope,
    execute: notesCommand('create-note'),
  },
  {
    id: 'notes.new-folder',
    get name() { return i18next.t('command_palette:commands.notes.new-folder', 'New Folder'); },
    get description() { return i18next.t('command_palette:descriptions.notes.new-folder', 'Create a new folder'); },
    category: 'notes',
    shortcut: 'mod+shift+n',
    icon: FolderPlus,
    get keywords() { return kw('notes.new-folder'); },
    priority: 99,
    ...finderShellCommandScope,
    execute: notesCommand('create-folder'),
  },
  {
    id: 'notes.quick-switch',
    get name() { return i18next.t('command_palette:commands.notes.quick-switch', 'Quick switcher'); },
    get description() { return i18next.t('command_palette:descriptions.notes.quick-switch', 'Quickly open a note or mind map'); },
    category: 'notes',
    // Docs (07-笔记): Ctrl/⌘+P opens notes quick-open. Beat global.quick-search (mod+p / prio 99)
    // when the notes workspace is focused; other apps keep their own Ctrl+P via isEnabled.
    shortcut: 'mod+p',
    icon: MagnifyingGlass,
    get keywords() { return kw('notes.quick-switch'); },
    priority: 120,
    ...workbenchNotesCommandScope,
    execute: notesCommand('quick-switch'),
  },
  {
    id: 'notes.search',
    get name() { return i18next.t('command_palette:commands.notes.search', 'Search Notes'); },
    get description() { return i18next.t('command_palette:descriptions.notes.search', 'Search notes or filter files'); },
    category: 'notes',
    shortcut: 'mod+shift+f',
    icon: MagnifyingGlass,
    get keywords() { return kw('notes.search'); },
    priority: 98,
    ...finderShellCommandScope,
    execute: notesCommand('search-content'),
  },
  {
    id: 'notes.save',
    get name() { return i18next.t('command_palette:commands.notes.save', 'Save Note'); },
    get description() { return i18next.t('command_palette:descriptions.notes.save', 'Force save current note'); },
    category: 'notes',
    shortcut: 'mod+s',
    icon: FloppyDisk,
    get keywords() { return kw('notes.save'); },
    priority: 97,
    ...noteEditorCommandScope,
    execute: notesCommand('force-save'),
  },
  {
    id: 'notes.open-daily',
    get name() {
      return tBilingual(
        'command_palette:commands.notes.open-daily',
        '打开今日学习笔记',
        'Open Daily Study Note',
      );
    },
    get description() {
      return tBilingual(
        'command_palette:descriptions.notes.open-daily',
        '打开或创建今日学习笔记（Daily Note）',
        'Open or create today\'s study note (Daily Note)',
      );
    },
    category: 'notes',
    icon: CalendarCheck,
    get keywords() {
      return kwBilingual(
        'notes.open-daily',
        ['今日笔记', '每日笔记', '学习日志', '日记'],
        ['daily', 'daily note', 'today', 'journal'],
      );
    },
    priority: 96,
    execute: executeOpenDailyNoteCommand,
  },
  {
    id: 'notes.open-course-base',
    get name() {
      return tBilingual(
        'command_palette:commands.notes.open-course-base',
        '打开课程笔记多维视图',
        'Open Course Notes Base View',
      );
    },
    get description() {
      return tBilingual(
        'command_palette:descriptions.notes.open-course-base',
        '打开课程笔记表格、掌握度看板与复习日程视图',
        'Open course notes table, mastery kanban, and review schedule views',
      );
    },
    category: 'notes',
    icon: Kanban,
    get keywords() {
      return kwBilingual(
        'notes.open-course-base',
        ['课程视图', '多维表格', '看板', '数据库', '复习日程'],
        ['base', 'course', 'table', 'kanban', 'database'],
      );
    },
    priority: 95,
    ...workbenchNotesCommandScope,
    execute: notesCommand('open-course-base'),
  },
  {
    id: 'notes.open-global-graph',
    get name() {
      return tBilingual(
        'command_palette:commands.notes.open-global-graph',
        '打开全局知识图谱',
        'Open Global Knowledge Graph',
      );
    },
    get description() {
      return tBilingual(
        'command_palette:descriptions.notes.open-global-graph',
        '查看全库双链关系与知识图谱网络',
        'Explore bidirectional links across the global knowledge graph',
      );
    },
    category: 'notes',
    icon: Graph,
    get keywords() {
      return kwBilingual(
        'notes.open-global-graph',
        ['知识图谱', '全局图谱', '关系网络', '双链'],
        ['graph', 'knowledge graph', 'network', 'backlinks'],
      );
    },
    priority: 94,
    ...workbenchNotesCommandScope,
    execute: notesCommand('open-global-graph'),
  },
  {
    id: 'notes.toggle-split-pane',
    get name() {
      return tBilingual(
        'command_palette:commands.notes.toggle-split-pane',
        '切换双栏对照分屏',
        'Toggle Split Pane',
      );
    },
    get description() {
      return tBilingual(
        'command_palette:descriptions.notes.toggle-split-pane',
        '开启或关闭左右双栏对照阅读与编辑分屏',
        'Split or merge side-by-side note panes',
      );
    },
    category: 'notes',
    icon: SplitHorizontal,
    get keywords() {
      return kwBilingual(
        'notes.toggle-split-pane',
        ['双栏', '分屏', '左右对照', '并排阅读'],
        ['split', 'split pane', 'side by side', 'dual pane'],
      );
    },
    priority: 91,
    ...workbenchNotesCommandScope,
    execute: notesCommand('toggle-split-pane'),
  },
  {
    id: 'notes.toggle-sidebar',
    get name() { return i18next.t('command_palette:commands.notes.toggle-sidebar', 'Toggle Sidebar'); },
    get description() { return i18next.t('command_palette:descriptions.notes.toggle-sidebar', 'Show/hide notes sidebar'); },
    category: 'notes',
    shortcut: 'mod+\\',
    icon: SidebarSimple,
    get keywords() { return kw('notes.toggle-sidebar'); },
    priority: 90,
    ...notesCommandScope,
    execute: notesCommand('toggle-sidebar'),
  },
  {
    id: 'notes.toggle-backlinks',
    get name() { return i18next.t('command_palette:commands.notes.toggle-backlinks', 'Toggle backlinks'); },
    get description() { return i18next.t('command_palette:descriptions.notes.toggle-backlinks', 'Show or hide linked notes'); },
    category: 'notes',
    icon: Link,
    get keywords() { return kw('notes.toggle-backlinks'); },
    priority: 89,
    ...workbenchNotesCommandScope,
    execute: notesCommand('toggle-backlinks'),
  },
  {
    id: 'notes.toggle-outline',
    get name() { return i18next.t('command_palette:commands.notes.toggle-outline', 'Toggle Outline Panel'); },
    get description() { return i18next.t('command_palette:descriptions.notes.toggle-outline', 'Show/hide document outline panel'); },
    category: 'notes',
    shortcut: 'mod+shift+o',
    icon: List,
    get keywords() { return kw('notes.toggle-outline'); },
    priority: 89,
    ...noteEditorCommandScope,
    execute: notesCommand('toggle-outline'),
  },
  {
    id: 'mindmap.toggle-view',
    get name() { return i18next.t('command_palette:commands.mindmap.toggle-view', 'Mind map: switch outline / canvas'); },
    get description() { return i18next.t('command_palette:descriptions.mindmap.toggle-view', 'Switch the active mind map between outline and canvas'); },
    category: 'notes',
    shortcut: 'mod+alt+shift+m',
    icon: GitBranch,
    get keywords() { return kw('mindmap.toggle-view'); },
    priority: 88,
    visibleInViews: ['workbench'],
    workbenchApps: ['mindmap', 'notes'],
    isEnabled: isMindMapCommandEnabled,
    execute: () => dispatchTypedEvent('mindmap:toggle-view'),
  },
  {
    id: 'notes.toggle-active-recall',
    get name() {
      return tBilingual(
        'command_palette:commands.notes.toggle-active-recall',
        '切换原位遮挡背诵模式',
        'Toggle Active Recall Mode',
      );
    },
    get description() {
      return tBilingual(
        'command_palette:descriptions.notes.toggle-active-recall',
        '遮挡高亮、挖空与公式以便原位主动回忆自测',
        'Mask highlights, clozes, and formulas for in-place active recall',
      );
    },
    category: 'notes',
    icon: EyeSlash,
    get keywords() {
      return kwBilingual(
        'notes.toggle-active-recall',
        ['背诵', '遮挡', '主动回忆', '挖空自测'],
        ['active recall', 'cloze', 'mask', 'memorize'],
      );
    },
    priority: 87,
    ...noteEditorCommandScope,
    execute: notesCommand('toggle-active-recall'),
  },
  {
    id: 'notes.open-inline-copilot',
    get name() {
      return tBilingual(
        'command_palette:commands.notes.open-inline-copilot',
        '呼出原位 AI 写作与推导助手',
        'Open Inline AI Writing & Derivation Assistant',
      );
    },
    get description() {
      return tBilingual(
        'command_palette:descriptions.notes.open-inline-copilot',
        '在当前笔记光标处唤起 AI 润色、推导补全与公式规范助手',
        'Invoke inline AI assistant for refinement, derivation, and LaTeX formatting',
      );
    },
    category: 'notes',
    shortcut: 'mod+j',
    icon: MagicWand,
    get keywords() {
      return kwBilingual(
        'notes.open-inline-copilot',
        ['AI助手', '原位AI', '推导', '润色', '公式'],
        ['ai', 'copilot', 'inline ai', 'derive', 'refine'],
      );
    },
    priority: 86,
    ...noteEditorCommandScope,
    execute: notesCommand('open-inline-copilot'),
  },
  {
    id: 'notes.export-current',
    get name() { return i18next.t('command_palette:commands.notes.export-current', 'Export Current Note'); },
    get description() { return i18next.t('command_palette:descriptions.notes.export-current', 'Export current note as file'); },
    category: 'notes',
    icon: FileArrowDown,
    get keywords() { return kw('notes.export-current'); },
    priority: 80,
    ...notesCommandScope,
    execute: notesCommand('export-current'),
  },
  {
    id: 'notes.export-all',
    get name() { return i18next.t('command_palette:commands.notes.export-all', 'Export notes library'); },
    get description() { return i18next.t('command_palette:descriptions.notes.export-all', 'Export all notes as a Markdown ZIP'); },
    category: 'notes',
    icon: FileArchive,
    priority: 79,
    ...workbenchNotesCommandScope,
    execute: notesCommand('export-library'),
  },
  {
    id: 'notes.import-library',
    get name() { return i18next.t('command_palette:commands.notes.import-library', 'Import notes library'); },
    get description() { return i18next.t('command_palette:descriptions.notes.import-library', 'Import a Markdown ZIP into notes'); },
    category: 'notes',
    icon: Package,
    priority: 78,
    ...workbenchNotesCommandScope,
    execute: notesCommand('import-library'),
  },
  {
    id: 'notes.insert-math',
    get name() { return i18next.t('command_palette:commands.notes.insert-math', 'Insert Math Formula'); },
    get description() { return i18next.t('command_palette:descriptions.notes.insert-math', 'Insert LaTeX math formula'); },
    category: 'notes',
    shortcut: 'mod+m',
    icon: Calculator,
    get keywords() { return kw('notes.insert-math'); },
    priority: 70,
    ...noteEditorCommandScope,
    execute: notesCommand('insert-math'),
  },
  {
    id: 'notes.insert-table',
    get name() { return i18next.t('command_palette:commands.notes.insert-table', 'Insert Table'); },
    get description() { return i18next.t('command_palette:descriptions.notes.insert-table', 'Insert a table'); },
    category: 'notes',
    shortcut: 'mod+shift+e',
    icon: Table,
    get keywords() { return kw('notes.insert-table'); },
    priority: 69,
    ...noteEditorCommandScope,
    execute: notesCommand('insert-table'),
  },
  {
    id: 'notes.insert-codeblock',
    get name() { return i18next.t('command_palette:commands.notes.insert-codeblock', 'Insert Code Block'); },
    get description() { return i18next.t('command_palette:descriptions.notes.insert-codeblock', 'Insert a code block'); },
    category: 'notes',
    shortcut: 'mod+shift+c',
    icon: Code,
    get keywords() { return kw('notes.insert-codeblock'); },
    priority: 68,
    ...noteEditorCommandScope,
    execute: notesCommand('insert-codeblock'),
  },
  {
    id: 'notes.insert-link',
    get name() { return i18next.t('command_palette:commands.notes.insert-link', 'Insert Link'); },
    get description() { return i18next.t('command_palette:descriptions.notes.insert-link', 'Insert a hyperlink'); },
    category: 'notes',
    icon: Link,
    get keywords() { return kw('notes.insert-link'); },
    priority: 67,
    ...noteEditorCommandScope,
    execute: notesCommand('insert-link'),
  },
  {
    id: 'notes.insert-image',
    get name() { return i18next.t('command_palette:commands.notes.insert-image', 'Insert Image'); },
    get description() { return i18next.t('command_palette:descriptions.notes.insert-image', 'Insert an image'); },
    category: 'notes',
    icon: Image,
    get keywords() { return kw('notes.insert-image'); },
    priority: 66,
    ...noteEditorCommandScope,
    execute: notesCommand('insert-image'),
  },
];
