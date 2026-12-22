import type { CSSProperties } from 'react';

/** 计时沿用累计分钟。倒计时按锁定的计划预留位数，正计时还要容纳隔夜的千分钟。 */
export function clockSlots(plannedSeconds: number, countUp = false): number {
  return 3 + (countUp ? 4 : Math.max(2, String(Math.floor(plannedSeconds / 60)).length));
}

/** 仅供现有等宽计时字体使用。舍去字间距后，每个字符恰占 1ch，空位不进入读屏或复制。 */
export function clockLayout(plannedSeconds: number, countUp = false): CSSProperties {
  return {
    display: 'inline-block',
    minInlineSize: clockSlots(plannedSeconds, countUp) + 'ch',
    fontVariantNumeric: 'tabular-nums',
    letterSpacing: 'normal',
    textAlign: 'right',
    whiteSpace: 'nowrap',
  };
}
