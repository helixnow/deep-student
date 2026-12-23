import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import {
  consumePendingMemoryLocate,
  peekPendingMemoryLocate,
  PENDING_MEMORY_LOCATE_EVENT,
} from '@/utils/pendingMemoryLocate';
/**
 * MemoryView - VFS Memory 管理视图
 *
 * ★ 2026-01：集成到 Learning Hub
 * ★ 2026-02：内联预览 + 跳转编辑器，移除编辑对话框
 * ★ 2026-07：全面内联化改造
 *   - 移除全部模态框（创建根目录 / 选择根目录均改为内联面板）
 *   - 拆分 loading 状态（列表 / 变更操作分离），请求序号防竞态
 *   - 删除改为行内二次确认，面板展开加入 disclosure 动效
 *   - 列表分页加载、键盘可达性、定位链路修复（peek → ready → consume）
 *
 * 功能：
 * 1. 显示记忆列表（基于 VFS 笔记）
 * 2. 搜索记忆
 * 3. 创建/编辑/删除记忆
 * 4. 配置记忆根文件夹
 * 5. 内联展开预览，点击跳转到笔记编辑器
 */

import React, { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { fileManager } from '@/utils/fileManager';
import { motion, AnimatePresence } from 'framer-motion';
import { cn } from '@/utils/cn';
import { coarseHitClassFor24, coarseHitClassFor32 } from '@/components/ui/coarseHit';
import {
  AppMenu,
  AppMenuContent,
  AppMenuFooter,
  AppMenuItem,
  AppMenuLabel,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import {
  MagnifyingGlass,
  Plus,
  Trash,
  ArrowSquareOut,
  FolderOpen,
  ArrowClockwise,
  DotsThree,
  FileText,
  CircleNotch,
  WarningCircle,
  CaretRight,
  Download,
  CheckSquare,
  Square,
  PencilSimple,
  FloppyDisk,
  X,
  Star,
  Clock,
  Archive,
  ClockCounterClockwise,
  CheckCircle,
  XCircle,
  Lightning,
  Robot,
  User,
  List,
  GitBranch,
  Folder,
  ListPlus,
  Brain,
} from '@phosphor-icons/react';
import { MemoryKernelPanel } from './MemoryKernelPanel';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { Textarea } from '@/components/ui/shad/Textarea';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/shad/Select';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { isMobilePlatform } from '@/utils/platform';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useDisclosureMotion } from '@/features/chat/hooks/useDisclosureMotion';
import {
  getMemoryConfig,
  setMemoryRootFolder,
  createMemoryRootFolder,
  searchMemory,
  readMemory,
  writeMemorySmart,
  writeMemoryBatch,
  listMemory,
  deleteMemory,
  restoreStaleMemory,
  restoreArchivedMemory,
  updateMemoryById,
  exportAllMemories,
  getMemoryProfile,
  getMemoryAuditLogs,
  setMemoryAutoExtractFrequency,
  getMemoryTree,
  moveMemoryToFolder,
  type AutoExtractFrequency,
  type MemoryConfig,
  type MemoryListItem,
  type MemorySearchResult,
  type MemoryReadOutput,
  type MemoryProfileSection,
  type MemoryAuditLogItem,
  type FolderTreeNode,
  type MemoryTypeValue,
  type MemoryPurposeType,
  batchDeleteMemories,
} from '@/api/memoryApi';
import { folderApi } from '@/dstu';
import type { FolderTreeNode as DstuFolderTreeNode } from '@/dstu/types/folder';
import type { ResourceListItem } from '../types';
import { registerMemoryDomainRefresh } from './memoryDomainRefresh';
import { registerDomainListener } from '@/features/workbench';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import {
  isInternalMemoryVfsName,
  isInternalMemoryVfsNode,
  localizeMemoryFolderPath,
  localizeMemoryFolderTitle,
  localizeMemorySubjectLabel,
} from '../memoryFolderLabels';

// ============================================================================
// 常量与类型定义
// ============================================================================

const AUDIT_LOG_PAGE_SIZE = 30;
const LIST_PAGE_SIZE = 100;
/** 行内删除确认的自动复位时间 */
const DELETE_CONFIRM_TIMEOUT_MS = 3000;

/**
 * 将记忆系统内部保留标识统一映射为面向学习者的自然语言，防止审计日志、预览或标题裸露内部键名。
 */
export function sanitizeMemoryDisplayText(rawText: string | null | undefined, language?: string): string {
  if (!rawText) return '';
  const isEn = (language ?? '').toLowerCase().startsWith('en');
  const profileLabel = isEn ? 'Learner Profile' : '学习者画像';
  const rulesLabel = isEn ? 'Explicit Learning Rules' : '显式学习规则';
  const systemLabel = isEn ? 'System Memory' : '系统记忆';
  return rawText
    .replace(/__(?:learner|user)_profile__/g, profileLabel)
    .replace(/__memory_hard_rules__/g, rulesLabel)
    .replace(/__system__/g, systemLabel)
    .replace(/__cat_path:([^_\n]+?)__/g, (_m, pathPart: string) => pathPart.trim())
    .replace(/\b(?:subject|mode):([a-zA-Z0-9_-]+)/g, (full) =>
      localizeMemorySubjectLabel(full, language),
    );
}

/**
 * 将记忆系统内部保留标题映射到面向学习者的友好名称，同时去除误存的原始 `# ` Markdown 标题符。
 */
export function formatMemoryDisplayTitle(rawTitle: string | null | undefined, language?: string): string {
  const trimmed = (rawTitle ?? '').trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/^#{1,6}\s+/, '').trim();
  if (/^(?:subject|mode)\s*:/i.test(stripped)) {
    return localizeMemorySubjectLabel(stripped, language);
  }
  return sanitizeMemoryDisplayText(stripped, language);
}

/**
 * 将画像 Markdown 段落解析为干净的结构化行（剥离原始 `# ` / `## ` 标题符与 `**` 标记，
 * 避免向学习者直接裸露 Markdown 源码）。
 */
function renderProfileMarkdownSection(content: string): React.ReactNode {
  const lines = content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line));

  const renderInlineText = (text: string): React.ReactNode => {
    const clean = text.replace(/`([^`]+)`/g, '$1');
    const parts = clean.split(/(\*\*[^*]+\*\*)/g);
    if (parts.length === 1) return clean;
    return parts.map((part, idx) => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return <strong key={idx} className="font-medium text-foreground/85">{part.slice(2, -2)}</strong>;
      }
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    });
  };

  return (
    <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
      {lines.map((line, index) => {
        const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
        if (headingMatch) {
          return (
            <div key={index} className="pt-1 first:pt-0 text-xs font-medium text-foreground/85">
              {renderInlineText(headingMatch[1])}
            </div>
          );
        }
        const bulletMatch = line.match(/^[-*+•]\s+(.+)$/);
        if (bulletMatch) {
          return (
            <div key={index} className="flex items-start gap-1.5 pl-1">
              <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden="true" />
              <span className="min-w-0 flex-1">{renderInlineText(bulletMatch[1])}</span>
            </div>
          );
        }
        return (
          <p key={index} className="m-0">
            {renderInlineText(line)}
          </p>
        );
      })}
    </div>
  );
}

interface MemoryViewProps {
  className?: string;
  /** 打开应用回调 - 用于在右侧面板打开笔记编辑器 */
  onOpenApp?: (item: ResourceListItem) => void;
}

// ============================================================================
// 主组件
// ============================================================================

export const MemoryView: React.FC<MemoryViewProps> = ({ className, onOpenApp }) => {
  const { t, i18n } = useTranslation(['learningHub', 'common']);
  const disclosureMotion = useDisclosureMotion();

  // 触屏统一在展开的操作栏内删除，避免折叠列表和目录树逐行显示垃圾桶。
  const touchPrimary = useMediaQuery('(pointer: coarse)') || isMobilePlatform();

  // ========== 状态 ==========
  const [config, setConfig] = useState<MemoryConfig | null>(null);
  const [memoryRevision, setMemoryRevision] = useState(0);
  const [memories, setMemories] = useState<MemoryListItem[]>([]);
  const [nextMemoryOffset, setNextMemoryOffset] = useState<number | null>(null);
  const [searchResults, setSearchResults] = useState<MemorySearchResult[]>([]);
  // ★ loading 拆分：列表加载 / 搜索 / 变更类操作互不干扰
  const [isListLoading, setIsListLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchMode, setIsSearchMode] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [locateId, setLocateId] = useState<string | null>(null);

  // 内联表单状态
  const [isCreatingInline, setIsCreatingInline] = useState(false);
  const [showCreateRootForm, setShowCreateRootForm] = useState(false);

  // 文件夹列表（用于选择根文件夹）
  const [folderList, setFolderList] = useState<Array<{ id: string; title: string }>>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  // ★ 内联根目录选择面板（原为模态框）
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState('');

  // ★ 画像状态
  const [profileSections, setProfileSections] = useState<MemoryProfileSection[]>([]);
  const [showProfile, setShowProfile] = useState(false);
  const [isLoadingProfile, setIsLoadingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  // ★ 内联展开状态
  const [expandedMemoryId, setExpandedMemoryId] = useState<string | null>(null);
  const [expandedContent, setExpandedContent] = useState<MemoryReadOutput | null>(null);
  const [isLoadingContent, setIsLoadingContent] = useState(false);

  // 创建记忆状态
  const [newMemoryTitle, setNewMemoryTitle] = useState('');
  const [newMemoryContent, setNewMemoryContent] = useState('');
  const [newMemoryFolderPath, setNewMemoryFolderPath] = useState('');
  const [newMemoryType, setNewMemoryType] = useState<MemoryTypeValue>('study');
  const [newMemoryPurpose, setNewMemoryPurpose] = useState<MemoryPurposeType>('memorized');
  // 子目录/分组内联创建与移动状态 (Memory v2 M3-tail)
  const [showCreateSubfolderForm, setShowCreateSubfolderForm] = useState(false);
  const [newSubfolderTitle, setNewSubfolderTitle] = useState('');
  const [extraFolderPaths, setExtraFolderPaths] = useState<string[]>([]);
  const [isBatchImporting, setIsBatchImporting] = useState(false);
  const [batchImportText, setBatchImportText] = useState('');
  const [batchImportType, setBatchImportType] = useState<MemoryTypeValue>('study');
  const [batchImportPurpose, setBatchImportPurpose] = useState<MemoryPurposeType>('memorized');
  const [newRootFolderTitle, setNewRootFolderTitle] = useState('');

  // ★ 批量选择状态
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // ★ 行内删除二次确认（替代阻塞式 confirm）
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [confirmingBatchDelete, setConfirmingBatchDelete] = useState(false);
  const deleteConfirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ★ 内联编辑状态
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');

  // ★ 树状视图状态
  const [viewMode, setViewMode] = useState<'list' | 'tree'>('list');
  const [treeData, setTreeData] = useState<FolderTreeNode | null>(null);
  const [isLoadingTree, setIsLoadingTree] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());

  // ★ 审计日志状态
  const [showAuditLog, setShowAuditLog] = useState(false);
  const [auditLogs, setAuditLogs] = useState<MemoryAuditLogItem[]>([]);
  const [isLoadingAuditLog, setIsLoadingAuditLog] = useState(false);
  const [hasMoreAuditLogs, setHasMoreAuditLogs] = useState(false);
  // ★ Radix Select 不允许空字符串 value，使用 'all' 作为“无筛选”哨兵值
  const [auditSourceFilter, setAuditSourceFilter] = useState<string>('all');
  const [auditSuccessFilter, setAuditSuccessFilter] = useState<string>('all');
  const [auditLoadError, setAuditLoadError] = useState<string | null>(null);

  // ========== 请求序号（防止慢响应覆盖新状态） ==========
  const configReqIdRef = useRef(0);
  const rootEpochRef = useRef(0);
  const listReqIdRef = useRef(0);
  const loadedPages = useRef(1);
  const treeReqIdRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const expandReqIdRef = useRef(0);
  const expandedIdRef = useRef(expandedMemoryId);
  expandedIdRef.current = expandedMemoryId;
  const activeQuery = useRef('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const auditReqIdRef = useRef(0);
  const profileReqIdRef = useRef(0);
  const scrollHostRef = useRef<HTMLDivElement | null>(null);
  const autoInitRootRef = useRef(false);

  // ========== 加载配置和记忆列表 ==========
  const loadConfig = useCallback(async () => {
    const reqId = ++configReqIdRef.current;
    try {
      let cfg = await getMemoryConfig();
      if (reqId !== configReqIdRef.current) return;
      // 首次进入记忆管理且尚未配置根文件夹时，静默初始化默认记忆根目录，避免被空白配置引导页拦住
      if (!cfg?.memoryRootFolderId && !autoInitRootRef.current) {
        autoInitRootRef.current = true;
        try {
          const defaultTitle = t('learningHub:memory.defaultRootTitle', { defaultValue: 'AI 记忆' });
          await createMemoryRootFolder(defaultTitle);
          cfg = await getMemoryConfig();
        } catch (initError) {
          console.warn('[MemoryView] Auto-init default memory root folder skipped:', initError);
        }
      }
      if (reqId !== configReqIdRef.current) return;
      setConfig(cfg);
      setConfigError(null);
    } catch (error: unknown) {
      if (reqId !== configReqIdRef.current) return;
      console.error('[MemoryView] Failed to load config:', error);
      const errorMsg = t('memory.config_load_error');
      setConfigError(errorMsg);
    }
  }, [t]);

  // 兼容先分页再过滤的旧宿主。整页隐藏时继续读取，偏移量只按宿主返回条数推进。
  const readMemoryPage = useCallback(async (offset: number, reqId: number) => {
    while (reqId === listReqIdRef.current) {
      const items = await listMemory(undefined, LIST_PAGE_SIZE, offset);
      if (reqId !== listReqIdRef.current) return null;
      offset += items.length;
      const visible = items.filter((item) =>
        !isInternalMemoryVfsNode({ name: item.title, path: item.folderPath }),
      );
      if (visible.length || items.length < LIST_PAGE_SIZE) {
        return { visible, nextOffset: items.length < LIST_PAGE_SIZE ? null : offset };
      }
    }
    return null;
  }, []);

  const loadMemories = useCallback(async () => {
    if (!config?.memoryRootFolderId) return;

    const reqId = ++listReqIdRef.current;
    setIsLoadingMore(false);
    setLoadMoreFailed(false);
    setIsListLoading(true);
    try {
      // Rebuild the loaded prefix after a mutation. Removing an earlier row
      // shifts later offsets, and a first-page-only refresh loses the current row.
      let offset: number | null = 0;
      const rows = new Map<string, MemoryListItem>();
      let count = 0;
      while (offset !== null && count < loadedPages.current) {
        const page = await readMemoryPage(offset, reqId);
        if (!page || reqId !== listReqIdRef.current) return;
        for (const item of page.visible) rows.set(item.id, item);
        offset = page.nextOffset;
        count++;
      }
      loadedPages.current = count;
      setMemories([...rows.values()]);
      setNextMemoryOffset(offset);
      setLoadError(null);
    } catch (error: unknown) {
      if (reqId !== listReqIdRef.current) return;
      console.error('[MemoryView] Failed to load memories:', error);
      const errorMsg = t('memory.load_error');
      setLoadError(errorMsg);
    } finally {
      if (reqId === listReqIdRef.current) {
        setIsListLoading(false);
      }
    }
  }, [config?.memoryRootFolderId, readMemoryPage, t]);

  // ★ 分页加载更多（原实现硬截断 100 条且无提示）
  const handleLoadMoreMemories = useCallback(async () => {
    if (!config?.memoryRootFolderId || isListLoading || isLoadingMore || nextMemoryOffset === null) return;
    const reqId = listReqIdRef.current;
    setIsLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const page = await readMemoryPage(nextMemoryOffset, reqId);
      if (!page || reqId !== listReqIdRef.current) return;
      loadedPages.current++;
      setMemories(prev => {
        const seen = new Set(prev.map(m => m.id));
        return [...prev, ...page.visible.filter(item => !seen.has(item.id))];
      });
      setNextMemoryOffset(page.nextOffset);
    } catch (error: unknown) {
      if (reqId !== listReqIdRef.current) return;
      console.error('[MemoryView] Failed to load more memories:', error);
      setLoadMoreFailed(true);
      showGlobalNotification('error', t('memory.load_error'));
    } finally {
      if (reqId === listReqIdRef.current) setIsLoadingMore(false);
    }
  }, [config?.memoryRootFolderId, isListLoading, isLoadingMore, nextMemoryOffset, readMemoryPage, t]);

  const loadTree = useCallback(async () => {
    if (!config?.memoryRootFolderId) return;
    const reqId = ++treeReqIdRef.current;
    setIsLoadingTree(true);
    try {
      const tree = await getMemoryTree();
      if (reqId !== treeReqIdRef.current) return;
      setTreeData(tree);
      setTreeError(null);
    } catch (error: unknown) {
      if (reqId !== treeReqIdRef.current) return;
      console.error('[MemoryView] Failed to load tree:', error);
      setTreeError(t('memory.tree_load_error'));
    } finally {
      if (reqId === treeReqIdRef.current) {
        setIsLoadingTree(false);
      }
    }
  }, [config?.memoryRootFolderId, t]);

  useEffect(() => {
    loadConfig();
    const onConfigChanged = () => {
      void loadConfig();
    };
    window.addEventListener('memory-config-changed', onConfigChanged);
    return () => window.removeEventListener('memory-config-changed', onConfigChanged);
  }, [loadConfig]);

  useEffect(() => {
    if (config?.memoryRootFolderId) {
      loadMemories();
    }
  }, [config?.memoryRootFolderId, loadMemories]);

  useEffect(() => {
    if (config?.memoryRootFolderId && viewMode === 'tree') {
      loadTree();
    }
  }, [config?.memoryRootFolderId, viewMode, loadTree]);

  // ★ 域事件刷新：树视图未激活时跳过树刷新，避免无谓请求
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const refreshTreeIfVisible = useCallback(() => {
    if (viewModeRef.current === 'tree') {
      return loadTree();
    }
    return Promise.resolve();
  }, [loadTree]);

  useEffect(() => {
    if (newMemoryType !== 'fact' && newMemoryPurpose === 'systemic') {
      setNewMemoryPurpose('memorized');
    }
  }, [newMemoryType, newMemoryPurpose]);

  useEffect(() => {
    if (batchImportType !== 'fact' && batchImportPurpose === 'systemic') {
      setBatchImportPurpose('memorized');
    }
  }, [batchImportType, batchImportPurpose]);

  useEffect(() => () => {
    rootEpochRef.current++;
    configReqIdRef.current++;
    profileReqIdRef.current++;
    listReqIdRef.current++;
    treeReqIdRef.current++;
    searchReqIdRef.current++;
    expandReqIdRef.current++;
    if (deleteConfirmTimerRef.current) {
      clearTimeout(deleteConfirmTimerRef.current);
    }
  }, []);

  // ========== 搜索 ==========
  const viewModeBeforeSearch = useRef<'list' | 'tree'>('list');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [searchFailed, setSearchFailed] = useState(false);

  const handleClearSearch = useCallback(() => {
    searchReqIdRef.current++;
    activeQuery.current = '';
    setSearchQuery('');
    setSubmittedQuery('');
    setSearchFailed(false);
    setIsSearching(false);
    setIsSearchMode(false);
    setSearchResults([]);
    setSelectedIds(new Set());
    setConfirmingDeleteId(null);
    setConfirmingBatchDelete(false);
    if (isSearchMode) setViewMode(viewModeBeforeSearch.current);
  }, [isSearchMode]);

  const clearAndFocusSearch = useCallback(() => {
    handleClearSearch();
    searchInputRef.current?.focus();
  }, [handleClearSearch]);

  // 同目录的配置更新保留用户的检索。只有根目录切换才让旧请求和选区失效，
  // 在绘制新目录前撤下旧结果，避免从新目录操作先前的条目。
  const previousRootId = useRef(config?.memoryRootFolderId);
  useLayoutEffect(() => {
    const nextRootId = config?.memoryRootFolderId;
    if (previousRootId.current === nextRootId) return;
    previousRootId.current = nextRootId;
    rootEpochRef.current++;
    handleClearSearch();
    listReqIdRef.current++;
    treeReqIdRef.current++;
    expandReqIdRef.current++;
    loadedPages.current = 1;
    profileReqIdRef.current++;
    setProfileSections([]);
    setProfileError(null);
    setLoadError(null);
    setLoadMoreFailed(false);
    setIsListLoading(Boolean(nextRootId));
    setIsLoadingMore(false);
    setIsMutating(false);
    setLocateId(null);
    setMemories([]);
    setNextMemoryOffset(null);
    setTreeData(null);
    setTreeError(null);
    setExpandedFolders(new Set());
    setExpandedMemoryId(null);
    setExpandedContent(null);
    setIsLoadingContent(false);
    setBatchMode(false);
    setConfirmingDeleteId(null);
    setEditingMemoryId(null);
    setEditContent('');
    setExtraFolderPaths([]);
  }, [config?.memoryRootFolderId, handleClearSearch]);

  const runSearch = useCallback(async (query: string) => {
    activeQuery.current = query;
    setSelectedIds(new Set());
    setConfirmingDeleteId(null);
    setConfirmingBatchDelete(false);
    const reqId = ++searchReqIdRef.current;
    setSearchResults([]);
    setSearchFailed(false);
    setIsSearching(true);
    setIsSearchMode(true);
    setViewMode('list');
    try {
      const results = await searchMemory(query, 20);
      if (reqId !== searchReqIdRef.current) return;
      setSubmittedQuery(query);
      setSearchResults(results.filter((r) =>
        !isInternalMemoryVfsNode({ name: r.noteTitle, path: r.folderPath }),
      ));
    } catch (error: unknown) {
      if (reqId !== searchReqIdRef.current) return;
      console.error('[MemoryView] Search failed:', error);
      setSubmittedQuery(query);
      setSearchResults([]);
      setSearchFailed(true);
    } finally {
      if (reqId === searchReqIdRef.current) setIsSearching(false);
    }
  }, []);

  const handleSearch = useCallback((query = searchQuery.trim()) => {
    setLocateId(null);
    if (!query) return handleClearSearch();
    if (!isSearchMode) viewModeBeforeSearch.current = viewMode;
    void runSearch(query);
  }, [searchQuery, handleClearSearch, isSearchMode, viewMode, runSearch]);

  const refreshSearch = useCallback(() => {
    if (activeQuery.current) void runSearch(activeQuery.current);
  }, [runSearch]);

  // ========== 创建记忆 ==========
  const handleCreateMemory = useCallback(async () => {
    if (!newMemoryTitle.trim() || !newMemoryContent.trim()) {
      showGlobalNotification('error', t('memory.empty_content'));
      return;
    }

    const epoch = rootEpochRef.current;
    setIsMutating(true);
    try {
      const purposeArg = newMemoryPurpose !== 'memorized' ? newMemoryPurpose : undefined;
      const folderArg = newMemoryFolderPath.trim() || undefined;
      const result = await writeMemorySmart(newMemoryTitle, newMemoryContent, folderArg, newMemoryType, purposeArg);
      if (epoch !== rootEpochRef.current) return;
      let msg: string;
      let level: 'success' | 'warning' = 'success';
      const writeSucceeded = result.event === 'ADD' || result.event === 'UPDATE' || result.event === 'APPEND' || result.event === 'DELETE';
      if (result.downgraded) {
        msg = t('memory.create_downgraded');
        level = 'warning';
      } else if (result.event === 'FILTERED') {
        msg = result.reason || t('memory.create_filtered');
        level = 'warning';
      } else if (result.event === 'NONE') {
        msg = t('memory.create_already_exists');
        level = 'warning';
      } else {
        msg = t('memory.create_success');
      }
      showGlobalNotification(level, msg);
      if (writeSucceeded) {
        if (folderArg) {
          setExtraFolderPaths((prev) => (prev.includes(folderArg) ? prev : [...prev, folderArg]));
        }
        setIsCreatingInline(false);
        setNewMemoryTitle('');
        setNewMemoryContent('');
        setNewMemoryType('study');
        setNewMemoryPurpose('memorized');
        loadMemories();
        refreshSearch();
        if (viewModeRef.current === 'tree') {
          loadTree();
        }
      }
    } catch (error: unknown) {
      if (epoch !== rootEpochRef.current) return;
      console.error('[MemoryView] Create failed:', error);
      showGlobalNotification('error', t('memory.create_error'));
    } finally {
      if (epoch === rootEpochRef.current) setIsMutating(false);
    }
  }, [newMemoryTitle, newMemoryContent, newMemoryFolderPath, newMemoryType, newMemoryPurpose, t, loadMemories, loadTree, refreshSearch]);

  // ========== 页内新建子目录 / 分组 ==========
  const handleCreateSubfolder = useCallback(async () => {
    const title = newSubfolderTitle.trim();
    if (!title || !config?.memoryRootFolderId) return;
    setIsMutating(true);
    try {
      const res = await folderApi.createFolder(title, config.memoryRootFolderId);
      if (!res.ok) {
        throw new Error(res.error?.message || 'create subfolder failed');
      }
      setExtraFolderPaths((prev) => (prev.includes(title) ? prev : [...prev, title]));
      setNewMemoryFolderPath(title);
      setNewSubfolderTitle('');
      setShowCreateSubfolderForm(false);
      showGlobalNotification('success', t('learningHub:memory.subfolder_created', { defaultValue: `已新建分组「${title}」`, title }));
      loadTree();
    } catch (error: unknown) {
      console.error('[MemoryView] Create subfolder failed:', error);
      showGlobalNotification('error', t('learningHub:memory.subfolder_create_error', { defaultValue: '新建分组失败' }));
    } finally {
      setIsMutating(false);
    }
  }, [newSubfolderTitle, config?.memoryRootFolderId, t, loadTree]);

  // ========== 内联展开预览 ==========
  const closeDetails = useCallback(() => {
    expandReqIdRef.current++;
    setExpandedMemoryId(null);
    setExpandedContent(null);
    setIsLoadingContent(false);
  }, []);

  const loadDetails = useCallback(async (noteId: string) => {
    const reqId = ++expandReqIdRef.current;
    setExpandedMemoryId(noteId);
    setExpandedContent(null);
    setIsLoadingContent(true);
    try {
      const memory = await readMemory(noteId);
      if (reqId !== expandReqIdRef.current) return;
      if (memory && memory.noteId !== noteId) throw new Error('Unexpected memory ID');
      if (memory?.noteId === noteId && !isInternalMemoryVfsNode({ name: memory.title, path: memory.folderPath })) {
        setExpandedContent(memory);
      } else {
        // The note may have been removed or moved since listing. Drop its
        // cached title and snippet, but keep the row retryable on read errors.
        setMemories(rows => rows.filter(row => row.id !== noteId));
        setSearchResults(hits => hits.filter(hit => hit.noteId !== noteId));
        showGlobalNotification(
          'warning',
          t('memory.read_not_found')
        );
        setExpandedMemoryId(null);
      }
    } catch (error: unknown) {
      if (reqId !== expandReqIdRef.current) return;
      console.error('[MemoryView] Read failed:', error);
      showGlobalNotification('error', t('memory.read_error'));
      setExpandedMemoryId(null);
    } finally {
      if (reqId === expandReqIdRef.current) {
        setIsLoadingContent(false);
      }
    }
  }, [t]);

  const refreshMemory = useCallback(() => {
    setMemoryRevision(revision => revision + 1);
    void loadMemories();
    if (isMutating) return;
    refreshSearch();
    const id = expandedIdRef.current;
    if (id && id !== editingMemoryId) void loadDetails(id);
  }, [loadMemories, refreshSearch, isMutating, editingMemoryId, loadDetails]);

  useEffect(() => registerMemoryDomainRefresh(refreshMemory, refreshTreeIfVisible, loadConfig),
    [refreshMemory, refreshTreeIfVisible, loadConfig]);

  // The Notes editor saves titles and bodies through DSTU, bypassing memory writes.
  useEffect(() => {
    const ids = new Set(memories.map(memory => memory.id));
    for (const hit of searchResults) ids.add(hit.noteId);
    if (!ids.size) return;
    return registerDomainListener('dstu:change', ({ entityIds }) => {
      if (!entityIds?.some(id => ids.has(id))) return;
      refreshMemory();
      refreshTreeIfVisible();
    });
  }, [memories, searchResults, refreshMemory, refreshTreeIfVisible]);

  const handleToggleExpand = useCallback((noteId: string) => {
    setLocateId(null);
    setConfirmingDeleteId(null);
    if (expandedMemoryId === noteId) closeDetails();
    else void loadDetails(noteId);
  }, [closeDetails, expandedMemoryId, loadDetails]);

  // ========== 移动记忆到指定分组 ==========
  const handleMoveMemory = useCallback(async (noteId: string, targetFolderPath: string) => {
    const target = targetFolderPath.trim();
    if (!target) return;
    const epoch = rootEpochRef.current;
    setIsMutating(true);
    try {
      await moveMemoryToFolder(noteId, target);
      if (epoch !== rootEpochRef.current) return;
      setExtraFolderPaths((prev) => (prev.includes(target) ? prev : [...prev, target]));
      showGlobalNotification('success', t('learningHub:memory.move_success', { defaultValue: `已移动到「${target}」`, folder: target }));
      loadMemories();
      if (viewModeRef.current === 'tree') {
        loadTree();
      }
      refreshSearch();
      if (expandedIdRef.current === noteId) void loadDetails(noteId);
    } catch (error: unknown) {
      if (epoch !== rootEpochRef.current) return;
      console.error('[MemoryView] Move failed:', error);
      showGlobalNotification('error', t('learningHub:memory.move_error', { defaultValue: '移动记忆失败' }));
    } finally {
      if (epoch === rootEpochRef.current) setIsMutating(false);
    }
  }, [t, loadMemories, loadTree, loadDetails, refreshSearch]);

  const handleBatchMove = useCallback(async (targetFolderPath: string) => {
    const target = targetFolderPath.trim();
    if (!target || selectedIds.size === 0) return;
    const epoch = rootEpochRef.current;
    setIsMutating(true);
    try {
      let succeeded = 0;
      let failed = 0;
      for (const id of selectedIds) {
        if (epoch !== rootEpochRef.current) return;
        try {
          await moveMemoryToFolder(id, target);
          succeeded++;
        } catch {
          failed++;
        }
      }
      if (epoch !== rootEpochRef.current) return;
      setExtraFolderPaths((prev) => (prev.includes(target) ? prev : [...prev, target]));
      showGlobalNotification(
        failed > 0 ? 'warning' : 'success',
        t('learningHub:memory.batch_move_result', {
          defaultValue: failed > 0 ? `已移动 ${succeeded} 条，失败 ${failed} 条` : `已将 ${succeeded} 条记忆移动到「${target}」`,
          succeeded,
          failed,
          folder: target,
        }),
      );
      setSelectedIds(new Set());
      setBatchMode(false);
      loadMemories();
      if (succeeded > 0) refreshSearch();
      if (viewModeRef.current === 'tree') {
        loadTree();
      }
    } finally {
      if (epoch === rootEpochRef.current) setIsMutating(false);
    }
  }, [selectedIds, t, loadMemories, loadTree, refreshSearch]);

  const handleCancelCreate = useCallback(() => {
    setIsCreatingInline(false);
    setNewMemoryTitle('');
    setNewMemoryContent('');
    setNewMemoryType('study');
    setNewMemoryPurpose('memorized');
  }, []);

  const handleCancelBatchImport = useCallback(() => {
    setIsBatchImporting(false);
    setBatchImportText('');
    setBatchImportType('study');
    setBatchImportPurpose('memorized');
  }, []);

  // ★ 创建与批量导入互斥展开（展开时确保滚动容器在顶部，表单立即落入视野）
  const handleOpenCreate = useCallback(() => {
    setIsBatchImporting(false);
    setIsCreatingInline(true);
    requestAnimationFrame(() => {
      scrollHostRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' as ScrollBehavior });
    });
  }, []);

  const handleOpenBatchImport = useCallback(() => {
    setIsCreatingInline(false);
    setIsBatchImporting(true);
    requestAnimationFrame(() => {
      scrollHostRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' as ScrollBehavior });
    });
  }, []);

  const parseBatchImportItems = useCallback((raw: string) => {
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const separators = ['\t', ' | ', '｜', '：', ':'];
        for (const separator of separators) {
          const index = line.indexOf(separator);
          if (index > 0) {
            const title = line.slice(0, index).trim();
            const content = line.slice(index + separator.length).trim();
            if (title && content) {
              return { title, content };
            }
          }
        }
        return { title: line, content: line };
      });
  }, []);

  const handleBatchImport = useCallback(async () => {
    const items = parseBatchImportItems(batchImportText);
    if (items.length === 0) {
      showGlobalNotification('error', t('memory.batch_import_empty'));
      return;
    }

    const epoch = rootEpochRef.current;
    setIsMutating(true);
    try {
      const purposeArg = batchImportPurpose !== 'memorized' ? batchImportPurpose : undefined;
      const folderArg = newMemoryFolderPath.trim() || undefined;
      const result = await writeMemoryBatch(
        items.map((item) => ({
          ...item,
          memoryType: batchImportType,
          memoryPurpose: purposeArg,
        })),
        folderArg,
        batchImportType,
        purposeArg,
      );
      if (epoch !== rootEpochRef.current) return;

      const summary = t(
        'memory.batch_import_summary', {
          total: result.total,
          added: result.added,
          updated: result.updated,
          skipped: result.skipped,
          filtered: result.filtered,
        }
      );
      showGlobalNotification(result.filtered > 0 ? 'warning' : 'success', summary);
      if (result.added + result.updated > 0) {
        handleCancelBatchImport();
        loadMemories();
        refreshSearch();
        if (viewModeRef.current === 'tree') {
          void loadTree();
        }
      }
    } catch (error: unknown) {
      if (epoch !== rootEpochRef.current) return;
      console.error('[MemoryView] Batch import failed:', error);
      showGlobalNotification('error', t('memory.batch_import_error'));
    } finally {
      if (epoch === rootEpochRef.current) setIsMutating(false);
    }
  }, [batchImportPurpose, batchImportText, batchImportType, handleCancelBatchImport, loadMemories, loadTree, newMemoryFolderPath, parseBatchImportItems, refreshSearch, t]);

  // ========== 跳转到笔记编辑器 ==========
  const handleOpenInEditor = useCallback((noteId: string, title: string) => {
    if (onOpenApp) {
      // 通过 onOpenApp 回调在右侧面板打开笔记编辑器
      onOpenApp({
        id: noteId,
        title: title,
        type: 'note',
        previewType: 'markdown',
        updatedAt: Date.now(),
        sourceDb: 'notes',
        path: `/${noteId}`,
      });
    } else {
      // 回退方案：通过事件通知
      window.dispatchEvent(new CustomEvent('learningHubOpenNote', {
        detail: { noteId },
      }));
    }
  }, [onOpenApp]);

  // ========== 定位链路（聊天来源面板 → 展开对应记忆并滚动到可见区） ==========
  useEffect(() => {
    if (isListLoading || isLoadingMore || loadError || loadMoreFailed || isSearchMode) return;
    // The tree has IDs but no note titles. Fetch missing metadata before exposing
    // rows, including when a chat link targets a later page of the list.
    if (viewMode === 'tree' && nextMemoryOffset !== null) {
      void handleLoadMoreMemories();
      return;
    }
    if (!locateId || viewMode !== 'list') return;
    if (!memories.some(item => item.id === locateId)) {
      if (nextMemoryOffset !== null) void handleLoadMoreMemories();
      else {
        setLocateId(null);
        showGlobalNotification('warning', t('memory.read_not_found'));
      }
      return;
    }
    setLocateId(null);
    if (expandedMemoryId !== locateId) void loadDetails(locateId);
    const rows = scrollHostRef.current?.querySelectorAll<HTMLElement>('[data-memory-row]');
    const row = Array.from(rows ?? []).find(element => element.dataset.memoryRow === locateId);
    row?.querySelector<HTMLElement>('[aria-expanded]')?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'center' });
  }, [expandedMemoryId, handleLoadMoreMemories, isListLoading, isLoadingMore, isSearchMode,
    loadDetails, loadError, loadMoreFailed, locateId, memories, nextMemoryOffset, t, viewMode]);

  // ★ 修复：先 peek 确认 config 就绪后再 consume，避免未就绪时把定位 ID 丢弃；
  //   同时监听 setPendingMemoryLocate 派发的事件，支持视图已挂载时的再次定位。
  useEffect(() => {
    if (!config) return;

    const tryConsume = () => {
      if (!peekPendingMemoryLocate()) return;
      if (!config.memoryRootFolderId) {
        consumePendingMemoryLocate();
        showGlobalNotification('warning', t('memory.locate_requires_root'));
        return;
      }
      const locateId = consumePendingMemoryLocate();
      if (locateId) {
        handleClearSearch();
        setViewMode('list');
        setBatchMode(false);
        setLocateId(locateId);
      }
    };

    tryConsume();
    window.addEventListener(PENDING_MEMORY_LOCATE_EVENT, tryConsume);
    return () => window.removeEventListener(PENDING_MEMORY_LOCATE_EVENT, tryConsume);
  }, [config, handleClearSearch, t]);

  // ========== 删除记忆（行内二次确认，替代阻塞式 confirm） ==========
  const armDeleteConfirm = useCallback((noteId: string) => {
    setConfirmingDeleteId(noteId);
    if (deleteConfirmTimerRef.current) clearTimeout(deleteConfirmTimerRef.current);
    deleteConfirmTimerRef.current = setTimeout(() => {
      setConfirmingDeleteId(null);
    }, DELETE_CONFIRM_TIMEOUT_MS);
  }, []);

  const executeDeleteMemory = useCallback(async (noteId: string) => {
    if (deleteConfirmTimerRef.current) clearTimeout(deleteConfirmTimerRef.current);
    setConfirmingDeleteId(null);
    const epoch = rootEpochRef.current;
    const focusedRow = document.activeElement?.closest<HTMLElement>('[data-memory-row]');
    setIsMutating(true);
    try {
      await deleteMemory(noteId);
      if (epoch !== rootEpochRef.current) return;
      showGlobalNotification('success', t('memory.delete_success'));
      if (focusedRow?.dataset.memoryRow === noteId
        && (focusedRow.contains(document.activeElement) || document.activeElement === document.body)) {
        // Search and tree results unmount during refresh. In the list, keep
        // the keyboard at the next row, or its predecessor at the end.
        const neighbor = !activeQuery.current && viewModeRef.current === 'list'
          ? focusedRow.nextElementSibling?.querySelector<HTMLElement>('[aria-expanded]')
            ?? focusedRow.previousElementSibling?.querySelector<HTMLElement>('[aria-expanded]')
          : null;
        (neighbor ?? searchInputRef.current)?.focus();
      }
      // 如果正在展开的记忆被删除，收起展开
      if (expandedIdRef.current === noteId) closeDetails();
      setMemories(prev => prev.filter(item => item.id !== noteId));
      setSelectedIds(prev => {
        if (!prev.has(noteId)) return prev;
        const next = new Set(prev);
        next.delete(noteId);
        return next;
      });
      setConfirmingBatchDelete(false);
      loadMemories();
      if (viewModeRef.current === 'tree') {
        void loadTree();
      }
      refreshSearch();
    } catch (error: unknown) {
      if (epoch !== rootEpochRef.current) return;
      console.error('[MemoryView] Delete failed:', error);
      showGlobalNotification('error', t('memory.delete_error'));
    } finally {
      if (epoch === rootEpochRef.current) setIsMutating(false);
    }
  }, [t, loadMemories, loadTree, closeDetails, refreshSearch]);

  /** 第一次点击进入确认态，确认态内再次点击执行删除 */
  const handleDeleteMemory = useCallback((noteId: string) => {
    if (isMutating) return;
    if (confirmingDeleteId === noteId) {
      executeDeleteMemory(noteId);
    } else {
      armDeleteConfirm(noteId);
    }
  }, [isMutating, confirmingDeleteId, executeDeleteMemory, armDeleteConfirm]);

  const handleRestore = useCallback(async (noteId: string, archived: boolean) => {
    if (isMutating) return;
    const epoch = rootEpochRef.current;
    setIsMutating(true);
    try {
      const restored = await (archived ? restoreArchivedMemory(noteId) : restoreStaleMemory(noteId));
      if (epoch !== rootEpochRef.current) return;
      showGlobalNotification('success', t(restored ? 'memory.restore_success' : 'memory.restore_not_needed'));
      void loadMemories();
      refreshSearch();
    } catch (error: unknown) {
      if (epoch !== rootEpochRef.current) return;
      console.error('[MemoryView] Restore failed:', error);
      showGlobalNotification('error', t('memory.restore_error'));
    } finally {
      if (epoch === rootEpochRef.current) setIsMutating(false);
    }
  }, [isMutating, loadMemories, refreshSearch, t]);

  // ========== 批量删除（行内二次确认） ==========
  const executeBatchDelete = useCallback(async () => {
    if (selectedIds.size === 0) return;
    const deletedIds = new Set(selectedIds);
    setConfirmingBatchDelete(false);
    const epoch = rootEpochRef.current;
    setIsMutating(true);
    try {
      const result = await batchDeleteMemories(Array.from(deletedIds));
      if (epoch !== rootEpochRef.current) return;
      if (result.failed > 0) {
        showGlobalNotification('warning', t('memory.batch_delete_partial', { succeeded: result.succeeded, failed: result.failed }));
      } else {
        showGlobalNotification('success', t('memory.batch_delete_success', { count: result.succeeded }));
      }
      setSelectedIds(new Set());
      setBatchMode(false);
      if (expandedIdRef.current && deletedIds.has(expandedIdRef.current)) closeDetails();
      // The wire result has counts, not the complete set of successful IDs.
      // Re-query instead of treating a partial deletion as a complete one.
      if (result.failed === 0) setMemories(prev => prev.filter(item => !deletedIds.has(item.id)));
      refreshSearch();
      loadMemories();
      if (viewModeRef.current === 'tree') {
        void loadTree();
      }
    } catch (error: unknown) {
      if (epoch !== rootEpochRef.current) return;
      console.error('[MemoryView] Batch delete failed:', error);
      showGlobalNotification('error', t('memory.batch_delete_error'));
    } finally {
      if (epoch === rootEpochRef.current) setIsMutating(false);
    }
  }, [selectedIds, t, loadMemories, loadTree, closeDetails, refreshSearch]);

  const handleBatchDelete = useCallback(() => {
    if (selectedIds.size === 0) return;
    if (confirmingBatchDelete) {
      executeBatchDelete();
    } else {
      setConfirmingBatchDelete(true);
      if (deleteConfirmTimerRef.current) clearTimeout(deleteConfirmTimerRef.current);
      deleteConfirmTimerRef.current = setTimeout(() => {
        setConfirmingBatchDelete(false);
      }, DELETE_CONFIRM_TIMEOUT_MS);
    }
  }, [selectedIds.size, confirmingBatchDelete, executeBatchDelete]);

  const toggleSelect = useCallback((id: string) => {
    setConfirmingBatchDelete(false);
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  // ★ 全选基于当前可见集合（搜索模式下选搜索结果，而非底层列表）
  const visibleIds = useMemo(
    () => (isSearchMode ? searchResults.map(r => r.noteId) : memories.map(m => m.id)),
    [isSearchMode, searchResults, memories],
  );

  useEffect(() => {
    const visibleSet = new Set(visibleIds);
    setSelectedIds(prev => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      if (changed) {
        setConfirmingBatchDelete(false);
        return next;
      }
      return prev;
    });
  }, [visibleIds]);

  const allVisibleSelected = useMemo(
    () => visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id)),
    [visibleIds, selectedIds],
  );

  const handleToggleSelectAll = useCallback(() => {
    setConfirmingBatchDelete(false);
    setSelectedIds(prev => {
      if (visibleIds.length > 0 && visibleIds.every((id) => prev.has(id))) {
        return new Set();
      }
      return new Set(visibleIds);
    });
  }, [visibleIds]);

  // ========== 导出记忆 ==========
  const handleExportMemories = useCallback(async () => {
    setIsMutating(true);
    try {
      const exportData = await exportAllMemories();
      if (exportData.length === 0) {
        showGlobalNotification('warning', t('memory.export_empty'));
        return;
      }
      // 走系统保存对话框（兼容 Android SAF content:// 目标）；<a download> 在
      // Android WebView 无 DownloadListener，会静默什么都不保存。
      const fileName = `memories_${new Date().toISOString().slice(0, 10)}.json`;
      const result = await fileManager.saveTextFile({
        title: fileName,
        defaultFileName: fileName,
        content: JSON.stringify(exportData, null, 2),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (result.canceled) return;
      showGlobalNotification('success', t('memory.export_success', { count: exportData.length }));
    } catch (error: unknown) {
      console.error('[MemoryView] Export failed:', error);
      showGlobalNotification('error', t('memory.export_error'));
    } finally {
      setIsMutating(false);
    }
  }, [t]);

  // ========== 内联编辑 ==========
  const handleStartEdit = useCallback((noteId: string, content: string) => {
    setEditingMemoryId(noteId);
    setEditContent(content);
  }, []);

  const handleSaveEdit = useCallback(async () => {
    if (!editingMemoryId) return;
    const epoch = rootEpochRef.current;
    setIsMutating(true);
    try {
      await updateMemoryById(editingMemoryId, undefined, editContent);
      if (epoch !== rootEpochRef.current) return;
      showGlobalNotification('success', t('memory.edit_success'));
      setEditingMemoryId(null);
      setEditContent('');
      if (expandedIdRef.current === editingMemoryId) void loadDetails(editingMemoryId);
      refreshSearch();
      void loadMemories();
    } catch (error: unknown) {
      if (epoch !== rootEpochRef.current) return;
      console.error('[MemoryView] Edit failed:', error);
      showGlobalNotification('error', t('memory.edit_error'));
    } finally {
      if (epoch === rootEpochRef.current) setIsMutating(false);
    }
  }, [editingMemoryId, editContent, t, loadDetails, refreshSearch, loadMemories]);

  const handleCancelEdit = useCallback(() => {
    setEditingMemoryId(null);
    setEditContent('');
  }, []);

  // 归档记忆沉底展示（稳定分区，组内保持后端返回的 updated_at DESC 顺序）
  const displayMemories = useMemo(() => {
    if (!memories.some(m => m.isArchived)) return memories;
    return [...memories.filter(m => !m.isArchived), ...memories.filter(m => m.isArchived)];
  }, [memories]);

  // ★ 性能：树状视图的 note 元数据映射与折叠回调保持稳定引用，
  // 避免每次渲染都重建导致 MemoryTreeNode 的 React.memo 失效
  const noteTitleMap = useMemo(() => {
    const map: Record<string, NoteMetaInfo> = {};
    for (const m of memories) {
      map[m.id] = { title: m.title, memoryType: m.memoryType, memoryPurpose: m.memoryPurpose, isImportant: m.isImportant, isStale: m.isStale };
    }
    return map;
  }, [memories]);

  const handleToggleFolder = useCallback((folderId: string) => {
    setExpandedFolders(prev => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId); else next.add(folderId);
      return next;
    });
  }, []);

  // ========== 加载画像 ==========
  const loadProfile = useCallback(async () => {
    const reqId = ++profileReqIdRef.current;
    setIsLoadingProfile(true);
    setProfileError(null);
    try {
      const sections = await getMemoryProfile();
      if (reqId !== profileReqIdRef.current) return;
      setProfileSections(sections);
    } catch (error: unknown) {
      if (reqId !== profileReqIdRef.current) return;
      console.error('[MemoryView] Load profile failed:', error);
      setProfileSections([]);
      setProfileError(t('memory.profile_load_error'));
    } finally {
      if (reqId === profileReqIdRef.current) {
        setIsLoadingProfile(false);
      }
    }
  }, [t]);

  useEffect(() => {
    if (showProfile && config?.memoryRootFolderId) void loadProfile();
  }, [showProfile, config?.memoryRootFolderId, memoryRevision, loadProfile]);

  const handleToggleProfile = useCallback(() => {
    setShowAuditLog(false);
    setShowProfile(previous => !previous);
  }, []);

  // ========== 审计日志 ==========
  // ★ 显式传 offset + 请求序号，消除“offset effect 链”带来的重复追加与筛选竞态
  const loadAuditLogs = useCallback(async (offset: number) => {
    const reqId = ++auditReqIdRef.current;
    setIsLoadingAuditLog(true);
    try {
      const logs = await getMemoryAuditLogs({
        limit: AUDIT_LOG_PAGE_SIZE,
        offset,
        sourceFilter: auditSourceFilter === 'all' ? undefined : auditSourceFilter,
        successFilter: auditSuccessFilter === 'all' ? undefined : auditSuccessFilter === 'true',
      });
      if (reqId !== auditReqIdRef.current) return;
      setAuditLoadError(null);
      setHasMoreAuditLogs(logs.length >= AUDIT_LOG_PAGE_SIZE);
      if (offset === 0) {
        setAuditLogs(logs);
      } else {
        setAuditLogs(prev => {
          const seen = new Set(prev.map(l => l.id));
          return [...prev, ...logs.filter(l => !seen.has(l.id))];
        });
      }
    } catch (error: unknown) {
      if (reqId !== auditReqIdRef.current) return;
      console.error('[MemoryView] Load audit logs failed:', error);
      const msg = t('memory.audit_load_error');
      setAuditLoadError(msg);
      showGlobalNotification('error', msg);
    } finally {
      if (reqId === auditReqIdRef.current) {
        setIsLoadingAuditLog(false);
      }
    }
  }, [auditSourceFilter, auditSuccessFilter, t]);

  const handleToggleAuditLog = useCallback(() => {
    if (showAuditLog) {
      setShowAuditLog(false);
      return;
    }
    setShowAuditLog(true);
    setShowProfile(false);
    loadAuditLogs(0);
  }, [showAuditLog, loadAuditLogs]);

  const handleLoadMoreLogs = useCallback(() => {
    loadAuditLogs(auditLogs.length);
  }, [loadAuditLogs, auditLogs.length]);

  useRefreshOnReturn(() => {
    void loadConfig();
    setMemoryRevision(revision => revision + 1);
    if (showAuditLog && !isLoadingAuditLog) void loadAuditLogs(0);
  });

  // 筛选变更时重新加载第一页（面板打开时）
  const isFirstAuditFilterRender = useRef(true);
  useEffect(() => {
    if (isFirstAuditFilterRender.current) {
      isFirstAuditFilterRender.current = false;
      return;
    }
    if (showAuditLog) {
      loadAuditLogs(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auditSourceFilter, auditSuccessFilter]);

  // ========== 加载文件夹列表 ==========
  const loadFolders = useCallback(async (): Promise<boolean> => {
    setLoadingFolders(true);
    try {
      const treeResult = await folderApi.getFolderTree();
      if (!treeResult.ok) {
        console.error('[MemoryView] Load folders failed:', treeResult.error);
        showGlobalNotification(
          'error',
          t('memory.folder_load_error')
        );
        return false;
      }
      const tree = treeResult.value;
      // 扁平化文件夹树
      const folders: Array<{ id: string; title: string }> = [];
      const flatten = (nodes: DstuFolderTreeNode[], prefix = '') => {
        for (const node of nodes) {
          if (isInternalMemoryVfsName(node.folder.title)) continue;
          folders.push({
            id: node.folder.id,
            title: prefix ? `${prefix} / ${node.folder.title}` : node.folder.title,
          });
          if (node.children.length > 0) {
            flatten(node.children, prefix ? `${prefix} / ${node.folder.title}` : node.folder.title);
          }
        }
      };
      if (tree && tree.length > 0) {
        flatten(tree);
      }
      setFolderList(folders);
      return true;
    } catch (error: unknown) {
      console.error('[MemoryView] Load folders failed:', error);
      showGlobalNotification(
        'error',
        t('memory.folder_load_error')
      );
      return false;
    } finally {
      setLoadingFolders(false);
    }
  }, [t]);

  // ★ 主视图的“更改根目录”：加载文件夹后展开内联选择面板（原为模态框）
  const handleOpenRootPicker = useCallback(async () => {
    if (isPickerOpen) {
      setIsPickerOpen(false);
      return;
    }
    const ok = await loadFolders();
    if (ok) {
      setPickerFilter('');
      setIsPickerOpen(true);
    }
  }, [isPickerOpen, loadFolders]);

  // ========== 自动提取频率 ==========
  const handleFrequencyChange = useCallback(async (freq: AutoExtractFrequency) => {
    if (config?.autoExtractFrequency === freq) return;
    try {
      await setMemoryAutoExtractFrequency(freq);
      loadConfig();
      window.dispatchEvent(new CustomEvent('memory-config-changed'));
      showGlobalNotification('success', t('memory.frequency_changed'));
    } catch (error: unknown) {
      console.error('[MemoryView] Set frequency failed:', error);
      showGlobalNotification('error', t('memory.frequency_change_error'));
    }
  }, [t, loadConfig, config?.autoExtractFrequency]);

  // ========== 设置根文件夹 ==========
  const handleSelectRootFolder = useCallback(async (folderId: string) => {
    try {
      await setMemoryRootFolder(folderId);
      showGlobalNotification('success', t('memory.root_set_success'));
      setIsPickerOpen(false);
      loadConfig();
    } catch (error: unknown) {
      console.error('[MemoryView] Set root folder failed:', error);
      showGlobalNotification('error', t('memory.root_set_error'));
    }
  }, [t, loadConfig]);

  const handleCreateRootFolder = useCallback(async () => {
    if (!newRootFolderTitle.trim()) {
      showGlobalNotification('error', t('memory.empty_folder_title'));
      return;
    }

    setIsMutating(true);
    try {
      await createMemoryRootFolder(newRootFolderTitle);
      showGlobalNotification('success', t('memory.root_create_success'));
      setShowCreateRootForm(false);
      setNewRootFolderTitle('');
      loadConfig();
    } catch (error: unknown) {
      console.error('[MemoryView] Create root folder failed:', error);
      showGlobalNotification('error', t('memory.root_create_error'));
    } finally {
      setIsMutating(false);
    }
  }, [newRootFolderTitle, t, loadConfig]);

  // ★ 统计栏数据（原实现每次渲染 IIFE + 重复 filter）
  const memoryStats = useMemo(() => {
    const purposeCounts: Record<string, number> = {};
    let importantCount = 0;
    for (const m of memories) {
      const p = m.memoryPurpose || 'memorized';
      purposeCounts[p] = (purposeCounts[p] || 0) + 1;
      if (m.isImportant) importantCount++;
    }
    return { purposeCounts, importantCount };
  }, [memories]);

  const filteredFolderList = useMemo(() => {
    const q = pickerFilter.trim().toLowerCase();
    if (!q) return folderList;
    return folderList.filter(f => f.title.toLowerCase().includes(q));
  }, [folderList, pickerFilter]);

  const availableFolderPaths = useMemo(() => {
    const set = new Set<string>();
    const collectTree = (node: FolderTreeNode | null, prefix: string) => {
      if (!node) return;
      for (const child of node.children) {
        if (isInternalMemoryVfsName(child.folder.title)) continue;
        const nextPath = prefix ? `${prefix}/${child.folder.title}` : child.folder.title;
        if (nextPath.trim()) set.add(nextPath.trim());
        collectTree(child, nextPath);
      }
    };
    collectTree(treeData, '');
    for (const m of memories) {
      const fp = m.folderPath?.trim();
      if (
        fp &&
        fp !== '/' &&
        !fp
          .split('/')
          .map((seg) => seg.trim())
          .filter(Boolean)
          .some((seg) => isInternalMemoryVfsName(seg))
      ) {
        set.add(fp.replace(/^\/+/, ''));
      }
    }
    for (const p of extraFolderPaths) {
      const clean = p.trim();
      if (clean && !isInternalMemoryVfsName(clean)) set.add(clean);
    }
    return [...set].sort();
  }, [treeData, memories, extraFolderPaths]);

  // ========== 渲染：配置加载失败 - 内嵌错误态 ==========
  if (configError) {
    return (
      <div className={cn('flex flex-col items-center justify-center h-full p-8', className)}>
        <WarningCircle size={48} className="text-destructive/60 mb-4" />
        <h2 className="text-lg font-medium mb-1.5">
          {t('memory.load_error_title')}
        </h2>
        <p className="text-sm text-muted-foreground text-center mb-6 max-w-sm">
          {configError}
        </p>
        <DsButton
          variant="primary"
          size="md"
          onClick={loadConfig}
        >
          <ArrowClockwise className="w-4 h-4" />
          {t('common:retry')}
        </DsButton>
      </div>
    );
  }

  if (!config) {
    return <div role="status" className="flex h-full items-center justify-center text-sm text-muted-foreground">
      {t('common:loading_config')}
    </div>;
  }

  // ========== 渲染：未配置根文件夹 - 简洁风格 ==========
  if (!config?.memoryRootFolderId) {
    return (
      <div className={cn('flex h-full flex-col overflow-y-auto', className)}>
        <div className="mx-auto w-full max-w-[54rem] px-3 pt-2">
          <MemoryKernelPanel refreshSignal={memoryRevision} privacyMode={config.privacyMode} />
        </div>
        <div className="flex flex-1 flex-col items-center justify-center p-6">
        <Brain size={28} className="text-muted-foreground/50 mb-3" aria-hidden="true" />
        <h2 className="text-lg font-medium mb-1.5">
          {t('memory.setup_title')}
        </h2>
        <p className="text-sm text-muted-foreground text-center mb-6 max-w-sm">
          {t('memory.setup_description')}
        </p>

        {/* 文件夹列表 */}
        {folderList.length > 0 ? (
          <div className="w-full max-w-sm mb-4">
            <p className="text-xs text-muted-foreground mb-2">{t('memory.select_folder')}:</p>
            <CustomScrollArea className="max-h-40 min-h-0 rounded-lg bg-muted/30" fullHeight={false}>
              <div className="p-1">
                {folderList.map((folder) => (
                  <DsButton
                    key={folder.id}
                    variant="ghost" size="sm"
                    className="w-full !justify-start !px-3 !py-2"
                    onClick={() => handleSelectRootFolder(folder.id)}
                  >
                    <FolderOpen size={14} className="text-muted-foreground" />
                    <span className="truncate">{folder.title}</span>
                  </DsButton>
                ))}
              </div>
            </CustomScrollArea>
          </div>
        ) : (
          <DsButton variant="ghost" size="sm" onClick={loadFolders} disabled={loadingFolders} className="mb-4">
            {loadingFolders ? (
              <CircleNotch size={16} className="animate-spin" />
            ) : (
              <FolderOpen size={16} />
            )}
            {t('memory.select_folder')}
          </DsButton>
        )}

        <div className="text-xs text-muted-foreground/60 mb-3">{t('learningHub:memory.or')}</div>

        {/* ★ 内联创建根文件夹表单（原为模态框） */}
        <AnimatePresence initial={false} mode="wait">
          {showCreateRootForm ? (
            <motion.div key="create-root-form" {...disclosureMotion} className="w-full max-w-sm overflow-hidden">
              <div className="rounded-xl border border-border/50 bg-card/60 p-3 space-y-2.5 shadow-sm">
                <div className="flex items-center gap-2 text-muted-foreground">
                  <FolderOpen size={14} />
                  <span className="text-xs font-medium">{t('memory.create_root_title')}</span>
                </div>
                <Input
                  placeholder={t('memory.folder_name_placeholder')}
                  value={newRootFolderTitle}
                  onChange={(e) => setNewRootFolderTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (isComposingKeyEvent(e)) return;
                    if (e.key === 'Enter' && newRootFolderTitle.trim() && !isMutating) {
                      e.preventDefault();
                      handleCreateRootFolder();
                    } else if (e.key === 'Escape') {
                      setShowCreateRootForm(false);
                      setNewRootFolderTitle('');
                    }
                  }}
                  autoFocus
                  className="w-full h-9 bg-muted/30 border-transparent rounded-md [@media(pointer:coarse)]:text-base focus-visible:border-border focus-visible:bg-background"
                />
                <div className="flex gap-2">
                  <DsButton variant="ghost" size="sm" className="flex-1" onClick={() => { setShowCreateRootForm(false); setNewRootFolderTitle(''); }}>
                    {t('common:cancel')}
                  </DsButton>
                  <DsButton variant="primary" size="sm" className="flex-1" onClick={handleCreateRootFolder} disabled={isMutating || !newRootFolderTitle.trim()}>
                    {isMutating && <CircleNotch size={16} className="animate-spin" />}
                    {t('common:create')}
                  </DsButton>
                </div>
              </div>
            </motion.div>
          ) : (
            <motion.div key="create-root-button" {...disclosureMotion} className="overflow-hidden">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => {
                  setNewRootFolderTitle((prev) => prev.trim() || t('learningHub:memory.defaultRootTitle', { defaultValue: '记忆' }));
                  setShowCreateRootForm(true);
                }}
                className="text-primary hover:bg-primary/10"
              >
                <Plus size={16} />
                {t('memory.create_folder')}
              </DsButton>
            </motion.div>
          )}
        </AnimatePresence>
        </div>
      </div>
    );
  }

  // ========== 渲染：主视图 ==========
  return (
    <div className={cn('flex h-full min-h-0 flex-col overflow-hidden bg-background', className)}>
      {/* 单行不折行顶部控制栏：搜索自适应 + 主操作「新建」 + 紧凑「更多」菜单，杜绝 768px / 360px 折行截断 */}
      <div className="border-b border-border/50 bg-background">
      <div
        data-testid="memory-toolbar"
        className="@container/memory-toolbar mx-auto flex min-h-[42px] w-full max-w-[54rem] flex-nowrap items-center gap-1.5 px-3 py-1.5"
      >
        <div className="relative min-w-0 flex-1">
          {isSearching ? (
            <CircleNotch size={14} aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 motion-safe:animate-spin text-muted-foreground/60" />
          ) : (
            <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/60" size={14} />
          )}
          <Input
            ref={searchInputRef}
            type="search"
            aria-label={t('memory.search_placeholder')}
            aria-busy={isSearching}
            placeholder={t('memory.search_placeholder')}
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (!e.target.value && isSearchMode) handleClearSearch();
            }}
            onKeyDown={(e) => {
              if (isComposingKeyEvent(e)) return;
              if (e.key === 'Enter') handleSearch();
              else if (e.key === 'Escape' && (searchQuery || isSearchMode)) {
                e.preventDefault();
                e.stopPropagation();
                handleClearSearch();
              }
            }}
            className="h-8 w-full rounded-md border-border/35 bg-foreground/[0.035] pl-8 pr-7 text-xs sm:text-sm [@media(pointer:coarse)]:text-base focus-visible:border-border focus-visible:bg-background"
          />
          {searchQuery || isSearchMode ? (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={clearAndFocusSearch}
              className={cn(
                coarseHitClassFor24,
                'absolute right-2 top-1/2 -translate-y-1/2 h-5 w-5 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 border-transparent p-0 text-muted-foreground/60 hover:text-foreground',
              )}
              aria-label={t('memory.aria.clear_search')}
            >
              <X size={12} />
            </DsButton>
          ) : null}
        </div>

        {!batchMode ? (
          <div className="flex shrink-0 items-center gap-1">
            <DsButton
              variant="ghost"
              size="sm"
              data-testid="memory-toolbar-new"
              onClick={isCreatingInline ? handleCancelCreate : handleOpenCreate}
              className={cn(
                coarseHitClassFor32,
                'h-8 [@media(pointer:coarse)]:!min-h-0 shrink-0 gap-1 px-2.5 text-xs font-medium text-primary hover:bg-primary/10',
                isCreatingInline && 'bg-primary/10',
              )}
            >
              <Plus size={14} />
              <span>{t('memory.new')}</span>
            </DsButton>

            <AppMenu>
              <AppMenuTrigger asChild>
                <DsButton
                  variant="ghost"
                  size="sm"
                  iconOnly
                  data-testid="memory-toolbar-more"
                  aria-label={t('learningHub:memory.toolbar_more')}
                  title={t('learningHub:memory.toolbar_more')}
                  className={cn(
                    coarseHitClassFor32,
                    'h-8 w-8 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 shrink-0 p-0',
                    (isBatchImporting || showProfile || showAuditLog || isPickerOpen || showCreateSubfolderForm || viewMode === 'tree')
                      && 'bg-primary/10 text-primary',
                  )}
                >
                  <DotsThree size={18} weight="bold" />
                </DsButton>
              </AppMenuTrigger>
              <AppMenuContent align="end" width={240}>
                <AppMenuItem
                  icon={<ListPlus size={15} />}
                  checked={isBatchImporting}
                  onClick={isBatchImporting ? handleCancelBatchImport : handleOpenBatchImport}
                >
                  {t('memory.batch_import')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<CheckSquare size={15} />}
                  onClick={() => {
                    if (viewMode === 'tree') {
                      setViewMode('list');
                    }
                    setBatchMode(true);
                    setSelectedIds(new Set());
                    setConfirmingBatchDelete(false);
                  }}
                >
                  {t('memory.aria.batch')}
                </AppMenuItem>

                <AppMenuSeparator />

                <AppMenuItem
                  icon={viewMode === 'tree' ? <List size={15} /> : <GitBranch size={15} />}
                  onClick={() => {
                    const nextMode = viewMode === 'list' ? 'tree' : 'list';
                    if (nextMode === 'tree' && isSearchMode) {
                      handleClearSearch();
                    }
                    setViewMode(nextMode);
                  }}
                >
                  {viewMode === 'tree' ? t('memory.list_view') : t('memory.tree_view')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<Brain size={15} />}
                  checked={showProfile}
                  onClick={handleToggleProfile}
                >
                  {t('memory.profile_title')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<ClockCounterClockwise size={15} />}
                  checked={showAuditLog}
                  onClick={handleToggleAuditLog}
                >
                  {t('memory.audit_log')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<Download size={15} />}
                  disabled={isMutating}
                  onClick={handleExportMemories}
                >
                  {t('memory.export')}
                </AppMenuItem>

                <AppMenuSeparator />

                <AppMenuItem
                  data-testid="memory-new-subfolder-btn"
                  icon={<Folder size={15} />}
                  checked={showCreateSubfolderForm}
                  onClick={() => setShowCreateSubfolderForm((v) => !v)}
                >
                  {t('learningHub:memory.new_subfolder')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<FolderOpen size={15} />}
                  disabled={loadingFolders}
                  onClick={handleOpenRootPicker}
                >
                  {t('learningHub:memory.change_root_with_current', {
                    folder: config.memoryRootFolderTitle
                      ? localizeMemoryFolderTitle(config.memoryRootFolderTitle, t, i18n.language)
                      : t('memory.defaultRootTitle'),
                  })}
                </AppMenuItem>

                <AppMenuSeparator />
                <AppMenuLabel>{t('memory.auto_extract')}</AppMenuLabel>
                {([
                  { value: 'off' as const, label: t('memory.freq_off'), desc: t('memory.freq_off_desc') },
                  { value: 'balanced' as const, label: t('memory.freq_balanced'), desc: t('memory.freq_balanced_desc') },
                  { value: 'aggressive' as const, label: t('memory.freq_aggressive'), desc: t('memory.freq_aggressive_desc') },
                ]).map((opt) => (
                  <AppMenuItem
                    key={opt.value}
                    checked={config.autoExtractFrequency === opt.value}
                    title={opt.desc}
                    onClick={() => handleFrequencyChange(opt.value)}
                  >
                    {opt.label}
                  </AppMenuItem>
                ))}

                {memories.length > 0 && !isSearchMode && (
                  <AppMenuFooter className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs font-mono tabular-nums text-muted-foreground">
                    <span className="font-medium text-foreground">{t('memory.count', { count: memories.length })}</span>
                    {Object.entries(memoryStats.purposeCounts).map(([key, count]) => (
                      <span key={key} className="inline-flex items-center gap-1">
                        <span>{purposeLabel(t, key)}</span>
                        <span>{count}</span>
                      </span>
                    ))}
                    {memoryStats.importantCount > 0 && (
                      <span className="inline-flex items-center gap-0.5 text-warning">
                        <Star size={10} weight="fill" />
                        {memoryStats.importantCount}
                      </span>
                    )}
                  </AppMenuFooter>
                )}
              </AppMenuContent>
            </AppMenu>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-1">
            <DsButton
              variant="ghost"
              size="sm"
              onClick={handleToggleSelectAll}
              disabled={isMutating || visibleIds.length === 0}
              aria-label={t(allVisibleSelected ? 'memory.deselect_all' : 'memory.select_all')}
              className={cn(
                coarseHitClassFor32,
                'h-8 [@media(pointer:coarse)]:!min-h-0 px-2 text-xs text-muted-foreground hover:bg-[var(--interactive-hover)]',
              )}
            >
              {allVisibleSelected ? <CheckSquare size={16} /> : <Square size={16} />}
              <span className="hidden @[540px]/memory-toolbar:inline">
                {t(allVisibleSelected ? 'memory.deselect_all' : 'memory.select_all')}
              </span>
            </DsButton>
            {selectedIds.size > 0 && (
              <>
                {availableFolderPaths.length > 0 && (
                  <AppMenu>
                    <AppMenuTrigger asChild>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        disabled={isMutating}
                        aria-label={t('learningHub:memory.batch_move_label')}
                        className={cn(
                          coarseHitClassFor32,
                          'h-8 [@media(pointer:coarse)]:!min-h-0 px-2 text-xs text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <Folder size={14} />
                        <span className="hidden @[540px]/memory-toolbar:inline">{t('learningHub:memory.batch_move_placeholder')}</span>
                      </DsButton>
                    </AppMenuTrigger>
                    <AppMenuContent align="end">
                      <AppMenuLabel>{t('learningHub:memory.batch_move_label')}</AppMenuLabel>
                      {availableFolderPaths.map((fp) => (
                        <AppMenuItem key={fp} onClick={() => { void handleBatchMove(fp); }}>
                          {localizeMemoryFolderPath(fp, t, i18n.language)}
                        </AppMenuItem>
                      ))}
                    </AppMenuContent>
                  </AppMenu>
                )}
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={handleBatchDelete}
                  disabled={isMutating}
                  aria-label={t(confirmingBatchDelete ? 'memory.confirm_delete' : 'memory.batch_delete', { count: selectedIds.size })}
                  className={cn(
                    coarseHitClassFor32,
                    'h-8 [@media(pointer:coarse)]:!min-h-0 px-2 font-mono text-xs tabular-nums text-danger transition-colors hover:bg-danger/10',
                    confirmingBatchDelete && 'bg-danger/15 font-medium',
                  )}
                >
                  {isMutating ? <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" /> : <Trash size={14} />}
                  {confirmingBatchDelete ? (
                    <>
                      <span className="@[400px]/memory-toolbar:hidden">{t('common:confirm')}</span>
                      <span className="hidden @[400px]/memory-toolbar:inline">{t('memory.confirm_delete')}</span>
                    </>
                  ) : (
                    <>
                      <span className="@[540px]/memory-toolbar:hidden">{selectedIds.size}</span>
                      <span className="hidden @[540px]/memory-toolbar:inline">{t('memory.batch_delete', { count: selectedIds.size })}</span>
                    </>
                  )}
                </DsButton>
              </>
            )}
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => {
                setBatchMode(false);
                setSelectedIds(new Set());
                setConfirmingBatchDelete(false);
              }}
              aria-label={t('memory.aria.cancel')}
              title={t('memory.aria.cancel')}
              className={cn(
                coarseHitClassFor32,
                'h-8 w-8 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 p-0 text-muted-foreground hover:text-foreground',
              )}
            >
              <X size={15} />
            </DsButton>
          </div>
        )}
      </div>
      </div>

      {/* 按需展开的新建分组与根目录选择器 */}
      {(showCreateSubfolderForm || isPickerOpen) && (
        <div className="border-b border-border/35 bg-background">
        <div className="mx-auto w-full max-w-[54rem] px-3 py-1.5">
        {/* ★ 页内新建分组 / 子目录表单 (Memory v2 M3-tail) */}
        <AnimatePresence initial={false}>
          {showCreateSubfolderForm && (
            <motion.div key="create-subfolder-form" {...disclosureMotion} className="overflow-hidden">
              <div className="mt-1 flex items-center gap-2 rounded-lg border border-border/40 bg-card/60 px-2.5 py-2">
                <Folder size={13} className="text-primary shrink-0" />
                <Input
                  data-testid="memory-new-subfolder-input"
                  value={newSubfolderTitle}
                  onChange={(e) => setNewSubfolderTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (isComposingKeyEvent(e)) return;
                    if (e.key === 'Enter' && newSubfolderTitle.trim() && !isMutating) {
                      e.preventDefault();
                      void handleCreateSubfolder();
                    } else if (e.key === 'Escape') {
                      setShowCreateSubfolderForm(false);
                      setNewSubfolderTitle('');
                    }
                  }}
                  placeholder={t('learningHub:memory.new_subfolder_placeholder', { defaultValue: '输入分组名，例如：数学与学习风格' })}
                  autoFocus
                  className="h-7 flex-1 text-xs bg-muted/30 border-transparent rounded focus-visible:border-border focus-visible:bg-background [@media(pointer:coarse)]:!h-11"
                />
                <DsButton
                  variant="primary"
                  size="sm"
                  data-testid="memory-new-subfolder-submit"
                  disabled={isMutating || !newSubfolderTitle.trim()}
                  onClick={() => void handleCreateSubfolder()}
                  className="text-xs"
                >
                  {isMutating ? <CircleNotch size={12} className="animate-spin motion-reduce:animate-none" /> : null}
                  {t('common:create')}
                </DsButton>
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={() => { setShowCreateSubfolderForm(false); setNewSubfolderTitle(''); }}
                  className={cn('!h-6 !w-6', coarseHitClassFor24)}
                  aria-label={t('common:cancel')}
                >
                  <X size={12} />
                </DsButton>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ★ 内联根目录选择面板（原为模态框） */}
        <AnimatePresence initial={false}>
          {isPickerOpen && (
            <motion.div key="root-picker" {...disclosureMotion} className="overflow-hidden">
              <div className="mt-1 rounded-lg border border-border/35 bg-card/50 overflow-hidden">
                <div className="flex items-center gap-2 px-3 py-2 border-b border-border/35">
                  <FolderOpen size={13} className="text-muted-foreground" />
                  <span className="text-xs font-medium text-muted-foreground">{t('memory.select_root_folder')}</span>
                  <div className="flex-1 relative ml-1">
                    <Input
                      value={pickerFilter}
                      onChange={(e) => setPickerFilter(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Escape') setIsPickerOpen(false); }}
                      placeholder={t('memory.filter_folders')}
                      autoFocus
                      className="w-full h-6 px-2 text-xs bg-muted/30 border-transparent rounded focus-visible:border-border focus-visible:bg-background [@media(pointer:coarse)]:!h-11"
                    />
                  </div>
                  <DsButton variant="ghost" size="icon" iconOnly onClick={() => setIsPickerOpen(false)} className={cn('!h-5 !w-5 !p-0', coarseHitClassFor24)} aria-label={t('common:cancel')}>
                    <X size={12} />
                  </DsButton>
                </div>
                <CustomScrollArea className="max-h-48 min-h-0" fullHeight={false}>
                  <div className="p-1">
                    {filteredFolderList.length === 0 ? (
                      <div className="px-3 py-3 text-xs text-muted-foreground/60 text-center">
                        {t('memory.no_results')}
                      </div>
                    ) : filteredFolderList.map((folder) => (
                      <DsButton
                        key={folder.id}
                        variant="ghost" size="sm"
                        className={cn(
                          'w-full !justify-start !px-2.5 !py-1.5 text-xs',
                          folder.id === config.memoryRootFolderId && 'bg-primary/10 text-primary'
                        )}
                        onClick={() => handleSelectRootFolder(folder.id)}
                      >
                        <FolderOpen size={14} className={cn('shrink-0', folder.id === config.memoryRootFolderId ? 'text-primary' : 'text-warning')} />
                        <span className="truncate">{folder.title}</span>
                        {folder.id === config.memoryRootFolderId && (
                          <CheckCircle size={12} className="ml-auto shrink-0" />
                        )}
                      </DsButton>
                    ))}
                  </div>
                </CustomScrollArea>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        </div>
        </div>
      )}

      {/* 记忆列表 */}
      <CustomScrollArea className="min-h-0 flex-1">
        <div className="mx-auto w-full max-w-[54rem] p-3 space-y-3" ref={scrollHostRef}>
          {/* 批量导入表单（置顶：点顶栏「批量导入」立刻在视野顶部展开） */}
          <AnimatePresence initial={false}>
            {isBatchImporting && (
              <motion.div key="batch-import-form" {...disclosureMotion} className="overflow-hidden">
                <div className="rounded-lg border border-border/35 bg-foreground/[0.015] overflow-hidden">
                  <div data-wb-blur-surface className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/35">
                    <div className="flex items-center gap-2 min-w-0 text-muted-foreground">
                      <ListPlus size={14} className="shrink-0" />
                      <span className="text-xs font-medium text-muted-foreground">{t('memory.batch_import')}</span>
                    </div>
                  </div>

                  <div className="p-3.5 space-y-3">
                    <div className="text-xs text-muted-foreground leading-relaxed">
                      {t('memory.batch_import_hint')}
                    </div>

                    <Textarea
                      placeholder={t('memory.batch_import_placeholder')}
                      value={batchImportText}
                      onChange={(e) => setBatchImportText(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isMutating) {
                          e.preventDefault();
                          handleBatchImport();
                        }
                      }}
                      rows={8}
                      className="w-full bg-muted/30 border-transparent rounded-md resize-y focus-visible:border-border focus-visible:bg-background"
                    />

                    <div className="flex items-center gap-1 flex-wrap">
                      <span className="text-xs text-muted-foreground mr-1.5">{t('memory.type')}:</span>
                      {([
                        ['fact', 'memory.type_fact'],
                        ['study', 'memory.type_study'],
                        ['note', 'memory.type_note'],
                      ] as const).map(([type, labelKey]) => (
                        <DsButton
                          key={type}
                          variant="ghost"
                          size="sm"
                          onClick={() => setBatchImportType(type)}
                          className={cn(
                            'lg:h-6 lg:min-h-0 px-2 py-0.5 rounded text-xs transition-colors',
                            batchImportType === type
                              ? 'bg-primary/15 text-primary font-medium'
                              : 'text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground'
                          )}
                        >
                          {t(labelKey)}
                        </DsButton>
                      ))}
                    </div>

                    <div className="flex items-center gap-1 flex-wrap">
                      <span className="text-xs text-muted-foreground mr-1.5">{t('memory.purpose')}:</span>
                      {(batchImportType === 'fact'
                        ? (['memorized', 'internalized', 'supplementary', 'systemic'] as const)
                        : (['memorized', 'internalized', 'supplementary'] as const)).map((p) => (
                        <DsButton
                          key={p}
                          variant="ghost"
                          size="sm"
                          onClick={() => setBatchImportPurpose(p)}
                          className={cn(
                            'lg:h-6 lg:min-h-0 px-2 py-0.5 rounded text-xs transition-colors',
                            batchImportPurpose === p
                              ? 'bg-primary/15 text-primary font-medium'
                              : 'text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground'
                          )}
                        >
                          {purposeLabel(t, p)}
                        </DsButton>
                      ))}
                    </div>

                    <div className="text-xs font-mono tabular-nums text-muted-foreground">
                      {t('memory.batch_import_count', { count: parseBatchImportItems(batchImportText).length })}
                    </div>

                    {/* 批量导入目标分组（可选） */}
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs text-muted-foreground">{t('learningHub:memory.target_folder', { defaultValue: '所属分组' })}:</span>
                      <Input
                        data-testid="memory-batch-folder-input"
                        value={newMemoryFolderPath}
                        onChange={(e) => setNewMemoryFolderPath(e.target.value)}
                        list="memory-batch-folder-suggestions"
                        placeholder={t('learningHub:memory.target_folder_placeholder', { defaultValue: '留空自动归类，或输入/选择分组名' })}
                        className="h-7 flex-1 min-w-[160px] text-xs bg-muted/30 border-transparent rounded-md focus-visible:border-border focus-visible:bg-background [@media(pointer:coarse)]:!h-11"
                      />
                      <datalist id="memory-batch-folder-suggestions">
                        {availableFolderPaths.map((fp) => (
                          <option key={fp} value={fp} />
                        ))}
                      </datalist>
                    </div>

                    <div className="flex gap-2 pt-1">
                      <DsButton variant="ghost" size="sm" onClick={handleCancelBatchImport} disabled={isMutating} className="flex-1 lg:h-9">
                        {t('common:cancel')}
                      </DsButton>
                      <DsButton variant="primary" size="sm" onClick={handleBatchImport} disabled={isMutating || parseBatchImportItems(batchImportText).length === 0} className="flex-1 lg:h-9">
                        {isMutating && <CircleNotch size={16} className="animate-spin" />}
                        {t('memory.batch_import_confirm')}
                      </DsButton>
                    </div>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* 内联创建表单（置顶：点顶栏「新建」立刻在视野顶部展开） */}
          <AnimatePresence initial={false}>
            {isCreatingInline && (
              <motion.div key="create-form" {...disclosureMotion} className="overflow-hidden">
                <div className="rounded-lg border border-border/35 bg-foreground/[0.015] overflow-hidden">
                  <div data-wb-blur-surface className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/35">
                    <div className="flex items-center gap-2 min-w-0 text-muted-foreground">
                      <Brain size={14} className="shrink-0" />
                      <span className="text-xs font-medium text-muted-foreground">{t('memory.create_title')}</span>
                    </div>
                  </div>

                  <div className="p-3.5 space-y-3">
                    <Input
                      placeholder={t('memory.title_placeholder')}
                      value={newMemoryTitle}
                      onChange={(e) => setNewMemoryTitle(e.target.value)}
                      autoFocus
                      className="w-full h-9 bg-muted/30 border-transparent rounded-md focus-visible:border-border focus-visible:bg-background [@media(pointer:coarse)]:!h-11"
                    />
                    <Textarea
                      placeholder={
                        newMemoryType === 'fact'
                          ? t('memory.content_placeholder_fact')
                          : newMemoryType === 'study'
                            ? t('memory.content_placeholder_study')
                            : t('memory.content_placeholder_note')
                      }
                      value={newMemoryContent}
                      onChange={(e) => setNewMemoryContent(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && newMemoryTitle.trim() && newMemoryContent.trim() && !isMutating) {
                          e.preventDefault();
                          handleCreateMemory();
                        }
                      }}
                      rows={5}
                      className="w-full bg-muted/30 border-transparent rounded-md resize-none focus-visible:border-border focus-visible:bg-background"
                    />

                    <div className="flex items-center gap-1 flex-wrap">
                      <span className="text-xs text-muted-foreground mr-1.5">{t('memory.type')}:</span>
                      {([
                        ['fact', 'memory.type_fact'],
                        ['study', 'memory.type_study'],
                        ['note', 'memory.type_note'],
                      ] as const).map(([type, labelKey]) => (
                        <DsButton
                          key={type}
                          variant="ghost"
                          size="sm"
                          onClick={() => setNewMemoryType(type)}
                          className={cn(
                            'lg:h-6 lg:min-h-0 px-2 py-0.5 rounded text-xs transition-colors',
                            newMemoryType === type
                              ? 'bg-primary/15 text-primary font-medium'
                              : 'text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground'
                          )}
                        >
                          {t(labelKey)}
                        </DsButton>
                      ))}
                    </div>

                    {/* 目的分类选择 */}
                    <div className="flex items-center gap-1 flex-wrap">
                      <span className="text-xs text-muted-foreground mr-1.5">{t('memory.purpose')}:</span>
                      {(newMemoryType === 'fact'
                        ? (['memorized', 'internalized', 'supplementary', 'systemic'] as const)
                        : (['memorized', 'internalized', 'supplementary'] as const)).map((p) => (
                        <DsButton
                          key={p}
                          variant="ghost"
                          size="sm"
                          onClick={() => setNewMemoryPurpose(p)}
                          className={cn(
                            'lg:h-6 lg:min-h-0 px-2 py-0.5 rounded text-xs transition-colors',
                            newMemoryPurpose === p
                              ? 'bg-primary/15 text-primary font-medium'
                              : 'text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground'
                          )}
                        >
                          {purposeLabel(t, p)}
                        </DsButton>
                      ))}
                    </div>

                    {/* 目标分组/子目录（可选） */}
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs text-muted-foreground">{t('learningHub:memory.target_folder', { defaultValue: '所属分组' })}:</span>
                      <Input
                        data-testid="memory-create-folder-input"
                        value={newMemoryFolderPath}
                        onChange={(e) => setNewMemoryFolderPath(e.target.value)}
                        list="memory-folder-suggestions"
                        placeholder={t('learningHub:memory.target_folder_placeholder', { defaultValue: '留空自动归类，或输入/选择分组名' })}
                        className="h-7 flex-1 min-w-[160px] text-xs bg-muted/30 border-transparent rounded-md focus-visible:border-border focus-visible:bg-background [@media(pointer:coarse)]:!h-11"
                      />
                      <datalist id="memory-folder-suggestions">
                        {availableFolderPaths.map((fp) => (
                          <option key={fp} value={fp} />
                        ))}
                      </datalist>
                    </div>

                    <div className="flex gap-2 pt-1">
                      <DsButton variant="ghost" size="sm" onClick={handleCancelCreate} disabled={isMutating} className="flex-1 lg:h-9">
                        {t('common:cancel')}
                      </DsButton>
                      <DsButton variant="primary" size="sm" onClick={handleCreateMemory} disabled={isMutating || !newMemoryTitle.trim() || !newMemoryContent.trim()} className="flex-1 lg:h-9">
                        {isMutating && <CircleNotch size={16} className="animate-spin" />}
                        {t('common:save')}
                      </DsButton>
                    </div>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* 学习偏好与目标折叠栏（空态自动收起为单行摘要，有自定义规则或目标时平铺展示） */}
          <MemoryKernelPanel key={config.memoryRootFolderId} refreshSignal={memoryRevision} privacyMode={config.privacyMode} />

          {/* 画像汇总 */}
          <AnimatePresence initial={false}>
            {showProfile && (
              <motion.div key="profile-panel" {...disclosureMotion} className="overflow-hidden">
                <div className="rounded-lg border border-border/35 bg-foreground/[0.015] overflow-hidden">
                  <div data-wb-blur-surface className="flex items-center gap-2 px-3 py-2 border-b border-border/35">
                    <Brain size={14} className="text-muted-foreground" />
                    <span className="text-xs font-medium text-muted-foreground">{t('memory.profile_title')}</span>
                  </div>
                  {isLoadingProfile ? (
                    <div className="flex items-center justify-center py-6">
                      <CircleNotch size={16} className="animate-spin text-muted-foreground" />
                    </div>
                  ) : profileError ? (
                    <div className="px-4 py-4 text-xs text-destructive/80 text-center space-y-2">
                      <div>{profileError}</div>
                      <DsButton variant="ghost" size="sm" onClick={() => void loadProfile()} className="text-xs">
                        {t('common:retry')}
                      </DsButton>
                    </div>
                  ) : profileSections.length === 0 ? (
                    <div className="px-4 py-4 text-xs text-muted-foreground/60 text-center">
                      {t('memory.profile_empty')}
                    </div>
                  ) : (
                    <div className="px-3 py-2.5 space-y-2.5">
                      <p className="text-xs text-muted-foreground">{t('memory.profile_source')}</p>
                      {profileSections.map((section) => (
                        <div key={section.category}>
                          <div className="text-xs font-medium text-foreground/75 mb-1">
                            {formatMemoryDisplayTitle(section.category, i18n.language)}
                          </div>
                          {renderProfileMarkdownSection(section.content)}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* 审计日志面板 */}
          <AnimatePresence initial={false}>
            {showAuditLog && (
              <motion.div key="audit-panel" {...disclosureMotion} className="overflow-hidden">
                <div className="rounded-lg border border-border/35 bg-foreground/[0.015] overflow-hidden">
                  <div data-wb-blur-surface className="flex flex-wrap items-center gap-2 gap-y-1.5 px-3 py-2 border-b border-border/35">
                    <ClockCounterClockwise size={14} className="text-muted-foreground" />
                    <span className="text-xs font-medium text-muted-foreground">{t('memory.audit_log')}</span>
                    <div className="ml-auto flex items-center gap-1.5">
                      {/* 来源筛选 */}
                      <Select value={auditSourceFilter} onValueChange={setAuditSourceFilter}>
                        <SelectTrigger className="lg:h-6 lg:min-h-0 px-1.5 text-2xs bg-muted/40 border-none rounded w-auto">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">{t('memory.audit_all_sources')}</SelectItem>
                          <SelectItem value="tool_call">{t('memory.audit_source_tool')}</SelectItem>
                          <SelectItem value="auto_extract">{t('memory.audit_source_auto')}</SelectItem>
                          <SelectItem value="handler">{t('memory.audit_source_handler')}</SelectItem>
                          <SelectItem value="evolution">{t('memory.audit_source_evolution')}</SelectItem>
                          <SelectItem value="semantic_dedup">{t('memory.audit_source_semantic_dedup')}</SelectItem>
                        </SelectContent>
                      </Select>
                      {/* 成功/失败筛选 */}
                      <Select value={auditSuccessFilter} onValueChange={setAuditSuccessFilter}>
                        <SelectTrigger className="lg:h-6 lg:min-h-0 px-1.5 text-2xs bg-muted/40 border-none rounded w-auto">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">{t('memory.audit_all_status')}</SelectItem>
                          <SelectItem value="true">{t('memory.audit_success')}</SelectItem>
                          <SelectItem value="false">{t('memory.audit_failed')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  {isLoadingAuditLog && auditLogs.length === 0 ? (
                    <div className="flex items-center justify-center py-6">
                      <CircleNotch size={16} className="animate-spin text-muted-foreground" />
                    </div>
                  ) : auditLoadError ? (
                    <div className="px-4 py-4 text-xs text-danger text-center space-y-2">
                      <div>{auditLoadError}</div>
                      <div>
                        <DsButton variant="ghost" size="sm" onClick={() => loadAuditLogs(0)} className="text-xs">
                          {t('common:retry')}
                        </DsButton>
                      </div>
                    </div>
                  ) : auditLogs.length === 0 ? (
                    <div className="px-4 py-4 text-xs text-muted-foreground/60 text-center">
                      {t('memory.audit_empty')}
                    </div>
                  ) : (
                    <div>
                      <div className="divide-y divide-border/35">
                        {auditLogs.map((log) => (
                          <AuditLogRow key={log.id} log={log} />
                        ))}
                      </div>
                      {hasMoreAuditLogs && (
                        <div className="flex justify-center py-2 border-t border-border/35">
                          <DsButton variant="ghost" size="sm" onClick={handleLoadMoreLogs} disabled={isLoadingAuditLog} className="text-xs text-muted-foreground">
                            {isLoadingAuditLog ? <CircleNotch size={12} className="animate-spin" /> : null}
                            {t('memory.audit_load_more')}
                          </DsButton>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* 树状视图 */}
          {viewMode === 'tree' && !isSearchMode && (
            isLoadingTree || isListLoading || isLoadingMore ? (
              <div role="status" aria-label={t('common:loading')} className="flex items-center justify-center h-32">
                <CircleNotch size={20} className="animate-spin text-muted-foreground" />
              </div>
            ) : treeError || loadError || loadMoreFailed ? (
              <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                <WarningCircle size={32} className="mb-2 text-destructive/60" />
                <span role="alert" className="text-sm mb-3">{treeError || loadError || t('memory.load_error')}</span>
                <DsButton variant="primary" size="sm" onClick={treeError ? loadTree : loadMoreFailed ? handleLoadMoreMemories : loadMemories}>
                  <ArrowClockwise className="w-3.5 h-3.5" />
                  {t('common:retry')}
                </DsButton>
              </div>
            ) : treeData ? (
              <div className="space-y-0.5">
                <MemoryTreeNode
                  touchPrimary={touchPrimary}
                  node={treeData}
                  expandedFolders={expandedFolders}
                  noteTitleMap={noteTitleMap}
                  onToggleFolder={handleToggleFolder}
                  onClickNote={handleToggleExpand}
                  onDeleteNote={handleDeleteMemory}
                  confirmingDeleteId={confirmingDeleteId}
                  onOpenInEditor={handleOpenInEditor}
                  expandedMemoryId={expandedMemoryId}
                  expandedContent={expandedContent}
                  isLoadingContent={isLoadingContent}
                  editingMemoryId={editingMemoryId}
                  editContent={editContent}
                  onEditContentChange={setEditContent}
                  onStartEdit={handleStartEdit}
                  onSaveEdit={handleSaveEdit}
                  onCancelEdit={handleCancelEdit}
                  isLoading={isMutating}
                  depth={0}
                  isRoot
                />
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                <GitBranch size={32} className="mb-2 opacity-40" />
                <span className="text-sm">{t('memory.tree_empty')}</span>
              </div>
            )
          )}

          {/* 列表内容 - 简洁风格 */}
          {viewMode === 'list' && isListLoading && memories.length === 0 && !loadError && !isSearchMode ? (
            <div role="status" aria-label={t('common:loading')} className="flex items-center justify-center h-32">
              <CircleNotch size={20} className="animate-spin text-muted-foreground" />
            </div>
          ) : viewMode === 'list' && loadError && !isSearchMode ? (
            <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
              <WarningCircle size={32} className="mb-2 text-destructive/60" />
              <span className="text-sm mb-1 text-foreground font-medium">
                {t('memory.load_error_title')}
              </span>
              <span role="alert" className="text-xs mb-3 text-center max-w-xs">{loadError}</span>
              <DsButton
                variant="primary"
                size="sm"
                onClick={loadMemories}
                disabled={isListLoading}
              >
                <ArrowClockwise className={cn('w-3.5 h-3.5', isListLoading && 'animate-spin')} />
                {t('common:retry')}
              </DsButton>
            </div>
          ) : viewMode === 'list' && isSearchMode ? (
            // 搜索结果
            isSearching && searchResults.length === 0 ? (
              <div role="status" aria-label={t('common:loading')} className="flex items-center justify-center h-32">
                <CircleNotch size={20} className="animate-spin text-muted-foreground" />
              </div>
            ) : searchResults.length === 0 ? (
              <div role="status" className="flex flex-col items-center gap-2 px-4 py-12 text-center text-sm text-muted-foreground">
                <MagnifyingGlass size={28} aria-hidden="true" />
                <span className="max-w-full [overflow-wrap:anywhere]">
                  {t(searchFailed ? 'memory.search_error' : 'memory.no_results')} · {submittedQuery}
                </span>
                {searchFailed && (
                  <DsButton variant="outline" size="sm" onClick={() => void handleSearch(submittedQuery)}>
                    {t('common:retry')}
                  </DsButton>
                )}
                <DsButton variant="ghost" size="sm" onClick={clearAndFocusSearch}>
                  {t('memory.aria.clear_search')}
                </DsButton>
              </div>
            ) : (
              <div className="space-y-0.5">
                <div
                  role="status"
                  aria-busy={isSearching}
                  data-testid="memory-search-summary"
                  className="flex items-center justify-between gap-2 px-3 py-1.5 mb-1 rounded-md bg-muted/40 text-xs text-muted-foreground"
                >
                  <span className="truncate">
                    {t('memory.search_results_summary', {
                      query: submittedQuery,
                      count: searchResults.length,
                      defaultValue: '搜索「{{query}}」找到 {{count}} 条相关记忆',
                    })}
                  </span>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    onClick={clearAndFocusSearch}
                    className="!h-6 !px-2 text-2xs shrink-0 text-primary hover:bg-primary/10"
                  >
                    {t('memory.aria.clear_search')}
                  </DsButton>
                </div>
                {searchResults.map((result) => {
                  const isExpanded = expandedMemoryId === result.noteId;
                  const isSelected = selectedIds.has(result.noteId);
                  return (
                    <div key={result.noteId} className="rounded-lg" data-memory-row={result.noteId}>
                      <div
                        role="button"
                        aria-expanded={batchMode ? undefined : isExpanded}
                        aria-pressed={batchMode ? isSelected : undefined}
                        tabIndex={0}
                        className={cn(
                          'group flex flex-col justify-center gap-0.5 px-3 py-2.5 rounded-lg cursor-pointer transition-colors text-left w-full [@media(pointer:coarse)]:min-h-11',
                          'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50',
                          isExpanded ? 'bg-muted/50' : !isSelected && 'hover:bg-[var(--interactive-hover)]',
                          isSelected && 'bg-primary/5'
                        )}
                        onClick={() => batchMode ? toggleSelect(result.noteId) : handleToggleExpand(result.noteId)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            if (batchMode) toggleSelect(result.noteId); else handleToggleExpand(result.noteId);
                          }
                        }}
                      >
                        <div className="flex items-center gap-2">
                          {batchMode ? (
                            <span className="flex-shrink-0">
                              {isSelected ? <CheckSquare size={16} className="text-primary" /> : <Square size={16} className="text-muted-foreground" />}
                            </span>
                          ) : (
                            <CaretRight className={cn(
                              'w-3.5 h-3.5 text-muted-foreground transition-transform duration-200',
                              isExpanded && 'rotate-90'
                            )} />
                          )}
                          <FileText size={14} className="text-muted-foreground" />
                          <span className="text-sm font-medium truncate">
                            {formatMemoryDisplayTitle(result.noteTitle, i18n.language)}
                          </span>
                          <span className="text-2xs text-muted-foreground/60 ml-auto font-mono tabular-nums">
                            {(result.score * 100).toFixed(0)}%
                          </span>
                        </div>
                        {!isExpanded && (
                          <p className="text-xs text-muted-foreground line-clamp-1 pl-7 [overflow-wrap:anywhere]">
                            {result.chunkText}
                          </p>
                        )}
                      </div>
                      {/* 内联展开预览 + 编辑 */}
                      <AnimatePresence initial={false}>
                        {isExpanded && !batchMode && (
                          <motion.div key="expand" {...disclosureMotion} className="overflow-hidden">
                            <MemoryExpandPanel
                              noteId={result.noteId}
                              noteTitle={formatMemoryDisplayTitle(result.noteTitle, i18n.language)}
                              isLoadingContent={isLoadingContent}
                              expandedContent={expandedContent}
                              editingMemoryId={editingMemoryId}
                              editContent={editContent}
                              onEditContentChange={setEditContent}
                              onStartEdit={handleStartEdit}
                              onSaveEdit={handleSaveEdit}
                              onCancelEdit={handleCancelEdit}
                              onDeleteNote={handleDeleteMemory}
                              confirmingDelete={confirmingDeleteId === result.noteId}
                              onOpenInEditor={handleOpenInEditor}
                              isLoading={isMutating}
                              className="mx-3 mb-2"
                            />
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  );
                })}
              </div>
            )
          ) : viewMode === 'list' && memories.length === 0 ? (
            // 空状态 - 顶栏已有新建记忆入口，此处保持克制提示
            <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
              <Brain size={24} className="mb-2.5 text-muted-foreground/50" aria-hidden="true" />
              <span className="text-sm">{t('memory.empty')}</span>
            </div>
          ) : viewMode === 'list' ? (
            // 记忆列表 - 内联展开布局 + 批量选择 + 内联编辑
            <div className="divide-y divide-border/35">
              {displayMemories.map((memory) => {
                const isExpanded = expandedMemoryId === memory.id;
                const isSelected = selectedIds.has(memory.id);
                const isConfirmingDelete = confirmingDeleteId === memory.id;
                return (
                  <div key={memory.id} data-memory-row={memory.id}>
                    <div className="group flex min-w-0 items-center gap-1 pr-2">
                      <div
                        role="button"
                        aria-expanded={batchMode ? undefined : isExpanded}
                        aria-pressed={batchMode ? isSelected : undefined}
                        tabIndex={0}
                        className={cn(
                          'flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 cursor-pointer transition-colors [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
                          'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50',
                          isExpanded ? 'bg-muted/50' : !isSelected && 'hover:bg-[var(--interactive-hover)]',
                          isSelected && 'bg-primary/5'
                        )}
                        onClick={() => batchMode ? toggleSelect(memory.id) : handleToggleExpand(memory.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            if (batchMode) toggleSelect(memory.id); else handleToggleExpand(memory.id);
                          }
                        }}
                      >
                        {batchMode ? (
                          <span className="flex-shrink-0">
                            {isSelected ? <CheckSquare size={16} className="text-primary" /> : <Square size={16} className="text-muted-foreground" />}
                          </span>
                        ) : (
                          <CaretRight className={cn(
                            'w-3.5 h-3.5 text-muted-foreground flex-shrink-0 transition-transform duration-200',
                            isExpanded && 'rotate-90'
                          )} />
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="text-sm font-medium truncate">
                              {formatMemoryDisplayTitle(memory.title, i18n.language)}
                            </span>
                            {!memory.isArchived && !memory.isStale && memory.needsDedupReview ? (
                              <span
                                className="inline-flex items-center gap-1 text-warning text-2xs font-medium flex-shrink-0"
                                title={t('memory.needs_dedup_review_tooltip')}
                              >
                                {t('memory.needs_dedup_review')}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
                            {memory.isImportant && (
                              <Star size={11} className="text-warning flex-shrink-0" weight="fill" />
                            )}
                            {memory.memoryType === 'fact' && (
                              <span className="text-muted-foreground/85 flex-shrink-0">
                                {t('memory.type_fact')}
                              </span>
                            )}
                            {memory.memoryType === 'note' && (
                              <span className="text-muted-foreground/85 flex-shrink-0">
                                {t('memory.type_note')}
                              </span>
                            )}
                            {memory.memoryType === 'study' && (
                              <span className="text-muted-foreground/85 flex-shrink-0">
                                {t('memory.type_study')}
                              </span>
                            )}
                            {memory.memoryPurpose && memory.memoryPurpose !== 'memorized' && (
                              <span className="text-muted-foreground/75 flex-shrink-0">
                                {purposeLabel(t, memory.memoryPurpose)}
                              </span>
                            )}
                            <span className="font-mono tabular-nums">{new Date(memory.updatedAt).toLocaleDateString()}</span>
                            {memory.folderPath && (
                              <span className="min-w-0 text-muted-foreground/75 [overflow-wrap:anywhere]">
                                {localizeMemoryFolderPath(memory.folderPath, t, i18n.language)}
                              </span>
                            )}
                            {memory.hits > 0 && (
                              <span className="font-mono tabular-nums text-muted-foreground/55">{memory.hits} {t('memory.hits')}</span>
                            )}
                          </div>
                        </div>
                      </div>
                      {(memory.isArchived || memory.isStale) && !batchMode && (
                        <DsButton
                          variant="ghost" size="sm"
                          className="shrink-0 px-2 text-2xs text-muted-foreground hover:text-primary hover:bg-primary/10"
                          title={t(memory.isArchived ? 'memory.archived_tooltip' : 'memory.stale_tooltip')}
                          disabled={isMutating}
                          onClick={() => void handleRestore(memory.id, !!memory.isArchived)}
                          aria-label={t(memory.isArchived ? 'memory.restore_archived' : 'memory.restore_stale')}
                        >
                          {memory.isArchived ? <Archive size={12} /> : <Clock size={12} />}
                          {t(memory.isArchived ? 'memory.archived_badge' : 'memory.restore_stale')}
                        </DsButton>
                      )}
                      {!touchPrimary && !batchMode && !isExpanded && (
                        isConfirmingDelete ? (
                          <DsButton
                            variant="ghost" size="sm"
                            className="lg:h-7 px-2 text-xs text-danger bg-danger/10 hover:bg-danger/20 font-medium flex-shrink-0"
                            onClick={(event) => { event.stopPropagation(); handleDeleteMemory(memory.id); }}
                            disabled={isMutating}
                            aria-label={t('memory.confirm_delete')}
                          >
                            <Trash size={12} />
                            {t('memory.confirm_delete')}
                          </DsButton>
                        ) : (
                          <DsButton variant="ghost" size="icon" iconOnly disabled={isMutating} className="lg:h-7 lg:w-7 p-1.5 text-muted-foreground/0 group-hover:text-muted-foreground group-focus-within:text-muted-foreground hover:text-danger hover:bg-danger/10" onClick={(event) => { event.stopPropagation(); handleDeleteMemory(memory.id); }} aria-label={t('memory.aria.delete')}>
                            <Trash size={14} />
                          </DsButton>
                        )
                      )}
                    </div>
                    <AnimatePresence initial={false}>
                      {isExpanded && !batchMode && (
                        <motion.div key="expand" {...disclosureMotion} className="overflow-hidden">
                          <MemoryExpandPanel
                            noteId={memory.id}
                            noteTitle={formatMemoryDisplayTitle(memory.title, i18n.language)}
                            isLoadingContent={isLoadingContent}
                            expandedContent={expandedContent}
                            editingMemoryId={editingMemoryId}
                            editContent={editContent}
                            onEditContentChange={setEditContent}
                            onStartEdit={handleStartEdit}
                            onSaveEdit={handleSaveEdit}
                            onCancelEdit={handleCancelEdit}
                            onDeleteNote={handleDeleteMemory}
                            confirmingDelete={confirmingDeleteId === memory.id}
                            onOpenInEditor={handleOpenInEditor}
                            availableFolders={availableFolderPaths}
                            currentFolder={memory.folderPath}
                            onMoveToFolder={handleMoveMemory}
                            isLoading={isMutating}
                            className="mx-3 mb-2"
                          />
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                );
              })}
              {nextMemoryOffset !== null && (
                <div className="flex flex-wrap items-center justify-center gap-2 py-2">
                  {loadMoreFailed && <span role="alert" className="text-xs text-destructive">{t('memory.load_error')}</span>}
                  <DsButton variant="ghost" size="sm" onClick={handleLoadMoreMemories} disabled={isLoadingMore || isListLoading} aria-busy={isLoadingMore} className="text-xs text-muted-foreground">
                    {isLoadingMore ? <CircleNotch size={12} className="motion-safe:animate-spin" /> : null}
                    {loadMoreFailed ? t('common:retry') : t('memory.load_more')}
                  </DsButton>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </CustomScrollArea>
    </div>
  );
};

// ============================================================================
// 树状视图节点组件
// ============================================================================

interface NoteMetaInfo {
  title: string;
  memoryType?: string;
  memoryPurpose?: string;
  isImportant?: boolean;
  isStale?: boolean;
}

interface MemoryTreeNodeProps {
  touchPrimary: boolean;
  node: FolderTreeNode;
  expandedFolders: Set<string>;
  noteTitleMap: Record<string, NoteMetaInfo>;
  onToggleFolder: (folderId: string) => void;
  onClickNote: (noteId: string) => void;
  onDeleteNote: (noteId: string) => void;
  confirmingDeleteId: string | null;
  onOpenInEditor: (noteId: string, title: string) => void;
  expandedMemoryId: string | null;
  expandedContent: MemoryReadOutput | null;
  isLoadingContent: boolean;
  editingMemoryId: string | null;
  editContent: string;
  onEditContentChange: (content: string) => void;
  onStartEdit: (noteId: string, content: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  isLoading: boolean;
  depth: number;
  isRoot?: boolean;
}

const MemoryTreeNode: React.FC<MemoryTreeNodeProps> = React.memo(({
  touchPrimary, node, expandedFolders, noteTitleMap, onToggleFolder, onClickNote, onDeleteNote, confirmingDeleteId, onOpenInEditor,
  expandedMemoryId, expandedContent, isLoadingContent,
  editingMemoryId, editContent, onEditContentChange, onStartEdit, onSaveEdit, onCancelEdit,
  isLoading, depth, isRoot,
}) => {
  const { t, i18n } = useTranslation('learningHub');
  const disclosureMotion = useDisclosureMotion();
  const isFolderExpanded = isRoot || expandedFolders.has(node.folder.id);
  const visibleChildren = node.children.filter((child) => !isInternalMemoryVfsName(child.folder.title));
  const visibleItems = node.items.filter(
    (item) => item.itemType === 'note' && !!noteTitleMap[item.itemId] && !isInternalMemoryVfsName(noteTitleMap[item.itemId].title),
  );
  const hasChildren = visibleChildren.length > 0 || visibleItems.length > 0;
  const paddingLeft = depth * 16;

  return (
    <div>
      {!isRoot && (
        <div
          role="button"
          aria-expanded={isFolderExpanded}
          tabIndex={0}
          className={cn(
            'flex items-center gap-2 px-3 py-1.5 cursor-pointer rounded-md transition-colors',
            // 触屏：文件夹行是展开/收起命中区，保证 ≥44px 触控高度
            '[@media(pointer:coarse)]:min-h-11',
            'hover:bg-[var(--interactive-hover)]',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50',
            isFolderExpanded && 'bg-muted/20'
          )}
          style={{ paddingLeft: `${paddingLeft + 12}px` }}
          onClick={() => onToggleFolder(node.folder.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onToggleFolder(node.folder.id);
            }
          }}
        >
          <CaretRight className={cn(
            'w-3.5 h-3.5 text-muted-foreground transition-transform duration-200 flex-shrink-0',
            isFolderExpanded && 'rotate-90'
          )} />
          <Folder size={14} className="text-warning flex-shrink-0" />
          <span className="text-sm font-medium truncate">
            {localizeMemoryFolderTitle(node.folder.title, t, i18n.language)}
          </span>
          {hasChildren && (
            <span className="text-2xs font-mono tabular-nums text-muted-foreground/50 ml-auto">
              {visibleItems.length}
            </span>
          )}
        </div>
      )}

      {isFolderExpanded && (
        <div>
          {visibleChildren.map((child) => (
            <MemoryTreeNode
              key={child.folder.id}
              touchPrimary={touchPrimary}
              node={child}
              expandedFolders={expandedFolders}
              noteTitleMap={noteTitleMap}
              onToggleFolder={onToggleFolder}
              onClickNote={onClickNote}
              onDeleteNote={onDeleteNote}
              confirmingDeleteId={confirmingDeleteId}
              onOpenInEditor={onOpenInEditor}
              expandedMemoryId={expandedMemoryId}
              expandedContent={expandedContent}
              isLoadingContent={isLoadingContent}
              editingMemoryId={editingMemoryId}
              editContent={editContent}
              onEditContentChange={onEditContentChange}
              onStartEdit={onStartEdit}
              onSaveEdit={onSaveEdit}
              onCancelEdit={onCancelEdit}
              isLoading={isLoading}
              depth={isRoot ? depth : depth + 1}
            />
          ))}

          {visibleItems.map((item) => {
              const noteId = item.itemId;
              const isNoteExpanded = expandedMemoryId === noteId;
              const childPadding = (isRoot ? depth : depth + 1) * 16;
              const meta = noteTitleMap[noteId];
              const noteTitle = formatMemoryDisplayTitle(meta?.title || noteId, i18n.language);
              const isConfirmingDelete = confirmingDeleteId === noteId;

              return (
                <div key={item.id} data-memory-row={noteId}>
                  <div className="group flex min-w-0 items-center">
                    <div
                      role="button"
                      aria-expanded={isNoteExpanded}
                      tabIndex={0}
                      className={cn(
                        'flex min-w-0 flex-1 items-center gap-2 px-3 py-2 cursor-pointer rounded-md transition-colors',
                        // 触屏：笔记行是展开命中区，保证 ≥44px 触控高度
                        '[@media(pointer:coarse)]:min-h-11',
                        'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50',
                        isNoteExpanded ? 'bg-muted/50' : 'hover:bg-[var(--interactive-hover)]'
                      )}
                      style={{ paddingLeft: `${childPadding + 28}px` }}
                      onClick={() => onClickNote(noteId)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onClickNote(noteId);
                        }
                      }}
                    >
                      <CaretRight className={cn(
                        'w-3 h-3 text-muted-foreground flex-shrink-0 transition-transform duration-200',
                        isNoteExpanded && 'rotate-90'
                      )} />
                      <FileText size={14} className="text-muted-foreground flex-shrink-0" />
                      <span className="text-sm truncate flex-1">{noteTitle}</span>
                      {meta?.memoryPurpose && meta.memoryPurpose !== 'memorized' && (
                        <span className="text-2xs text-muted-foreground flex-shrink-0">
                          {purposeLabel(t, meta.memoryPurpose)}
                        </span>
                      )}
                      {meta?.isImportant && (
                        <Star size={12} className="text-warning flex-shrink-0" weight="fill" />
                      )}
                    </div>
                    {!touchPrimary && !isNoteExpanded && (isConfirmingDelete ? (
                      <DsButton
                        variant="ghost" size="sm"
                        className="lg:h-6 px-2 text-2xs text-danger bg-danger/10 hover:bg-danger/20 font-medium flex-shrink-0"
                        onClick={(e) => { e.stopPropagation(); onDeleteNote(noteId); }}
                        disabled={isLoading}
                        aria-label={t('memory.confirm_delete')}
                      >
                        <Trash size={10} />
                        {t('memory.confirm_delete')}
                      </DsButton>
                    ) : (
                      <DsButton
                        variant="ghost" size="icon" iconOnly disabled={isLoading}
                        className="lg:h-7 lg:w-7 p-1 text-muted-foreground/0 group-hover:text-muted-foreground group-focus-within:text-muted-foreground hover:text-danger hover:bg-danger/10"
                        onClick={(e) => { e.stopPropagation(); onDeleteNote(noteId); }}
                        aria-label={t('memory.aria.delete')}
                      >
                        <Trash size={12} />
                      </DsButton>
                    ))}
                  </div>

                  <AnimatePresence initial={false}>
                    {isNoteExpanded && (
                      <motion.div key="expand" {...disclosureMotion} className="overflow-hidden">
                        <MemoryExpandPanel
                          noteId={noteId}
                          noteTitle={noteTitle}
                          isLoadingContent={isLoadingContent}
                          expandedContent={expandedContent}
                          editingMemoryId={editingMemoryId}
                          editContent={editContent}
                          onEditContentChange={onEditContentChange}
                          onStartEdit={onStartEdit}
                          onSaveEdit={onSaveEdit}
                          onCancelEdit={onCancelEdit}
                          onDeleteNote={onDeleteNote}
                          confirmingDelete={confirmingDeleteId === noteId}
                          onOpenInEditor={onOpenInEditor}
                          isLoading={isLoading}
                          className="mx-3 mb-1"
                        />
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
});

MemoryTreeNode.displayName = 'MemoryTreeNode';

// ============================================================================
// 内联展开面板（搜索结果/列表/树状共用）
// ============================================================================

interface MemoryExpandPanelProps {
  noteId: string;
  noteTitle: string;
  isLoadingContent: boolean;
  expandedContent: MemoryReadOutput | null;
  editingMemoryId: string | null;
  editContent: string;
  onEditContentChange: (value: string) => void;
  onStartEdit: (noteId: string, content: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onDeleteNote: (noteId: string) => void;
  confirmingDelete: boolean;
  onOpenInEditor: (noteId: string, title: string) => void;
  availableFolders?: readonly string[];
  currentFolder?: string;
  onMoveToFolder?: (noteId: string, targetFolderPath: string) => void;
  isLoading: boolean;
  className?: string;
}

const MemoryExpandPanel: React.FC<MemoryExpandPanelProps> = React.memo(({
  noteId, noteTitle, isLoadingContent, expandedContent,
  editingMemoryId, editContent, onEditContentChange,
  onStartEdit, onSaveEdit, onCancelEdit,
  onDeleteNote, confirmingDelete, onOpenInEditor,
  availableFolders, currentFolder, onMoveToFolder,
  isLoading, className,
}) => {
  const { t, i18n } = useTranslation(['learningHub', 'common']);
  const isEditing = editingMemoryId === noteId;
  // ★ 长文本"展开全文"切换（默认 line-clamp-6）
  const [showFullContent, setShowFullContent] = React.useState(false);
  React.useEffect(() => {
    setShowFullContent(false);
  }, [noteId]);
  const content = expandedContent?.content || '';
  const previewRef = useRef<HTMLDivElement>(null);
  const [isClipped, setIsClipped] = useState(false);
  useLayoutEffect(() => {
    const preview = previewRef.current;
    if (!preview || showFullContent) return;
    const measure = () => setIsClipped(preview.scrollHeight > preview.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(preview);
    return () => observer.disconnect();
  }, [content, isEditing, isLoadingContent, showFullContent]);

  return (
    <div className={cn('border-l-2 border-primary/40 bg-foreground/[0.02] rounded-r-md overflow-hidden', className)}>
      {isLoadingContent ? (
        <div role="status" aria-label={t('common:loading')} className="flex items-center justify-center py-6">
          <CircleNotch size={16} className="animate-spin text-muted-foreground" />
        </div>
      ) : expandedContent?.noteId === noteId ? (
        <>
          {isEditing ? (
            <div className="p-3 space-y-2">
              <textarea
                aria-label={t('memory.content_placeholder')}
                readOnly={isLoading}
                ref={(el) => {
                  if (el) {
                    el.style.height = 'auto';
                    el.style.height = el.scrollHeight + 'px';
                  }
                }}
                value={editContent}
                onChange={(e) => {
                  onEditContentChange(e.target.value);
                  const el = e.target;
                  el.style.height = 'auto';
                  el.style.height = el.scrollHeight + 'px';
                }}
                onKeyDown={(e) => {
                  if (isComposingKeyEvent(e)) return;
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    onCancelEdit();
                  } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isLoading) {
                    e.preventDefault();
                    onSaveEdit();
                  }
                }}
                autoFocus
                className="w-full px-3 py-2 text-xs bg-muted/30 border-transparent rounded-md resize-none overflow-hidden focus:border-border focus:bg-background focus:outline-none transition-colors [@media(pointer:coarse)]:text-base [@media(pointer:coarse)]:min-h-11"
              />
              <div className="flex gap-2">
                <DsButton variant="ghost" size="sm" onClick={onCancelEdit} className="lg:h-7 px-2 text-xs">
                  <X size={12} />{t('common:cancel')}
                </DsButton>
                <DsButton variant="primary" size="sm" onClick={onSaveEdit} disabled={isLoading} className="lg:h-7 px-2 text-xs">
                  {isLoading ? <CircleNotch size={12} className="animate-spin" /> : <FloppyDisk size={12} />}
                  {t('common:save')}
                </DsButton>
              </div>
            </div>
          ) : (
            <div className="px-3 py-2">
              <div ref={previewRef} className={cn(
                'text-xs text-muted-foreground whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed',
                !showFullContent && 'line-clamp-6'
              )}>
                {content || t('memory.no_content')}
              </div>
              {(isClipped || showFullContent) && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  aria-expanded={showFullContent}
                  className="mt-1 -ml-2 px-2 text-xs text-primary hover:underline"
                  onClick={(e) => { e.stopPropagation(); setShowFullContent(v => !v); }}
                >
                  {showFullContent ? t('memory.show_less') : t('memory.show_full')}
                </DsButton>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-1 px-3 py-1.5 border-t border-border/35">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <DsButton
                variant="ghost" size="sm"
                disabled={isLoading}
                onClick={(e) => { e.stopPropagation(); onDeleteNote(noteId); }}
                className={cn(
                  'text-danger hover:bg-danger/10 lg:h-7 px-2 text-xs transition-colors',
                  confirmingDelete && 'bg-danger/15 font-medium'
                )}
              >
                <Trash size={12} />
                {confirmingDelete ? t('memory.confirm_delete') : t('common:delete')}
              </DsButton>
              {!isEditing && (
                <DsButton variant="ghost" size="sm" disabled={isLoading} onClick={(e) => { e.stopPropagation(); onStartEdit(noteId, content); }} className="text-muted-foreground hover:bg-[var(--interactive-hover)] lg:h-7 px-2 text-xs">
                  <PencilSimple size={12} />{t('memory.edit')}
                </DsButton>
              )}
              {!isEditing && onMoveToFolder && availableFolders && availableFolders.length > 0 && (
                <select
                  aria-label={t('learningHub:memory.move_to_folder', { defaultValue: '移动到分组' })}
                  value=""
                  disabled={isLoading}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => {
                    e.stopPropagation();
                    const target = e.target.value;
                    if (target) {
                      onMoveToFolder(noteId, target);
                    }
                  }}
                  className="h-6 min-w-0 max-w-full rounded border border-border/40 bg-background px-1.5 text-2xs text-muted-foreground outline-none focus:border-primary [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                >
                  <option value="">{t('learningHub:memory.move_to_folder', { defaultValue: '移动分组…' })}</option>
                  {availableFolders
                    .filter((fp) => fp !== (currentFolder ?? '').replace(/^\/+/, ''))
                    .map((fp) => (
                      <option key={fp} value={fp}>{localizeMemoryFolderPath(fp, t, i18n.language)}</option>
                    ))}
                </select>
              )}
            </div>
            <DsButton variant="ghost" size="sm" onClick={(e) => { e.stopPropagation(); onOpenInEditor(noteId, noteTitle); }} className="text-primary bg-primary/10 hover:bg-primary/15 lg:h-7 px-2 text-xs font-medium">
              <ArrowSquareOut size={12} />{t('memory.open_editor')}
            </DsButton>
          </div>
        </>
      ) : null}
    </div>
  );
});

MemoryExpandPanel.displayName = 'MemoryExpandPanel';

// ============================================================================
// 审计日志行组件
// ============================================================================

const PURPOSE_I18N_KEYS: Record<string, string> = {
  internalized: 'finder.memoryMeta.purpose.internalized',
  memorized: 'finder.memoryMeta.purpose.memorized',
  supplementary: 'finder.memoryMeta.purpose.supplementary',
  systemic: 'finder.memoryMeta.purpose.systemic',
};

function purposeLabel(t: (key: string) => string, purpose: string): string {
  const key = PURPOSE_I18N_KEYS[purpose];
  return key ? t(key) : purpose;
}

const SOURCE_META: Record<string, { labelKey: string; icon: React.ReactNode; color: string }> = {
  tool_call: { labelKey: 'memory.audit_source_tool', icon: <Robot size={12} />, color: 'text-info' },
  auto_extract: { labelKey: 'memory.audit_source_auto', icon: <Lightning className="w-3 h-3" />, color: 'text-warning' },
  handler: { labelKey: 'memory.audit_source_handler', icon: <User size={12} />, color: 'text-success' },
  evolution: { labelKey: 'memory.audit_source_evolution', icon: <ArrowClockwise className="w-3 h-3" />, color: 'text-primary' },
  semantic_dedup: { labelKey: 'memory.audit_source_semantic_dedup', icon: <ArrowClockwise className="w-3 h-3" />, color: 'text-muted-foreground' },
};

const OPERATION_I18N_KEYS: Record<string, string> = {
  write: 'memory.operation.write',
  write_smart: 'memory.operation.write_smart',
  update: 'memory.operation.update',
  delete: 'memory.operation.delete',
  search: 'memory.operation.search',
  extract: 'memory.operation.extract',
  profile_refresh: 'memory.operation.profile_refresh',
  category_refresh: 'memory.operation.category_refresh',
  evolution_cycle: 'memory.operation.evolution_cycle',
  move: 'memory.operation.move',
  update_tags: 'memory.operation.update_tags',
  add_relation: 'memory.operation.add_relation',
  remove_relation: 'memory.operation.remove_relation',
  decision_breaker: 'memory.operation.decision_breaker',
  semantic_merge: 'memory.operation.semantic_merge',
};

const EVENT_TEXT_COLORS: Record<string, string> = {
  ADD: 'text-success',
  UPDATE: 'text-info',
  APPEND: 'text-info',
  DELETE: 'text-danger',
  NONE: 'text-muted-foreground',
  FILTERED: 'text-warning',
  SKIPPED: 'text-muted-foreground',
  STALE_DEMOTE: 'text-warning',
  STALE_RESTORE: 'text-success',
  ARCHIVE: 'text-warning',
  ARCHIVE_RESTORE: 'text-success',
  SEMANTIC_MERGE: 'text-info',
};

const AuditLogRow: React.FC<{ log: MemoryAuditLogItem }> = React.memo(({ log }) => {
  const { t, i18n } = useTranslation('learningHub');
  const [expanded, setExpanded] = React.useState(false);
  const disclosureMotion = useDisclosureMotion();
  const sourceMeta = SOURCE_META[log.source] ?? { labelKey: '', icon: null, color: 'text-muted-foreground' };
  const sourceLabel = sourceMeta.labelKey
    ? t(sourceMeta.labelKey)
    : sanitizeMemoryDisplayText(log.source, i18n.language);
  const operationLabel = OPERATION_I18N_KEYS[log.operation]
    ? t(OPERATION_I18N_KEYS[log.operation])
    : sanitizeMemoryDisplayText(log.operation, i18n.language);
  const displayTitle = formatMemoryDisplayTitle(log.title, i18n.language);
  const displayPreview = sanitizeMemoryDisplayText(log.contentPreview, i18n.language).trim();
  const displayFolder = log.folder
    ? sanitizeMemoryDisplayText(localizeMemoryFolderPath(log.folder, t, i18n.language), i18n.language)
    : '';
  const displayReason = sanitizeMemoryDisplayText(log.reason, i18n.language).trim();
  const ts = new Date(log.timestamp);
  const timeStr = `${ts.toLocaleDateString(i18n.language)} ${ts.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;

  return (
    <div className="group">
      <div
        role="button"
        tabIndex={0}
        className={cn(
          'flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-[var(--interactive-hover)] transition-colors',
          // 触屏：审计日志行是展开命中区，保证 ≥44px 触控高度
          '[@media(pointer:coarse)]:min-h-11',
          'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50'
        )}
        onClick={() => setExpanded(!expanded)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded(v => !v);
          }
        }}
      >
        <CaretRight className={cn(
          'w-3 h-3 text-muted-foreground/50 transition-transform duration-150 flex-shrink-0',
          expanded && 'rotate-90'
        )} />

        {/* 成功/失败图标 */}
        {log.success ? (
          <CheckCircle size={14} className="text-success flex-shrink-0" />
        ) : (
          <XCircle size={14} className="text-danger flex-shrink-0" />
        )}

        {/* 来源 */}
        <span className={cn('flex items-center gap-1 text-2xs font-medium flex-shrink-0', sourceMeta.color)}>
          {sourceMeta.icon}
          {sourceLabel}
        </span>

        {/* 操作 */}
        <span className="text-2xs text-muted-foreground flex-shrink-0">{operationLabel}</span>

        {/* 事件标签 */}
        {log.event && (
          <span className={cn('text-2xs font-mono flex-shrink-0', EVENT_TEXT_COLORS[log.event] ?? 'text-muted-foreground')}>
            {log.event}
          </span>
        )}

        {/* 标题 */}
        <span className="text-xs truncate flex-1 min-w-0">
          {displayTitle || displayPreview || '—'}
        </span>

        {/* 时间 */}
        <span className="text-2xs text-muted-foreground/60 flex-shrink-0 font-mono tabular-nums">
          {timeStr}
        </span>

        {/* 耗时 */}
        {log.durationMs != null && (
          <span className="text-2xs text-muted-foreground/40 flex-shrink-0 font-mono tabular-nums w-12 text-right">
            {log.durationMs}ms
          </span>
        )}
      </div>

      {/* 展开详情 */}
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div key="detail" {...disclosureMotion} className="overflow-hidden">
            <div className="px-3 pb-3 ml-6 space-y-1.5">
              {log.noteId && (
                <div className="text-2xs">
                  <span className="text-muted-foreground/60">{t('memory.audit_field.note_id')}: </span>
                  <code className="text-2xs font-mono bg-muted/50 px-1 rounded">
                    {sanitizeMemoryDisplayText(log.noteId, i18n.language)}
                  </code>
                </div>
              )}
              {displayPreview && (
                <div className="text-2xs">
                  <span className="text-muted-foreground/60">{t('memory.audit_field.content')}: </span>
                  <span className="text-muted-foreground">{displayPreview}</span>
                </div>
              )}
              {displayFolder && (
                <div className="text-2xs">
                  <span className="text-muted-foreground/60">{t('memory.audit_field.folder')}: </span>
                  <span className="text-muted-foreground">{displayFolder}</span>
                </div>
              )}
              {log.confidence != null && (
                <div className="text-2xs">
                  <span className="text-muted-foreground/60">{t('memory.audit_field.confidence')}: </span>
                  <span className={cn(
                    'font-medium font-mono tabular-nums',
                    log.confidence >= 0.8 ? 'text-success' :
                    log.confidence >= 0.5 ? 'text-warning' : 'text-danger'
                  )}>
                    {(log.confidence * 100).toFixed(0)}%
                  </span>
                </div>
              )}
              {displayReason && (
                <div className="text-2xs">
                  <span className="text-muted-foreground/60">{t('memory.audit_field.reason')}: </span>
                  <span className="text-muted-foreground">{displayReason}</span>
                </div>
              )}
              {log.sessionId && (
                <div className="text-2xs">
                  <span className="text-muted-foreground/60">{t('memory.audit_field.session')}: </span>
                  <code className="text-2xs font-mono bg-muted/50 px-1 rounded">{log.sessionId}</code>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});

AuditLogRow.displayName = 'AuditLogRow';

export default MemoryView;
