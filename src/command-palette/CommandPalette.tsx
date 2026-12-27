/**
 * 命令面板 UI 组件
 * 提供模糊搜索、键盘导航、分组显示、历史/收藏等功能
 */

import React, {
  useState,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useCallback,
  useMemo,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  MagnifyingGlass,
  X,
  ArrowLeft,
  ArrowElbowDownLeft,
  Star,
  Clock,
  StarHalf,
  File as FileIcon,
  Notebook,
  BookOpen,
  Exam,
  Translate,
  PenNib,
  Image as ImageIcon,
  TreeStructure,
  ChatCenteredText,
  Stack,
} from '@phosphor-icons/react';
import type { Icon } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { renderHighlightedText } from '@/shared/renderHighlightedText';
export { renderHighlightedText } from '@/shared/renderHighlightedText';
import { useCommandPalette } from './CommandPaletteProvider';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import type { Command, CommandCategory, CommandView, DependencyResolver } from './registry/types';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
import { useImeSafeControlledValue } from '@/components/ui/shad/useImeSafeControlledValue';

// 扩展分类类型，包含特殊分组
type DisplayCategory = CommandCategory | 'recent' | 'favorites' | 'files' | 'flashcards' | 'sessions';
import { CATEGORY_CONFIG, CATEGORY_LABELS } from './registry/types';
import { commandRegistry } from './registry/commandRegistry';
import { commandHistory } from './registry/commandHistory';
import { commandFavorites } from './registry/commandFavorites';
import { LibrarySearchHint, SearchFeedback } from '@/components/SearchFeedback';
import { shortcutManager } from './registry/shortcutManager';
import { formatShortcut } from './registry/shortcutUtils';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { readCssDurationMs, useMotionPresence } from '@/hooks/useMotionPresence';
import {
  useResourceSearch,
  formatDstuSearchSubtitle,
  formatFlashcardSearchSubtitle,
  openFileFromPalette,
  openFlashcardFromPalette,
  openSessionFromPalette,
} from './hooks/useResourceSearch';
import type { DstuNodeType } from '@/dstu/types';
import './styles/command-palette.css';

/** 资源命令 id 前缀（不进入命令注册表，仅在面板内即时构造） */
const RESOURCE_COMMAND_PREFIX = '__resource.';

/** DSTU 资源类型 → 图标 */
const RESOURCE_TYPE_ICONS: Partial<Record<DstuNodeType, Icon>> = {
  note: Notebook,
  textbook: BookOpen,
  exam: Exam,
  translation: Translate,
  essay: PenNib,
  image: ImageIcon,
  mindmap: TreeStructure,
};

/**
 * 按分类分组命令
 */
function groupCommandsByCategory(commands: Command[]): Map<DisplayCategory, Command[]> {
  const groups = new Map<CommandCategory, Command[]>();
  
  for (const cmd of commands) {
    const category = cmd.category;
    if (!groups.has(category)) {
      groups.set(category, []);
    }
    groups.get(category)!.push(cmd);
  }
  
  // 按分类顺序排序
  const sortedGroups = new Map<DisplayCategory, Command[]>();
  const sortedCategories = Array.from(groups.keys()).sort(
    (a, b) => (CATEGORY_CONFIG[a]?.order ?? 99) - (CATEGORY_CONFIG[b]?.order ?? 99)
  );
  
  for (const category of sortedCategories) {
    sortedGroups.set(category, groups.get(category)!);
  }
  
  return sortedGroups;
}

function isCommandAvailableInCurrentContext(
  command: Command,
  currentView: CommandView,
  deps: DependencyResolver,
): boolean {
  if (command.visibleInViews?.length && !command.visibleInViews.includes(currentView)) {
    return false;
  }
  return !command.isEnabled || command.isEnabled(deps);
}

// ==================== 组件 ====================

// 视图模式
type ViewMode = 'search' | 'recent' | 'favorites';

/** 命令面板搜索范围（支持顶部芯片点击或输入前缀 > / @ / # 切换） */
export type PaletteScope = 'all' | 'commands' | 'files' | 'flashcards';

export interface ParsedPaletteQuery {
  prefixScope: Exclude<PaletteScope, 'all'> | null;
  effectiveScope: PaletteScope;
  searchTerm: string;
}

const PREFIX_TO_SCOPE: Record<string, Exclude<PaletteScope, 'all'>> = {
  '>': 'commands',
  '＞': 'commands',
  '@': 'files',
  '＠': 'files',
  '#': 'flashcards',
  '＃': 'flashcards',
};

const SCOPE_CHIPS: ReadonlyArray<{
  id: PaletteScope;
  prefix: string | null;
  labelKey: string;
  defaultLabel: string;
}> = [
  { id: 'all', prefix: null, labelKey: 'command_palette:scope_all', defaultLabel: 'All' },
  { id: 'commands', prefix: '>', labelKey: 'command_palette:scope_commands', defaultLabel: 'Commands' },
  { id: 'files', prefix: '@', labelKey: 'command_palette:scope_files', defaultLabel: 'Files' },
  { id: 'flashcards', prefix: '#', labelKey: 'command_palette:scope_flashcards', defaultLabel: 'Cards' },
];

/** 解析前缀语法（> 命令 / @ 文件与笔记 / # 闪卡）与当前选定范围 */
export function parsePaletteQuery(
  rawQuery: string,
  selectedScope: PaletteScope,
  sessionSearchOnly = false,
): ParsedPaletteQuery {
  if (sessionSearchOnly) {
    return {
      prefixScope: null,
      effectiveScope: 'all',
      searchTerm: rawQuery.trim(),
    };
  }
  const leading = rawQuery.trimStart();
  const firstChar = leading[0];
  const prefixScope = firstChar ? (PREFIX_TO_SCOPE[firstChar] ?? null) : null;
  if (prefixScope) {
    return {
      prefixScope,
      effectiveScope: prefixScope,
      searchTerm: leading.slice(1).trim(),
    };
  }
  return {
    prefixScope: null,
    effectiveScope: selectedScope,
    searchTerm: rawQuery.trim(),
  };
}

/** 点击范围芯片切换范围时剥离已有前缀，保留用户已输入的关键词 */
export function stripPaletteQueryPrefix(rawQuery: string): string {
  const leading = rawQuery.trimStart();
  const firstChar = leading[0];
  if (firstChar && PREFIX_TO_SCOPE[firstChar]) {
    return leading.slice(1).replace(/^\s+/, '');
  }
  return rawQuery;
}

/** 评估候选项标题与描述相对检索词的匹配强度（用于 >=3 字符时的内容优先排序） */
export function scorePaletteTextMatch(
  title: string,
  description: string | undefined,
  query: string,
): number {
  const normQuery = query.trim().toLowerCase();
  if (!normQuery) return 0;
  const normTitle = title.trim().toLowerCase();
  const normDesc = (description ?? '').trim().toLowerCase();

  if (normTitle === normQuery) return 100;
  if (normTitle.startsWith(normQuery)) return 85;
  if (normTitle.includes(normQuery)) return 70;

  const tokens = normQuery.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const combined = `${normTitle} ${normDesc}`;
    if (tokens.every((token) => combined.includes(token))) {
      return 55;
    }
  }
  if (normDesc && normDesc.includes(normQuery)) return 45;
  return 20;
}

export function CommandPalette() {
  const { t } = useTranslation(['command_palette', 'common']);
  // 移动端没有物理键盘：快捷键徽章与键盘操作提示只在桌面显示
  const { isSmallScreen } = useBreakpoint();
  const forcedColors = useMediaQuery('(forced-colors: active)');
  const {
    isOpen,
    close,
    searchCommands,
    executeCommand,
    indexVersion,
    deps,
    currentView,
    sessionSearchOnly,
  } = useCommandPalette();
  
  // combobox / listbox / option 之间用稳定 id 关联（aria-controls、aria-activedescendant）
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = useCallback((index: number) => `${baseId}-option-${index}`, [baseId]);
  const groupLabelId = useCallback((category: string) => `${baseId}-group-${category}`, [baseId]);

  const [query, setQuery] = useState('');
  const [selectedScope, setSelectedScope] = useState<PaletteScope>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('search');
  const [savedVersion, setSavedVersion] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);
  const composingRef = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const presence = useMotionPresence(isOpen, {
    exitMs: readCssDurationMs('--dropdown-close-dur', 150),
    enter: 'animation',
  });
  const active = isOpen && presence.mounted;
  const containerRef = useFocusTrap(active, { initialFocus: false });
  // 标记是否为键盘导航（区分鼠标悬停），只有键盘导航才触发滚动
  const isKeyboardNavRef = useRef(false);

  const { effectiveScope, searchTerm } = useMemo(
    () => parsePaletteQuery(query, selectedScope, sessionSearchOnly),
    [query, selectedScope, sessionSearchOnly],
  );
  
  // 异步命令完成时面板可能已被重新打开。
  useEffect(() => {
    const update = () => setSavedVersion((v) => v + 1);
    const stopFavorites = commandFavorites.subscribe(update);
    const stopHistory = commandHistory.subscribe(update);
    return () => { stopFavorites(); stopHistory(); };
  }, []);
  
  // 获取最近使用的命令
  const recentCommands = useMemo(() => {
    void isOpen;
    void indexVersion;
    void savedVersion;
    const recentIds = commandHistory.getRecentCommandIds(10);
    const commands: Command[] = [];
    for (const id of recentIds) {
      const cmd = commandRegistry.getById(id);
      if (cmd && isCommandAvailableInCurrentContext(cmd, currentView, deps)) {
        commands.push(cmd);
      }
    }
    return commands;
  }, [currentView, deps, isOpen, indexVersion, savedVersion]);
  
  // 获取收藏的命令
  const favoriteCommands = useMemo(() => {
    void indexVersion;
    void savedVersion;
    const favoriteIds = commandFavorites.getAll();
    const commands: Command[] = [];
    for (const id of favoriteIds) {
      const cmd = commandRegistry.getById(id);
      if (cmd && isCommandAvailableInCurrentContext(cmd, currentView, deps)) {
        commands.push(cmd);
      }
    }
    return commands;
  }, [indexVersion, savedVersion, currentView, deps]);
  
  // 搜索结果（@ / # 范围仅检索资源，不混入通用命令）
  const filteredCommands = useMemo(() => {
    if (viewMode === 'recent') {
      return recentCommands;
    }
    if (viewMode === 'favorites') {
      return favoriteCommands;
    }
    if (effectiveScope === 'files' || effectiveScope === 'flashcards') {
      return [];
    }
    return searchCommands(searchTerm);
  }, [searchCommands, searchTerm, effectiveScope, viewMode, recentCommands, favoriteCommands]);

  // 资源直达搜索（文件/闪卡 ≥2 字符、会话 ≥1 字符，由 useResourceSearch 内部按各自 minChars 门控；> 仅命令范围不发资源请求）
  const wantsResources = sessionSearchOnly
    || effectiveScope === 'all'
    || effectiveScope === 'files'
    || effectiveScope === 'flashcards';
  const resourceSearchEnabled = isOpen && viewMode === 'search' && wantsResources && searchTerm.length >= 1;
  const {
    fileResults = [],
    flashcardResults = [],
    sessionResults = [],
    loading: resourceLoading,
    failures = [],
    retry,
  } = useResourceSearch(
    searchTerm,
    resourceSearchEnabled,
    sessionSearchOnly ? 'sessions' : effectiveScope === 'files' || effectiveScope === 'flashcards' ? effectiveScope : 'all',
  );
  const shortQuery = resourceSearchEnabled && !sessionSearchOnly && effectiveScope === 'all' && searchTerm.length < 2;
  const isResourceSearching = resourceSearchEnabled && Boolean(resourceLoading);

  // 将资源结果转为即时命令（不进入注册表，执行时直接调用 execute），并按匹配强度组内稳定排序
  const fileCommands = useMemo<Command[]>(() => {
    if (!resourceSearchEnabled || (effectiveScope !== 'all' && effectiveScope !== 'files')) return [];
    const mapped = fileResults.map((node, index) => {
      const description = formatDstuSearchSubtitle(node);
      return {
        command: {
          id: `${RESOURCE_COMMAND_PREFIX}file.${node.id}`,
          name: node.name,
          description,
          category: 'learning' as const,
          icon: RESOURCE_TYPE_ICONS[node.type] ?? FileIcon,
          execute: (d: DependencyResolver) => openFileFromPalette(d, node),
        },
        score: scorePaletteTextMatch(node.name, description, searchTerm),
        index,
      };
    });
    if (searchTerm.length > 0) {
      mapped.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    }
    return mapped.map((entry) => entry.command);
  }, [resourceSearchEnabled, effectiveScope, fileResults, searchTerm]);

  const flashcardCommands = useMemo<Command[]>(() => {
    if (!resourceSearchEnabled || (effectiveScope !== 'all' && effectiveScope !== 'flashcards')) return [];
    const mapped = flashcardResults.map((item, index) => {
      const description = formatFlashcardSearchSubtitle(item);
      return {
        command: {
          id: `${RESOURCE_COMMAND_PREFIX}flashcard.${item.cardId}`,
          name: item.front,
          description,
          category: 'anki' as const,
          icon: Stack,
          execute: (d: DependencyResolver) => openFlashcardFromPalette(d, item, searchTerm),
        },
        score: scorePaletteTextMatch(item.front, description, searchTerm),
        index,
      };
    });
    if (searchTerm.length > 0) {
      mapped.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    }
    return mapped.map((entry) => entry.command);
  }, [resourceSearchEnabled, effectiveScope, flashcardResults, searchTerm]);

  const sessionCommands = useMemo<Command[]>(() => {
    if (!resourceSearchEnabled || (!sessionSearchOnly && effectiveScope !== 'all')) return [];
    const mapped = sessionResults.map((item, index) => {
      const name = item.title || t('workbench:appsPanel.untitledChat', t('command_palette:untitled', '未命名会话'));
      return {
        command: {
          id: `${RESOURCE_COMMAND_PREFIX}session.${item.sessionId}${item.messageId ? `.${item.messageId}` : ''}`,
          name,
          description: item.snippet,
          category: 'chat' as const,
          icon: ChatCenteredText,
          execute: (d: DependencyResolver) => {
            openSessionFromPalette(d, item.sessionId, item.messageId
              ? { messageId: item.messageId, query: searchTerm }
              : undefined);
          },
        },
        score: scorePaletteTextMatch(name, item.snippet, searchTerm),
        index,
      };
    });
    if (searchTerm.length > 0) {
      mapped.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    }
    return mapped.map((entry) => entry.command);
  }, [resourceSearchEnabled, sessionSearchOnly, effectiveScope, sessionResults, searchTerm, t]);

  // 分组结果（搜索模式按范围筛选；全范围且查询 ≥3 字符时，强内容命中优先于通用命令）
  const groupedCommands = useMemo(() => {
    if (sessionSearchOnly) {
      return new Map<DisplayCategory, Command[]>([['sessions', sessionCommands]]);
    }
    if (viewMode === 'recent') {
      return new Map<DisplayCategory, Command[]>([['recent', filteredCommands]]);
    }
    if (viewMode === 'favorites') {
      return new Map<DisplayCategory, Command[]>([['favorites', filteredCommands]]);
    }
    if (effectiveScope === 'commands') {
      return groupCommandsByCategory(filteredCommands);
    }
    if (effectiveScope === 'files') {
      return fileCommands.length > 0
        ? new Map<DisplayCategory, Command[]>([['files', fileCommands]])
        : new Map<DisplayCategory, Command[]>();
    }
    if (effectiveScope === 'flashcards') {
      return flashcardCommands.length > 0
        ? new Map<DisplayCategory, Command[]>([['flashcards', flashcardCommands]])
        : new Map<DisplayCategory, Command[]>();
    }

    const commandGroups = groupCommandsByCategory(filteredCommands);
    const resourceGroups: Array<{
      key: 'files' | 'flashcards' | 'sessions';
      items: Command[];
      bestScore: number;
      defaultOrder: number;
    }> = [];
    if (fileCommands.length > 0) {
      resourceGroups.push({
        key: 'files',
        items: fileCommands,
        bestScore: Math.max(...fileCommands.map((cmd) => scorePaletteTextMatch(cmd.name, cmd.description, searchTerm))),
        defaultOrder: 0,
      });
    }
    if (flashcardCommands.length > 0) {
      resourceGroups.push({
        key: 'flashcards',
        items: flashcardCommands,
        bestScore: Math.max(...flashcardCommands.map((cmd) => scorePaletteTextMatch(cmd.name, cmd.description, searchTerm))),
        defaultOrder: 1,
      });
    }
    if (sessionCommands.length > 0) {
      resourceGroups.push({
        key: 'sessions',
        items: sessionCommands,
        bestScore: Math.max(...sessionCommands.map((cmd) => scorePaletteTextMatch(cmd.name, cmd.description, searchTerm))),
        defaultOrder: 2,
      });
    }

    const groups = new Map<DisplayCategory, Command[]>();
    const bestCommandScore = searchTerm.length >= 3 && filteredCommands.length > 0
      ? Math.max(
          ...filteredCommands.map((cmd) => scorePaletteTextMatch(
            t(`command_palette:commands.${cmd.id}`, cmd.name),
            cmd.description ? t(`command_palette:descriptions.${cmd.id}`, cmd.description) : undefined,
            searchTerm,
          )),
        )
      : 0;
    const bestContentScore = resourceGroups.length > 0
      ? Math.max(...resourceGroups.map((entry) => entry.bestScore))
      : 0;
    const promoteContentFirst = searchTerm.length >= 3
      && bestContentScore >= 45
      && (bestCommandScore < 85 || bestContentScore >= bestCommandScore);

    if (promoteContentFirst) {
      const sortedResources = [...resourceGroups].sort(
        (a, b) => (b.bestScore - a.bestScore) || (a.defaultOrder - b.defaultOrder),
      );
      for (const entry of sortedResources) {
        if (entry.bestScore >= 45) groups.set(entry.key, entry.items);
      }
      commandGroups.forEach((cmds, category) => groups.set(category, cmds));
      for (const entry of sortedResources) {
        if (entry.bestScore < 45) groups.set(entry.key, entry.items);
      }
      return groups;
    }

    commandGroups.forEach((cmds, category) => groups.set(category, cmds));
    for (const entry of resourceGroups) {
      groups.set(entry.key, entry.items);
    }
    return groups;
  }, [filteredCommands, viewMode, effectiveScope, searchTerm, fileCommands, flashcardCommands, sessionCommands, sessionSearchOnly, t]);
  
  // 扁平化命令列表（用于键盘导航）
  const flatCommands = useMemo(() => {
    const result: Command[] = [];
    groupedCommands.forEach((commands) => {
      result.push(...commands);
    });
    return result;
  }, [groupedCommands]);

  // 分组可按命中分重新排序，显式选中后跟随命令 ID。
  // 显式选中的结果消失时不把 Enter 转交给无关的首项。
  const selectedIndex = selectedId === null ? 0 : flatCommands.findIndex((item) => item.id === selectedId);

  // 打开时聚焦输入框并重置状态
  useEffect(() => {
    if (!isOpen) return;
    composingRef.current = false;
    isKeyboardNavRef.current = false;
    setQuery('');
    setSelectedScope('all');
    setSelectedId(null);
    setViewMode('search');
  }, [isOpen, sessionSearchOnly]);

  // 挂载后立即聚焦。延迟到下一帧会把焦点从刚打开的上层对话框抢回来。
  useEffect(() => {
    if (active) inputRef.current?.focus({ preventScroll: true });
  }, [active, sessionSearchOnly]);

  // 命令卸载或系统换用原生滚动条时，原先聚焦的按钮可能已不在 DOM 中。
  useLayoutEffect(() => {
    if (!active) lastFocused.current = null;
    else if (lastFocused.current?.isConnected === false && document.activeElement === document.body) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [active, flatCommands, forcedColors]);

  // Android 系统返回键 = 关闭面板（自绘 dialog 无 data-state，协调器 Radix 兜底覆盖不到）
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!isOpen) return;
    return registerBackHandler(() => {
      closeRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isOpen]);

  // 打开期间锁定 body 滚动，防止触屏在遮罩/列表边界拖动时背景滚动穿透
  //（与 ImageViewer 等浮层同款做法）
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  // 横屏手机也可能走桌面断点。面板顶部和结果区共用软键盘上方的可见高度。
  useLayoutEffect(() => {
    if (!active) return;
    const vv = window.visualViewport;
    const el = containerRef.current?.parentElement;
    if (!vv || !el) return;

    const sync = () => {
      el.style.setProperty('--cp-viewport-height', `${Math.round(vv.height)}px`);
      el.style.setProperty('--cp-viewport-top', `${Math.round(vv.offsetTop)}px`);
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
      el.style.removeProperty('--cp-viewport-height');
      el.style.removeProperty('--cp-viewport-top');
    };
  }, [active, containerRef]);
  
  // 检索或重新打开时，旧请求不能收起新面板。导航命令自身切页仍需完成关闭。
  const pending = useRef<{ command: Command } | null>(null);
  const openingResource = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    return () => { pending.current = null; };
  }, [isOpen, query, selectedScope, viewMode, sessionSearchOnly]);

  // 资源交接在关闭面板后继续。即使用户在两次处理器检查之间离开又返回，
  // 新的学习中心也不能收到上一次交接。
  useLayoutEffect(() => {
    if (isOpen) openingResource.current?.abort();
  }, [isOpen]);
  useLayoutEffect(() => {
    if (currentView !== 'learning-hub') openingResource.current?.abort();
  }, [currentView]);
  useLayoutEffect(() => () => openingResource.current?.abort(), []);

  const handleExecuteCommand = useCallback(async (command: Command) => {
    const running = pending.current?.command;
    if (!isOpen || composingRef.current || (running && commandRegistry.getById(running.id) === running)) return;
    if (command.id.startsWith(RESOURCE_COMMAND_PREFIX)) {
      openingResource.current?.abort();
      const controller = new AbortController();
      openingResource.current = controller;
      close();
      try {
        await command.execute({ ...deps, signal: controller.signal });
      } catch {
        if (!controller.signal.aborted) deps.showNotification('error', deps.t('command_palette:error.open_resource_failed'));
      } finally {
        if (openingResource.current === controller) openingResource.current = null;
      }
      return;
    }
    if (commandRegistry.getById(command.id) !== command) return;
    const request = { command };
    pending.current = request;
    const success = await executeCommand(command.id);
    const committed = success && commandRegistry.getById(command.id) === command;
    if (committed) commandHistory.record(command.id);
    if (pending.current !== request) return;
    pending.current = null;
    if (committed) close();
  }, [isOpen, executeCommand, close, deps]);
  
  // 切换收藏状态
  const handleToggleFavorite = useCallback((commandId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (viewMode === 'favorites') inputRef.current?.focus({ preventScroll: true });
    commandFavorites.toggle(commandId);
  }, [viewMode]);

  // 清空搜索词并将焦点归还搜索框（无结果恢复动作）
  const handleClearSearch = useCallback(() => {
    setQuery('');
    setSelectedScope('all');
    setSelectedId(null);
    inputRef.current?.focus();
  }, []);

  // 点击范围芯片切换搜索范围（剥离旧前缀保留关键词）
  const handleSelectScope = useCallback((nextScope: PaletteScope) => {
    setQuery((prev) => stripPaletteQueryPrefix(prev));
    setSelectedScope(nextScope);
    setViewMode('search');
    setSelectedId(null);
    inputRef.current?.focus();
  }, []);

  // 直达 AI 对话提问（无结果恢复动作）
  const handleAskAi = useCallback(() => {
    const command = commandRegistry.getById('nav.goto.chat-v2');
    if (command) {
      handleExecuteCommand(command);
      return;
    }
    close();
    deps.navigate('chat-v2');
  }, [handleExecuteCommand, close, deps]);

  // 从最近/收藏空态切回全部命令视图
  const handleBrowseAll = useCallback(() => {
    setViewMode('search');
    setSelectedId(null);
    inputRef.current?.focus();
  }, []);
  
  // 选中项变化时即时滚动到可见（仅键盘导航时触发，不设 smooth 避免长按 ↑↓ 橡皮筋滞后）
  const revealKeyboardSelection = useCallback(() => {
    if (!isKeyboardNavRef.current || document.activeElement !== inputRef.current) return;
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, []);
  useEffect(revealKeyboardSelection, [revealKeyboardSelection, selectedIndex, selectedId, forcedColors]);

  // 键盘、横屏与系统强制色切换可能只改变列表尺寸，选中 ID 不变。
  useLayoutEffect(() => {
    if (!active || !listRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(revealKeyboardSelection);
    observer.observe(listRef.current);
    return () => observer.disconnect();
  }, [active, revealKeyboardSelection]);

  // 搜索词、范围或视图模式切换时复位列表滚动位置
  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }, [isOpen, query, viewMode, selectedScope]);
  
  // 键盘事件处理
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (!isOpen) return;
    // Tab 由 useFocusTrap 处理；组字与面板按键均不能穿透到背景编辑器。
    e.stopPropagation();
    if (e.defaultPrevented || composingRef.current || isComposingKeyEvent(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }

    // 焦点已经进入面板内的按钮时，Enter 属于该按钮，
    // 不能再被「执行当前高亮命令」抢走
    const target = e.target as HTMLElement | null;
    const isOnInnerControl = target !== inputRef.current && !!target?.closest('button');
    if (isOnInnerControl && e.key === 'Enter') return;

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (flatCommands.length === 0) break;
        inputRef.current?.focus({ preventScroll: true });
        isKeyboardNavRef.current = true;
        setSelectedId(flatCommands[(selectedIndex + 1 + flatCommands.length) % flatCommands.length].id);
        break;
        
      case 'ArrowUp':
        e.preventDefault();
        if (flatCommands.length === 0) break;
        inputRef.current?.focus({ preventScroll: true });
        isKeyboardNavRef.current = true;
        setSelectedId(flatCommands[(Math.max(selectedIndex, 0) - 1 + flatCommands.length) % flatCommands.length].id);
        break;
        
      case 'Enter':
        e.preventDefault();
        if (!e.repeat && flatCommands[selectedIndex]) {
          const command = flatCommands[selectedIndex];
          const isEnabled = !command.isEnabled || command.isEnabled(deps);
          if (isEnabled) {
            handleExecuteCommand(command);
          } else {
            showGlobalNotification(
              'warning',
              t('command_palette:command_disabled')
            );
          }
        }
        break;
    }
  }, [isOpen, flatCommands, selectedIndex, handleExecuteCommand, close, deps, t]);
  
  // 点击遮罩关闭
  const handleBackdropClick = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      close();
    }
  }, [close]);
  
  // 执行命令
  const handleCommandClick = useCallback((command: Command) => {
    handleExecuteCommand(command);
  }, [handleExecuteCommand]);

  // 搜索框受控值走 IME 组字保护：组字中不派发、不回写 DOM（#455）
  const queryInputProps = useImeSafeControlledValue<HTMLInputElement>({
    value: query,
    onCompositionStart: () => { composingRef.current = true; },
    onCompositionEnd: () => { composingRef.current = false; },
    onBlur: () => { composingRef.current = false; },
    onChange: (e) => {
      composingRef.current = false;
      setQuery(e.target.value);
      setSelectedId(null);
      if (e.target.value) {
        setViewMode('search');
      }
    },
  });

  if (!presence.mounted) return null;
  
  // 计算当前命令在扁平列表中的索引
  let currentFlatIndex = 0;

  // 组字中的草稿尚未发起搜索，不能展示或点击上一轮结果。
  const drafting = queryInputProps.value !== query;
  const hasResults = !drafting && flatCommands.length > 0;
  // Loading and search failures already have their own live status. A failed
  // lookup cannot establish that there are zero matches.
  const needsMoreInput = (effectiveScope === 'files' || effectiveScope === 'flashcards') && searchTerm.length < 2;
  const showResultCount = !drafting && viewMode === 'search' && query.trim().length > 0 && !isResourceSearching
    && (hasResults || (!failures.length && !shortQuery && !needsMoreInput));
  const activeOptionId = hasResults && flatCommands[selectedIndex]
    ? optionId(selectedIndex)
    : undefined;
  
  return (
    <div 
      className="command-palette-backdrop"
      data-command-palette
      onClick={handleBackdropClick}
      onClickCapture={(event) => { if (!isOpen) event.stopPropagation(); }}
      {...(!isOpen ? ({ inert: '' } as React.HTMLAttributes<HTMLDivElement>) : {})}
      aria-hidden={!isOpen || undefined}
      role="dialog"
      aria-modal="true"
      aria-label={t(sessionSearchOnly ? 'command_palette:resource_sessions' : 'command_palette:title')}
    >
      <div 
        ref={containerRef}
        className={cn(
          'command-palette-container motion-reduce:animate-none',
          isSmallScreen && 'command-palette-container-mobile',
        )}
        data-state={presence.exiting ? 'closed' : 'open'}
        onFocusCapture={(event) => { lastFocused.current = event.target; }}
        onMouseDown={(event) => {
          // 点击分组标题或列表留白时保持焦点，避免下一次 Esc / Tab 落到背景。
          if (event.button === 0 && !(event.target as Element).closest('button, input, .os-scrollbar')) {
            event.preventDefault();
          }
        }}
        onKeyDown={handleKeyDown}
      >
        {/* 搜索栏（移动端 = 全屏页顶栏：返回 + 搜索输入） */}
        <div className="command-palette-search">
          {isSmallScreen && (
            <button
              type="button"
              className="command-palette-back-btn"
              onClick={close}
              aria-label={t('common:back')}
            >
              <ArrowLeft size={20} />
            </button>
          )}
          <div className="command-palette-input-wrapper">
            <MagnifyingGlass className="command-palette-search-icon" size={16} />
            <input
              ref={inputRef}
              type="search"
              className="command-palette-input motion-reduce:transition-none [&::-webkit-search-cancel-button]:hidden"
              data-has-query={query.length > 0 || undefined}
              placeholder={sessionSearchOnly
                ? t('command_palette:session_search_placeholder', 'Search sessions...')
                : t('command_palette:search_placeholder')}
              {...queryInputProps}
              aria-label={sessionSearchOnly
                ? t('command_palette:session_search_placeholder', 'Search sessions...')
                : t('command_palette:search_placeholder')}
              // 读屏契约：搜索框是 combobox，结果列表是它控制的 listbox，
              // 高亮项通过 aria-activedescendant 播报（焦点始终留在输入框）
              role="combobox"
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-expanded={hasResults}
              aria-activedescendant={activeOptionId}
            />
            {query.length > 0 && (
              <DsButton
                type="button"
                variant="ghost"
                size="icon"
                data-testid="command-palette-input-clear"
                aria-label={t('command_palette:clear_search')}
                title={t('command_palette:clear_search')}
                onClick={handleClearSearch}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 lg:h-6 lg:w-6 rounded-md border-transparent bg-transparent text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors motion-reduce:transition-none"
              >
                <X size={14} />
              </DsButton>
            )}
          </div>
          {/* 模式切换按钮 */}
          {!sessionSearchOnly ? <div className="command-palette-mode-buttons">
            <button
              type="button"
              className={cn(
                'command-palette-mode-btn',
                viewMode === 'recent' && 'command-palette-mode-btn-active'
              )}
              onClick={() => {
                setViewMode(viewMode === 'recent' ? 'search' : 'recent');
                setSelectedId(null);
              }}
              title={t('command_palette:mode_recent')}
              aria-label={t('command_palette:mode_recent')}
              aria-pressed={viewMode === 'recent'}
            >
              <Clock size={16} />
            </button>
            <button
              type="button"
              className={cn(
                'command-palette-mode-btn',
                viewMode === 'favorites' && 'command-palette-mode-btn-active'
              )}
              onClick={() => {
                setViewMode(viewMode === 'favorites' ? 'search' : 'favorites');
                setSelectedId(null);
              }}
              title={t('command_palette:mode_favorites')}
              aria-label={t('command_palette:mode_favorites')}
              aria-pressed={viewMode === 'favorites'}
            >
              <Star size={16} />
            </button>
          </div> : null}
          {!isSmallScreen && (
            <button
              type="button"
              className="command-palette-close-btn"
              onClick={close}
              aria-label={t('common:close')}
            >
              <X size={18} />
            </button>
          )}
        </div>

        {/* 范围筛选芯片（> 命令 / @ 文件与笔记 / # 闪卡） */}
        {!sessionSearchOnly && viewMode === 'search' && (
          <div
            className="command-palette-scopes"
            role="toolbar"
            aria-label={t('command_palette:scope_label', 'Search scope')}
            data-testid="command-palette-scopes"
          >
            {SCOPE_CHIPS.map((chip) => {
              const isActive = effectiveScope === chip.id;
              return (
                <DsButton
                  key={chip.id}
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={`command-palette-scope-${chip.id}`}
                  aria-pressed={isActive}
                  onClick={() => handleSelectScope(chip.id)}
                  className={cn(
                    'command-palette-scope-chip motion-reduce:transition-none',
                    isActive && 'command-palette-scope-chip-active',
                  )}
                >
                  {chip.prefix ? (
                    <span className="command-palette-scope-prefix" aria-hidden="true">
                      {chip.prefix}
                    </span>
                  ) : null}
                  <span>{t(chip.labelKey, chip.defaultLabel)}</span>
                </DsButton>
              );
            })}
          </div>
        )}
        
        {!drafting && <SearchFeedback
          shortQuery={shortQuery}
          failures={failures}
          loading={isResourceSearching}
          onRetry={() => { inputRef.current?.focus(); retry(); }}
        />}
        {!drafting && resourceSearchEnabled && !sessionSearchOnly && searchTerm.length >= 2
          && (effectiveScope === 'all' || effectiveScope === 'files')
          && !isResourceSearching && !failures.includes('files') && <LibrarySearchHint />}
        {/* 命令列表 */}
        <CustomScrollArea
          className="command-palette-scroll-area"
          nativeScrollbars={forcedColors || undefined}
          viewportRef={listRef}
          viewportClassName="command-palette-list"
          viewportProps={{
            role: 'listbox',
            id: listboxId,
            'aria-label': sessionSearchOnly
              ? t('command_palette:resource_sessions')
              : t('command_palette:results_label', 'Command results'),
            'aria-busy': isResourceSearching,
          } as React.HTMLAttributes<HTMLDivElement>}
          hideTrackWhenIdle={true}
          trackOffsetTop={4}
          trackOffsetBottom={4}
          trackOffsetRight={4}
          fullHeight={false}
        >
          {drafting ? null : flatCommands.length === 0 ? (
            isResourceSearching ? (
              <div
                className="command-palette-empty"
                role="status"
                data-testid="command-palette-searching"
              >
                {t('command_palette:resource_searching')}
              </div>
            ) : failures.length || shortQuery ? null : sessionSearchOnly && !searchTerm ? (
              <div
                className="command-palette-empty"
                role="status"
                data-testid="command-palette-session-min-chars"
              >
                {t('command_palette:session_search_min_chars')}
              </div>
            ) : viewMode === 'search' && effectiveScope === 'files' && searchTerm.length < 2 ? (
              <div
                className="command-palette-empty"
                role="status"
                data-testid="command-palette-scope-min-chars"
              >
                {t('command_palette:scope_files_min_chars', 'Type at least 2 characters to search files and notes')}
              </div>
            ) : viewMode === 'search' && effectiveScope === 'flashcards' && searchTerm.length < 2 ? (
              <div
                className="command-palette-empty"
                role="status"
                data-testid="command-palette-scope-min-chars"
              >
                {t('command_palette:scope_flashcards_min_chars', 'Type at least 2 characters to search flashcards')}
              </div>
            ) : (
              <div
                className="command-palette-empty flex flex-col items-center justify-center gap-1.5"
                role="status"
                data-testid="command-palette-empty"
              >
                <div className="font-medium text-foreground/85">
                  {viewMode === 'recent'
                    ? t('command_palette:no_recent')
                    : viewMode === 'favorites'
                      ? t('command_palette:no_favorites')
                      : t(sessionSearchOnly ? 'command_palette:no_results_simple' : 'command_palette:no_results')}
                </div>
                {viewMode === 'search' && (searchTerm.length > 0 || effectiveScope !== 'all') ? (
                  <>
                    {!sessionSearchOnly && (
                      <p className="text-xs text-muted-foreground">
                        {t('command_palette:no_results_hint')}
                      </p>
                    )}
                    <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
                      <DsButton
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="command-palette-clear-search"
                        onClick={handleClearSearch}
                        className="h-auto lg:h-7 px-3 py-1.5 text-xs rounded-lg border-border/60 bg-background/80 text-foreground hover:bg-muted active:scale-[0.98] transition-[background-color,border-color,color,transform] duration-150 motion-reduce:transition-none motion-reduce:active:scale-100"
                      >
                        {t('command_palette:clear_search')}
                      </DsButton>
                      {!sessionSearchOnly && (
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          data-testid="command-palette-ask-ai"
                          onClick={handleAskAi}
                          className="h-auto lg:h-7 gap-1.5 px-3 py-1.5 text-xs rounded-lg border-primary/30 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary active:scale-[0.98] transition-[background-color,border-color,color,transform] duration-150 motion-reduce:transition-none motion-reduce:active:scale-100"
                        >
                          <ChatCenteredText size={14} />
                          <span>{t('command_palette:ask_ai')}</span>
                        </DsButton>
                      )}
                    </div>
                  </>
                ) : viewMode === 'recent' || viewMode === 'favorites' ? (
                  <div className="mt-2">
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="command-palette-browse-all"
                      onClick={handleBrowseAll}
                      className="h-auto lg:h-7 px-3 py-1.5 text-xs rounded-lg border-border/60 bg-background/80 text-foreground hover:bg-muted active:scale-[0.98] transition-[background-color,border-color,color,transform] duration-150 motion-reduce:transition-none motion-reduce:active:scale-100"
                    >
                      {t('command_palette:browse_all_commands')}
                    </DsButton>
                  </div>
                ) : null}
              </div>
            )
          ) : (
            <>
              {Array.from(groupedCommands.entries()).map(([category, commands]) => {
                // 处理特殊分组标签
                let categoryLabel: string;
                if (category === 'recent') {
                  categoryLabel = t('command_palette:mode_recent');
                } else if (category === 'favorites') {
                  categoryLabel = t('command_palette:mode_favorites');
                } else if (category === 'files') {
                  categoryLabel = t('command_palette:resource_files');
                } else if (category === 'flashcards') {
                  categoryLabel = t('command_palette:resource_flashcards', { defaultValue: '闪卡' });
                } else if (category === 'sessions') {
                  categoryLabel = t('command_palette:resource_sessions');
                } else {
                  categoryLabel = t(
                    `command_palette:categories.${category}`,
                    { defaultValue: CATEGORY_LABELS[category as CommandCategory] || category }
                  );
                }

                return (
                  <div
                    key={category}
                    className="command-palette-group"
                    role="group"
                    aria-labelledby={groupLabelId(category)}
                  >
                    <div className="command-palette-group-label" id={groupLabelId(category)}>
                      {categoryLabel}
                    </div>
                    {commands.map((command) => {
                      const flatIndex = currentFlatIndex++;
                      const isSelected = flatIndex === selectedIndex;
                      const isEnabled = !command.isEnabled || command.isEnabled(deps);
                      const Icon = command.icon;
                      const isResource = command.id.startsWith(RESOURCE_COMMAND_PREFIX);
                      const displayName = isResource
                        ? command.name
                        : t(`command_palette:commands.${command.id}`, command.name);
                      const displayDescription = command.description
                        ? (isResource
                            ? command.description
                            : t(`command_palette:descriptions.${command.id}`, command.description))
                        : '';
                      const highlightNeedle = viewMode === 'search' ? searchTerm : '';
                      const filename = category === 'files' && splitFilenameForMiddleEllipsis(displayName);

                      return (
                        <div
                          key={command.id}
                          id={optionId(flatIndex)}
                          data-index={flatIndex}
                          className={cn(
                            'command-palette-item motion-reduce:transition-none',
                            isSelected && 'command-palette-item-selected',
                            !isEnabled && 'command-palette-item-disabled'
                          )}
                          onClick={() => isEnabled && handleCommandClick(command)}
                          onMouseMove={() => {
                            // 键盘滚动会使静止指针下方换行，mouseenter 会覆盖键盘选择。
                            isKeyboardNavRef.current = false;
                            if (!isSelected) setSelectedId(command.id);
                          }}
                          role="option"
                          aria-label={category === 'sessions' || category === 'files'
                            ? [displayName, displayDescription].filter(Boolean).join(' — ')
                            : undefined}
                          aria-selected={isSelected}
                          aria-disabled={!isEnabled}
                        >
                          <div className="command-palette-item-left">
                            {Icon && <Icon className="command-palette-item-icon" size={16} />}
                            <div
                              className="command-palette-item-text"
                              data-chat-result={category === 'sessions' || undefined}
                              data-file-result={category === 'files' || undefined}
                            >
                              <span className="command-palette-item-name" title={filename ? displayName : undefined}>
                                {filename ? (
                                  <>
                                    <span className="min-w-0 truncate">{renderHighlightedText(filename.head, highlightNeedle)}</span>
                                    <span data-file-tail className="shrink-0 whitespace-pre">{renderHighlightedText(filename.tail, highlightNeedle)}</span>
                                  </>
                                ) : renderHighlightedText(displayName, highlightNeedle)}
                              </span>
                              {displayDescription && (
                                <span className="command-palette-item-description" data-chat-snippet={category === 'sessions' || undefined}>
                                  {highlightNeedle
                                    ? renderHighlightedText(displayDescription, highlightNeedle)
                                    : displayDescription}
                                </span>
                              )}
                            </div>
                          </div>
                          {/* 收藏按钮（资源直达项为动态结果，不支持收藏） */}
                          {!isResource && (
                            <button
                              type="button"
                              className={cn(
                                'command-palette-item-favorite motion-reduce:transition-none',
                                commandFavorites.isFavorite(command.id) && 'command-palette-item-favorite-active'
                              )}
                              onClick={(e) => handleToggleFavorite(command.id, e)}
                              title={commandFavorites.isFavorite(command.id)
                                ? t('command_palette:unfavorite')
                                : t('command_palette:favorite')
                              }
                              // 图标按钮：读屏可访问名 = 收藏/取消收藏 + 命令名
                              aria-label={`${commandFavorites.isFavorite(command.id)
                                ? t('command_palette:unfavorite')
                                : t('command_palette:favorite')} — ${displayName}`}
                              aria-pressed={commandFavorites.isFavorite(command.id)}
                            >
                              {commandFavorites.isFavorite(command.id) ? (
                                <Star size={14} className="fill-current" />
                              ) : (
                                <StarHalf size={14} />
                              )}
                            </button>
                          )}
                          {/* 显示有效快捷键（优先使用自定义快捷键） */}
                          {!isResource && !isSmallScreen && (() => {
                            const effectiveShortcut = shortcutManager.getShortcut(command.id);
                            return effectiveShortcut ? (
                              <div className="command-palette-item-shortcut">
                                {formatShortcut(effectiveShortcut)}
                              </div>
                            ) : null;
                          })()}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
              {isResourceSearching && (
                <div
                  className="px-3 py-2 text-xs text-muted-foreground"
                  role="status"
                  data-testid="command-palette-searching-more"
                >
                  {t('command_palette:resource_searching')}
                </div>
              )}
            </>
          )}
        </CustomScrollArea>

        {showResultCount && (
          <div
            className="sr-only"
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid="command-palette-result-status"
          >
            {t('command_palette:result_count', { count: flatCommands.length })}
          </div>
        )}
        
        {/* 底部提示（键盘操作提示，仅桌面显示） */}
        {!isSmallScreen && (
        <div className="command-palette-footer">
          <div className="command-palette-hint">
            <span className="command-palette-hint-key">↑↓</span>
            <span>{t('command_palette:hint_navigate')}</span>
          </div>
          <div className="command-palette-hint">
            <span className="command-palette-hint-key" aria-hidden="true">
              <ArrowElbowDownLeft size={12} />
            </span>
            <span>{t('command_palette:hint_execute')}</span>
          </div>
          <div className="command-palette-hint">
            <span className="command-palette-hint-key">{formatShortcut('tab')}</span>
            <span>{t('command_palette:hint_switch')}</span>
          </div>
          <div className="command-palette-hint">
            <span className="command-palette-hint-key">{formatShortcut('escape')}</span>
            <span>{t('command_palette:hint_close')}</span>
          </div>
          {showResultCount && (
            <span
              data-testid="command-palette-footer-count"
              className="ml-auto font-mono tabular-nums text-xs text-muted-foreground"
            >
              {t('command_palette:result_count', { count: flatCommands.length })}
            </span>
          )}
        </div>
        )}
      </div>
    </div>
  );
}

export default CommandPalette;
