import type { IPreset } from '../registry/types';

/**
 * 因果鱼骨图预设列表
 *
 * 第二浪集成点：
 * - presets/index.ts 汇总注册 fishbonePresets
 * - locales/{zh-CN,en-US}/mindmap.json 补充 presets.fishboneRight、presets.fishboneLeft、
 *   layouts.fishbone、layouts.fishboneDesc
 */
export const fishbonePresets: IPreset[] = [
  {
    id: 'fishbone-right',
    name: 'presets.fishboneRight',
    nameEn: 'Fishbone (Right)',
    description: 'presets.fishboneRightDesc',
    category: 'logic',
    layoutId: 'fishbone',
    layoutDirection: 'right',
    styleId: 'default',
    edgeType: 'straight',
    locked: false,
  },
  {
    id: 'fishbone-left',
    name: 'presets.fishboneLeft',
    nameEn: 'Fishbone (Left)',
    description: 'presets.fishboneLeftDesc',
    category: 'logic',
    layoutId: 'fishbone',
    layoutDirection: 'left',
    styleId: 'default',
    edgeType: 'straight',
    locked: false,
  },
];
