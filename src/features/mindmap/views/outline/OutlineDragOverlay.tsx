import React from 'react';
import { useTranslation } from 'react-i18next';
import type { MindMapNode } from '../../types';

export interface OutlineDragOverlayContentProps {
  node: MindMapNode;
  /** 包括被拖动的根和所有随行后代。 */
  dragCount?: number;
}

export const OutlineDragOverlayContent = React.memo(function OutlineDragOverlayContent({
  node,
  dragCount = 1,
}: OutlineDragOverlayContentProps) {
  const { t } = useTranslation('mindmap');
  return (
    <div className="drag-overlay-item outline-drag-preview">
      <span className="truncate font-medium">{node.text || t('outline.unnamedNode')}</span>
      {dragCount > 1 && (
        <span className="outline-drag-count-badge">
          {t('outline.subtreeItemCount', { count: dragCount, defaultValue: '{{count}} 项' })}
        </span>
      )}
    </div>
  );
});
