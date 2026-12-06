/**
 * 注册表类型定义
 */

import type { MindMapNode, LayoutConfig, LayoutResult, NodeStyle } from '../types';

// ============================================================================
// 布局引擎类型
// ============================================================================

/** 布局类别 */
export type LayoutCategory = 'mindmap' | 'logic' | 'orgchart' | 'fishbone' | 'custom';

/** 布局方向 */
export type LayoutDirection = 'left' | 'right' | 'both' | 'up' | 'down' | 'radial';

/**
 * 带截断元信息的布局边界（布局相关新增）
 *
 * 树深度超过 MAX_TREE_DEPTH 时，引擎除 console.warn 外还会在返回的
 * bounds 上标记 truncated: true，供上层（画布/toast）感知并提示用户
 * 「部分深层节点未被布局」。字段为可选扩展，不破坏 LayoutResult 契约；
 * 消费方按 `(result.bounds as LayoutBoundsWithMeta).truncated` 读取。
 */
export interface LayoutBoundsWithMeta {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  /** 深度超限截断标记（未截断时缺省/undefined） */
  truncated?: boolean;
}

/**
 * 布局引擎接口
 */
export interface ILayoutEngine {
  /** 唯一标识 */
  id: string;
  /** 中文名称 */
  name: string;
  /** 英文名称 */
  nameEn: string;
  /** 描述 */
  description: string;
  /** 布局类别 */
  category: LayoutCategory;
  /** 支持的方向 */
  directions: LayoutDirection[];
  /** 默认方向 */
  defaultDirection: LayoutDirection;
  
  /**
   * 自定义节点组件（可选）
   * 用于覆盖或扩展默认节点类型
   */
  customNodeTypes?: Record<string, React.ComponentType<any>>;
  
  /**
   * 自定义边组件（可选）
   * 用于覆盖或扩展默认边类型
   */
  customEdgeTypes?: Record<string, React.ComponentType<any>>;

  /**
   * 计算布局
   * @param root 根节点
   * @param config 布局配置
   * @param direction 布局方向
   * @returns 布局结果
   */
  calculate(
    root: MindMapNode,
    config: LayoutConfig,
    direction: LayoutDirection
  ): LayoutResult;
}

/**
 * 布局引擎注册信息
 */
export interface LayoutEngineInfo {
  id: string;
  name: string;
  nameEn: string;
  description: string;
  category: LayoutCategory;
  directions: LayoutDirection[];
  defaultDirection: LayoutDirection;
}

// ============================================================================
// 组件注册表类型
// ============================================================================

/** 边类型 */
export type EdgeType = 'curved' | 'straight' | 'step' | 'smoothstep' | 'bezier' | 'orthogonal';

/** 预设分类 */
export type PresetCategory = 'mindmap' | 'logic' | 'orgchart' | 'custom';

/**
 * 节点组件配置
 */
export interface INodeComponentConfig {
  /** 唯一标识 */
  id: string;
  /** 显示名称 */
  name: string;
  /** 描述 */
  description?: string;
  /** React 组件 */
  component: React.ComponentType<any>;
}

/**
 * 边组件配置
 */
export interface IEdgeComponentConfig {
  /** 唯一标识 */
  id: string;
  /** 显示名称 */
  name: string;
  /** 边类型 */
  type: EdgeType;
  /** 描述 */
  description?: string;
  /** React 组件 */
  component: React.ComponentType<any>;
}

// ============================================================================
// 样式注册表类型
// ============================================================================

/**
 * 节点级别样式配置
 */
export interface INodeLevelStyle {
  /** 背景色或渐变 */
  background: string;
  /** 前景色（文字颜色） */
  foreground: string;
  /** 边框样式 */
  border: string;
  /** 圆角大小 */
  borderRadius: number;
  /** 字体大小 */
  fontSize: number;
  /** 字体粗细 */
  fontWeight?: string;
  /** 内边距 */
  padding: string;
  /** 阴影 */
  shadow?: string;
}

/**
 * 主题节点样式配置
 */
export interface IThemeNodeStyle {
  /** 根节点样式 */
  root: INodeLevelStyle;
  /** 分支节点样式 */
  branch: INodeLevelStyle;
  /** 叶子节点样式 */
  leaf: INodeLevelStyle;
}

/**
 * 主题边样式配置
 */
export interface IThemeEdgeStyle {
  /** 边类型 */
  type: EdgeType;
  /** 边颜色 */
  stroke: string;
  /** 激活/焦点路径边颜色（可选，缺省回退 --mm-primary） */
  strokeActive?: string;
  /** 边宽度 */
  strokeWidth: number;
  /** 虚线样式 */
  strokeDasharray?: string;
}

/**
 * 主题画布样式配置
 */
export interface IThemeCanvasStyle {
  /** 背景色 */
  background: string;
  /** 网格颜色 */
  gridColor?: string;
}

/**
 * 样式主题配置
 */
export interface IStyleTheme {
  /** 唯一标识 */
  id: string;
  /** 显示名称 */
  name: string;
  /** 英文名称 */
  nameEn?: string;
  /** 描述 */
  description?: string;
  /** 是否在主题选择列表中隐藏（暗色变体自动解析，无需用户手动选择） */
  hidden?: boolean;
  /** 节点样式（新版详细配置） */
  node?: IThemeNodeStyle;
  /** 边样式（新版详细配置） */
  edge?: IThemeEdgeStyle;
  /** 画布样式（新版详细配置） */
  canvas?: IThemeCanvasStyle;
  /** 彩虹分支色板（供缩略图与主题色阶使用） */
  palette?: string[];
  /** 是否在主画布激活低饱和矿物彩虹分支色（true 时使用 constants/colors.ts 的 getBranchColor） */
  useBranchPalette?: boolean;
  /** @deprecated 使用 node 代替 */
  nodeStyle?: Partial<NodeStyle>;
  /** @deprecated 使用 edge 代替 */
  edgeStyle?: {
    stroke?: string;
    strokeWidth?: number;
    strokeDasharray?: string;
  };
  /** @deprecated 使用 canvas 代替 */
  canvasStyle?: {
    background?: string;
    gridColor?: string;
  };
}

// ============================================================================
// 预设注册表类型
// ============================================================================

/**
 * 预设组合配置
 */
export interface IPreset {
  /** 唯一标识 */
  id: string;
  /** 显示名称 */
  name: string;
  /** 英文名称 */
  nameEn?: string;
  /** 描述 */
  description?: string;
  /** 预设分类 */
  category: PresetCategory;
  /** 布局引擎 ID */
  layoutId: string;
  /** 布局方向 */
  layoutDirection: LayoutDirection;
  /** 样式主题 ID */
  styleId?: string;
  /** 边类型 */
  edgeType?: EdgeType;
  /** 是否锁定（内置预设不可删除） */
  locked?: boolean;
  /** 预览图片 URL */
  previewImage?: string;
}
