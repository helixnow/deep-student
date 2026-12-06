import React from 'react';
import { BaseEdge, EdgeProps, getStraightPath } from '@xyflow/react';
import {
  buildTreeEdgeInlineStyle,
  getEdgeEmphasis,
  getEdgeSpotlightDimmed,
  resolveTaperedStrokeWidth,
  withTreeEdgeStateClasses,
  type TreeEdgeVisualData,
} from './edgeEmphasis';
import './edges.css';

const StraightEdgeComponent: React.FC<EdgeProps> = ({
  sourceX,
  sourceY,
  targetX,
  targetY,
  id,
  data,
  markerEnd,
  markerStart,
  style,
}) => {
  const [edgePath] = getStraightPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
  });

  const edgeData = data as TreeEdgeVisualData | undefined;
  const emphasized = getEdgeEmphasis(data);
  const dimmedBySpotlight = getEdgeSpotlightDimmed(data);
  const hasTargetDepth =
    typeof edgeData?.targetDepth === 'number' && Number.isFinite(edgeData.targetDepth);
  const numericStyleWidth =
    typeof style?.strokeWidth === 'number' && Number.isFinite(style.strokeWidth)
      ? style.strokeWidth
      : undefined;
  const resolvedStrokeWidth = resolveTaperedStrokeWidth({
    baseWidth: numericStyleWidth ?? 1.5,
    targetDepth: edgeData?.targetDepth,
    tapered: edgeData?.tapered,
    emphasized,
  });

  return (
    <BaseEdge
      id={id}
      path={edgePath}
      markerEnd={markerEnd}
      markerStart={markerStart}
      interactionWidth={0}
      className={withTreeEdgeStateClasses(
        'straight-edge mm-tree-edge',
        emphasized,
        dimmedBySpotlight,
      )}
      style={buildTreeEdgeInlineStyle({
        resolvedStrokeWidth,
        hasTargetDepth,
        emphasized,
        dimmedBySpotlight,
        style,
        includeLineJoin: false,
      })}
    />
  );
};

export const StraightEdge = React.memo(StraightEdgeComponent);
StraightEdge.displayName = 'StraightEdge';
