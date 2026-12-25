/**
 * Pure geometry conversions and CSS even-odd clip-path occlusion script builders
 * for the embedded browser surface.
 *
 * Zero `electron` imports so geometry math and generated scripts are unit-testable in Node/Vitest.
 */
import type { LogicalRect, PhysicalRect } from './protocol-types.ts';

function cssNumber(value: number): string {
  if (!Number.isFinite(value)) throw new Error('browser surface occlusion coordinate must be finite');
  return String(Math.round(value * 1_000) / 1_000);
}

/** 将物理像素矩形转换为逻辑坐标矩形（用于遮挡计算，保留亚像素精度）。 */
export function toLogicalRect(rect: PhysicalRect, scale: number): LogicalRect {
  return {
    x: rect.x / scale,
    y: rect.y / scale,
    width: rect.width / scale,
    height: rect.height / scale,
  };
}

/** 将物理像素矩形转换为四舍五入且非负宽高的逻辑 bounds（用于 `WebContentsView.setBounds`）。 */
export function toRoundedLogicalBounds(rect: PhysicalRect, scale: number): LogicalRect {
  return {
    x: Math.round(rect.x / scale),
    y: Math.round(rect.y / scale),
    width: Math.max(0, Math.round(rect.width / scale)),
    height: Math.max(0, Math.round(rect.height / scale)),
  };
}

/** 将主窗口逻辑坐标系下的遮挡矩形换算为内容视图内部（并按页面 zoomFactor 缩放）的坐标与视口尺寸。 */
export function toViewRelativeLogicalRects(
  visualRects: readonly LogicalRect[],
  viewBounds: LogicalRect,
  zoomFactor: number,
): { rects: LogicalRect[]; viewportWidth: number; viewportHeight: number } {
  const safeZoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const rects = visualRects.map((rect) => ({
    x: (rect.x - viewBounds.x) / safeZoom,
    y: (rect.y - viewBounds.y) / safeZoom,
    width: rect.width / safeZoom,
    height: rect.height / safeZoom,
  }));
  return {
    rects,
    viewportWidth: viewBounds.width / safeZoom,
    viewportHeight: viewBounds.height / safeZoom,
  };
}

/**
 * Windows 平台全槽位模态遮挡判定：同时存在视觉与输入遮挡且至少一个遮挡矩形覆盖内容槽位 >= 85% 宽高。
 */
export function isFullSlotModalOcclusion(
  occlusions: readonly PhysicalRect[],
  inputOcclusions: readonly PhysicalRect[],
  slotWidth: number,
  slotHeight: number,
): boolean {
  if (occlusions.length === 0 || inputOcclusions.length === 0) return false;
  if (slotWidth <= 1 || slotHeight <= 1) return false;
  return occlusions.some(
    (rect) => rect.width >= slotWidth * 0.85 && rect.height >= slotHeight * 0.85,
  );
}

/** 生成 even-odd 的 CSS `path()`：外框为可见区域，每个 rect 挖一个洞。 */
export function buildEvenOddClipPath(
  width: number,
  height: number,
  rects: readonly LogicalRect[],
): string {
  const data = [`M0 0 L${cssNumber(width)} 0 L${cssNumber(width)} ${cssNumber(height)} L0 ${cssNumber(height)} Z`];
  for (const rect of rects) {
    const x = cssNumber(rect.x);
    const y = cssNumber(rect.y);
    const right = cssNumber(rect.x + rect.width);
    const bottom = cssNumber(rect.y + rect.height);
    data.push(`M${x} ${y} L${right} ${y} L${right} ${bottom} L${x} ${bottom} Z`);
  }
  return `path(evenodd, '${data.join(' ')}')`;
}

/**
 * 供 `did-commit-navigation` 尽早注入的 CSS 遮挡规则（在 `document.body` 尚未就绪时即刻挖洞，消除首帧闪烁）。
 */
export function buildEarlyOcclusionCss(
  width: number,
  height: number,
  rects: readonly LogicalRect[],
): string {
  if (rects.length === 0) return '';
  const path = buildEvenOddClipPath(width, height, rects);
  return `html { background: transparent !important; clip-path: ${path} !important; } body { background: transparent !important; }`;
}

/**
 * content 页内执行：保存原始背景、铺一层等效背景、把画布设为透明、用 even-odd
 * clip-path 挖洞。清空 rects 时恢复原始内联样式并移除背景层。
 */
export function buildOcclusionScript(
  rects: readonly LogicalRect[],
  width: number,
  height: number,
): string {
  const path = rects.length === 0 ? '' : buildEvenOddClipPath(width, height, rects);
  return `(function(rects, width, height, clipPath) {
  var KEY = '__dsBrowserOcclusions';
  var html = document.documentElement;
  var body = document.body;
  if (!html || !body) return { ok: false, error: 'document has no root or body' };
  var state = window[KEY];
  if (!state) {
    state = {
      htmlBackground: html.style.background,
      bodyBackground: body.style.background,
      clipPath: html.style.clipPath,
      background: null,
      layer: null
    };
    window[KEY] = state;
  }
  function restore() {
    html.style.background = state.htmlBackground;
    body.style.background = state.bodyBackground;
    html.style.clipPath = state.clipPath;
    if (state.layer && state.layer.parentNode) state.layer.parentNode.removeChild(state.layer);
    try { delete window[KEY]; } catch (error) { window[KEY] = undefined; }
    return { ok: true, applied: false };
  }
  if (rects.length === 0) return restore();

  function hasPaint(style) {
    if (style.backgroundImage && style.backgroundImage !== 'none') return true;
    var color = style.backgroundColor || '';
    if (color === 'transparent' || color === 'rgba(0, 0, 0, 0)') return false;
    var rgba = /rgba\\(([^)]+)\\)/.exec(color);
    if (rgba) {
      var parts = rgba[1].split(',');
      if (parts.length === 4 && Number(parts[3]) === 0) return false;
    }
    return color !== '';
  }

  if (!state.background) {
    var htmlStyle = window.getComputedStyle(html);
    var bodyStyle = window.getComputedStyle(body);
    var source = hasPaint(htmlStyle) ? htmlStyle : (hasPaint(bodyStyle) ? bodyStyle : null);
    state.background = source === null
      ? { backgroundColor: '#ffffff' }
      : {
          backgroundColor: source.backgroundColor,
          backgroundImage: source.backgroundImage,
          backgroundRepeat: source.backgroundRepeat,
          backgroundPosition: source.backgroundPosition,
          backgroundSize: source.backgroundSize,
          backgroundAttachment: source.backgroundAttachment,
          backgroundOrigin: source.backgroundOrigin,
          backgroundClip: source.backgroundClip
        };
  }
  if (!state.layer || !state.layer.parentNode) {
    var layer = document.createElement('div');
    layer.setAttribute('data-ds-browser-occlusion-layer', '');
    layer.style.position = 'fixed';
    layer.style.left = '0';
    layer.style.top = '0';
    layer.style.width = '100vw';
    layer.style.height = '100vh';
    layer.style.zIndex = '-2147483648';
    layer.style.pointerEvents = 'none';
    var background = state.background;
    var names = Object.keys(background);
    for (var i = 0; i < names.length; i += 1) layer.style[names[i]] = background[names[i]];
    body.appendChild(layer);
    state.layer = layer;
  }
  html.style.background = 'transparent';
  body.style.background = 'transparent';
  html.style.clipPath = clipPath;
  return { ok: true, applied: true };
})(${JSON.stringify(rects)}, ${cssNumber(width)}, ${cssNumber(height)}, ${JSON.stringify(path)})`;
}
