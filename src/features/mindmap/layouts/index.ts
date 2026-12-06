/**
 * 布局模块统一导出和注册
 */

import { LayoutRegistry } from '../registry';
import type { ILayoutEngine, LayoutDirection } from '../registry/types';
import type { LayoutConfig, LayoutResult, MindMapNode } from '../types';
import { DEFAULT_LAYOUT_CONFIG } from '../constants';
import { applySpacingTierToConfig } from '../utils/layout/helpers';
import { TreeLayoutEngine } from './mindmap/TreeLayoutEngine';
import { BalancedLayoutEngine } from './mindmap/BalancedLayoutEngine';
import { LogicTreeLayoutEngine, LogicBalancedLayoutEngine } from './logic';
import { VerticalOrgChartEngine, HorizontalOrgChartEngine } from './orgchart';
import { TimelineLayoutEngine } from './timeline';
import { FishboneLayoutEngine } from './fishbone';
import { composeMixedSubtreeLayout } from './mixedSubtreeComposer';

/**
 * 为非树形宿主引擎实例透明挂载 spacingTier 幂等缩放与异构子结构合成能力（保持原型链 instanceof 不变）
 */
function enhanceRegisteredEngine<T extends ILayoutEngine>(engine: T): T {
  const rawCalculate = engine.calculate.bind(engine);
  engine.calculate = (
    root: MindMapNode,
    config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
    direction: LayoutDirection = engine.defaultDirection,
  ): LayoutResult => {
    const scaledConfig = applySpacingTierToConfig(config);
    const defaultBranchSide: 'left' | 'right' = direction === 'left' ? 'left' : 'right';
    const mixed = composeMixedSubtreeLayout({
      root,
      config: scaledConfig,
      defaultBranchSide,
      runHostLayout: (proxyRoot, macroConfig) => rawCalculate(proxyRoot, macroConfig, direction),
    });
    return mixed ?? rawCalculate(root, scaledConfig, direction);
  };
  return engine;
}

// 创建布局引擎实例
export const treeLayout = new TreeLayoutEngine();
export const balancedLayout = new BalancedLayoutEngine();
export const logicTreeLayout = new LogicTreeLayoutEngine();
export const logicBalancedLayout = new LogicBalancedLayoutEngine();

// 组织结构图布局引擎实例
export const verticalOrgChart = enhanceRegisteredEngine(new VerticalOrgChartEngine());
export const horizontalOrgChart = enhanceRegisteredEngine(new HorizontalOrgChartEngine());

// 时间轴布局引擎实例
export const timelineLayout = enhanceRegisteredEngine(new TimelineLayoutEngine());

// 因果鱼骨图布局引擎实例
export const fishboneLayout = enhanceRegisteredEngine(new FishboneLayoutEngine());

/**
 * 注册内置布局引擎
 * 
 * 在应用启动时调用此函数以注册所有内置布局引擎
 */
export function registerBuiltinLayouts(): void {
  // 思维导图布局
  LayoutRegistry.register(treeLayout);
  LayoutRegistry.register(balancedLayout);
  
  // 逻辑图布局
  LayoutRegistry.register(logicTreeLayout);
  LayoutRegistry.register(logicBalancedLayout);
  
  // 组织结构图布局
  LayoutRegistry.register(verticalOrgChart);
  LayoutRegistry.register(horizontalOrgChart);

  // 时间轴布局
  LayoutRegistry.register(timelineLayout);

  // 因果鱼骨图布局
  LayoutRegistry.register(fishboneLayout);
}

// 导出基类
export * from './base';

// 导出思维导图布局
export * from './mindmap';

// 导出逻辑图布局
export * from './logic';

// 导出组织结构图布局
export * from './orgchart';

// 导出时间轴布局
export * from './timeline';

// 导出因果鱼骨图布局与边组件
export * from './fishbone';
export * from './mixedSubtreeComposer';
