import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FileArrowUp,
  FileText,
  MagnifyingGlass,
  Robot,
  TreeStructure,
} from '@phosphor-icons/react';
import type { DstuNode } from '@/dstu';
import { NotesChromeSlotVisibleContext } from '@/features/notes/notesChromeSlot';
import { DsButton } from '@/components/ui/DsButton';
import { isMacOS } from '@/utils/platform';
import {
  getTabSaveState,
  type NoteBreadcrumbItem,
  type SaveState,
  type WorkspacePaneId,
  type WorkspaceTab,
} from '../workspaceTreeModel';
import { ResourceGlyph } from '../tree/TreeRow';

// 笔记编辑器宿主懒加载：UnifiedAppPanel 级联拉入 Milkdown/Crepe/CodeMirror/KaTeX，
// 空工作区或仅展示导图标签时按需加载，避免拖入首屏启动 chunk。
const UnifiedAppPanel = React.lazy(
  () => import('@/features/learning-hub/apps/UnifiedAppPanel'),
);

// 导图视图懒加载：@xyflow/react 体积大，只有导图标签页真正展示时才拉取，
// 避免拖入 Notes 窗口启动 chunk（加载态用下方轻量占位）
const MindMapContentView = React.lazy(() =>
  import('@/features/mindmap/MindMapContentView').then((module) => ({
    default: module.MindMapContentView,
  })),
);

/** 导图 pane 懒加载占位：与文档树加载骨架同款脉冲条 */
const MindMapPaneFallback: React.FC = () => (
  <div className="notes-mindmap-loading" aria-hidden="true">
    <i /><i /><i />
  </div>
);

export interface WorkspacePaneProps {
  paneId: WorkspacePaneId;
  tabs: WorkspaceTab[];
  activeKey: string | null;
  windowId: string;
  workspaceActive: boolean;
  onActivate: (key: string) => void;
  onTitleChange: (key: string, title: string) => void;
  mindmapHandles?: Map<string, React.ComponentRef<typeof MindMapContentView>>;
  onSaveStateChange: (key: string, state: SaveState) => void;
  onCreateNote?: () => void;
  onCreateMindmap?: () => void;
  onOpenSearch?: () => void;
  onImport?: () => void;
  onAskAgent?: () => void;
  recentResources?: readonly DstuNode[];
  onOpenRecent?: (node: DstuNode) => void;
  getNoteBreadcrumbs?: (noteId: string, title: string) => readonly NoteBreadcrumbItem[];
  onNoteBreadcrumbClick?: (item: NoteBreadcrumbItem) => void;
  suppressFloatingToc?: boolean;
}

export const WorkspacePane: React.FC<WorkspacePaneProps> = ({
  paneId,
  tabs,
  activeKey,
  windowId,
  workspaceActive,
  onActivate,
  onTitleChange,
  onSaveStateChange,
  mindmapHandles,
  onCreateNote,
  onCreateMindmap,
  onOpenSearch,
  onImport,
  onAskAgent,
  recentResources,
  onOpenRecent,
  getNoteBreadcrumbs,
  onNoteBreadcrumbClick,
  suppressFloatingToc = false,
}) => {
  const { t } = useTranslation(['workbench', 'notes']);
  const active = tabs.find((tab) => tab.key === activeKey) ?? null;
  const modKey = isMacOS() ? '⌘' : 'Ctrl+';
  // 只挂载当前 + 最近 1 个标签的完整编辑器：后台标签不再用 hidden 常驻整份 Crepe，
  // 显著压低窗口 DOM 规模（拖窗每帧税 ∝ 节点数）。内容已由 DSTU/脏标记持久化。
  const [mountedKeys, setMountedKeys] = useState<string[]>(() => (activeKey ? [activeKey] : []));
  useEffect(() => {
    if (!activeKey) return;
    setMountedKeys((prev) => {
      const next = [activeKey, ...prev.filter((key) => key !== activeKey)];
      const tabByKey = new Map(tabs.map((tab) => [tab.key, tab]));
      // C3：脏/保存中的标签豁免淘汰，未持久化的草稿必须保留编辑器。
      const keep: string[] = [];
      for (const key of next) {
        const tab = tabByKey.get(key);
        if (tab && (keep.length < 2 || getTabSaveState(tab, windowId) !== 'saved')) keep.push(key);
      }
      return keep;
    });
  }, [activeKey, tabs, windowId]);

  return (
    <section
      className="notes-workspace-pane"
      data-notes-pane={paneId}
      data-focused={workspaceActive ? 'true' : 'false'}
      data-resource-type={active?.type}
      data-resource-id={active?.id}
      role="region"
      aria-label={paneId === 'main'
        ? t('notesWorkspace.panes.main', 'Main editor')
        : t('notesWorkspace.panes.right', 'Right editor')}
      onPointerDown={() => active && onActivate(active.key)}
    >
      {!active && (
        <div className="nes-empty-pane notes-empty-pane" data-nes-empty-pane>
          <div className="nes-empty-pane__inner ui-zoom-fade-in">
            <div className="nes-empty-pane__actions" role="group" aria-label={t('workbench:notesWorkspace.empty.paneTitle')}>
              {onCreateNote && (
                <DsButton variant="ghost" size="sm" className="nes-launch-row" onClick={onCreateNote}>
                  <FileText size={17} aria-hidden />
                  {t('workbench:notesWorkspace.empty.paneNewNote')}
                  <kbd aria-hidden>{modKey}N</kbd>
                </DsButton>
              )}
              {onCreateMindmap && (
                <DsButton variant="ghost" size="sm" className="nes-launch-row" onClick={onCreateMindmap}>
                  <TreeStructure size={17} aria-hidden />
                  {t('notes:workspace.emptyNewMindmap')}
                </DsButton>
              )}
              {onOpenSearch && (
                <DsButton variant="ghost" size="sm" className="nes-launch-row" onClick={onOpenSearch}>
                  <MagnifyingGlass size={17} aria-hidden />
                  {t('workbench:notesWorkspace.empty.paneOpenSearch')}
                  <kbd aria-hidden>{modKey}P</kbd>
                </DsButton>
              )}
              {onImport && (
                <DsButton variant="ghost" size="sm" className="nes-launch-row" onClick={onImport}>
                  <FileArrowUp size={17} aria-hidden />
                  {t('workbench:notesWorkspace.empty.paneImport', 'Import notes')}
                </DsButton>
              )}
              {onAskAgent && (
                <DsButton variant="ghost" size="sm" className="nes-launch-row" onClick={onAskAgent}>
                  <Robot size={17} aria-hidden />
                  {t('workbench:notesWorkspace.empty.paneAskAgent', 'Ask Agent')}
                </DsButton>
              )}
            </div>
            {recentResources && recentResources.length > 0 && onOpenRecent && (
              <div className="nes-recents" data-testid="notes-empty-recents">
                <p className="px-2 pb-1 text-xs font-medium text-muted-foreground">
                  {t('notes:workspace.recentSectionTitle')}
                </p>
                {recentResources.map((node) => (
                  <DsButton
                    key={`${node.type}:${node.id}`}
                    variant="ghost"
                    size="sm"
                    title={node.name}
                    className="nes-launch-row"
                    onClick={() => onOpenRecent(node)}
                  >
                    <ResourceGlyph type={node.type === 'mindmap' ? 'mindmap' : 'note'} id={node.id} size={17} />
                    <span className="min-w-0 truncate">{node.name}</span>
                  </DsButton>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {tabs
        .filter((tab) => tab.key === activeKey || mountedKeys.includes(tab.key))
        .map((tab) => {
          const visible = tab.key === activeKey;
          const editorProps = {
            resourceId: tab.id,
            isActive: workspaceActive && visible,
            focusOnActive: workspaceActive && visible,
            onTitleChange: (title: string) => onTitleChange(tab.key, title),
            onSaveStateChange: (state: SaveState) => onSaveStateChange(tab.key, state),
            className: 'h-full',
          };
          return (
            <div className="notes-document-host" hidden={!visible} key={tab.key}>
              <React.Suspense fallback={<MindMapPaneFallback />}>
                {tab.type === 'note' ? (
                  <NotesChromeSlotVisibleContext.Provider value={visible}>
                    <UnifiedAppPanel
                      {...editorProps}
                      type="note"
                      dstuPath={`/${tab.id}`}
                      strictType
                      hostWindowId={windowId}
                      propertiesPanelDisabled
                      noteBreadcrumbs={getNoteBreadcrumbs?.(tab.id, tab.title)}
                      onNoteBreadcrumbClick={onNoteBreadcrumbClick}
                      suppressFloatingToc={suppressFloatingToc}
                    />
                  </NotesChromeSlotVisibleContext.Provider>
                ) : (
                  <MindMapContentView
                    {...editorProps}
                    storeInstanceId={`${windowId}:${tab.key}`}
                    ref={(handle) => {
                      if (handle) mindmapHandles?.set(tab.key, handle);
                      else mindmapHandles?.delete(tab.key);
                    }}
                  />
                )}
              </React.Suspense>
            </div>
          );
        })}
    </section>
  );
};
