/**
 * 类型定义聚合导出
 * 
 * 从主类型文件重新导出所有类型
 */

export type {
  // 视图与渲染密度类型
  MindMapViewType,
  SubtreeStructureClass,
  SpacingTier,
  AssociationArrowMode,
  BlankRange,
  MindMapNodeRef,

  // 节点类型
  NodeId,
  NodeStyle,
  MindMapNodeStyle,
  MindMapImage,
  ExcerptIntakeMode,
  MindMapExcerptSlotKind,
  MindMapExcerptSlot,
  MindMapStagingExcerpt,
  MindMapSummaryBrace,
  MindMapNode,
  CreateNodeParams,
  UpdateNodeParams,
  NodePath,
  NodeWithParent,

  // 文档与关联线类型
  MindMapMeta,
  MindMapSheetMeta,
  DocumentMeta,
  AssociationStyle,
  MindMapAssociation,
  MindMapDocument,
  DocumentSettings,
  CreateDocumentParams,

  // 布局与渲染配置类型
  LayoutDirection,
  LayoutCategory,
  EdgeType,
  LayoutType,
  LayoutConfig,
  MindMapRenderConfig,
  PresetConfig,
  LayoutNode,
  LayoutResult,
  SubtreeSize,
  LayoutOptions,
  
  // 主题类型
  ThemeId,
  ThemeColors,
  NodeTheme,
  EdgeTheme,
  Theme,
  
  // 事件类型
  DropPosition,
  DragEventData,
  DropEventData,
  SelectionEvent,
  EditEvent,
  NodeActionType,
  NodeActionEvent,
  HistoryEntry,
  
  // VFS 类型
  VfsMindMap,
  CreateMindMapParams,
  UpdateMindMapParams,
} from '../types';
