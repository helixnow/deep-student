/**
 * 模板管理应用（wb-tm-*）— Workbench 原生范式重构
 *
 * 自 `components/TemplateManagementPage`（legacy 大页面）迁移而来：
 * - 桌面（Workbench 窗口与经典壳一致）：顶部标签导航（对齐闪卡 wb-fc-nav）。
 *   2026-10 起经典壳把模板并入「闪卡中心」的「模板」分区，沿用主侧栏，
 *   不再向壳侧栏 portal 投送模板专属侧栏；
 * - 移动端：MobileSlidingLayout 统一抽屉（与 Chat / 学习资源同构）；
 * - 保留：选择模式、模板 CRUD、AI 编辑器集成、Agent Surface、refreshToken 强制刷新。
 *
 * SOTA 浏览体验重构：
 * - 网格 / 列表双视图 + 防抖搜索 + 类型/来源筛选 chips + 排序；
 * - 导入 / 批量导出改为页内内联面板（不再使用模态框）；
 * - 删除改为卡片内联二次确认（内置模板如实提示"删除后保持停用、不会随升级恢复"）；
 * - 浏览态 ⇄ 编辑态页内平滑切换（尊重 prefers-reduced-motion）。
 */
import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MagnifyingGlass, FileText, Plus, Warning, X,
  ListChecks, GearSix, Upload, Download, DotsThree,
  ArrowLeft, BookOpen, Code, Database, CircleNotch,
} from '@phosphor-icons/react';
import type { CustomAnkiTemplate, TemplateExportResponse } from '@/types';
import { invoke } from '@tauri-apps/api/core';
import { templateManager } from '@/data/ankiTemplates';
import { TemplateRenderService } from '@/services/templateRenderService';
import MinimalTemplateEditor, {
  EditorTabType,
  type MinimalTemplateEditorHandle,
} from '@/components/MinimalTemplateEditor';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { Input as ShadInput } from '@/components/ui/shad/Input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/shad/Tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { useDesktopHeader, useHasDesktopHeaderHost } from '@/components/layout/DesktopHeaderContext';
import { DesktopHeaderSearch } from '@/components/layout/DesktopHeaderSearch';
import { CardsHubDesktopNav } from '@/components/layout/CardsHubDesktopNav';
import { TITLEBAR_CONTROL_CLASS, TITLEBAR_ICON_CONTROL_CLASS } from '@/components/layout/desktopTitlebarTokens';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { getErrorMessage, formatErrorMessage, logError } from '@/utils/errorUtils';
import { unifiedConfirm } from '@/utils/unifiedDialogs';
import { templateService } from '@/services/templateService';
import { ScrollArea } from '@/components/ui/scroll-area';
import { fileManager } from '@/utils/fileManager';
import { usePageMount, pageLifecycleTracker } from '@/debug-panel/hooks/usePageLifecycle';
import { useMobileHeader, MobileSlidingLayout, type ScreenPosition } from '@/components/layout';
import { cn } from '@/utils/cn';
import {
  mobileDrawerNavRowClassName,
  mobileDrawerRowIconWrapClassName,
  mobileDrawerRowTitleClassName,
  mobileDrawerSectionLabelClassName,
} from '@/components/layout/mobileDrawerStyles';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import {
  registerTemplateAgentSurface,
  type TemplateAgentSnapshot,
} from '@/features/workbench/apps/system/agentSurfaceRegistry';
import { TemplateBrowser } from './components/TemplateBrowser';
import { TemplateToolbar } from './components/TemplateToolbar';
import {
  TemplateImportPanel,
  TemplateExportPanel,
  type ImportPanelResult,
} from './components/TemplateInlinePanels';
import { useDebouncedValue } from './hooks/useDebouncedValue';
import {
  classifyTemplateImportError,
  filterAndSortTemplates,
  hasActiveFilters,
  persistViewMode,
  readStoredViewMode,
  type TemplateLibraryQuery,
  type TemplateSortOrder,
  type TemplateSourceFilter,
  type TemplateTypeFilter,
  type TemplateViewMode,
} from './lib/templateLibrary';
import { parseTemplatePreviewData } from '@/utils/templatePreviewData';
import './template-management.css';

function buildExportErrorMessage(permissionDeniedText: string, prefix: string, error: unknown) {
  const rawMessage = getErrorMessage(error);
  const normalized = rawMessage.toLowerCase();

  const permissionDenied =
    (normalized.includes('fs.write_text_file') && normalized.includes('not allowed')) ||
    normalized.includes('permission denied') ||
    normalized.includes('access denied');

  if (permissionDenied) {
    return `${prefix}: ${permissionDeniedText}`;
  }

  return formatErrorMessage(prefix, error);
}

type InlinePanel = 'import' | 'export' | null;

export interface TemplateManagementAppProps {
  isSelectingMode?: boolean;
  onTemplateSelected?: (template: CustomAnkiTemplate) => void;
  onCancel?: () => void;
  refreshToken?: number;
  workbenchWindowId?: string;
}

export const TemplateManagementApp: React.FC<TemplateManagementAppProps> = ({
  isSelectingMode = false,
  onTemplateSelected,
  onCancel,
  refreshToken = 0,
  workbenchWindowId,
}) => {
  const { t } = useTranslation(['template', 'common', 'sidebar', 'anki']);
  const { isSmallScreen } = useBreakpoint();
  const [screenPosition, setScreenPosition] = useState<ScreenPosition>('center');
  const sidebarOpen = screenPosition === 'left';
  const setSidebarOpen = useCallback((open: boolean) => setScreenPosition(open ? 'left' : 'center'), []);
  const [editorPortalTarget, setEditorPortalTarget] = useState<HTMLDivElement | null>(null);

  // 保活可见性守卫锚点：本视图在 ViewLayerRenderer 隐藏保活层里仍保持挂载
  // （visibility:hidden），返回键 handler 须先确认根节点可见才消费事件
  // （对照 EnhancedPdfViewer / TodoMainPanel 的同款守卫）
  const rootRef = useRef<HTMLDivElement>(null);

  usePageMount('template-management', 'TemplateManagementApp');

  const [templates, setTemplates] = useState<CustomAnkiTemplate[]>([]);
  const [activeTab, setActiveTab] = useState<'browse' | 'edit' | 'create'>('browse');
  const [selectedTemplate, setSelectedTemplate] = useState<CustomAnkiTemplate | null>(null);
  const [editingTemplate, setEditingTemplate] = useState<CustomAnkiTemplate | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [editorSubmitting, setEditorSubmitting] = useState(false);
  // 编辑器内部 tab 状态（集成到导航）
  const [editorTab, setEditorTab] = useState<EditorTabType>('basic');
  const isCodeEditorTab = editorTab === 'templates' || editorTab === 'styles';
  const isCodeMode = !isSelectingMode && isCodeEditorTab && (activeTab === 'create' || activeTab === 'edit');

  // 离开代码编辑模式时，若停留在右屏则回到中屏
  useEffect(() => {
    if (!isCodeMode && screenPosition === 'right') {
      setScreenPosition('center');
    }
  }, [isCodeMode, screenPosition]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasDesktopHeaderHost = useHasDesktopHeaderHost();
  const useClassicDesktopHeader = !isSmallScreen && !workbenchWindowId && hasDesktopHeaderHost;
  const [searchExpandSeq, setSearchExpandSeq] = useState(0);
  const [searchTerm, setSearchTerm] = useState('');
  const [defaultTemplateId, setDefaultTemplateId] = useState<string | null>(null);

  // ===== 库浏览：视图 / 筛选 / 排序 =====
  const [viewMode, setViewMode] = useState<TemplateViewMode>(() => readStoredViewMode());
  const [typeFilter, setTypeFilter] = useState<TemplateTypeFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<TemplateSourceFilter>('all');
  const [sortOrder, setSortOrder] = useState<TemplateSortOrder>('updated_desc');
  const debouncedSearch = useDebouncedValue(searchTerm, 200);

  const handleViewModeChange = useCallback((mode: TemplateViewMode) => {
    setViewMode(mode);
    persistViewMode(mode);
  }, []);

  const resetFilters = useCallback(() => {
    setSearchTerm('');
    setTypeFilter('all');
    setSourceFilter('all');
  }, []);

  // ===== 内联面板（导入 / 导出，替代原模态框） =====
  const [activePanel, setActivePanel] = useState<InlinePanel>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [overwriteExisting, setOverwriteExisting] = useState(true);
  const [selectedImportFile, setSelectedImportFile] = useState<File | null>(null);
  const [importResult, setImportResult] = useState<ImportPanelResult | null>(null);
  const [batchExportSelection, setBatchExportSelection] = useState<Set<string>>(new Set());
  const [isExporting, setIsExporting] = useState(false);
  const [exportPanelError, setExportPanelError] = useState<string | null>(null);

  useEffect(() => {
    if (!isSmallScreen || !activePanel) return;
    return registerBackHandler(() => {
      // 保活守卫：隐藏保活层中的导入/导出面板不吞其他视图的返回键。
      // visibility:hidden 不清除布局盒（getClientRects 仍有返回值），须单独查 computed visibility。
      const el = rootRef.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      setActivePanel(null);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isSmallScreen, activePanel]);

  // ⌘/Ctrl+F → 聚焦模板搜索（legacy 壳 / Anki 内嵌等非 workbench 承载）。
  // workbench 窗口承载时由 TemplatesAppWindow 的同款 handler 负责（带窗口
  // 聚焦门禁），这里让位避免双重消费；此前 ⌘F 只覆盖 workbench 窗口，
  // 独立模板页同一工具栏没有快捷键（评审缺口 #3）。
  // capture 阶段消费，抢在 WebView 原生查找之前；编辑视图不渲染搜索框
  // （querySelector 落空）时完全放行。
  useEffect(() => {
    if (workbenchWindowId || (!isSelectingMode && activeTab !== 'browse')) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== 'f') return;
      const root = rootRef.current;
      // 保活守卫：本视图在隐藏保活层里仍保持挂载（visibility:hidden），
      // 不可见时不抢其他视图的 ⌘F（与本文件返回键守卫同款判定）
      if (!root || !root.isConnected || root.getClientRects().length === 0) return;
      if (window.getComputedStyle(root).visibility === 'hidden') return;
      // 兜底聚焦门禁：本组件若经其他宿主（如 Anki 内嵌选择模式）间接落在
      // workbench 窗壳内，仍要求该窗聚焦且事件发生在窗内（对齐 TemplatesAppWindow）
      const windowShell = root.closest<HTMLElement>('[data-wb-window]');
      if (windowShell) {
        if (!windowShell.hasAttribute('data-focused')) return;
        const target = e.target as HTMLElement | null;
        if (!target || !windowShell.contains(target)) return;
      }
      if (e.defaultPrevented || e.isComposing || root.closest('[inert], [aria-hidden="true"]')) return;
      if (e.target instanceof Element && e.target.closest('[aria-modal="true"], [contenteditable="true"]')) return;
      if (useClassicDesktopHeader && !isSelectingMode) {
        e.preventDefault();
        e.stopPropagation();
        setSearchExpandSeq((seq) => seq + 1);
        return;
      }
      const input = root.querySelector<HTMLInputElement>('[data-template-search]');
      if (!input) return;
      e.preventDefault();
      e.stopPropagation();
      input.focus();
      input.select();
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [activeTab, isSelectingMode, useClassicDesktopHeader, workbenchWindowId]);

  const agentTemplatesRef = useRef<CustomAnkiTemplate[]>([]);
  const agentSnapshotRef = useRef<TemplateAgentSnapshot>({
    activeTab: 'browse',
    selectedTemplateId: null,
    searchQuery: '',
    loading: true,
    error: null,
    templates: [],
    totalTemplates: 0,
  });

  agentTemplatesRef.current = templates;
  agentSnapshotRef.current = {
    activeTab,
    editorBusy: editorDirty || editorSubmitting,
    selectedTemplateId: editingTemplate?.id ?? selectedTemplate?.id ?? null,
    searchQuery: searchTerm,
    loading: isLoading,
    error,
    templates: templates.slice(0, 50).map((template) => ({
      id: template.id,
      name: template.name,
      description: template.description,
      updatedAt: template.updated_at,
    })),
    totalTemplates: templates.length,
  };

  useEffect(() => {
    if (!workbenchWindowId) return undefined;
    return registerTemplateAgentSurface(workbenchWindowId, {
      snapshot: () => agentSnapshotRef.current,
      openTemplate: (templateId) => {
        // 同 ID 的编辑器不会重挂载，重复打开也不能替换草稿对应的原始版本。
        const current = agentSnapshotRef.current;
        if (current.activeTab === 'edit' && current.selectedTemplateId === templateId) return true;
        if (current.editorBusy) return false;
        const template = agentTemplatesRef.current.find((item) => item.id === templateId);
        if (!template) return false;
        agentSnapshotRef.current = {
          ...agentSnapshotRef.current,
          activeTab: 'edit',
          selectedTemplateId: templateId,
        };
        setSelectedTemplate(template);
        setEditingTemplate({ ...template });
        setActivePanel(null);
        setError(null);
        setActiveTab('edit');
        return true;
      },
      search: (query) => {
        agentSnapshotRef.current = { ...agentSnapshotRef.current, searchQuery: query };
        setSearchTerm(query);
        return true;
      },
    });
  }, [workbenchWindowId]);

  const loadTemplates = useCallback(async () => {
    setIsLoading(true);
    try {
      await templateManager.refresh();
      setTemplates(templateManager.getAllTemplates());
    } catch (err: unknown) {
      logError('加载模板失败', err);
      setError(formatErrorMessage(t('load_failed'), err));
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useRefreshOnReturn(loadTemplates);

  const loadDefaultTemplateId = useCallback(async () => {
    try {
      await templateManager.loadUserDefaultTemplate();
      setDefaultTemplateId(templateManager.getDefaultTemplateId());
    } catch (err: unknown) {
      console.warn('Failed to load default template ID:', err);
    }
  }, []);

  // 初始加载模板
  useEffect(() => {
    pageLifecycleTracker.log('template-management', 'TemplateManagementApp', 'data_load', 'loadTemplates');
    const start = Date.now();
    Promise.all([loadTemplates(), loadDefaultTemplateId()]).then(() => {
      pageLifecycleTracker.log('template-management', 'TemplateManagementApp', 'data_ready', undefined, { duration: Date.now() - start });
    });

    // 订阅模板变化
    const unsubscribe = templateManager.subscribe(setTemplates);
    return unsubscribe;
  }, [loadTemplates, loadDefaultTemplateId]);

  // refreshToken > 0 时强制刷新模板列表（AI 工作室导入后触发）
  useEffect(() => {
    if (refreshToken > 0) {
      loadTemplates();
    }
  }, [refreshToken, loadTemplates]);

  // 打开导入面板（重置上次状态）
  const handleImportExternalClick = useCallback(() => {
    setSelectedImportFile(null);
    setOverwriteExisting(true);
    setImportResult(null);
    setActiveTab('browse');
    setActivePanel((prev) => (prev === 'import' ? null : 'import'));
  }, []);

  const copyJsonToClipboard = useCallback(async (content: string) => {
    try {
      await copyTextToClipboard(content);
      return true;
    } catch (err: unknown) {
      console.warn('clipboard write failed', err);
      return false;
    }
  }, []);

  const getSuggestedFileName = useCallback((name: string, fallback: string) => {
    const safe = name.replace(/[^a-zA-Z0-9-_]+/g, '_');
    return safe || fallback;
  }, []);

  const handleExportTemplate = useCallback(async (template: CustomAnkiTemplate) => {
    try {
      const response = await invoke<TemplateExportResponse>('export_template', { templateId: template.id });
      const defaultFile = `${getSuggestedFileName(template.name, 'template')}.json`;

      try {
        const result = await fileManager.saveTextFile({
          title: t('export_dialog_title', { name: template.name }),
          defaultFileName: defaultFile,
          filters: [{ name: t('file_filter_json'), extensions: ['json'] }],
          content: response.template_data,
        });
        if (result.canceled) {
          return;
        }
        showGlobalNotification('success', t('export_success', { path: result.path ?? defaultFile }));
        return;
      } catch (dialogError: unknown) {
        console.warn('保存模板文件失败，尝试复制到剪贴板', dialogError);
      }

      const copied = await copyJsonToClipboard(response.template_data);
      showGlobalNotification(
        copied ? 'info' : 'warning',
        copied
          ? t('dialog_unavailable_clipboard', { name: template.name })
          : t('dialog_unavailable_no_clipboard'),
      );
      if (!copied) {
        console.log('Template JSON:', response.template_data);
      }
    } catch (err: unknown) {
      logError(t('export_failed'), err);
      setError(buildExportErrorMessage(t('template:permission_denied'), t('export_failed'), err));
    }
  }, [copyJsonToClipboard, getSuggestedFileName, t]);

  // 打开 / 收起批量导出面板
  const handleOpenBatchExportPanel = useCallback(() => {
    setBatchExportSelection(new Set());
    setExportPanelError(null);
    setActiveTab('browse');
    setActivePanel((prev) => (prev === 'export' ? null : 'export'));
  }, []);

  const closePanel = useCallback(() => setActivePanel(null), []);

  const handleToggleBatchExportSelection = useCallback((templateId: string, checked: boolean) => {
    setBatchExportSelection(prev => {
      const next = new Set(prev);
      if (checked) {
        next.add(templateId);
      } else {
        next.delete(templateId);
      }
      return next;
    });
  }, []);

  const handleSelectAllBatch = useCallback(() => {
    setBatchExportSelection(new Set(templates.map(item => item.id)));
  }, [templates]);

  const handleClearBatchSelection = useCallback(() => {
    setBatchExportSelection(new Set());
  }, []);

  const handleBatchExportConfirm = async () => {
    if (batchExportSelection.size === 0) {
      return;
    }
    setIsExporting(true);
    setExportPanelError(null);
    try {
      const ids = Array.from(batchExportSelection);
      const exportJson = await templateService.exportTemplates(ids);

      const selectedTemplates = templates.filter(item => batchExportSelection.has(item.id));
      const defaultFile = ids.length === 1
        ? `${getSuggestedFileName(selectedTemplates[0]?.name || 'template', 'template')}.json`
        : `anki_templates_${new Date().toISOString().slice(0, 10)}.json`;

      let saved = false;
      try {
        const result = await fileManager.saveTextFile({
          title: ids.length === 1 ? t('export_dialog_title', { name: selectedTemplates[0]?.name }) : t('export_dialog_title_multiple'),
          defaultFileName: defaultFile,
          filters: [{ name: t('file_filter_json'), extensions: ['json'] }],
          content: exportJson,
        });
        if (!result.canceled) {
          showGlobalNotification('success', t('export_success', { path: result.path ?? defaultFile }));
          saved = true;
          setActivePanel(null);
          setBatchExportSelection(new Set());
        } else {
          return;
        }
      } catch (dialogError: unknown) {
        console.warn('批量导出对话框不可用，尝试复制到剪贴板', dialogError);
      }

      if (!saved) {
        const copied = await copyJsonToClipboard(exportJson);
        if (copied) {
          showGlobalNotification('info', t('dialog_unavailable_batch'));
          setActivePanel(null);
          setBatchExportSelection(new Set());
        } else {
          const message = t('dialog_unavailable_no_clipboard');
          showGlobalNotification('warning', message);
          setExportPanelError(message);
          console.log('Templates JSON:', exportJson);
        }
      }
    } catch (err: unknown) {
      logError(t('batch_export_failed'), err);
      setExportPanelError(buildExportErrorMessage(t('template:permission_denied'), t('batch_export_failed'), err));
    } finally {
      setIsExporting(false);
    }
  };

  // 导入失败可读化：按信号词归类 → 「怎么办」级主文案 + 原始报错降级为技术细节附注
  const buildImportFailureMessage = useCallback((error: unknown): string => {
    const raw = getErrorMessage(error);
    const kind = classifyTemplateImportError(raw);
    if (kind === 'unknown') {
      return formatErrorMessage(t('import_external_failed'), error);
    }
    return `${t(`templateMgmt.import_error_${kind}`)}\n${t('templateMgmt.import_error_detail', { detail: raw })}`;
  }, [t]);

  const handleConfirmImportExternal = async () => {
    if (!selectedImportFile) return;
    setIsImporting(true);
    setImportResult(null);

    let text: string;
    try {
      text = await selectedImportFile.text();
    } catch (err: unknown) {
      logError(t('import_external_failed'), err);
      setImportResult({
        ok: false,
        message: `${t('templateMgmt.import_error_read_file')}\n${t('templateMgmt.import_error_detail', { detail: getErrorMessage(err) })}`,
      });
      setIsImporting(false);
      return;
    }

    // JSON 语法错误在前端即可确定：直接给可读错误，不再把坏文件送去后端
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err: unknown) {
      setImportResult({
        ok: false,
        message: `${t('templateMgmt.import_error_invalid_json')}\n${t('templateMgmt.import_error_detail', { detail: getErrorMessage(err) })}`,
      });
      setIsImporting(false);
      return;
    }

    try {
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const strictBuiltin = items.every(item => item && typeof item === 'object' && ('fields_json' in item || 'field_extraction_rules_json' in item));
      // 后端签名为 request: TemplateBulkImportRequest，必须包一层 request
      const result = await invoke<string>('import_custom_templates_bulk', {
        request: {
          template_data: text,
          overwrite_existing: overwriteExisting,
          strict_builtin: strictBuiltin,
        },
      });
      setImportResult({ ok: true, message: result });
      setSelectedImportFile(null);
      await loadTemplates();
    } catch (err: unknown) {
      logError(t('import_external_failed'), err);
      setImportResult({ ok: false, message: buildImportFailureMessage(err) });
    } finally {
      setIsImporting(false);
    }
  };

  // ===== 过滤 + 排序（防抖搜索） =====
  const libraryQuery = useMemo<TemplateLibraryQuery>(() => ({
    search: debouncedSearch,
    typeFilter,
    sourceFilter,
    sortOrder,
  }), [debouncedSearch, typeFilter, sourceFilter, sortOrder]);

  const filteredTemplates = useMemo(
    () => filterAndSortTemplates(templates, libraryQuery),
    [templates, libraryQuery],
  );

  const filtersActive = hasActiveFilters({ ...libraryQuery, search: searchTerm });

  // 选择模板
  const handleSelectTemplate = (template: CustomAnkiTemplate) => {
    setSelectedTemplate(template);
  };

  // 设置默认模板
  const handleSetDefaultTemplate = async (template: CustomAnkiTemplate) => {
    try {
      await templateManager.setDefaultTemplate(template.id);
      setDefaultTemplateId(template.id);
      setError(null);
      showGlobalNotification('success', t('templateMgmt.default_set_toast', { name: template.name }));
    } catch (err: unknown) {
      logError('设置默认模板失败', err);
      setError(formatErrorMessage(t('set_default_failed'), err));
    }
  };

  // 编辑模板
  const handleEditTemplate = (template: CustomAnkiTemplate) => {
    setEditingTemplate({ ...template });
    setActiveTab('edit');
  };

  // 复制模板
  const handleDuplicateTemplate = (template: CustomAnkiTemplate) => {
    const duplicated: CustomAnkiTemplate = {
      ...template,
      id: `${template.id}-copy-${Date.now()}`,
      name: `${template.name}${t('copy_suffix')}`,
      author: t('copy_author'),
      is_built_in: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    setEditingTemplate(duplicated);
    setActiveTab('create');
  };

  // 使用统一渲染引擎（支持 {{FrontSide}}/{{hint:}}/{{type:}} 等 Anki 语法）渲染缩略预览；
  // 示例数据取模板自带的 preview_data_json
  const renderTemplatePreview = (template: string, templateData: CustomAnkiTemplate, isBack = false) => {
    const sampleData = parseTemplatePreviewData(templateData.preview_data_json) ?? {};
    // 调用方可能传入 preview_front/preview_back 兜底内容作为当前面的模板串，按面覆盖
    const effectiveTemplate: CustomAnkiTemplate = isBack
      ? { ...templateData, back_template: template }
      : { ...templateData, front_template: template };
    const detailed = TemplateRenderService.renderCardDetailed(
      { fields: sampleData, tags: sampleData.Tags ?? sampleData.tags },
      effectiveTemplate,
    );
    return isBack ? detailed.back.html : detailed.front.html;
  };

  // 导入内置模板
  const handleImportBuiltinTemplates = async () => {
    setIsImporting(true);
    try {
      const result = await invoke<string>('import_builtin_templates');
      showGlobalNotification('success', t('import_success', { result }));
      await loadTemplates();
    } catch (err: unknown) {
      logError(t('import_builtin_failed'), err);
      setError(formatErrorMessage(t('import_builtin_failed'), err));
    } finally {
      setIsImporting(false);
    }
  };

  // 删除模板（二次确认已由卡片内联确认完成，此处直接执行）
  const handleDeleteTemplate = async (template: CustomAnkiTemplate) => {
    try {
      const result = await templateManager.deleteTemplate(template.id);
      setError(null);
      if (selectedTemplate?.id === template.id) {
        setSelectedTemplate(null);
      }
      showGlobalNotification(
        template.is_built_in ? 'info' : 'success',
        template.is_built_in
          ? t('templateMgmt.deleted_builtin_toast', { name: template.name })
          : t('templateMgmt.deleted_toast', { name: template.name }),
      );
      // 后端返回仍引用该模板的存量卡片数：>0 时提示这些卡片的渲染影响
      const referencingCards = result?.referencingCards ?? 0;
      if (referencingCards > 0) {
        showGlobalNotification(
          'warning',
          t('templateMgmt.deleted_referencing_toast', { count: referencingCards }),
        );
      }
    } catch (err: unknown) {
      logError('删除模板失败', err);
      setError(formatErrorMessage(t('delete_failed'), err));
    }
  };

  const isEditingMode = !isSelectingMode && (activeTab === 'create' || (activeTab === 'edit' && Boolean(editingTemplate)));

  // 编辑器引用及未保存/提交状态（由 MinimalTemplateEditor 同步，供桌面顶栏与移动顶栏承载操作）
  const editorHandleRef = useRef<MinimalTemplateEditorHandle | null>(null);
  const editorDirtyRef = useRef(false);
  const handleEditorDirtyChange = useCallback((dirty: boolean) => {
    editorDirtyRef.current = dirty;
    setEditorDirty(dirty);
  }, []);

  const backToBrowse = useCallback(() => {
    editorDirtyRef.current = false;
    setEditorDirty(false);
    setEditorSubmitting(false);
    setActiveTab('browse');
    setEditingTemplate(null);
    setEditorTab('basic');
  }, []);

  const handleEditorSubmit = useCallback(() => {
    editorHandleRef.current?.submit();
  }, []);

  const handleEditorDiscard = useCallback(() => {
    editorHandleRef.current?.discard();
  }, []);

  // 带脏检查的离开确认：首次触发提示，确认窗口内再次触发才放行（unifiedConfirm 两击语义）
  const confirmDiscardEditorChanges = useCallback(() => {
    if (editorSubmitting) return false;
    if (!editorDirtyRef.current) return true;
    return unifiedConfirm(t('templateMgmt.unsaved_changes_confirm'));
  }, [editorSubmitting, t]);

  const handleCancelEdit = useCallback(() => {
    if (!confirmDiscardEditorChanges()) return;
    backToBrowse();
  }, [confirmDiscardEditorChanges, backToBrowse]);

  // 编辑态返回统一语义（顶栏返回箭头与 Android 系统返回共用）：
  // 停留在左/右屏时先回中屏，已在中屏才走脏检查退出编辑。
  const handleEditorBack = useCallback(() => {
    if (screenPosition !== 'center') {
      setScreenPosition('center');
      return;
    }
    handleCancelEdit();
  }, [screenPosition, handleCancelEdit]);

  // 选择模式小屏顶栏直接作为「返回制卡」出口（有 onCancel 才启用）
  const selectingHeaderBack = isSelectingMode && Boolean(onCancel);

  // 浏览态显示页面标题 + 菜单（闪卡中心分区条由壳层注入在顶栏下方）；
  // 编辑态切换为明确返回，右侧保留代码切换（代码页）与保存主操作（最多 2 个快捷动作）。
  useMobileHeader('template-management', {
    title: isEditingMode
      ? (activeTab === 'create' ? t('tab_create') : editingTemplate?.name || t('tab_edit'))
      : isSelectingMode
        ? t('page_title_select')
        // 经典壳中本页是「闪卡」页面的「模板」分区：根状态顶栏显示页面名「闪卡」，
        // 分区由顶栏下方的分区条指示，不再重复「卡片模板管理」
        : workbenchWindowId ? t('manager_title') : t('sidebar:navigation.flashcards', '闪卡'),
    showMenu: !isEditingMode && !selectingHeaderBack,
    showBackArrow: isEditingMode || selectingHeaderBack,
    onMenuClick: isEditingMode
      ? handleEditorBack
      : selectingHeaderBack
        ? onCancel
        : () => setScreenPosition(prev => prev === 'left' ? 'center' : 'left'),
    rightActions: isEditingMode ? (
      <>
        {isCodeMode && (
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={t('template_code')}
            title={t('template_code')}
            aria-pressed={screenPosition === 'right'}
            onClick={() => setScreenPosition(prev => (prev === 'right' ? 'center' : 'right'))}
          >
            <Code size={18} />
          </DsButton>
        )}
        <DsButton
          variant="ghost"
          size="sm"
          disabled={editorSubmitting}
          onClick={handleEditorSubmit}
          className="font-medium text-primary"
        >
          {editorSubmitting && <CircleNotch size={14} className="animate-spin" aria-hidden="true" />}
          <span>{t('save')}</span>
        </DsButton>
      </>
    ) : undefined,
  }, [isEditingMode, isSelectingMode, activeTab, editingTemplate?.name, handleEditorBack, isCodeMode, screenPosition, selectingHeaderBack, onCancel, editorSubmitting, handleEditorSubmit, t, workbenchWindowId]);

  // Android 返回优先收起编辑器左右屏，其次走与顶栏相同的脏检查返回路径。
  useEffect(() => {
    if (!isSmallScreen || !isEditingMode) return;
    return registerBackHandler(() => {
      // 保活守卫：隐藏保活层中滞留的编辑态不吞返回键，也不为不可见编辑器弹脏检查
      const el = rootRef.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      handleEditorBack();
      return true;
    }, BACK_PRIORITY.view);
  }, [isSmallScreen, isEditingMode, handleEditorBack]);

  // 选择模式小屏：Android 系统返回与顶栏返回箭头一致，直接取消选择返回制卡。
  useEffect(() => {
    if (!isSmallScreen || !isSelectingMode || !onCancel) return;
    return registerBackHandler(() => {
      // 保活守卫：隐藏保活层中滞留的选择模式不消费返回键，交还当前活跃视图
      const el = rootRef.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      onCancel();
      return true;
    }, BACK_PRIORITY.view);
  }, [isSmallScreen, isSelectingMode, onCancel]);

  const startCreateTemplate = useCallback(() => {
    setEditingTemplate(null);
    setActivePanel(null);
    setActiveTab('create');
  }, []);

  const editorNavItems: Array<{ id: EditorTabType; icon: React.ElementType; label: string; selected: boolean }> = [
    { id: 'basic', icon: FileText, label: t('basic_info'), selected: editorTab === 'basic' },
    { id: 'templates', icon: Code, label: t('template_code'), selected: editorTab === 'templates' || editorTab === 'styles' },
    { id: 'data', icon: Database, label: t('preview_data'), selected: editorTab === 'data' },
    { id: 'rules', icon: ListChecks, label: t('extraction_rules'), selected: editorTab === 'rules' },
    { id: 'advanced', icon: GearSix, label: t('advanced_settings'), selected: editorTab === 'advanced' },
  ];
  const navigateToFlashcards = useCallback(() => {
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'flashcards' });
  }, []);

  useDesktopHeader(
    'template-management',
    {
      breadcrumbs: isSelectingMode
        ? [
            {
              id: 'fc-root',
              label: t('sidebar:navigation.flashcards', { defaultValue: '闪卡' }),
              onClick: onCancel ?? navigateToFlashcards,
            },
            { id: 'tm-select', label: t('page_title_select') },
          ]
        : isEditingMode
          ? [
              {
                id: 'fc-root',
                label: t('sidebar:navigation.flashcards', { defaultValue: '闪卡' }),
                onClick: () => {
                  if (!confirmDiscardEditorChanges()) return;
                  backToBrowse();
                  navigateToFlashcards();
                },
              },
              {
                id: 'tm-root',
                label: t('sidebar:navigation.cards_hub.templates', { defaultValue: '模板' }),
                onClick: handleCancelEdit,
              },
              {
                id: 'tm-editing',
                label: editingTemplate?.name || t('tab_create'),
              },
            ]
          : [
              {
                id: 'fc-root',
                label: t('sidebar:navigation.flashcards', { defaultValue: '闪卡' }),
                onClick: () => {
                  if (!confirmDiscardEditorChanges()) return;
                  navigateToFlashcards();
                },
              },
              {
                id: 'tm-root',
                label: t('sidebar:navigation.cards_hub.templates', { defaultValue: '模板' }),
              },
            ],
      meta: isEditingMode
        ? (editorDirty
            ? t('editor.meta_unsaved')
            : (activeTab === 'edit' && editingTemplate?.version ? `v${editingTemplate.version}` : undefined))
        : String(filteredTemplates.length),
      actions: isSelectingMode ? (
        onCancel ? (
          <DsButton variant="ghost" size="sm" onClick={onCancel} className={TITLEBAR_CONTROL_CLASS}>
            <ArrowLeft size={14} />
            {t('back_button')}
          </DsButton>
        ) : undefined
      ) : isEditingMode ? (
        <>
          {editorDirty && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={handleEditorDiscard}
              disabled={editorSubmitting}
              className={cn(TITLEBAR_CONTROL_CLASS, 'text-muted-foreground hover:text-destructive')}
            >
              {t('anki:templateEditor.discardChanges')}
            </DsButton>
          )}
          <DsButton
            variant="ghost"
            size="sm"
            onClick={handleCancelEdit}
            disabled={editorSubmitting}
            className={TITLEBAR_CONTROL_CLASS}
          >
            {t('cancel_button')}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            onClick={handleEditorSubmit}
            disabled={editorSubmitting}
            className={cn(TITLEBAR_CONTROL_CLASS, 'bg-[color:var(--button-tonal-bg)] font-medium text-foreground')}
          >
            {editorSubmitting && <CircleNotch size={14} className="animate-spin" aria-hidden="true" />}
            <span>{activeTab === 'create' ? t('submit_create') : t('submit_save')}</span>
          </DsButton>
        </>
      ) : (
        <>
          <DesktopHeaderSearch
            expandSeq={searchExpandSeq}
            value={searchTerm}
            onChange={setSearchTerm}
            placeholder={t('search_placeholder', { defaultValue: t('common:search') })}
            inputDataAttrs={{ 'data-template-search': '' }}
          />
          <DsButton
            variant="ghost"
            size="sm"
            onClick={startCreateTemplate}
            className={cn(TITLEBAR_CONTROL_CLASS, 'bg-[color:var(--button-tonal-bg)] text-foreground')}
          >
            <Plus size={14} />
            {t('tab_create')}
          </DsButton>
          <AppMenu>
            <AppMenuTrigger asChild>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={t('common:more')}
                title={t('common:more')}
                className={cn(TITLEBAR_ICON_CONTROL_CLASS, 'text-muted-foreground hover:text-foreground')}
              >
                <DotsThree size={18} weight="bold" />
              </DsButton>
            </AppMenuTrigger>
            <AppMenuContent align="end" width={210}>
              <AppMenuItem
                icon={<Download size={15} />}
                disabled={isImporting}
                onClick={handleImportBuiltinTemplates}
              >
                {isImporting ? t('importing') : t('import_builtin_templates')}
              </AppMenuItem>
              <AppMenuItem
                icon={<Upload size={15} />}
                onClick={handleImportExternalClick}
              >
                {t('import_external_templates')}
              </AppMenuItem>
              <AppMenuItem
                icon={<Download size={15} />}
                onClick={handleOpenBatchExportPanel}
              >
                {t('export_templates_sidebar')}
              </AppMenuItem>
            </AppMenuContent>
          </AppMenu>
        </>
      ),
    },
    [
      t,
      isSelectingMode,
      isEditingMode,
      activeTab,
      editingTemplate?.name,
      editingTemplate?.version,
      editorDirty,
      editorSubmitting,
      filteredTemplates.length,
      searchTerm,
      searchExpandSeq,
      isImporting,
      onCancel,
      backToBrowse,
      navigateToFlashcards,
      handleCancelEdit,
      handleEditorDiscard,
      handleEditorSubmit,
      startCreateTemplate,
      handleImportExternalClick,
      handleOpenBatchExportPanel,
    ],
    useClassicDesktopHeader,
  );

  // ===== 顶部导航（经典壳编辑态：单层 5-Tab 导航，面包屑已承接返回；Workbench 窗口：左侧返回 + 5-Tab + 右侧动作） =====
  const workbenchNav = (
    <nav className="wb-tm-nav" aria-label={isEditingMode ? t('editor.tabs_aria') : t('manager_title')}>
      {isEditingMode && !isSelectingMode ? (
        <>
          {!useClassicDesktopHeader && (
            <>
              <DsButton
                variant="ghost"
                size="sm"
                onClick={handleCancelEdit}
                disabled={editorSubmitting}
                className="mb-1.5 mr-1 text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft size={15} />
                <span>{t('back_to_browse')}</span>
              </DsButton>
              <span className="mb-1.5 mr-1 h-4 w-px bg-border/60" aria-hidden="true" />
            </>
          )}
          {editorNavItems.map(({ id, icon: Icon, label, selected }) => (
            <DsButton
              key={id}
              variant="ghost"
              size="sm"
              data-active={selected ? 'true' : undefined}
              aria-current={selected ? 'page' : undefined}
              onClick={() => setEditorTab(id)}
              className="wb-tm-tab !h-auto !min-h-0 !rounded-b-none !border-x-0 !border-t-0 !bg-transparent hover:!bg-transparent"
            >
              <Icon size={15} weight="duotone" />
              <span>{label}</span>
            </DsButton>
          ))}
        </>
      ) : (
        <DsButton
          variant="ghost"
          size="sm"
          data-active="true"
          aria-current="page"
          className="wb-tm-tab !h-auto !min-h-0 !rounded-b-none !border-x-0 !border-t-0 !bg-transparent hover:!bg-transparent"
        >
          <BookOpen size={15} weight="duotone" />
          <span>{isSelectingMode ? t('page_title_select') : t('tab_browse')}</span>
          <span className="text-xs tabular-nums text-muted-foreground/60">
            {filteredTemplates.length}
          </span>
        </DsButton>
      )}

      <div className="wb-tm-nav-actions">
        {isEditingMode && !useClassicDesktopHeader && (
          <>
            {editorDirty && (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={handleEditorDiscard}
                disabled={editorSubmitting}
                className="text-muted-foreground hover:text-destructive"
              >
                {t('anki:templateEditor.discardChanges')}
              </DsButton>
            )}
            <DsButton
              variant="ghost"
              size="sm"
              onClick={handleEditorSubmit}
              disabled={editorSubmitting}
              className="bg-[color:var(--button-tonal-bg)] font-medium text-foreground"
            >
              {editorSubmitting && <CircleNotch size={14} className="animate-spin" aria-hidden="true" />}
              <span>{activeTab === 'create' ? t('submit_create') : t('submit_save')}</span>
            </DsButton>
          </>
        )}
        {!isSelectingMode && activeTab === 'browse' && (
          <>
            <Tooltip>
              <TooltipTrigger asChild>
                <DsButton variant="ghost" size="icon" iconOnly onClick={startCreateTemplate} aria-label={t('tab_create')}>
                  <Plus size={15} />
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('tab_create')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <DsButton variant="ghost" size="icon" iconOnly onClick={handleImportBuiltinTemplates} disabled={isImporting} aria-label={t('import_builtin_templates')}>
                  <Download size={15} />
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="bottom">{isImporting ? t('importing') : t('import_builtin_templates')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={handleImportExternalClick}
                  aria-label={t('import_external_templates')}
                  aria-pressed={activePanel === 'import'}
                  data-active={activePanel === 'import' ? 'true' : undefined}
                  className="wb-tm-nav-toggle"
                >
                  <Upload size={15} />
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('import_external_templates')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={handleOpenBatchExportPanel}
                  aria-label={t('export_templates_sidebar')}
                  aria-pressed={activePanel === 'export'}
                  data-active={activePanel === 'export' ? 'true' : undefined}
                  className="wb-tm-nav-toggle"
                >
                  <Download size={15} weight="bold" />
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('export_templates_sidebar')}</TooltipContent>
            </Tooltip>
          </>
        )}
        {isSelectingMode && !useClassicDesktopHeader && onCancel && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onCancel}
          >
            <ArrowLeft size={14} />
            <span>{t('back_button')}</span>
          </DsButton>
        )}
      </div>
    </nav>
  );

  // ===== 浏览视图内容（内联面板 + 工具栏 + 模板库） =====
  const browseContent = (
    <>
      {!isSelectingMode && activePanel === 'import' && (
        <TemplateImportPanel
          selectedFile={selectedImportFile}
          onFileChange={setSelectedImportFile}
          overwriteExisting={overwriteExisting}
          onOverwriteChange={setOverwriteExisting}
          isImporting={isImporting}
          onConfirm={handleConfirmImportExternal}
          onClose={closePanel}
          result={importResult}
        />
      )}
      {!isSelectingMode && activePanel === 'export' && (
        <TemplateExportPanel
          templates={templates}
          selection={batchExportSelection}
          onToggleSelection={handleToggleBatchExportSelection}
          onSelectAll={handleSelectAllBatch}
          onClearSelection={handleClearBatchSelection}
          isExporting={isExporting}
          onConfirm={handleBatchExportConfirm}
          onClose={closePanel}
          error={exportPanelError}
        />
      )}

      <TemplateToolbar
        searchInput={searchTerm}
        onSearchInputChange={setSearchTerm}
        query={libraryQuery}
        onTypeFilterChange={setTypeFilter}
        onSourceFilterChange={setSourceFilter}
        onSortOrderChange={setSortOrder}
        onResetFilters={resetFilters}
        viewMode={viewMode}
        onViewModeChange={handleViewModeChange}
        resultCount={filteredTemplates.length}
        totalCount={templates.length}
        hideSearch={useClassicDesktopHeader && !isEditingMode && !isSelectingMode}
      />

      <TemplateBrowser
        templates={filteredTemplates}
        totalCount={templates.length}
        hasFilters={filtersActive}
        viewMode={viewMode}
        selectedTemplate={selectedTemplate}
        onSelectTemplate={handleSelectTemplate}
        onEditTemplate={handleEditTemplate}
        onDuplicateTemplate={handleDuplicateTemplate}
        onDeleteTemplate={handleDeleteTemplate}
        onSetDefaultTemplate={handleSetDefaultTemplate}
        onExportTemplate={handleExportTemplate}
        onCreateTemplate={isSelectingMode ? undefined : startCreateTemplate}
        onResetFilters={resetFilters}
        defaultTemplateId={defaultTemplateId}
        isLoading={isLoading}
        isSelectingMode={isSelectingMode}
        onTemplateSelected={onTemplateSelected}
        renderPreview={renderTemplatePreview}
        isSmallScreen={isSmallScreen}
      />
    </>
  );

  // ===== 主内容 =====
  const isEditorView = !isSelectingMode && (activeTab === 'create' || (activeTab === 'edit' && Boolean(editingTemplate)));
  const mainContent = (
    <div className="flex-1 flex flex-col min-w-0 h-full min-h-0">
      {/* 错误提示 */}
      {error && (
        <div className="wb-tm-error" role="alert">
          <span className="flex items-center gap-2 min-w-0">
            <Warning size={16} className="flex-shrink-0" />
            <span className="truncate">{error}</span>
          </span>
          <DsButton variant="ghost" size="icon" iconOnly onClick={() => setError(null)} className="text-current hover:text-current" aria-label={t('common:a11y.close')}>
            <X size={14} />
          </DsButton>
        </div>
      )}

      {/* 主内容 - 创建/编辑模式渲染单一编辑器实例；浏览模式用 ScrollArea。
          编辑器固定在同一 JSX 位置（key 只随 create/edit 与模板 id 变化），
          仅通过 className 切换代码模式（撑满）与表单模式的外层样式，
          避免切换导航 Tab 导致编辑器重挂载、未保存的编辑静默丢失。
          浏览态 ⇄ 编辑态用 wb-tm-view 做页内淡入过渡（key 触发重放动画）。 */}
      {isEditorView ? (
        <div
          key="editor-view"
          data-agent-entity={activeTab === 'edit' && editingTemplate ? `templates:${editingTemplate.id}` : undefined}
          className="wb-tm-view flex flex-1 min-h-0 flex-col overflow-hidden"
        >
          {isSmallScreen && (
            <div className="shrink-0 border-b border-border/40 px-3 py-1.5">
              <Tabs
                value={isCodeEditorTab ? 'templates' : editorTab}
                onValueChange={(value) => setEditorTab(value as EditorTabType)}
              >
                <TabsList
                  aria-label={t('editor.tabs_aria')}
                  aria-orientation="horizontal"
                  className="h-auto border-b-0 overflow-x-auto scrollbar-none pb-0"
                >
                  {editorNavItems.map(({ id, icon: Icon, label }) => (
                    <TabsTrigger key={id} value={id} className="shrink-0 gap-1.5">
                      <Icon size={15} weight="duotone" aria-hidden="true" />
                      <span>{label}</span>
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>
          )}
          <div className="flex-1 min-h-0 overflow-hidden">
            <MinimalTemplateEditor
              ref={editorHandleRef}
              key={`${activeTab}-${editingTemplate?.id ?? 'blank'}`}
              template={editingTemplate}
              mode={activeTab === 'create' ? 'create' : 'edit'}
              externalActiveTab={editorTab}
              onExternalTabChange={setEditorTab}
              hideSidebar={true}
              hideFooter={true}
              mobileEditorPortalTarget={editorPortalTarget}
              onDirtyChange={handleEditorDirtyChange}
              onSubmittingChange={setEditorSubmitting}
              onSave={async (templateData) => {
                if (activeTab === 'create') {
                  try {
                    await templateManager.createTemplate(templateData);
                    backToBrowse();
                    setError(null);
                    return true;
                  } catch (err: unknown) {
                    logError('创建模板失败', err);
                    setError(formatErrorMessage(t('create_failed'), err));
                    return false;
                  }
                } else if (editingTemplate) {
                  try {
                    const schemaChanged = editingTemplate.note_type !== templateData.note_type
                      || JSON.stringify(editingTemplate.fields) !== JSON.stringify(templateData.fields);
                    if (schemaChanged) {
                      const referencingCards = await invoke<number>('count_custom_template_references', {
                        templateId: editingTemplate.id,
                      });
                      if (referencingCards > 0 && !unifiedConfirm(t('templateMgmt.schema_change_confirm', {
                        count: referencingCards,
                        oldType: editingTemplate.note_type,
                        newType: templateData.note_type,
                      }))) {
                        return false;
                      }
                    }
                    setIsLoading(true);
                    await templateManager.updateTemplate(editingTemplate.id, {
                      ...templateData,
                      expected_version: editingTemplate.version,
                    });
                    backToBrowse();
                    setError(null);
                    setTemplates(templateManager.getAllTemplates());
                    return true;
                  } catch (err: unknown) {
                    logError('更新模板失败', err);
                    setError(formatErrorMessage(t('update_failed'), err));
                    return false;
                  } finally {
                    setIsLoading(false);
                  }
                }
                return false;
              }}
              onCancel={handleCancelEdit}
            />
          </div>
        </div>
      ) : (
        <ScrollArea
          key="browse-view"
          className="wb-tm-view flex-1 min-h-0"
          viewportClassName="h-full min-h-0 w-full min-w-0"
          trackOffset={{ right: isSmallScreen ? 0 : 6 }}
        >
          {/* OverlayScrollbars 会把视口内联 padding 归零，内边距必须放在内容包装上 */}
          <div className={cn('wb-tm-scroll-content', isSmallScreen && 'wb-tm-scroll-content--mobile')}>
            {(isSelectingMode || activeTab === 'browse') && browseContent}
          </div>
        </ScrollArea>
      )}
    </div>
  );

  // ===== 移动端统一抽屉侧栏 =====
  // 不复用桌面 UnifiedSidebar（自带头部/卡片行会破坏统一抽屉视觉），
  // 改用 mobileDrawerStyles 契约，与 Chat/学习资源/待办抽屉同构
  const closeMobileDrawer = () => setScreenPosition('center');
  const renderMobileDrawerRow = (
    key: string,
    Icon: React.ElementType,
    label: string,
    onClick: () => void,
    active = false,
    disabled = false,
  ) => (
    <button
      key={key}
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={mobileDrawerNavRowClassName(active, 'group gap-2.5 disabled:opacity-50 disabled:pointer-events-none')}
    >
      <span className={mobileDrawerRowIconWrapClassName}>
        <Icon size={18} />
      </span>
      <span className={mobileDrawerRowTitleClassName}>{label}</span>
    </button>
  );
  const mobileDrawerContent = (
    <div className="min-h-0 space-y-0.5 pb-1 pt-1 text-foreground">
      {/* 工具行：搜索 / 新建 —— 与学习资源抽屉同构 */}
      <div className="mb-2 flex items-center gap-1.5 px-1">
        <div className="group relative min-w-0 flex-1">
          <MagnifyingGlass className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/50" size={16} />
          <ShadInput
            type="search"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={t('search_placeholder')}
            className="sidebar-shell-search h-9 w-full pl-9 text-sm [@media(pointer:coarse)]:h-[var(--touch-target-size)]"
          />
        </div>
        {!isSelectingMode && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            onClick={() => {
              if (isEditingMode && !confirmDiscardEditorChanges()) return;
              startCreateTemplate();
              closeMobileDrawer();
            }}
            className="shrink-0"
            title={t('tab_create')}
            aria-label={t('tab_create')}
          >
            <Plus size={18} />
          </DsButton>
        )}
      </div>

      {isEditingMode ? (
        <>
          {renderMobileDrawerRow('back-to-browse', ArrowLeft, t('back_to_browse'), () => {
            // 有未保存更改时先二次确认；确认未通过则保留抽屉当前状态
            if (!confirmDiscardEditorChanges()) return;
            backToBrowse();
            closeMobileDrawer();
          })}
          <span className={mobileDrawerSectionLabelClassName}>
            {activeTab === 'create' ? t('tab_create') : t('tab_edit')}
          </span>
          {editorNavItems.map(({ id, icon, label, selected }) =>
            renderMobileDrawerRow(`editor-${id}`, icon, label, () => {
              setEditorTab(id);
              // 代码编辑在小屏由右屏全屏承载，选中「模板代码」直接滑到右屏
              if (id === 'templates') {
                setScreenPosition('right');
              } else {
                closeMobileDrawer();
              }
            }, selected),
          )}
        </>
      ) : (
        <>
          <span className={mobileDrawerSectionLabelClassName}>{t('manager_title')}</span>
          {renderMobileDrawerRow('browse', BookOpen, t('tab_browse'), () => {
            setActiveTab('browse');
            closeMobileDrawer();
          }, activeTab === 'browse')}
          {!isSelectingMode && (
            <>
              <span className={mobileDrawerSectionLabelClassName}>{t('import_section')}</span>
              {renderMobileDrawerRow('import-builtin', Download, isImporting ? t('importing') : t('import_builtin_templates'), () => {
                if (isImporting) return;
                handleImportBuiltinTemplates();
                closeMobileDrawer();
              }, false, isImporting)}
              {renderMobileDrawerRow('import-external', Upload, t('import_external_templates'), () => {
                handleImportExternalClick();
                closeMobileDrawer();
              }, activePanel === 'import')}
              {renderMobileDrawerRow('export', Download, t('export_templates_sidebar'), () => {
                handleOpenBatchExportPanel();
                closeMobileDrawer();
              }, activePanel === 'export')}
            </>
          )}
        </>
      )}
    </div>
  );

  let layout: React.ReactNode;
  if (isSmallScreen) {
    // ===== 移动端布局：MobileSlidingLayout =====
    layout = (
      <div ref={rootRef} className="wb-tm-root overflow-hidden">
        <MobileSlidingLayout
          sidebar={mobileDrawerContent}
          rightPanel={
            isCodeMode ? (
              <div ref={setEditorPortalTarget} className="h-full w-full" />
            ) : undefined
          }
          rightPanelEnabled={isCodeMode}
          sidebarOpen={sidebarOpen}
          onSidebarOpenChange={setSidebarOpen}
          screenPosition={screenPosition}
          onScreenPositionChange={setScreenPosition}
          enableGesture={true}
          threshold={0.3}
          showSidebarAppNavigation
          showContentOverlay
          className="flex-1"
        >
          {mainContent}
        </MobileSlidingLayout>
      </div>
    );
  } else {
    // ===== 桌面：经典壳浏览态走闪卡中心单层导航；编辑态/选择模式/Workbench 窗口走 wb-tm-nav =====
    layout = (
      <div ref={rootRef} className="wb-tm-root overflow-hidden">
        {useClassicDesktopHeader && !isEditingMode ? (
          isSelectingMode ? null : <CardsHubDesktopNav activeSection="templates" />
        ) : (
          workbenchNav
        )}
        <div className="wb-tm-body">
          {mainContent}
        </div>
      </div>
    );
  }

  return layout;
};

export default TemplateManagementApp;
