/**
 * mindmapStore slice：布局/样式/边类型、实测高度、预设、渲染配置与 ReactFlow 实例注册。
 */

import type { LayoutDirection, EdgeType, SpacingTier, MindMapRenderConfig } from '../../types';
import { PresetRegistry } from '../../registry';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { normalizeStyleId } from '../mindmapStoreHelpers';
import type { MindMapStoreState } from '../mindmapStoreTypes';
import { syncMindMapAnchorEdges } from '../../utils/excerptIngest';
import type { MindMapSliceCreator } from '../mindmapStoreRuntime';

export function normalizeSpacingTier(tier: unknown): SpacingTier {
  return tier === 'compact' || tier === 'default' || tier === 'spacious' ? tier : 'default';
}

function syncDocumentMetaRenderConfig(state: MindMapStoreState): void {
  if (!state.document.meta) {
    state.document.meta = { createdAt: new Date().toISOString() };
  }
  state.document.meta.renderConfig = {
    layoutId: state.layoutId,
    direction: state.layoutDirection,
    styleId: state.styleId,
    edgeType: state.edgeType,
    spacingTier: state.spacingTier,
    taperedEdges: state.taperedEdges,
    layoutConfig: {
      ...DEFAULT_LAYOUT_CONFIG,
      direction: state.layoutDirection,
      spacingTier: state.spacingTier,
    },
  };
}

export const createRenderConfigSlice: MindMapSliceCreator<
  | 'setLayoutId'
  | 'setLayoutDirection'
  | 'setStyleId'
  | 'setEdgeType'
  | 'setSpacingTier'
  | 'setTaperedEdges'
  | 'setSpotlightMode'
  | 'setMeasuredNodeHeight'
  | 'applyPreset'
  | 'getRenderConfig'
  | 'setReactFlowGetter'
> = (set, get, rt) => {
  const { measuredHeightsQueue, flushMeasuredNodeHeights, applyRenderConfigChange } = rt;

  return {
    // 设置布局
    // D1：布局/样式变更需要标脏并触发保存，否则「只改主题/方向后切走」会丢失渲染配置
    setLayoutId: (layoutId: string) => {
      if (get().layoutId === layoutId) return;
      applyRenderConfigChange((state) => {
        state.layoutId = layoutId;
        syncDocumentMetaRenderConfig(state);
      });
    },

    // 设置布局方向
    setLayoutDirection: (direction: LayoutDirection) => {
      if (get().layoutDirection === direction) return;
      applyRenderConfigChange((state) => {
        state.layoutDirection = direction;
        syncDocumentMetaRenderConfig(state);
      });
    },

    // 设置样式主题
    setStyleId: (styleId: string) => {
      const normalizedStyleId = normalizeStyleId(styleId);
      if (get().styleId === normalizedStyleId) return;
      applyRenderConfigChange((state) => {
        state.styleId = normalizedStyleId;
        syncDocumentMetaRenderConfig(state);
      });
      const after = get();
      syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
    },

    // 设置边类型
    setEdgeType: (edgeType: EdgeType) => {
      if (get().edgeType === edgeType) return;
      applyRenderConfigChange((state) => {
        state.edgeType = edgeType;
        syncDocumentMetaRenderConfig(state);
      });
    },

    // 设置间距密度档位（随 renderConfig 持久化）
    setSpacingTier: (tier: SpacingTier) => {
      const normalizedTier = normalizeSpacingTier(tier);
      const s = get();
      if (
        s.spacingTier === normalizedTier &&
        s.document.meta?.renderConfig?.spacingTier === normalizedTier
      ) {
        return;
      }
      applyRenderConfigChange((state) => {
        state.spacingTier = normalizedTier;
        syncDocumentMetaRenderConfig(state);
      });
    },

    // 设置层级连线粗细渐缩开关（随 renderConfig 持久化）
    setTaperedEdges: (enabled: boolean) => {
      const nextEnabled = Boolean(enabled);
      const s = get();
      if (
        s.taperedEdges === nextEnabled &&
        s.document.meta?.renderConfig?.taperedEdges === nextEnabled
      ) {
        return;
      }
      applyRenderConfigChange((state) => {
        state.taperedEdges = nextEnabled;
        syncDocumentMetaRenderConfig(state);
      });
    },

    // 设置聚光灯专注模式（纯 UI 会话状态，不标脏、不持久化）
    setSpotlightMode: (enabled: boolean) => {
      const nextEnabled = Boolean(enabled);
      if (get().spotlightMode === nextEnabled) return;
      set((state) => {
        state.spotlightMode = nextEnabled;
      });
    },

    // 记录节点实测高度
    setMeasuredNodeHeight: (nodeId: string, height: number) => {
      if (!nodeId || !Number.isFinite(height) || height <= 0) {
        return;
      }
      measuredHeightsQueue.set(nodeId, height);
      const now = Date.now();
      if (rt.measuredFirstQueuedAt === null) {
        rt.measuredFirstQueuedAt = now;
      }
      const burst =
        measuredHeightsQueue.size > 30 || Object.keys(get().measuredNodeHeights).length > 80;
      if (rt.measuredFlushTimer) {
        if (!burst || now - rt.measuredFirstQueuedAt >= 250) {
          return;
        }
        clearTimeout(rt.measuredFlushTimer);
      }
      const delayMs = burst ? 100 : 16;
      rt.measuredFlushTimer = setTimeout(() => {
        rt.measuredFlushTimer = null;
        flushMeasuredNodeHeights();
      }, delayMs);
    },

    // 应用预设（D1：同 setLayoutId，需持久化渲染配置）
    applyPreset: (presetId: string) => {
      const preset = PresetRegistry.get(presetId);
      if (!preset) return;
      const s = get();
      const nextStyleId = preset.styleId || 'default';
      const nextEdgeType = (preset.edgeType || 'bezier') as EdgeType;
      if (
        s.layoutId === preset.layoutId &&
        s.layoutDirection === preset.layoutDirection &&
        s.styleId === nextStyleId &&
        s.edgeType === nextEdgeType
      ) {
        return;
      }
      applyRenderConfigChange((state) => {
        state.layoutId = preset.layoutId;
        state.layoutDirection = preset.layoutDirection as LayoutDirection;
        state.styleId = nextStyleId;
        state.edgeType = nextEdgeType;
        syncDocumentMetaRenderConfig(state);
      });
      const after = get();
      syncMindMapAnchorEdges(after.mindmapId, after.document.root, { styleId: after.styleId });
    },

    // 获取当前渲染配置
    getRenderConfig: (): MindMapRenderConfig => {
      const state = get();
      return {
        layoutId: state.layoutId,
        direction: state.layoutDirection,
        styleId: state.styleId,
        edgeType: state.edgeType,
        spacingTier: state.spacingTier,
        taperedEdges: state.taperedEdges,
        layoutConfig: {
          ...DEFAULT_LAYOUT_CONFIG,
          direction: state.layoutDirection,
          spacingTier: state.spacingTier,
        },
      };
    },

    // 注册 ReactFlow 实例（用于图片导出）
    setReactFlowGetter: (getter) => {
      set((state) => {
        state._reactFlowGetter = getter as typeof state._reactFlowGetter;
      });
    },
  };
};
