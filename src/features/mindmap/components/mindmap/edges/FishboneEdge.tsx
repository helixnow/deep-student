import React from 'react';
import { BaseEdge, type EdgeProps } from '@xyflow/react';
import {
  buildFishboneEdgePath,
  type FishboneEdgeData,
} from '../../../layouts/fishbone/FishboneLayoutEngine';
import {
  emphasizedEdgeStyle,
  getEdgeEmphasis,
  withEmphasisClass,
} from './edgeEmphasis';
import './edges.css';

const FishboneEdgeComponent: React.FC<EdgeProps> = ({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
  markerStart,
  markerEnd,
  style,
}) => {
  const edgeData = data as FishboneEdgeData | undefined;
  const emphasized = getEdgeEmphasis(data);
  const isMainRib = edgeData?.boneRole === 'main-rib';
  const path = buildFishboneEdgePath(
    sourceX,
    sourceY,
    targetX,
    targetY,
    edgeData ? { ...edgeData, emphasized } : undefined,
  );

  return React.createElement(BaseEdge, {
    id,
    path,
    markerStart,
    markerEnd,
    interactionWidth: 0,
    className: withEmphasisClass('fishbone-edge mm-tree-edge', emphasized),
    style: {
      strokeWidth: isMainRib ? 2 : 1.5,
      stroke: 'var(--mm-edge)',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      fill: 'none',
      ...style,
      ...emphasizedEdgeStyle(emphasized),
    },
  });
};

export const FishboneEdge = React.memo(FishboneEdgeComponent);
FishboneEdge.displayName = 'FishboneEdge';
