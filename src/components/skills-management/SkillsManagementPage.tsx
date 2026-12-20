/**
 * SkillsManagementPage - 技能管理页面
 *
 * 卡片网格布局，顶部工具栏包含搜索和筛选功能
 */

import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useState, useCallback, useMemo, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { LayoutGroup } from 'framer-motion';
import {
  Upload,
  Download,
  Plus,
  ArrowCounterClockwise,
  MagnifyingGlass,
  Funnel,
  Lightning,
  Globe,
  FolderOpen,
  Package,
  CloudArrowDown,
  CircleNotch,
  Storefront,
  UploadSimple,
  DotsThree,
  Trash,
  Warning,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useDesktopHeader, useHasDesktopHeaderHost } from '@/components/layout/DesktopHeaderContext';
import { DesktopHeaderSearch } from '@/components/layout/DesktopHeaderSearch';
import {
  TITLEBAR_CONTROL_CLASS,
  TITLEBAR_ICON_CONTROL_CLASS,
  TITLEBAR_TITLE_CLASS,
} from '@/components/layout/desktopTitlebarTokens';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import {
  AppMenu,
  AppMenuTrigger,
  AppMenuContent,
  AppMenuItem,
  AppMenuLabel,
  AppMenuSeparator,
} from '@/components/ui/app-menu/AppMenu';
import { showGlobalNotification } from '../UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { useMobileHeader, MobileSlidingLayout, ScreenPosition } from '@/components/layout';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { fileManager } from '@/utils/fileManager';
import { unifiedConfirm } from '@/utils/unifiedDialogs';
import { buildFileAccept, MARKDOWN_FILE_ACCEPT_MIME } from '@/utils/fileAccept';

// Skills 模块
import {
  skillRegistry,
  subscribeToSkillRegistry,
  reloadSkills,
  createSkill,
  readSkillFile,
  updateSkill,
  deleteSkill,
  serializeSkillToMarkdown,
  saveBuiltinSkillCustomization,
  resetBuiltinSkillCustomization,
  parseSkillFile,
  useSkillDefaults,
  extractCustomizationFromSkill,
} from '@/features/chat/skills';
import { resolveEffectiveTrustStatus, setSkillTrustOverride } from '@/features/chat/skills/skillTrustStorage';
import {
  checkSkillUpdates,
  updateSkillFromSource,
  exportSkillsAsTap,
  type SkillUpdateCheckResult,
} from '@/features/chat/skills/api';
import {
  formatSkillUpdateDrift,
  selectAvailableSkillUpdates,
} from '@/features/chat/skills/communitySkillsUi';
import type { SkillDefinition, SkillLocation } from '@/features/chat/skills/types';
import { getLocalizedSkillDescription, getLocalizedSkillName } from '@/features/chat/skills/utils';
import {
  isSkillDisabled,
  SKILL_ENABLED_CHANGED_EVENT,
  setSkillDisabled,
} from '@/features/chat/skills/skillEnableStorage';
import {
  registerSkillsAgentSurface,
  type SkillsAgentSnapshot,
} from '@/features/workbench/apps/system/agentSurfaceRegistry';

// 子组件
import { SkillsList } from './SkillsList';
import { SkillDetailPreview } from './SkillDetailPreview';
import { useSkillEditorSaveState, type SkillEditorPosition } from './skillEditorDraft';
import { SkillEditorModal, type SkillFormData } from './SkillEditorModal';
import { SkillFullscreenEditor } from './SkillFullscreenEditor';
import { SkillTapBrowser } from './SkillTapBrowser';

// ============================================================================
// 类型定义
// ============================================================================

interface SkillsManagementPageProps {
  className?: string;
  /** Workbench 窗口 id：提供时注册 skills agent 观察/操作面（ACR 4.0 A3） */
  workbenchWindowId?: string;
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * Workbench 窗口内容区尺寸分级（data-wb-sys-size 同源，SkillsAppWindow 下传）。
   * 页面自身的 viewport 断点在窗口里恒为桌面大屏；非 wide 档时工具栏的
   * 七个次级操作收进「⋯」溢出菜单，避免窄窗横向溢出。legacy 页面不传，
   * 维持纯 viewport 断点行为。
   */
  windowSizeClass?: 'compact' | 'medium' | 'wide';
}

// ============================================================================
// 常量
// ============================================================================

/** 全局技能目录路径 */
const GLOBAL_SKILLS_PATH = '~/.deep-student/skills';

/** 声明式插件（.dspack）提供的技能仅可只读查看，不可本地编辑或删除 */
function isPluginProvidedSkill(skill: SkillDefinition | null | undefined): boolean {
  return Boolean(skill?.sourcePath?.startsWith('plugin://'));
}

// Windows 的目录枚举结果可能与加载器拼接的 "/SKILL.md" 混用分隔符。
function sameSkillFile(a: string, b: string): boolean {
  return a.replaceAll('\\', '/') === b.replaceAll('\\', '/');
}

// 纯 ".md" 会让 wry Android 选择器在不认识 md 的系统上崩溃（validTypes 为空）；
// MIME 在前，Android 再放宽到 octet-stream，导入时按扩展名把关
const SKILL_FILE_ACCEPT = buildFileAccept(MARKDOWN_FILE_ACCEPT_MIME, ['.md'], {
  androidExtraMimeTypes: ['application/octet-stream'],
});

interface SkillImportZipResult {
  skill_id: string;
  path: string;
  files_extracted: number;
  scripts_count: number;
  references_count: number;
  allowed_tools_count: number;
  package_sha256: string;
  risk_level: string;
  risk_signals: string[];
  requires?: SkillRequiresProbeResult;
}

interface SkillRequiresProbeResult {
  bins: Array<{ name: string; found: boolean }>;
  env: Array<{ name: string; set: boolean }>;
  python_packages?: Array<{ name: string; found: boolean }>;
  invalid: string[];
  missing_count: number;
}

/** 风险分级徽章配色（对齐 McpToolsSection 敏感等级徽章风格） */
const RISK_BADGE_CLASSES: Record<string, string> = {
  low: 'bg-success/10 text-success',
  medium: 'bg-warning/10 text-warning',
  high: 'bg-destructive/10 text-destructive',
};

// ============================================================================
// 行内确认横幅容器：出现时焦点移入，Esc 取消并归还焦点（非模态、无遮罩）
// ============================================================================

interface InlineConfirmSectionProps {
  label: string;
  className?: string;
  onCancel: () => void;
  children: React.ReactNode;
}

const InlineConfirmSection: React.FC<InlineConfirmSectionProps> = ({
  label,
  className,
  onCancel,
  children,
}) => {
  const sectionRef = useRef<HTMLElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    sectionRef.current?.focus();
    return () => {
      // 归还焦点给触发元素（若其仍在文档中）
      const el = restoreFocusRef.current;
      if (el && el.isConnected) el.focus();
    };
  }, []);

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      role="group"
      aria-label={label}
      className={cn('outline-none', className)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      {children}
    </section>
  );
};

// ============================================================================
// 组件
// ============================================================================

export const SkillsManagementPage: React.FC<SkillsManagementPageProps> = ({
  className,
  workbenchWindowId,
  onDirtyChange,
  windowSizeClass: _windowSizeClass,
}) => {
  const { t } = useTranslation(['skills', 'common', 'sidebar']);

  // ========== 响应式布局 ==========
  const { isSmallScreen } = useBreakpoint();
  // workbench 窗口标题栏 app 槽位查找（与 ChatAppWindow 同款：壳内查询 + 观察兜底）
  const [windowTitlebarSlot, setWindowTitlebarSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!workbenchWindowId) return;
    const escapedId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(workbenchWindowId) : workbenchWindowId;
    const shell = document.querySelector<HTMLElement>(`[data-wb-window-id="${escapedId}"]`);
    const queryRoot: ParentNode = shell ?? document;
    let currentTarget: HTMLElement | null = null;
    let observer: MutationObserver | null = null;
    const findTarget = () => {
      const target = Array.from(queryRoot.querySelectorAll<HTMLElement>('[data-wb-titlebar-slot]'))
        .find((element) => element.dataset.windowId === workbenchWindowId) ?? null;
      if (!target) return;
      currentTarget = target;
      setWindowTitlebarSlot((current) => (current === target ? current : target));
      observer?.disconnect();
      observer = null;
    };
    findTarget();
    if (!currentTarget) {
      observer = new MutationObserver(findTarget);
      observer.observe(shell ?? document.body, { childList: true, subtree: true });
    }
    return () => observer?.disconnect();
  }, [workbenchWindowId]);
  // Workbench 窗口标题栏走 portal；经典壳桌面端走统一 useDesktopHeader（面包屑范式）
  const hasDesktopHeaderHost = useHasDesktopHeaderHost();
  const toolbarPortalTarget = windowTitlebarSlot ?? null;
  const useClassicDesktopHeader = !isSmallScreen && !workbenchWindowId && !toolbarPortalTarget && hasDesktopHeaderHost;
  const inTitlebar = Boolean(toolbarPortalTarget) || useClassicDesktopHeader;
  const [listPosition, setScreenPosition] = useState<ScreenPosition>('center');

  // ========== 状态 ==========
  const [registryVersion, setRegistryVersion] = useState(0);
  const [isLoading, setIsLoading] = useState(true);

  // 搜索和筛选状态
  const [searchQuery, setSearchQuery] = useState('');
  const [locationFilter, setLocationFilter] = useState<'all' | SkillLocation>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled' | 'pending' | 'defaults'>('all');
  const [enableVersion, setEnableVersion] = useState(0);
  useEventRegistry([{
    target: 'window',
    type: SKILL_ENABLED_CHANGED_EVENT,
    listener: () => setEnableVersion(v => v + 1),
  }], []);

  // 当前选中的技能（用于列表高亮）与只读详情预览状态
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [previewSkillId, setPreviewSkillId] = useState<string | null>(null);
  // 默认启用的技能（使用持久化的 Hook）
  const { defaultIds: defaultSkillIds, toggleDefault } = useSkillDefaults();

  // 编辑器状态
  const [editorOpen, setEditorOpen] = useState(false);
  const saveState = useSkillEditorSaveState();
  const { savingRef } = saveState;
  const pendingCreation = useRef<{ id: string; path: string; content: string } | null>(null);
  const draftRef = useRef<SkillFormData | null>(null);
  const positionRef = useRef<SkillEditorPosition | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  // A window resize changes the presentation, never the current editing session.
  const screenPosition = editorOpen ? 'right' : listPosition;
  const closeEditor = useCallback(() => {
    pendingCreation.current = null;
    draftRef.current = null;
    positionRef.current = null;
    setEditorOpen(false);
    setScreenPosition('center');
  }, []);
  const [editingSkill, setEditingSkill] = useState<SkillDefinition | null>(null);
  const [editorLocation, setEditorLocation] = useState<SkillLocation>('global');

  // 删除确认状态（列表或编辑器中的行内确认横幅）
  const [skillToDelete, setSkillToDelete] = useState<SkillDefinition | null>(null);
  const [inlineDeleting, setInlineDeleting] = useState(false);

  // 恢复内置默认确认状态（丢弃全部自定义且不可撤销 → 与删除同级的风险确认）
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [skillToReset, setSkillToReset] = useState<SkillDefinition | null>(null);
  const [resetting, setResetting] = useState(false);

  // 导入覆盖确认状态
  const [importOverwriteOpen, setImportOverwriteOpen] = useState(false);
  const [pendingImport, setPendingImport] = useState<{ content: string; skill: SkillDefinition } | null>(null);

  // zip 技能包导入覆盖确认状态（复用 pendingImport 的确认交互模式）
  const [zipOverwriteOpen, setZipOverwriteOpen] = useState(false);
  const [pendingZipImport, setPendingZipImport] = useState<{ zipPath: string; name: string } | null>(null);
  const [overwriting, setOverwriting] = useState(false);
  const overwritingRef = useRef(false);

  // zip 导入装前确认状态：dry_run 扫描结果（含风险分级）先行展示，用户确认后才真正安装
  const [zipConfirmOpen, setZipConfirmOpen] = useState(false);
  const [pendingZipConfirm, setPendingZipConfirm] = useState<{
    zipPath: string;
    fileName: string;
    scan: SkillImportZipResult;
    overwrite: boolean;
  } | null>(null);
  const [zipInstalling, setZipInstalling] = useState(false);

  // Tap 技能源浏览对话框
  const [tapBrowserOpen, setTapBrowserOpen] = useState(false);

  // 上游更新检查状态（基于安装 provenance 的 drift 检测）
  const [updateChecking, setUpdateChecking] = useState(false);
  const [pendingUpdates, setPendingUpdates] = useState<SkillUpdateCheckResult[]>([]);
  const [updateConfirmOpen, setUpdateConfirmOpen] = useState(false);
  const [updating, setUpdating] = useState(false);

  // 卡片位置（用于全屏编辑器动画）
  const [editOriginRect, setEditOriginRect] = useState<DOMRect | null>(null);
  const cardRefsMap = useRef<Map<string, HTMLDivElement>>(new Map());

  // 移动端编辑器子屏的「带脏检查关闭」入口：由嵌入式编辑器填充，
  // 顶栏返回箭头走此入口以复用未保存更改的二次确认（与表单内取消一致）
  const editorRequestCloseRef = useRef<(() => void) | null>(null);

  // 检测主题（通过 MutationObserver 监听 DOM class 变化，确保跨组件主题切换实时响应）
  const [isDarkMode, setIsDarkMode] = useState(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
  );
  useEffect(() => {
    const el = document.documentElement;
    const observer = new MutationObserver(() => {
      setIsDarkMode(el.classList.contains('dark'));
    });
    observer.observe(el, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  // ========== 订阅 Registry 更新 ==========
  useEffect(() => {
    const unsubscribe = subscribeToSkillRegistry(() => {
      setRegistryVersion((v) => v + 1);
    });
    return unsubscribe;
  }, []);

  // 打开技能管理时重扫磁盘，避免 Agent 刚安装的技能仍停留在启动时的旧缓存
  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    void reloadSkills()
      .then(() => {
        if (!cancelled) setRegistryVersion((v) => v + 1);
      })
      .catch((error: unknown) => {
        console.error('[SkillsManagement] 打开时刷新失败:', error);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onTrustChanged = () => {
      void reloadSkills().then(() => setRegistryVersion((v) => v + 1));
    };
    window.addEventListener('SKILL_TRUST_CHANGED', onTrustChanged);
    return () => window.removeEventListener('SKILL_TRUST_CHANGED', onTrustChanged);
  }, []);

  // ========== 获取技能列表 ==========
  const allSkills = useMemo(() => {
    return skillRegistry.getAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registryVersion]);

  // 如果当前选中项/预览项已不存在，清空状态
  useEffect(() => {
    if (selectedSkillId && !allSkills.find(s => s.id === selectedSkillId)) {
      setSelectedSkillId(null);
    }
    if (previewSkillId && !allSkills.find(s => s.id === previewSkillId)) {
      setPreviewSkillId(null);
    }
  }, [allSkills, selectedSkillId, previewSkillId]);

  const previewSkill = useMemo(() => {
    if (!previewSkillId) return null;
    return allSkills.find((s) => s.id === previewSkillId) ?? null;
  }, [allSkills, previewSkillId]);

  // 默认启用的技能列表
  const defaultSkills = useMemo(() => {
    return allSkills.filter(s => defaultSkillIds.includes(s.id));
  }, [allSkills, defaultSkillIds]);

  // 技能摘要
  const skillSummary = useMemo(() => ({
    total: allSkills.length,
    global: allSkills.filter(s => s.location === 'global').length,
    project: allSkills.filter(s => s.location === 'project').length,
    builtin: allSkills.filter(s => s.location === 'builtin').length,
  }), [allSkills]);

  // ========== 操作回调 ==========


  useRefreshOnReturn(() => { void reloadSkills().catch(console.error); });

  // 检查上游更新（只覆盖有 provenance 记录的链接/zip 安装技能）
  const handleCheckUpdates = useCallback(async () => {
    setUpdateChecking(true);
    try {
      const results = await checkSkillUpdates();
      const checkable = results.filter((r) => r.checkable);
      if (checkable.length === 0) {
        showGlobalNotification('info', t('skills:management.update_none_checkable'));
        return;
      }
      // error / RATE_LIMITED 行不得进入 outdated 列表
      const available = selectAvailableSkillUpdates(results);
      const failed = checkable.filter((r) => r.error);
      if (available.length === 0) {
        showGlobalNotification(
          'success',
          t('skills:management.update_all_latest', { count: checkable.length }),
          failed.length > 0
            ? t('skills:management.update_check_partial_failed', { count: failed.length })
            : undefined,
        );
        return;
      }
      setPendingUpdates(available);
      setUpdateConfirmOpen(true);
    } catch (error) {
      console.error('[SkillsManagement] 检查更新失败:', error);
      showGlobalNotification('error', String(error), t('skills:management.update_check_failed'));
    } finally {
      setUpdateChecking(false);
    }
  }, [t]);

  // 应用全部可用更新（逐个重装；更新后回到未信任状态）
  const handleConfirmUpdates = useCallback(async () => {
    if (pendingUpdates.length === 0) return;
    setUpdating(true);
    let successCount = 0;
    const errors: string[] = [];
    for (const item of pendingUpdates) {
      try {
        const result = await updateSkillFromSource(item.skillId);
        if (result.updated) successCount++;
      } catch (error) {
        errors.push(`${item.skillId}: ${String(error)}`);
      }
    }
    setUpdating(false);
    setPendingUpdates([]);
    setUpdateConfirmOpen(false);

    if (successCount > 0) {
      await reloadSkills();
    }
    if (errors.length === 0) {
      // showGlobalNotification(type, message, title)：短摘要作标题，长提示作正文
      showGlobalNotification(
        'success',
        t('skills:management.update_retrust_hint'),
        t('skills:management.update_success', { count: successCount }),
      );
    } else {
      showGlobalNotification(
        successCount > 0 ? 'info' : 'error',
        errors.join('\n'),
        t('skills:management.update_partial', { success: successCount, fail: errors.length }),
      );
    }
  }, [pendingUpdates, t]);

  // 打开只读详情预览（点击技能卡片默认进入只读视图，需显式点击「编辑」再进入编辑器）
  const handleOpenPreview = useCallback((skill: SkillDefinition) => {
    setSelectedSkillId(skill.id);
    setPreviewSkillId(skill.id);
  }, []);

  // 打开创建编辑器
  const handleCreate = useCallback(() => {
    if (draftRef.current || savingRef.current || inlineDeleting) return;
    pendingCreation.current = null;
    setSkillToDelete(null);
    opener.current = document.activeElement as HTMLElement | null;
    setPreviewSkillId(null);
    setEditingSkill(null);
    setEditorLocation('global');
    setSelectedSkillId(null);
    setEditOriginRect(null); // 创建时没有原始位置
    setEditorOpen(true);
  }, [inlineDeleting, savingRef]);

  // 打开编辑器
  const handleEdit = useCallback((skill: SkillDefinition, cardRect?: DOMRect) => {
    // A workbench command can target another skill while the editor is open.
    // Keep the draft bound to its original skill until it is saved or discarded.
    if (inlineDeleting || (editorOpen && skillToDelete)) return false;
    if (draftRef.current || savingRef.current) return editingSkill?.id === skill.id;
    if (isPluginProvidedSkill(skill)) {
      showGlobalNotification('info', t('skills:management.plugin_readonly'));
      return false;
    }
    pendingCreation.current = null;
    setSkillToDelete(null);
    opener.current = document.activeElement as HTMLElement | null;
    setPreviewSkillId(null);
    setEditingSkill(skill);
    setEditorLocation(skill.location);
    setSelectedSkillId(skill.id);
    
    // 桌面端使用全屏编辑器
    if (!isSmallScreen) {
      // 如果没有传入 cardRect，尝试从 ref map 获取
      if (!cardRect) {
        const cardEl = cardRefsMap.current.get(skill.id);
        if (cardEl) {
          cardRect = cardEl.getBoundingClientRect();
        }
      }
      setEditOriginRect(cardRect || null);
    }
    
    setEditorOpen(true);
    return true;
  }, [editorOpen, editingSkill, inlineDeleting, skillToDelete, savingRef, isSmallScreen, t]);

  // 打开删除确认
  const handleDelete = useCallback((skill: SkillDefinition) => {
    if (inlineDeleting || savingRef.current) return;
    if (isPluginProvidedSkill(skill)) {
      showGlobalNotification('error', t('skills:management.plugin_readonly'));
      return;
    }
    setPreviewSkillId((current) => (current === skill.id ? null : current));
    setSkillToDelete(skill);
  }, [inlineDeleting, savingRef, t]);

  // 切换默认启用状态
  const handleToggleDefault = useCallback((skill: SkillDefinition) => {
    toggleDefault(skill.id);
  }, [toggleDefault]);

  // 保存技能
  const handleSave = useCallback(async (data: SkillFormData) => {
    const isEdit = Boolean(editingSkill);
    const isBuiltinSkill = editingSkill?.isBuiltin === true;

    if (isEdit && editingSkill && isPluginProvidedSkill(editingSkill)) {
      throw new Error(t('skills:management.plugin_readonly'));
    }

    const registered = skillRegistry.get(data.id);
    const pending = pendingCreation.current;
    if (!editingSkill && registered && pending?.id !== data.id) {
      throw new Error(t('skills:management.save_id_taken', { id: data.id }));
    }
    const originalPath = editingSkill?.sourcePath ?? pending?.path;
    if (registered && originalPath && !sameSkillFile(registered.sourcePath, originalPath)) {
      throw new Error(t('skills:management.save_verify_conflict', { id: data.id }));
    }

    if (isEdit && editingSkill && isBuiltinSkill) {
      // 内置技能：保存自定义到数据库
      const customization = {
        name: data.name,
        description: data.description,
        version: data.version || undefined,
        author: data.author || undefined,
        priority: data.priority,
        disableAutoInvoke: data.disableAutoInvoke,
        allowedTools: data.allowedTools,
        skillType: data.skillType,
        relatedSkills: data.relatedSkills,
        dependencies: data.dependencies,
        content: data.content,
        embeddedTools: data.embeddedTools,
      };
      await saveBuiltinSkillCustomization(editingSkill.id, customization);
      await reloadSkills();
      setRegistryVersion((v) => v + 1);
      showGlobalNotification(
        'success',
        t('skills:management.builtin_save_success')
      );
      return;
    }

    let savedSkillId: string;
    let savedPath: string;
    if (isEdit && editingSkill) {
      // 用户技能：更新文件系统
      const content = serializeSkillToMarkdown(
        {
          name: data.name,
          description: data.description,
          version: data.version || undefined,
          author: data.author || undefined,
          priority: data.priority,
          disableAutoInvoke: data.disableAutoInvoke,
          allowedTools: data.allowedTools,
          skillType: data.skillType,
          relatedSkills: data.relatedSkills,
          dependencies: data.dependencies,
          embeddedTools: data.embeddedTools,
          // 表单无 artifact 编辑器——保留解析出的原值，避免保存后静默丢失
          artifact: editingSkill.artifact,
          preservedFrontmatter: editingSkill.preservedFrontmatter,
        },
        data.content
      );
      const skillFilePath = editingSkill.sourcePath;
      await updateSkill({ path: skillFilePath, content });
      savedSkillId = editingSkill.id;
      savedPath = skillFilePath;
    } else {
      // 创建新技能（只能创建用户技能）
      const content = serializeSkillToMarkdown(
        {
          name: data.name,
          description: data.description,
          version: data.version || undefined,
          author: data.author || undefined,
          priority: data.priority,
          disableAutoInvoke: data.disableAutoInvoke,
          allowedTools: data.allowedTools,
          skillType: data.skillType,
          relatedSkills: data.relatedSkills,
          dependencies: data.dependencies,
          embeddedTools: data.embeddedTools,
        },
        data.content
      );
      // 文件可能已经创建，只有后面的重载/验证失败。重试时不要再次创建目录，
      // 也不能把其他来源的同名技能或外部已改写的文件当作当前草稿覆盖。
      if (pending?.id === data.id) {
        const existing = await readSkillFile(pending.path);
        if (!sameSkillFile(existing.path, pending.path) || existing.content !== pending.content) {
          throw new Error(t('skills:management.save_verify_conflict', { id: data.id }));
        }
        savedPath = pending.path;
        if (content !== pending.content) {
          await updateSkill({ path: savedPath, content });
          pendingCreation.current = { ...pending, content };
        }
      } else {
        const created = await createSkill({
          basePath: GLOBAL_SKILLS_PATH,
          skillId: data.id,
          content,
        });
        savedPath = created.path;
        pendingCreation.current = { id: data.id, path: savedPath, content };
      }
      savedSkillId = data.id;
    }

    // 刷新列表并校验技能确实已持久化且可被重新加载，避免写出损坏/空技能仍弹出假成功提示
    await reloadSkills();
    setRegistryVersion((v) => v + 1);
    const loadedSkill = skillRegistry.get(savedSkillId);
    if (!loadedSkill) {
      throw new Error(t('skills:management.save_verify_missing', { id: savedSkillId }));
    }
    if (!sameSkillFile(loadedSkill.sourcePath, savedPath)) {
      throw new Error(t('skills:management.save_verify_conflict', { id: savedSkillId }));
    }

    // 使本地用户自建/保存的自定义技能「保存即生效」（同时处于启用 + 已信任状态）
    setSkillDisabled(savedSkillId, false);
    try {
      await setSkillTrustOverride(savedSkillId, 'trusted', loadedSkill);
    } catch (trustError) {
      console.warn('[SkillsManagement] Auto-trust after local save failed:', trustError);
      showGlobalNotification('warning', t('skills:management.saved_trust_failed'));
      return;
    }

    showGlobalNotification(
      'success',
      t(isEdit ? 'skills:management.save_success' : 'skills:management.create_success')
    );
  }, [editingSkill, t]);

  // 请求恢复内置技能默认值（风险操作：先经列表顶部行内确认横幅，再真正执行）
  const handleRequestResetToDefault = useCallback((skill: SkillDefinition) => {
    if (!skill.isBuiltin) return;
    setSkillToReset(skill);
    setResetConfirmOpen(true);
  }, []);

  const handleCancelResetToDefault = useCallback(() => {
    setResetConfirmOpen(false);
    setSkillToReset(null);
  }, []);

  // 确认恢复内置技能默认值（丢弃全部自定义，不可撤销）
  const handleConfirmResetToDefault = useCallback(async () => {
    if (!skillToReset) return;
    setResetting(true);
    try {
      await resetBuiltinSkillCustomization(skillToReset.id);
      showGlobalNotification(
        'success',
        t('skills:management.reset_success')
      );
      // 刷新列表
      await reloadSkills();
      setResetConfirmOpen(false);
      setSkillToReset(null);
    } catch (error) {
      console.error('[SkillsManagement] 恢复默认失败:', error);
      showGlobalNotification(
        'error',
        t('skills:management.reset_failed')
      );
    } finally {
      setResetting(false);
    }
  }, [skillToReset, t]);

  // 确认删除
  const handleInlineConfirmDelete = useCallback(async () => {
    if (!skillToDelete || inlineDeleting) return;

    // ★ 防御性检查：内置技能与插件声明式技能不可删除
    if (skillToDelete.isBuiltin) {
      console.warn('[SkillsManagement] 尝试删除内置技能，已阻止:', skillToDelete.id);
      showGlobalNotification(
        'error',
        t('skills:management.builtin_no_delete')
      );
      return;
    }
    if (isPluginProvidedSkill(skillToDelete)) {
      console.warn('[SkillsManagement] 尝试删除插件只读技能，已阻止:', skillToDelete.id);
      showGlobalNotification(
        'error',
        t('skills:management.plugin_readonly')
      );
      return;
    }

    // 获取技能目录路径（优先使用 packageRoot，否则从 sourcePath 兼容 / 与 \ 提取）
    const dirPath =
      skillToDelete.packageRoot && !skillToDelete.packageRoot.startsWith('builtin://')
        ? skillToDelete.packageRoot
        : skillToDelete.sourcePath.replace(/[\\/]SKILL\.md$/i, '');
    setInlineDeleting(true);
    try {
      await deleteSkill(dirPath);
    } catch (error) {
      console.error('[SkillsManagement] 删除失败:', error);
      showGlobalNotification('error', t('skills:management.delete_failed'), String(error));
      return;
    } finally {
      setInlineDeleting(false);
    }

    // 删除已完成，刷新失败也不能让用户对同一路径再次确认删除。
    if (editorOpen) {
      // 目标卡片已删除，不再保留用于回到卡片的退场动画和旧确认按钮。
      setEditingSkill(null);
      closeEditor();
    }
    setSkillToDelete(null);
    showGlobalNotification('success', t('skills:management.delete_success'));
    try {
      await reloadSkills();
      setRegistryVersion((v) => v + 1);
    } catch (error) {
      console.warn('[SkillsManagement] 删除后刷新失败:', error);
      showGlobalNotification('warning', t('skills:management.refresh_failed'));
    }
  }, [skillToDelete, inlineDeleting, editorOpen, closeEditor, t]);

  // 导出技能为 SKILL.md 文件
  const handleExport = useCallback(async (skill: SkillDefinition) => {
    const content = serializeSkillToMarkdown(
      {
        name: skill.name,
        description: skill.description,
        version: skill.version,
        author: skill.author,
        priority: skill.priority,
        disableAutoInvoke: skill.disableAutoInvoke,
        allowedTools: skill.allowedTools,
        embeddedTools: skill.embeddedTools,
        artifact: skill.artifact,
        skillType: skill.skillType,
        relatedSkills: skill.relatedSkills,
        dependencies: skill.dependencies,
        preservedFrontmatter: skill.preservedFrontmatter,
      },
      skill.content
    );

    try {
      const defaultName = `${skill.id}.SKILL.md`;
      const result = await fileManager.saveTextFile({
        title: defaultName,
        defaultFileName: defaultName,
        content,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (!result.canceled) {
        showGlobalNotification(
          'success',
          t('skills:management.export_success')
        );
      }
    } catch (e) {
      console.error('[SkillsManagement] Export failed:', e);
      showGlobalNotification('error', getErrorMessage(e));
    }
  }, [t]);

  // 批量导出：逐个弹出保存对话框
  const handleExportAll = useCallback(async () => {
    const userSkills = allSkills.filter((s) => !s.isBuiltin || s.isCustomized);
    if (userSkills.length === 0) {
      showGlobalNotification('info', t('skills:management.export_no_skills'));
      return;
    }

    // 移动端逐个弹保存对话框体验差：两击确认并提示「导出源」一包打包的替代路径
    if (isSmallScreen && userSkills.length > 1) {
      const confirmed = unifiedConfirm(
        t('skills:management.export_all_mobile_confirm', { count: userSkills.length }),
        { key: 'skills-export-all-mobile', level: 'info' },
      );
      if (!confirmed) return;
    }

    let exportedCount = 0;
    let failedCount = 0;
    let lastError: unknown = null;
    for (const skill of userSkills) {
      const content = serializeSkillToMarkdown(
        {
          name: skill.name,
          description: skill.description,
          version: skill.version,
          author: skill.author,
          priority: skill.priority,
          disableAutoInvoke: skill.disableAutoInvoke,
          allowedTools: skill.allowedTools,
          embeddedTools: skill.embeddedTools,
          artifact: skill.artifact,
          skillType: skill.skillType,
          relatedSkills: skill.relatedSkills,
          dependencies: skill.dependencies,
          preservedFrontmatter: skill.preservedFrontmatter,
        },
        skill.content
      );

      try {
        const defaultName = `${skill.id}.SKILL.md`;
        const result = await fileManager.saveTextFile({
          title: defaultName,
          defaultFileName: defaultName,
          content,
          filters: [{ name: 'Markdown', extensions: ['md'] }],
        });
        if (!result.canceled) {
          exportedCount++;
        }
      } catch (e) {
        console.error(`[SkillsManagement] Export ${skill.id} failed:`, e);
        failedCount++;
        lastError = e;
      }
    }

    if (failedCount > 0 && exportedCount > 0) {
      showGlobalNotification(
        'warning',
        `${t('skills:management.export_all_success', { count: exportedCount })} (${getErrorMessage(lastError)})`,
      );
    } else if (failedCount > 0) {
      showGlobalNotification('error', getErrorMessage(lastError));
    } else if (exportedCount > 0) {
      showGlobalNotification(
        'success',
        t('skills:management.export_all_success', { count: exportedCount })
      );
    }
  }, [allSkills, t, isSmallScreen]);

  // 导出为 tap 结构 zip：所有非内置技能一包带走（README + 每技能一个顶层目录）
  const handleExportTap = useCallback(async () => {
    const exportableIds = allSkills
      .filter((s) => !s.isBuiltin && s.location === 'global')
      .map((s) => s.id);
    if (exportableIds.length === 0) {
      showGlobalNotification('info', t('skills:management.export_no_skills'));
      return;
    }
    try {
      const { save: dialogSave } = await import('@tauri-apps/plugin-dialog');
      const picked = await dialogSave({
        title: t('skills:management.export_tap_title'),
        defaultPath: 'my-skills-tap.zip',
        filters: [{ name: 'Zip', extensions: ['zip'] }],
      });
      if (!picked) return;
      const result = await exportSkillsAsTap(exportableIds, picked);
      // showGlobalNotification(type, message, title)：第三参是短标题
      showGlobalNotification(
        'success',
        t('skills:management.export_tap_hint'),
        t('skills:management.export_tap_success', { count: result.skillCount }),
      );
    } catch (error) {
      console.error('[SkillsManagement] 导出技能源失败:', error);
      showGlobalNotification('error', String(error), t('skills:management.export_tap_failed'));
    }
  }, [allSkills, t]);

  // 导入技能文件
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleImportClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  // 执行 zip 导入并展示装前扫描摘要（首次导入与覆盖确认后共用）
  const runZipImport = useCallback(async (zipPath: string, overwrite: boolean) => {
    const result = await invoke<SkillImportZipResult>('skill_import_zip', {
      zipPath,
      basePath: GLOBAL_SKILLS_PATH,
      overwrite,
    });

    await reloadSkills();

    const scanParts: string[] = [];
    if (result.scripts_count > 0) {
      scanParts.push(t('skills:management.import_scan_scripts', { count: result.scripts_count }));
    }
    if (result.allowed_tools_count > 0) {
      scanParts.push(t('skills:management.import_scan_tools', { count: result.allowed_tools_count }));
    }
    if (result.references_count > 0) {
      scanParts.push(t('skills:management.import_scan_refs', { count: result.references_count }));
    }
    if (result.package_sha256) {
      scanParts.push(`sha256:${result.package_sha256.slice(0, 12)}`);
    }

    showGlobalNotification(
      'success',
      overwrite
        ? t('skills:management.import_zip_overwrite_success', { name: result.skill_id })
        : t('skills:management.import_zip_success', { name: result.skill_id }),
      scanParts.length > 0
        ? t('skills:management.import_scan_summary', { summary: scanParts.join(' · ') })
        : undefined,
    );
  }, [t]);

  const handleImportZipClick = useCallback(async () => {
    try {
      const { open: dialogOpen } = await import('@tauri-apps/plugin-dialog');
      const picked = await dialogOpen({
        multiple: false,
        filters: [{ name: 'Skill Package', extensions: ['zip'] }],
        title: t('skills:management.import_zip_title'),
      });
      if (!picked || typeof picked !== 'string') return;

      // 扫描先行：dry_run 只做装前扫描（含启发式风险分级），不写盘
      const scan = await invoke<SkillImportZipResult>('skill_import_zip', {
        zipPath: picked,
        basePath: GLOBAL_SKILLS_PATH,
        overwrite: false,
        dryRun: true,
      });

      const fileName = picked
        .replace(/\\/g, '/')
        .split('/')
        .filter(Boolean)
        .pop() || picked;
      // 同名已存在时，该确认对话框兼任覆盖确认（标题/按钮文案区分）
      const overwrite = Boolean(skillRegistry.get(scan.skill_id));
      setPendingZipConfirm({ zipPath: picked, fileName, scan, overwrite });
      setZipConfirmOpen(true);
    } catch (error: unknown) {
      showGlobalNotification(
        'error',
        t('skills:management.import_zip_failed'),
        String(error),
      );
    }
  }, [t]);

  // 装前确认通过后真正安装（dry_run: false）
  const handleConfirmZipInstall = useCallback(async () => {
    if (!pendingZipConfirm) return;
    setZipInstalling(true);
    try {
      await runZipImport(pendingZipConfirm.zipPath, pendingZipConfirm.overwrite);
      setPendingZipConfirm(null);
      setZipConfirmOpen(false);
    } catch (error: unknown) {
      const message = String(error);
      if (!pendingZipConfirm.overwrite && message.includes('already exists')) {
        // registry 未收录但磁盘目录已存在：转入既有覆盖确认对话框兜底
        setPendingZipImport({
          zipPath: pendingZipConfirm.zipPath,
          name: pendingZipConfirm.scan.skill_id,
        });
        setPendingZipConfirm(null);
        setZipConfirmOpen(false);
        setZipOverwriteOpen(true);
      } else {
        showGlobalNotification(
          'error',
          t('skills:management.import_zip_failed'),
          message,
        );
        setPendingZipConfirm(null);
        setZipConfirmOpen(false);
      }
    } finally {
      setZipInstalling(false);
    }
  }, [pendingZipConfirm, runZipImport, t]);

  const handleCancelZipInstall = useCallback(() => {
    setPendingZipConfirm(null);
    setZipConfirmOpen(false);
  }, []);

const handleImportFile = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    let successCount = 0;
    let skipCount = 0;
    const errors: string[] = [];

    const MAX_SKILL_FILE_SIZE = 512 * 1024; // 512KB

    for (const file of Array.from(files)) {
      // Android 选择器放宽到 octet-stream（md 未被识别时），选完按扩展名把关
      if (!/\.md$/i.test(file.name)) {
        errors.push(`${file.name}: not a .md file`);
        continue;
      }
      if (file.size > MAX_SKILL_FILE_SIZE) {
        errors.push(`${file.name}: exceeds 512KB limit`);
        continue;
      }

      try {
        const content = await file.text();
        // 🔧 从文件名提取 skillId 并清理非法字符
        const rawId = file.name.replace(/\.SKILL\.md$/i, '').replace(/\.md$/i, '');
        // 将非法字符（非字母数字连字符下划线）替换为连字符，并去除首尾连字符
        const skillId = rawId
          .toLowerCase()
          .replace(/[^a-z0-9\-_]/g, '-')
          .replace(/^-+|-+$/g, '')
          || 'imported-skill';
        
        const parseResult = parseSkillFile(content, '', skillId, 'global');
        
        if (!parseResult.success || !parseResult.skill) {
          errors.push(`${file.name}: ${parseResult.error}`);
          continue;
        }

        const existingSkill = skillRegistry.get(parseResult.skill.id);
        if (existingSkill) {
          if (files.length === 1) {
            setPendingImport({ content, skill: parseResult.skill });
            setImportOverwriteOpen(true);
            return;
          } else {
            skipCount++;
            continue;
          }
        }

        await createSkill({
          basePath: GLOBAL_SKILLS_PATH,
          skillId: parseResult.skill.id,
          content,
        });
        successCount++;
      } catch (error) {
        errors.push(`${file.name}: ${String(error)}`);
      }
    }

    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }

    if (successCount > 0) {
      await reloadSkills();
    }

    if (files.length === 1) {
      if (successCount === 1) {
        showGlobalNotification('success', t('skills:management.import_success'));
      } else if (errors.length > 0) {
        showGlobalNotification('error', t('skills:management.import_failed', { error: errors[0] }));
      }
    } else {
      const message = t('skills:management.import_batch_result', {
        success: successCount,
        skip: skipCount,
        fail: errors.length,
      });
      showGlobalNotification(successCount > 0 ? 'success' : 'error', message);
    }
  }, [t]);

  const handleConfirmOverwrite = useCallback(async () => {
    if (!pendingImport || overwritingRef.current) return;
    overwritingRef.current = true;
    setOverwriting(true);

    try {
      const existingSkill = skillRegistry.get(pendingImport.skill.id);
      if (existingSkill?.isBuiltin) {
        await saveBuiltinSkillCustomization(
          pendingImport.skill.id,
          extractCustomizationFromSkill(pendingImport.skill),
        );
      } else if (existingSkill) {
        const skillFilePath = existingSkill.sourcePath;
        await updateSkill({ path: skillFilePath, content: pendingImport.content });
      } else {
        await createSkill({
          basePath: GLOBAL_SKILLS_PATH,
          skillId: pendingImport.skill.id,
          content: pendingImport.content,
        });
      }

      showGlobalNotification(
        'success',
        t('skills:management.import_overwrite_success', { name: pendingImport.skill.name })
      );
      await reloadSkills();
    } catch (error) {
      showGlobalNotification(
        'error',
        t('skills:management.import_failed', { error: getErrorMessage(error) })
      );
    } finally {
      overwritingRef.current = false;
      setOverwriting(false);
      setPendingImport(null);
      setImportOverwriteOpen(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  }, [pendingImport, t]);

  const handleCancelOverwrite = useCallback(() => {
    if (overwritingRef.current) return;
    setPendingImport(null);
    setImportOverwriteOpen(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  const handleConfirmZipOverwrite = useCallback(async () => {
    if (!pendingZipImport || overwritingRef.current) return;
    overwritingRef.current = true;
    setOverwriting(true);

    try {
      await runZipImport(pendingZipImport.zipPath, true);
    } catch (error) {
      showGlobalNotification(
        'error',
        t('skills:management.import_zip_failed'),
        getErrorMessage(error),
      );
    } finally {
      overwritingRef.current = false;
      setOverwriting(false);
      setPendingZipImport(null);
      setZipOverwriteOpen(false);
    }
  }, [pendingZipImport, runZipImport, t]);

  const handleCancelZipOverwrite = useCallback(() => {
    if (overwritingRef.current) return;
    setPendingZipImport(null);
    setZipOverwriteOpen(false);
  }, []);

  const handleCancelInlineDelete = useCallback(() => {
    if (!inlineDeleting) setSkillToDelete(null);
  }, [inlineDeleting]);

  // ========== / 聚焦搜索（非输入态） ==========
  // 门禁与 TodoMainPanel 同范式：workbench 窗口承载（祖先带
  // data-wb-sys-app="skills"）时要求所在窗口聚焦（data-focused）且事件
  // 发生在窗内；legacy 页面承载时要求页面可见（离场层 visibility:hidden 不消费）。
  const pageRootRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (editorOpen || !opener.current) return;
    const previous = opener.current;
    opener.current = null;
    const root = pageRootRef.current;
    if (!root) return;
    const owner = root.closest('[data-wb-window]');
    if (owner && !owner.hasAttribute('data-focused')) return;
    // The window title bar slot is removed while editing and recreated on close.
    const trigger = previous.isConnected && previous !== document.body ? previous
      : (editingSkill && cardRefsMap.current.get(editingSkill.id)?.querySelector<HTMLElement>('[data-skill-edit]'))
        || (owner ?? root).querySelector<HTMLElement>('[data-skill-create]');
    trigger?.focus({ preventScroll: true });
  }, [editorOpen, editingSkill]);
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (editorOpen || e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.defaultPrevented) return;
      const root = pageRootRef.current;
      if (!root || !root.isConnected || root.querySelector('[data-testid="skill-detail-preview"]')) return;
      const target = e.target as HTMLElement | null;
      const wbHost = root.closest<HTMLElement>('[data-wb-sys-app="skills"]');
      if (wbHost) {
        const windowShell = wbHost.closest<HTMLElement>('[data-wb-window]');
        if (windowShell && !windowShell.hasAttribute('data-focused')) return;
        const scope = windowShell ?? wbHost;
        if (!target || !scope.contains(target)) return;
      } else if (root.getClientRects().length === 0) {
        return;
      }
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const input = root.querySelector<HTMLInputElement>('[data-skills-search]');
      if (!input) return;
      e.preventDefault();
      input.focus();
      input.select();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [editorOpen]);

  // 行内确认横幅 / 技能源浏览器渲染在列表顶部：打开时把列表滚回顶部保证可见
  const listViewportRef = useRef<HTMLDivElement>(null);
  const anyInlinePanelOpen =
    tapBrowserOpen || updateConfirmOpen || zipConfirmOpen || resetConfirmOpen ||
    (!editorOpen && Boolean(skillToDelete)) || importOverwriteOpen || zipOverwriteOpen;
  useEffect(() => {
    if (!anyInlinePanelOpen) return;
    listViewportRef.current?.scrollTo?.({ top: 0, behavior: 'smooth' });
  }, [anyInlinePanelOpen]);

  const skillsOverflowMenu = (
    <AppMenu>
      <AppMenuTrigger asChild>
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          className={cn(
            'text-muted-foreground',
            inTitlebar
              ? TITLEBAR_ICON_CONTROL_CLASS
              : isSmallScreen
                ? 'border-0 !bg-transparent'
                : '!h-7 !w-7',
          )}
          aria-label={t('common:more')}
          title={t('common:more')}
        >
          <DotsThree size={18} weight="bold" />
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent align="end" width={224}>
        <AppMenuItem
          icon={<Storefront size={16} />}
          onClick={() => setTapBrowserOpen((v) => !v)}
        >
          {t('skills:tap.entry')}
        </AppMenuItem>
        <AppMenuItem
          icon={updateChecking
            ? <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
            : <CloudArrowDown size={16} />}
          disabled={updateChecking}
          onClick={() => void handleCheckUpdates()}
        >
          {t('skills:management.check_updates')}
        </AppMenuItem>
        <AppMenuItem icon={<Package size={16} />} onClick={handleImportZipClick}>
          {t('skills:management.import_zip')}
        </AppMenuItem>
        <AppMenuItem icon={<Upload size={16} />} onClick={handleImportClick}>
          {t('skills:management.import')}
        </AppMenuItem>
        <AppMenuItem
          icon={<Download size={16} />}
          disabled={allSkills.filter(s => !s.isBuiltin || s.isCustomized).length === 0}
          onClick={handleExportAll}
        >
          {t('skills:management.export_all_short')}
        </AppMenuItem>
        <AppMenuItem
          icon={<UploadSimple size={16} />}
          disabled={allSkills.filter(s => !s.isBuiltin && s.location === 'global').length === 0}
          onClick={() => void handleExportTap()}
        >
          {t('skills:management.export_tap')}
        </AppMenuItem>
      </AppMenuContent>
    </AppMenu>
  );

  // ========== 移动端统一顶栏配置 ==========
  const headerTitle = useMemo(() => {
    if (isSmallScreen && !editorOpen) {
      return t('skills:management.title');
    }
    // 右侧面板打开时显示编辑器标题
    if (editorOpen) {
      return editingSkill
        ? t('skills:management.edit')
        : t('skills:management.create');
    }
    if (defaultSkills.length === 0) {
      return t('skills:management.title');
    }
    if (defaultSkills.length === 1) {
      return defaultSkills[0].name;
    }
    return t('skills:management.default_count', { count: defaultSkills.length });
  }, [defaultSkills, t, editorOpen, editingSkill, isSmallScreen]);

  const headerSubtitle = useMemo(() => {
    if (isSmallScreen) {
      if (editorOpen) {
        return undefined;
      }
      if (isLoading && allSkills.length === 0) {
        return t('skills:selector.loading');
      }
      return t('skills:management.skills_count', { count: allSkills.length });
    }
    // 右侧面板打开时不显示副标题
    if (editorOpen) {
      return undefined;
    }
    if (defaultSkills.length === 1) {
      return t(`skills:location.${defaultSkills[0].location}`, defaultSkills[0].location);
    }
    if (defaultSkills.length > 1) {
      return defaultSkills.map(s => s.name).join(', ');
    }
    return undefined;
  }, [allSkills.length, defaultSkills, t, editorOpen, isSmallScreen, isLoading]);

  useMobileHeader('skills-management', {
    title: headerTitle,
    subtitle: headerSubtitle,
    showMenu: !editorOpen,
    showBackArrow: editorOpen,
    onMenuClick: editorOpen
      ? () => {
          // 优先走编辑器的脏检查关闭（有未保存更改时先二次确认）；
          // 编辑器未挂载时兜底直接关闭
          if (editorRequestCloseRef.current) {
            editorRequestCloseRef.current();
            return;
          }
          closeEditor();
        }
      : () => setScreenPosition('left'),
    rightActions: !editorOpen ? (
      <DsButton variant="ghost" size="icon" iconOnly data-skill-create="" onClick={handleCreate} className="hover:bg-[var(--interactive-hover)] text-muted-foreground hover:text-foreground" title={t('skills:management.create')} aria-label={t('skills:management.create')}>
        <Plus size={20} />
      </DsButton>
    ) : undefined,
  }, [headerTitle, headerSubtitle, editorOpen, closeEditor, handleCreate, t, workbenchWindowId],
  // Workbench 窗口内嵌入时不接管全局移动端顶栏（对照 TodoContentView）
  !workbenchWindowId);

  // ========== 位置筛选标签 ==========
  const locationTabs = useMemo(() => [
    { id: 'all' as const, label: t('skills:location.all'), icon: <Lightning size={12} /> },
    { id: 'global' as const, label: t('skills:location.global'), icon: <Globe size={12} /> },
    { id: 'project' as const, label: t('skills:location.project'), icon: <FolderOpen size={12} /> },
    { id: 'builtin' as const, label: t('skills:location.builtin'), icon: <Package size={12} /> },
  ], [t]);

  const locationCounts = useMemo(() => ({
    all: allSkills.length,
    global: allSkills.filter(s => s.location === 'global').length,
    project: allSkills.filter(s => s.location === 'project').length,
    builtin: allSkills.filter(s => s.location === 'builtin').length,
  }), [allSkills]);

  // ========== 过滤技能列表 ==========
  const filteredSkills = useMemo(() => {
    let result = allSkills;
    if (locationFilter !== 'all') {
      result = result.filter(skill => skill.location === locationFilter);
    }
    if (statusFilter === 'defaults') {
      result = result.filter((skill) => defaultSkillIds.includes(skill.id));
    } else if (statusFilter !== 'all') {
      result = result.filter((skill) => {
        const pending = !skill.isBuiltin && skill.location !== 'builtin' &&
          resolveEffectiveTrustStatus(skill) === 'untrusted';
        if (pending) return statusFilter === 'pending';
        return statusFilter === (isSkillDisabled(skill.id) ? 'disabled' : 'enabled');
      });
    }
    const query = searchQuery.trim().toLowerCase();
    if (query) {
      result = result.filter(skill =>
        getLocalizedSkillName(skill.id, skill.name, t).toLowerCase().includes(query) ||
        getLocalizedSkillDescription(skill.id, skill.description, t).toLowerCase().includes(query) ||
        skill.author?.toLowerCase().includes(query) ||
        skill.id.toLowerCase().includes(query)
      );
    }
    // 用户安装的全局/项目技能置顶，避免被大量内置技能挤出首屏
    const locationRank = (location: SkillLocation) => {
      if (location === 'global') return 0;
      if (location === 'project') return 1;
      return 2;
    };
    return [...result].sort((a, b) => {
      const byLocation = locationRank(a.location) - locationRank(b.location);
      if (byLocation !== 0) return byLocation;
      const byPriority = (a.priority ?? 3) - (b.priority ?? 3);
      if (byPriority !== 0) return byPriority;
      return a.name.localeCompare(b.name, 'zh');
    });
  // 启停覆盖独立于注册表保存，收到变更事件时同步更新列表。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allSkills, locationFilter, statusFilter, defaultSkillIds, enableVersion, searchQuery, t]);

  // ========== 桌面端统一顶栏（经典壳面包屑范式） ==========
  useDesktopHeader(
    'skills-management',
    {
      breadcrumbs: editorOpen
        ? [
            {
              id: 'skills-root',
              label: t('sidebar:navigation.skills_management', { defaultValue: t('skills:management.title') }),
              onClick: () => {
                if (editorRequestCloseRef.current) {
                  editorRequestCloseRef.current();
                } else {
                  closeEditor();
                }
              },
            },
            {
              id: 'skills-editor',
              label: editingSkill?.name || t('skills:management.create'),
            },
          ]
        : tapBrowserOpen
          ? [
              {
                id: 'skills-root',
                label: t('sidebar:navigation.skills_management', { defaultValue: t('skills:management.title') }),
                onClick: () => setTapBrowserOpen(false),
              },
              {
                id: 'skills-tap',
                label: t('skills:tap.entry'),
              },
            ]
          : [
              {
                id: 'skills-root',
                label: t('sidebar:navigation.skills_management', { defaultValue: t('skills:management.title') }),
              },
            ],
      meta: !editorOpen && !tapBrowserOpen
        ? (isLoading && allSkills.length === 0
            ? t('skills:selector.loading')
            : t('skills:management.skills_count', { count: filteredSkills.length }))
        : undefined,
      actions: !editorOpen ? (
        <>
          <DesktopHeaderSearch
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder={t('skills:selector.searchPlaceholder')}
            inputDataAttrs={{ 'data-skills-search': '' }}
          />
          <DsButton
            variant="ghost"
            size="sm"
            data-skill-create="" onClick={handleCreate}
            className={cn(TITLEBAR_CONTROL_CLASS, 'bg-[color:var(--button-tonal-bg)] text-foreground')}
          >
            <Plus size={14} />
            {t('skills:management.create')}
          </DsButton>
          {skillsOverflowMenu}
        </>
      ) : undefined,
    },
    [
      t,
      editorOpen,
      editingSkill?.name,
      closeEditor,
      tapBrowserOpen,
      isLoading,
      allSkills,
      filteredSkills.length,
      searchQuery,
      updateChecking,
      handleCreate,
      handleExportAll,
      handleExportTap,
      handleCheckUpdates,
      handleImportClick,
      handleImportZipClick,
    ],
    useClassicDesktopHeader,
  );

  // ========== ACR skills agent 观察/操作面（ACR 4.0 A3） ==========
  // 快照走 ref：注册 effect 只依赖 windowId，避免每次渲染反复挂/卸。
  // enabled 在 snapshot() 时经 isSkillDisabled 现算——启停写在 localStorage，
  // 切换不触发本组件重渲，读取时才是最新事实。
  const agentSkillsRef = useRef<SkillDefinition[]>(allSkills);
  agentSkillsRef.current = allSkills;
  const agentDefaultIdsRef = useRef<string[]>(defaultSkillIds);
  agentDefaultIdsRef.current = defaultSkillIds;
  const agentUiStateRef = useRef({
    searchQuery,
    locationFilter,
    selectedSkillId,
    editorOpen,
    loading: isLoading,
  });
  agentUiStateRef.current = {
    searchQuery,
    locationFilter,
    selectedSkillId,
    editorOpen,
    loading: isLoading,
  };
  const agentHandleEditRef = useRef(handleEdit);
  agentHandleEditRef.current = handleEdit;

  useEffect(() => {
    if (!workbenchWindowId) return undefined;
    const findSkill = (skillId: string) =>
      agentSkillsRef.current.find((skill) => skill.id === skillId);
    return registerSkillsAgentSurface(workbenchWindowId, {
      snapshot: (): SkillsAgentSnapshot => {
        const ui = agentUiStateRef.current;
        const defaults = new Set(agentDefaultIdsRef.current);
        return {
          searchQuery: ui.searchQuery,
          locationFilter: ui.locationFilter,
          selectedSkillId: ui.selectedSkillId,
          editorOpen: ui.editorOpen,
          loading: ui.loading,
          skills: agentSkillsRef.current.slice(0, 80).map((skill) => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
            location: skill.location,
            builtin: skill.isBuiltin === true,
            enabled: !isSkillDisabled(skill.id),
            defaultEnabled: defaults.has(skill.id),
          })),
          totalSkills: agentSkillsRef.current.length,
        };
      },
      search: (query) => {
        setSearchQuery(query);
        return true;
      },
      focusSkill: (skillId) => {
        if (!findSkill(skillId)) return false;
        const ui = agentUiStateRef.current;
        if (ui.editorOpen && ui.selectedSkillId !== skillId) return false;
        setSelectedSkillId(skillId);
        return true;
      },
      openSkill: (skillId) => {
        const skill = findSkill(skillId);
        if (!skill) return false;
        return agentHandleEditRef.current(skill);
      },
      setEnabled: (skillId, enabled) => {
        if (!findSkill(skillId)) return false;
        setSkillDisabled(skillId, !enabled);
        return true;
      },
    });
  }, [workbenchWindowId]);

  // ========== 渲染主内容 ==========
  const renderMainContent = () => {
    const mobileOverflowMenu = skillsOverflowMenu;

    const hiddenFileInput = (
      <input
        ref={fileInputRef}
        type="file"
        accept={SKILL_FILE_ACCEPT}
        multiple
        onChange={handleImportFile}
        className="hidden"
      />
    );

    const resetFilters = () => {
      setSearchQuery('');
      setLocationFilter('all');
      setStatusFilter('all');
    };
    const filterNames = [
      ...(locationFilter === 'all' ? [] : [t(`skills:location.${locationFilter}`)]),
      ...(statusFilter === 'all' ? [] : [t(`skills:management.filters.${statusFilter}`)]),
    ];
    const filterLabel = filterNames.join(' · ') || t('skills:management.filters.filter');
    const locationFilterControl = (
      <AppMenu>
        <AppMenuTrigger asChild>
          <DsButton
            variant="ghost"
            size={isSmallScreen ? 'icon' : 'sm'}
            data-testid="skills-filter-trigger"
            aria-label={filterLabel}
            title={filterLabel}
            className={cn(
              isSmallScreen ? 'border-0 !bg-transparent' : 'min-w-0 shrink-0 gap-1.5 px-2 text-xs',
              filterNames.length > 0 && (isSmallScreen ? 'text-primary' : 'bg-primary/10 text-primary'),
            )}
          >
            <Funnel size={16} weight={filterNames.length ? 'fill' : 'regular'} />
            {!isSmallScreen && <span className="max-w-[9rem] truncate">{filterLabel}</span>}
          </DsButton>
        </AppMenuTrigger>
        <AppMenuContent width={224} align="end">
          <AppMenuLabel>{t('skills:management.filters.status')}</AppMenuLabel>
          {(['all', 'enabled', 'disabled', 'pending', 'defaults'] as const).map((status) => (
            <AppMenuItem
              key={status}
              data-testid={`skills-status-${status}`}
              checked={statusFilter === status}
              onClick={() => setStatusFilter(status)}
            >
              {t(`skills:management.filters.${status}`)}
            </AppMenuItem>
          ))}
          <AppMenuSeparator />
          <AppMenuLabel>{t('skills:management.filters.source')}</AppMenuLabel>
          {locationTabs.filter((tab) => tab.id === 'all' || locationCounts[tab.id] > 0).map((tab) => (
            <AppMenuItem
              key={tab.id}
              icon={tab.icon}
              checked={locationFilter === tab.id}
              onClick={() => setLocationFilter(tab.id)}
              data-testid={`skills-location-${tab.id}`}
              suffix={<span className="tabular-nums">{locationCounts[tab.id]}</span>}
            >
              {tab.label}
            </AppMenuItem>
          ))}
          {(filterNames.length > 0 || searchQuery.trim()) && (
            <>
              <AppMenuSeparator />
              <AppMenuItem onClick={resetFilters}>{t('skills:management.filters.clear')}</AppMenuItem>
            </>
          )}
        </AppMenuContent>
      </AppMenu>
    );

    const searchInputControl = (
      <div className="relative flex-1 min-w-0">
        <MagnifyingGlass size={isSmallScreen ? 16 : 14} className={cn("absolute top-1/2 -translate-y-1/2 text-muted-foreground/60", isSmallScreen ? "left-3" : "left-2.5")} />
        <Input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('skills:selector.searchPlaceholder')}
          data-skills-search
          aria-label={t('skills:management.filters.search')}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && searchQuery && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              setSearchQuery('');
            }
          }}
          className={cn(
            'bg-[color:var(--surface-muted)] pr-3',
            isSmallScreen
              ? 'h-11 rounded-xl border border-border/60 pl-9 text-base shadow-none'
              : 'h-8 border-transparent pl-8 text-xs [@media(pointer:coarse)]:!h-11',
          )}
        />
      </div>
    );

    // 桌面端顶栏 portal 内容（标题/计数 + 新建 + 「更多」溢出菜单；次级操作统一收进 AppMenu）
    const toolbarPrimaryRow = (
      <div className={cn("flex items-center gap-3 justify-between", toolbarPortalTarget && 'min-w-0 flex-1')}>
        <div className={cn('flex min-w-0 items-center gap-2 text-muted-foreground', inTitlebar ? 'text-xs' : 'text-sm')}>
          <span className={cn(inTitlebar ? TITLEBAR_TITLE_CLASS : 'font-medium text-foreground truncate', 'shrink-0')}>{t('skills:management.all_skills')}</span>
          <span className="text-muted-foreground/40">/</span>
          <span className="min-w-0 truncate">
            {isLoading && allSkills.length === 0
              ? t('skills:selector.loading')
              : t('skills:management.skills_count', { count: filteredSkills.length })}
          </span>
        </div>

        <div className={cn("flex items-center gap-1 flex-shrink-0", toolbarPortalTarget && 'pointer-events-auto')}>
          {(!isSmallScreen || workbenchWindowId) && (
            <DsButton
              variant="shell"
              size="sm"
              data-skill-create="" onClick={handleCreate}
              className={inTitlebar
                ? cn(TITLEBAR_CONTROL_CLASS, 'border-transparent bg-[color:var(--button-tonal-bg)]')
                : 'lg:h-7 border-transparent bg-[color:var(--button-tonal-bg)] px-2.5 text-xs'}
            >
              <Plus size={14} className="mr-1.5" />
              {t('skills:management.create')}
            </DsButton>
          )}
          {mobileOverflowMenu}
        </div>
      </div>
    );

    return (
    <div ref={node => { node?.toggleAttribute('inert', editorOpen); }}
      className="study-shell-page flex-1 flex flex-col min-w-0 h-full overflow-hidden">
      {!isSmallScreen && hiddenFileInput}
      {toolbarPortalTarget && !editorOpen
        ? createPortal(
            <div className="pointer-events-none flex h-full min-w-0 items-center px-2">{toolbarPrimaryRow}</div>,
            toolbarPortalTarget,
          )
        : null}
      {useClassicDesktopHeader ? (
        <div className="study-shell-toolbar study-shell-toolbar--seamless flex-shrink-0 px-5 pt-2 sm:px-8 lg:px-10">
          {locationFilterControl ? (
            <div className="flex items-center justify-end">
              {locationFilterControl}
            </div>
          ) : null}
        </div>
      ) : (
      <div className={cn(
        'study-shell-toolbar flex-shrink-0',
        isSmallScreen
          ? 'px-4 py-2 space-y-2'
          : 'px-5 sm:px-8 lg:px-10 py-2',
      )}>
        {isSmallScreen ? (
          <>
            {hiddenFileInput}
            <div className="flex flex-wrap items-center gap-2">
              {searchInputControl}
              {locationFilterControl}
              {!toolbarPortalTarget && workbenchWindowId && (
                <DsButton variant="ghost" size="icon" data-skill-create="" onClick={handleCreate} aria-label={t('skills:management.create')}>
                  <Plus size={20} />
                </DsButton>
              )}
              {!toolbarPortalTarget && mobileOverflowMenu}
            </div>
          </>
        ) : toolbarPortalTarget ? (
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2 flex-1 max-w-xs">
              {searchInputControl}
            </div>
            {locationFilterControl}
          </div>
        ) : (
          /* 未 portal 桌面端：合并为单行工具栏，次级操作统一收进「更多」AppMenu */
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground shrink-0">
              <span className="font-medium text-foreground shrink-0">{t('skills:management.all_skills')}</span>
              <span className="text-muted-foreground/40">/</span>
              <span className="truncate">
                {isLoading && allSkills.length === 0
                  ? t('skills:selector.loading')
                  : t('skills:management.skills_count', { count: filteredSkills.length })}
              </span>
            </div>
            <div className="flex items-center gap-2 flex-1 min-w-[160px] max-w-xs">
              {searchInputControl}
            </div>
            {locationFilterControl}
            <div className="ml-auto flex items-center gap-1.5 shrink-0">
              <DsButton
                variant="shell"
                size="sm"
                data-skill-create="" onClick={handleCreate}
                className="lg:h-7 border-transparent bg-[color:var(--button-tonal-bg)] px-2.5 text-xs"
              >
                <Plus size={14} className="mr-1.5" />
                {t('skills:management.create')}
              </DsButton>
              {mobileOverflowMenu}
            </div>
          </div>
        )}
      </div>
      )}

      <CustomScrollArea
        className="flex-1 min-h-0"
        viewportRef={listViewportRef}
        viewportClassName="pb-[calc(1rem+var(--mobile-safe-area-bottom,0px))] sm:pb-[calc(1.5rem+var(--mobile-safe-area-bottom,0px))]"
      >
        <div className={cn(isSmallScreen ? 'px-3 pt-1' : 'mx-auto max-w-6xl px-5 pt-2 sm:px-8 lg:px-10')}>
          {/* 技能源浏览器 / 上游更新确认：列表顶部内联展开（非模态，不遮挡页面） */}
          {tapBrowserOpen && (
            <SkillTapBrowser onClose={() => setTapBrowserOpen(false)} />
          )}
          {renderUpdateConfirm()}
          {renderZipImportConfirm()}
          {renderInlineConfirms()}
          <SkillsList
            skills={filteredSkills}
            onClearFilter={filterNames.length || searchQuery.trim() ? () => {
              resetFilters();
              pageRootRef.current?.querySelector<HTMLInputElement>('[data-skills-search]')?.focus();
            } : undefined}
            selectedSkillId={selectedSkillId}
            defaultSkillIds={defaultSkillIds}
            onEdit={handleEdit}
            onDelete={handleDelete}
            onToggleDefault={handleToggleDefault}
            onResetToOriginal={handleRequestResetToDefault}
            onExport={handleExport}
            onSelectSkill={handleOpenPreview}
            cardRefsMap={cardRefsMap}
            editingSkillId={editorOpen ? editingSkill?.id : null}
            isLoading={isLoading}
          />
        </div>
      </CustomScrollArea>
    </div>
    );
  };

  // ========== 渲染右侧面板（移动端编辑器） ==========
  const renderRightPanel = () => (
    <div className="h-full flex flex-col bg-background">
      {/* 面板内容 - 编辑器（嵌入模式，头部由统一顶栏管理） */}
      {editorOpen && (
        <SkillEditorModal
          open={true}
          onOpenChange={(next) => { if (!next) closeEditor(); }}
          draftRef={draftRef}
          positionRef={positionRef}
          onDirtyChange={onDirtyChange}
          saveState={saveState}
          deleteConfirmation={editorDeleteConfirmation}
          skill={editingSkill ?? undefined}
          location={editorLocation}
          onSave={handleSave}
          onDelete={handleDelete}
          embeddedMode={true}
          requestCloseRef={editorRequestCloseRef}
        />
      )}
    </div>
  );

  // ========== 渲染上游更新确认（列表顶部内联横幅，非模态） ==========
  const handleCancelUpdates = useCallback(() => {
    setPendingUpdates([]);
    setUpdateConfirmOpen(false);
  }, []);

  const renderUpdateConfirm = () => {
    if (!updateConfirmOpen || pendingUpdates.length === 0) return null;
    return (
      <InlineConfirmSection
        label={t('skills:management.update_confirm_title')}
        onCancel={() => {
          if (!updating) handleCancelUpdates();
        }}
        className="mb-4 space-y-2.5 rounded-lg border border-warning/35 bg-warning/10 p-3"
      >
        <div className="text-ui font-medium text-foreground">
          {t('skills:management.update_confirm_title')}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t('skills:management.update_confirm_desc', { count: pendingUpdates.length })}
        </p>
        <div className="space-y-2">
          {pendingUpdates.map((item) => (
            <div
              key={item.skillId}
              className="space-y-0.5"
              data-testid={`skill-update-outdated-${item.skillId}`}
              data-source-kind={item.sourceKind}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="text-xs font-medium text-foreground">{item.skillId}</div>
                <span
                  className="study-shell-badge study-shell-badge--warning study-shell-badge--borderless text-2xs"
                  data-testid={`skill-outdated-badge-${item.skillId}`}
                  title={t('skills:management.update_outdated_hint')}
                >
                  {t('skills:management.update_outdated_badge')}
                </span>
              </div>
              <div className="font-mono text-2xs text-muted-foreground">
                {formatSkillUpdateDrift(item)}
              </div>
              <div className="truncate text-2xs text-muted-foreground/70">{item.sourceSummary}</div>
            </div>
          ))}
        </div>
        <p
          className="text-xs leading-relaxed text-warning"
          data-testid="skill-update-retrust-hint"
        >
          {t('skills:management.update_retrust_hint')}
        </p>
        <div className="flex items-center justify-end gap-2">
          <DsButton
            variant="ghost"
            size="sm"
            onClick={handleCancelUpdates}
            disabled={updating}
            className="lg:h-8 px-3 text-xs"
          >
            {t('common:actions.cancel')}
          </DsButton>
          <DsButton
            variant="primary"
            size="sm"
            onClick={() => void handleConfirmUpdates()}
            disabled={updating}
            className="lg:h-8 px-3 text-xs"
          >
            {updating ? t('skills:management.update_applying') : t('skills:management.update_apply')}
          </DsButton>
        </div>
      </InlineConfirmSection>
    );
  };

  // ========== 渲染 zip 导入装前确认（列表顶部内联横幅，非模态；扫描先行：分级可见后再安装） ==========
  const renderZipImportConfirm = () => {
    if (!zipConfirmOpen || !pendingZipConfirm) return null;
    const { scan, fileName, overwrite } = pendingZipConfirm;
    const riskLevel = RISK_BADGE_CLASSES[scan.risk_level] ? scan.risk_level : 'low';
    const isHighRisk = riskLevel === 'high';

    return (
      <InlineConfirmSection
        label={t('skills:management.import_confirm_title')}
        onCancel={() => {
          if (!zipInstalling) handleCancelZipInstall();
        }}
        className={cn(
          'mb-4 space-y-3 rounded-lg border p-3',
          isHighRisk
            ? 'border-destructive/35 bg-destructive/10'
            : 'border-border/60 bg-[color:var(--surface-muted)]',
        )}
      >
        <div className="text-ui font-medium text-foreground">
          {overwrite
            ? t('skills:management.import_confirm_overwrite_title')
            : t('skills:management.import_confirm_title')}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t('skills:management.import_confirm_source', { name: scan.skill_id, file: fileName })}
        </p>
        <div className="space-y-3">
          {/* 包扫描摘要：文件 / 脚本 / 兼容工具声明 / sha256 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="study-shell-badge inline-flex items-center gap-1 px-1.5 py-0.5 text-2xs">
              {t('skills:package.permission_files', { count: scan.files_extracted })}
            </span>
            <span className="study-shell-badge inline-flex items-center gap-1 px-1.5 py-0.5 text-2xs">
              {t('skills:management.import_scan_scripts', { count: scan.scripts_count })}
            </span>
            <span className="study-shell-badge inline-flex items-center gap-1 px-1.5 py-0.5 text-2xs">
              {t('skills:management.import_scan_tools', { count: scan.allowed_tools_count })}
            </span>
            {scan.package_sha256 && (
              <span className="study-shell-badge inline-flex items-center gap-1 px-1.5 py-0.5 font-mono text-2xs">
                sha256:{scan.package_sha256.slice(0, 12)}
              </span>
            )}
          </div>

          {scan.requires &&
            (scan.requires.bins.length > 0 ||
              scan.requires.env.length > 0 ||
              (scan.requires.python_packages?.length ?? 0) > 0) && (
            <div className="space-y-1">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground/70">
                {t('skills:management.requires_heading')}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {scan.requires.bins.map((bin) => (
                  <span
                    key={`bin-${bin.name}`}
                    className={cn(
                      'study-shell-badge inline-flex items-center gap-1 px-1.5 py-0.5 text-2xs',
                      !bin.found && 'study-shell-badge--warning',
                    )}
                  >
                    {t('skills:management.requires_bin', { name: bin.name })}
                    {!bin.found && (
                      <span className="text-warning">
                        {t('skills:management.requires_missing')}
                      </span>
                    )}
                  </span>
                ))}
                {scan.requires.env.map((env) => (
                  <span
                    key={`env-${env.name}`}
                    className={cn(
                      'study-shell-badge inline-flex items-center gap-1 px-1.5 py-0.5 font-mono text-2xs',
                      !env.set && 'study-shell-badge--warning',
                    )}
                  >
                    {t('skills:management.requires_env', { name: env.name })}
                    {!env.set && (
                      <span className="text-warning">
                        {t('skills:management.requires_missing')}
                      </span>
                    )}
                  </span>
                ))}
                {(scan.requires.python_packages ?? []).map((pkg) => (
                  <span
                    key={`py-${pkg.name}`}
                    className={cn(
                      'study-shell-badge inline-flex items-center gap-1 px-1.5 py-0.5 font-mono text-2xs',
                      !pkg.found && 'study-shell-badge--warning',
                    )}
                  >
                    {t('skills:management.requires_python_package', { name: pkg.name })}
                    {!pkg.found && (
                      <span className="text-warning">
                        {t('skills:management.requires_missing')}
                      </span>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* 风险分级 + 信号列表（只提示不拦截） */}
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">
                {t('skills:management.risk_heading')}
              </span>
              <span
                className={cn(
                  'rounded-full px-1.5 py-0.5 text-2xs font-medium',
                  RISK_BADGE_CLASSES[riskLevel]
                )}
              >
                {t(`skills:management.risk_${riskLevel}`, scan.risk_level)}
              </span>
            </div>
            {riskLevel !== 'low' && scan.risk_signals.length > 0 && (
              <ul className="space-y-0.5">
                {scan.risk_signals.map((signal) => (
                  <li key={signal} className="text-xs leading-relaxed text-muted-foreground">
                    · {t(`skills:management.risk_signal_${signal}`, signal)}
                  </li>
                ))}
              </ul>
            )}
            {isHighRisk && (
              <p className="text-xs leading-relaxed text-destructive">
                {t('skills:management.risk_high_warning')}
              </p>
            )}
            {overwrite && (
              <p className="text-xs leading-relaxed text-warning">
                {t('skills:management.import_confirm_overwrite_hint')}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2">
          <DsButton
            variant="ghost"
            size="sm"
            onClick={handleCancelZipInstall}
            disabled={zipInstalling}
            className="lg:h-8 px-3 text-xs"
          >
            {t('common:actions.cancel')}
          </DsButton>
          <DsButton
            variant={isHighRisk ? 'danger' : 'primary'}
            size="sm"
            onClick={() => void handleConfirmZipInstall()}
            disabled={zipInstalling}
            className="lg:h-8 px-3 text-xs"
          >
            {zipInstalling
              ? t('skills:tap.installing')
              : overwrite
                ? t('skills:management.import_confirm_overwrite_install')
                : t('skills:management.import_confirm_install')}
          </DsButton>
        </div>
      </InlineConfirmSection>
    );
  };

  // 删除确认留在发起操作的视图，取消或删除失败时保留编辑器、草稿以及窗口的未保存标记。
  const deleteConfirmation = skillToDelete && (
    <InlineConfirmSection
      label={t('skills:management.delete')}
      onCancel={handleCancelInlineDelete}
      className="mb-4 space-y-2.5 rounded-lg border border-destructive/35 bg-destructive/10 p-3"
    >
      <div className="flex items-center gap-2 text-ui font-medium text-foreground">
        <Warning size={16} className="text-destructive" />
        {t('skills:management.delete')}
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t('skills:management.delete_confirm', {
          name: getLocalizedSkillName(skillToDelete.id, skillToDelete.name, t),
        })}
      </p>
      <div className="border-l-2 border-destructive/30 pl-2 text-xs">
        <div className="flex items-center gap-2">
          <Trash size={14} className="flex-shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate font-medium">
            {getLocalizedSkillName(skillToDelete.id, skillToDelete.name, t)}
          </span>
          <span className="min-w-0 break-all text-2xs text-muted-foreground">({skillToDelete.id})</span>
        </div>
        {skillToDelete.description && (
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
            {getLocalizedSkillDescription(skillToDelete.id, skillToDelete.description, t)}
          </p>
        )}
      </div>
      <div className="flex items-center justify-end gap-2">
        <DsButton
          variant="ghost"
          size="sm"
          onClick={handleCancelInlineDelete}
          disabled={inlineDeleting}
          className="lg:h-8 px-3 text-xs"
        >
          {t('common:actions.cancel')}
        </DsButton>
        <DsButton
          variant="danger"
          size="sm"
          onClick={() => void handleInlineConfirmDelete()}
          disabled={inlineDeleting}
          className="lg:h-8 px-3 text-xs"
        >
          {inlineDeleting ? t('common:actions.deleting') : t('common:actions.delete')}
        </DsButton>
      </div>
    </InlineConfirmSection>
  );
  const editorDeleteConfirmation = editorOpen && deleteConfirmation ? {
    content: <div className="max-h-full overflow-y-auto p-4">{deleteConfirmation}</div>,
    onCancel: handleCancelInlineDelete,
  } : undefined;

  // ========== 列表顶部行内二次确认 ==========
  const renderInlineConfirms = () => {
    return (
      <>
        {!editorOpen && deleteConfirmation}
        {resetConfirmOpen && skillToReset && (
          <InlineConfirmSection
            label={t('skills:management.reset_confirm_title')}
            onCancel={() => {
              if (!resetting) handleCancelResetToDefault();
            }}
            className="mb-4 space-y-2.5 rounded-lg border border-warning/35 bg-warning/10 p-3"
          >
            <div className="flex items-center gap-2 text-ui font-medium text-foreground">
              <ArrowCounterClockwise size={16} className="text-warning" />
              {t('skills:management.reset_confirm_title')}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('skills:management.reset_confirm_desc', {
                name: getLocalizedSkillName(skillToReset.id, skillToReset.name, t),
              })}
            </p>
            <div className="flex items-center justify-end gap-2">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={handleCancelResetToDefault}
                disabled={resetting}
                className="lg:h-8 px-3 text-xs"
              >
                {t('common:actions.cancel')}
              </DsButton>
              <DsButton
                variant="primary"
                size="sm"
                onClick={() => void handleConfirmResetToDefault()}
                disabled={resetting}
                className="lg:h-8 px-3 text-xs"
              >
                {resetting
                  ? t('skills:management.resetting')
                  : t('skills:management.reset_confirm_action')}
              </DsButton>
            </div>
          </InlineConfirmSection>
        )}

        {importOverwriteOpen && pendingImport && (
          <InlineConfirmSection
            label={t('skills:management.import_overwrite_title')}
            onCancel={() => {
              if (!overwriting) handleCancelOverwrite();
            }}
            className="mb-4 space-y-2.5 rounded-lg border border-warning/35 bg-warning/10 p-3"
          >
            <div className="text-ui font-medium text-foreground">
              {t('skills:management.import_overwrite_title')}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('skills:management.import_overwrite_confirm', { name: pendingImport.skill.name })}
            </p>
            <div className="flex items-center justify-end gap-2">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={handleCancelOverwrite}
                disabled={overwriting}
                className="lg:h-8 px-3 text-xs"
              >
                {t('common:actions.cancel')}
              </DsButton>
              <DsButton
                variant="primary"
                size="sm"
                onClick={() => void handleConfirmOverwrite()}
                disabled={overwriting}
                className="lg:h-8 px-3 text-xs"
              >
                {t('skills:management.import_overwrite')}
              </DsButton>
            </div>
          </InlineConfirmSection>
        )}

        {zipOverwriteOpen && pendingZipImport && (
          <InlineConfirmSection
            label={t('skills:management.import_zip_overwrite_title')}
            onCancel={() => {
              if (!overwriting) handleCancelZipOverwrite();
            }}
            className="mb-4 space-y-2.5 rounded-lg border border-warning/35 bg-warning/10 p-3"
          >
            <div className="text-ui font-medium text-foreground">
              {t('skills:management.import_zip_overwrite_title')}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('skills:management.import_zip_overwrite_confirm', { name: pendingZipImport.name })}
            </p>
            <div className="flex items-center justify-end gap-2">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={handleCancelZipOverwrite}
                disabled={overwriting}
                className="lg:h-8 px-3 text-xs"
              >
                {t('common:actions.cancel')}
              </DsButton>
              <DsButton
                variant="primary"
                size="sm"
                onClick={() => void handleConfirmZipOverwrite()}
                disabled={overwriting}
                className="lg:h-8 px-3 text-xs"
              >
                {t('skills:management.import_overwrite')}
              </DsButton>
            </div>
          </InlineConfirmSection>
        )}
      </>
    );
  };

  // ========== 移动端布局 ==========
  if (isSmallScreen) {
    return (
      <div ref={pageRootRef} className={cn('skills-management-page study-shell-page absolute inset-0 flex flex-col overflow-hidden', className)}>
        <MobileSlidingLayout
          sidebar={
            // 本页无页内工具，抽屉只承载统一应用导航；
            // 不再渲染与顶栏标题重复的孤立分区标签
            <div aria-hidden className="h-0" />
          }
          rightPanel={renderRightPanel()}
          screenPosition={screenPosition}
          onScreenPositionChange={(next) => {
            // 手势从编辑器右屏滑回时，走编辑器的脏检查关闭入口：
            // 有未保存更改先二次确认，拒绝本次位置切换（不更新 state 即回弹），
            // 确认/无脏数据时由编辑器 onClose 收敛状态。与顶栏返回箭头同一条路径。
            if (editorOpen) {
              if (next !== 'right') editorRequestCloseRef.current?.();
              return;
            }
            if (next !== 'right') setScreenPosition(next);
          }}
          // 仅编辑器打开时允许手势滑入右屏：否则左滑会滑到一块空白面板（死胡同）
          rightPanelEnabled={editorOpen}
          showSidebarAppNavigation
          showContentOverlay
          enableGesture={true}
          threshold={0.3}
          className="flex-1"
        >
          {renderMainContent()}
        </MobileSlidingLayout>

        <SkillDetailPreview
          skill={previewSkill}
          open={Boolean(previewSkill) && !editorOpen}
          isDefault={Boolean(previewSkill && defaultSkillIds.includes(previewSkill.id))}
          onClose={() => setPreviewSkillId(null)}
          onEdit={(skill) => handleEdit(skill)}
          onToggleDefault={handleToggleDefault}
          onTrustChanged={() => {
            void reloadSkills().then(() => setRegistryVersion((v) => v + 1));
          }}
        />
      </div>
    );
  }

  // ========== 桌面端布局 ==========
  return (
    <LayoutGroup>
      <div ref={pageRootRef} className={cn('skills-management-page study-shell-page absolute inset-0 flex flex-col overflow-hidden', className)}>
        {renderMainContent()}

        {/* 只读详情预览抽屉：点击技能卡片先进入只读预览，显式点击「编辑」再进入编辑器 */}
        <SkillDetailPreview
          skill={previewSkill}
          open={Boolean(previewSkill) && !editorOpen}
          isDefault={Boolean(previewSkill && defaultSkillIds.includes(previewSkill.id))}
          onClose={() => setPreviewSkillId(null)}
          onEdit={(skill) => handleEdit(skill)}
          onToggleDefault={handleToggleDefault}
          onTrustChanged={() => {
            void reloadSkills().then(() => setRegistryVersion((v) => v + 1));
          }}
        />

        {/* 桌面端编辑器：页面容器内的内联全区编辑视图，不逃出 OS 窗口。 */}
        <SkillFullscreenEditor
          key={editingSkill ? `edit-${editingSkill.id}` : 'create'}
          open={editorOpen}
          onClose={closeEditor}
          draftRef={draftRef}
          positionRef={positionRef}
          onDirtyChange={onDirtyChange}
          saveState={saveState}
          deleteConfirmation={editorDeleteConfirmation}
          requestCloseRef={editorRequestCloseRef}
          skill={editingSkill ?? undefined}
          location={editorLocation}
          onSave={handleSave}
          onDelete={handleDelete}
          originRect={editOriginRect}
          theme={isDarkMode ? 'dark' : 'light'}
        />
      </div>
    </LayoutGroup>
  );
};

export default SkillsManagementPage;
