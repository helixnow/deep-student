import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DstuNode } from '@/dstu';
import { getMemoryConfig } from '@/api/memoryApi';
import { attachmentConfigApi } from '@/api/attachmentConfigApi';
import {
  ATTACHMENT_FOLDER_LABEL_KEY,
  ATTACHMENT_ROOT_DEFAULT_TITLE,
  getMemoryFolderLabelKey,
  isPathInMemoryRoot,
  localizeMemoryBreadcrumbs,
  localizeMemoryFolderTitle,
  type MemoryRootRef,
} from '../memoryFolderLabels';
import type { QuickAccessType } from '../stores/finderStore';
import type { EffectiveFinderPath, SidebarT } from './sidebarConstants';

/** 记忆根文件夹跟踪 + 记忆系统文件夹的显示层本地化 */
export function useMemoryFolderDisplay({
  effectivePath,
  baseQuickAccessType,
  t,
}: {
  effectivePath: EffectiveFinderPath;
  baseQuickAccessType: QuickAccessType | null;
  t: SidebarT;
}) {
  // ★ 记忆系统改造：跟踪记忆根文件夹 ID，用于高亮侧边栏
  // 在组件挂载和 viewKind 变化时刷新（用户可能通过 MemoryView 设置了根文件夹后返回）
  const [memoryRootFolderId, setMemoryRootFolderId] = useState<string | null>(null);
  const [attachmentRootFolderId, setAttachmentRootFolderId] = useState<string | null>(null);
  const refreshMemoryRootFolderId = useCallback(() => {
    getMemoryConfig().then(c => setMemoryRootFolderId(c.memoryRootFolderId)).catch(() => {});
    attachmentConfigApi.getConfig().then(c => setAttachmentRootFolderId(c.attachmentRootFolderId)).catch(() => undefined);
  }, []);
  useEffect(() => { refreshMemoryRootFolderId(); }, [refreshMemoryRootFolderId, effectivePath.viewKind]);

  // 判断当前是否在记忆文件夹内（检查面包屑中是否包含记忆根文件夹）
  const isInMemoryFolder = memoryRootFolderId != null && (
    effectivePath.folderId === memoryRootFolderId ||
    effectivePath.breadcrumbs?.some(b => b.id === memoryRootFolderId)
  );
  const currentQuickAccessType = isInMemoryFolder ? 'memory' as QuickAccessType : baseQuickAccessType;

  // 记忆系统文件夹（记忆/经历/学科状态…）存储名为中文且被智能体工具按路径寻址，
  // 仅在显示层按界面语言本地化；重命名仍编辑存储名
  const memoryRoot = useMemo<MemoryRootRef | null>(
    () => (memoryRootFolderId ? { id: memoryRootFolderId } : null),
    [memoryRootFolderId],
  );
  const displayBreadcrumbs = useMemo(() => {
    const base = localizeMemoryBreadcrumbs(effectivePath.breadcrumbs, memoryRoot, t);
    if (!base || base.length === 0) return base;
    let changed = false;
    const mapped = base.map((crumb, idx) => {
      const isAttachmentRoot =
        crumb.name.trim() === ATTACHMENT_ROOT_DEFAULT_TITLE &&
        (attachmentRootFolderId != null ? crumb.id === attachmentRootFolderId : idx === 0);
      if (!isAttachmentRoot) return crumb;
      const localized = t(ATTACHMENT_FOLDER_LABEL_KEY, { defaultValue: crumb.name });
      if (localized === crumb.name) return crumb;
      changed = true;
      return { ...crumb, name: localized };
    });
    return changed ? mapped : base;
  }, [attachmentRootFolderId, effectivePath.breadcrumbs, memoryRoot, t]);
  const getItemDisplayName = useCallback((item: DstuNode): string | undefined => {
    if (item.type !== 'folder') return undefined;
    if (
      item.name.trim() === ATTACHMENT_ROOT_DEFAULT_TITLE &&
      (attachmentRootFolderId != null
        ? item.id === attachmentRootFolderId
        : item.path === `/${ATTACHMENT_ROOT_DEFAULT_TITLE}`)
    ) {
      return t(ATTACHMENT_FOLDER_LABEL_KEY, { defaultValue: item.name });
    }
    if (!getMemoryFolderLabelKey(item.name)) return undefined;
    const inMemory = isInMemoryFolder
      || (memoryRootFolderId != null && item.id === memoryRootFolderId)
      || isPathInMemoryRoot(item.path, memoryRoot);
    return inMemory ? localizeMemoryFolderTitle(item.name, t) : undefined;
  }, [attachmentRootFolderId, isInMemoryFolder, memoryRoot, memoryRootFolderId, t]);
  return { isInMemoryFolder, currentQuickAccessType, displayBreadcrumbs, getItemDisplayName };
}
