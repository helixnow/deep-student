import type { IPreset } from '../registry/types';

/** 时间轴作为逻辑图的一种结构，使用独立的轴线缩略图。 */
export const timelinePresets: IPreset[] = [
  {
    id: 'timeline-right',
    name: 'presets.timelineRight',
    category: 'logic',
    layoutId: 'timeline',
    layoutDirection: 'right',
    edgeType: 'orthogonal',
    locked: false,
  },
];
