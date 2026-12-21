import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useOnViewportChange, useReactFlow, useViewportStore, type Node } from '@xyflow/react';
import { CaretRight, Crosshair, MapPin } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import {
  queryVisibleSubtreeNodeIds, viewportTransformToWorldAABB, type SubtreeSpatialIndex,
} from '../../utils/layout/subtreeCulling';
import { TOUCH_READING_MIN_ZOOM } from './hooks/touchReadingViewport';
import './touch-location-bar.css';

interface Props {
  index: SubtreeSpatialIndex;
  nodes: ReadonlyMap<string, Node>;
  parents: ReadonlyMap<string, string>;
  selectedId?: string;
  onLocate: (node: Node) => void;
}

/** 随阅读位置显示最近两级上文。视口移动不订阅 transform，避免逐帧更新路径。 */
export const TouchLocationBar = React.memo(function TouchLocationBar({
  index, nodes, parents, selectedId, onLocate,
}: Props) {
  const { t } = useTranslation('mindmap');
  const { getViewport, setCenter } = useReactFlow();
  const width = useViewportStore(s => s.width);
  const height = useViewportStore(s => s.height);
  const [topicId, setTopicId] = useState(index.root?.id);
  const timer = useRef<number | undefined>(undefined);
  const update = useCallback(() => {
    const viewport = getViewport();
    const bounds = viewportTransformToWorldAABB(viewport, width, height);
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    let nearest = index.root?.id;
    let distance = Infinity;
    // 缩到整图时只保留回根入口，不展开索引中成千上万个可见小点。
    if (width && height && viewport.zoom >= TOUCH_READING_MIN_ZOOM) {
      for (const id of queryVisibleSubtreeNodeIds(index, bounds)) {
        const box = index.nodeById.get(id)?.selfBox;
        if (!box) continue;
        const x = (box.minX + box.maxX) / 2;
        const y = (box.minY + box.maxY) / 2;
        if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) continue;
        if (id === selectedId) {
          nearest = id;
          break;
        }
        const d = (x - cx) ** 2 + (y - cy) ** 2;
        if (d < distance) {
          nearest = id;
          distance = d;
        }
      }
    }
    setTopicId(nearest);
  }, [getViewport, width, height, index, selectedId]);
  useEffect(() => {
    update();
    return () => window.clearTimeout(timer.current);
  }, [update]);
  useOnViewportChange({
    onEnd: useCallback(() => {
      // 惯性滚动连续发出程序化视口更新，只在停稳后查一次已有空间索引。
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(update, 100);
    }, [update]),
  });

  const path: Node[] = [];
  for (let id = topicId; id && path.length < 3; id = parents.get(id)) {
    const node = nodes.get(id);
    if (!node) break;
    path.unshift(node);
  }
  const selected = topicId === selectedId;
  const Icon = selected ? MapPin : Crosshair;
  const locate = (node: Node) => {
    const box = index.nodeById.get(node.id)?.selfBox;
    if (!box) return;
    onLocate(node);
    void setCenter((box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, {
      zoom: Math.max(1, getViewport().zoom), duration: 0,
    });
  };
  return (
    <nav className="mm-touch-location" data-testid="mm-touch-location" aria-label={t('canvas.locationPath')}>
      <Icon size={16} aria-label={selected ? t('canvas.selectedTopic') : t('canvas.viewportTopic')} />
      {path.map((node, i) => {
        const title = String(node.data.label || t('outline.untitled'));
        const numbered = title.match(/^(.+?)(\s*\d+)$/su);
        return (
          <React.Fragment key={node.id}>
            {i > 0 && <CaretRight size={12} aria-hidden />}
            <DsButton
              variant="ghost"
              data-mm-location-id={node.id}
              aria-label={t('canvas.locateTopic', { title })}
              aria-current={node.id === topicId ? 'location' : undefined}
              title={title}
              onClick={() => locate(node)}
            >
              <span>{numbered?.[1] ?? title}</span>
              {numbered && <span>{numbered[2]}</span>}
            </DsButton>
          </React.Fragment>
        );
      })}
    </nav>
  );
});
