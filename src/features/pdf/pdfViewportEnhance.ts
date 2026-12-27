/**
 * PDF 学术阅读视口增强纯函数：
 * 1. 智能裁白边（Trim Margins）：在保持 `pdf.js` 原生矢量清晰度、高亮 0–1 相对坐标与
 *    `PdfRegionCapture` 截图像素完全不变的前提下，计算放大后的渲染宽度与四周负边距裁切盒；
 * 2. 双栏论文单栏贴合缩放（Smart Column Double-Click Zoom）：根据双击横向落点智能聚焦左栏/右栏，
 *    再次双击恢复原缩放模式；
 * 3. 进度条批注与搜索热力刻度（Progress-Bar Tick Marks）：将 1-based 页码的五色语义高亮与搜索命中
 *    聚合为进度条微刻度点。
 */

import type { PdfFitMode } from './stores/pdfSettingsStore';

// ============================================================================
// 1. 紧凑裁白边（Trim Margins）
// ============================================================================

/** 左右各裁去 8.5%（合计 17% 水平留白，等效正文字号放大 ~20.5%） */
export const DEFAULT_TRIM_MARGIN_X = 0.085;
/** 上下各裁去 5.5%（合计 11% 页眉页脚留白） */
export const DEFAULT_TRIM_MARGIN_Y = 0.055;

export interface TrimmedPageLayout {
  /** 传给 `<Page width={...} />` 的实际渲染宽度（裁白边时大于可视宽度，保证原生矢量清晰） */
  renderWidth: number;
  /** 外层裁切框的可视宽度 */
  visibleWidth: number;
  /** 外层裁切框的估算可视高度（基于页面宽高比 `height / width`） */
  visibleHeight: number;
  /** 内层 `.ds-pdf__page-wrapper` 的负水平偏移（px，≤ 0） */
  offsetX: number;
  /** 内层 `.ds-pdf__page-wrapper` 的负垂直偏移（px，≤ 0） */
  offsetY: number;
}

export function computeTrimmedPageLayout(
  visiblePageWidth: number,
  pageAspectRatio: number,
  trimMargins: boolean,
  trimX: number = DEFAULT_TRIM_MARGIN_X,
  trimY: number = DEFAULT_TRIM_MARGIN_Y,
): TrimmedPageLayout {
  const safeVisibleW = Math.max(1, visiblePageWidth);
  const safeRatio = pageAspectRatio > 0 ? pageAspectRatio : 1.414;

  if (!trimMargins) {
    return {
      renderWidth: safeVisibleW,
      visibleWidth: safeVisibleW,
      visibleHeight: safeVisibleW * safeRatio,
      offsetX: 0,
      offsetY: 0,
    };
  }

  const clampedX = Math.min(0.2, Math.max(0.02, trimX));
  const clampedY = Math.min(0.18, Math.max(0.02, trimY));
  const renderWidth = Math.round(safeVisibleW / (1 - 2 * clampedX));
  const fullRenderHeight = renderWidth * safeRatio;
  const offsetX = -Math.round(renderWidth * clampedX);
  const offsetY = -Math.round(fullRenderHeight * clampedY);
  const visibleHeight = Math.max(1, Math.round(fullRenderHeight * (1 - 2 * clampedY)));

  return {
    renderWidth,
    visibleWidth: safeVisibleW,
    visibleHeight,
    offsetX,
    offsetY,
  };
}

// ============================================================================
// 2. 双栏论文单栏贴合双击缩放（Smart Column Zoom）
// ============================================================================

/** 双栏学术论文单栏贴合默认倍率（单栏宽度约占版心 44%–48%，1.85x 恰好舒适铺满视口） */
export const SINGLE_COLUMN_ZOOM_SCALE = 1.85;

export interface SavedColumnZoomBaseline {
  zoomMode: PdfFitMode;
  scale: number;
  scrollLeft: number;
}

export type ColumnZoomDecision =
  | {
      action: 'zoom_in';
      column: 'left' | 'center' | 'right';
      nextScale: number;
      targetScrollLeft: number;
      baselineToSave: SavedColumnZoomBaseline;
    }
  | {
      action: 'restore';
      zoomMode: PdfFitMode;
      nextScale: number;
      targetScrollLeft: number;
    };

export function computeColumnDoubleClickZoom(input: {
  currentZoomMode: PdfFitMode;
  currentScale: number;
  currentScrollLeft: number;
  savedBaseline: SavedColumnZoomBaseline | null;
  clickClientX: number;
  pageRect: { left: number; width: number };
  viewportWidth: number;
  columnScale?: number;
}): ColumnZoomDecision {
  const {
    currentZoomMode,
    currentScale,
    currentScrollLeft,
    savedBaseline,
    clickClientX,
    pageRect,
    viewportWidth,
    columnScale = SINGLE_COLUMN_ZOOM_SCALE,
  } = input;

  // 已处于单栏贴合态（或已有保存基线且当前倍率接近单栏倍率）：再次双击恢复原视图
  const isAtColumnScale =
    currentZoomMode === 'custom' && Math.abs(currentScale - columnScale) <= 0.12;
  if (savedBaseline && isAtColumnScale) {
    return {
      action: 'restore',
      zoomMode: savedBaseline.zoomMode,
      nextScale: savedBaseline.scale,
      targetScrollLeft: savedBaseline.scrollLeft,
    };
  }
  if (!savedBaseline && isAtColumnScale) {
    return {
      action: 'restore',
      zoomMode: 'fitWidth',
      nextScale: 1.0,
      targetScrollLeft: 0,
    };
  }

  const safePageWidth = Math.max(1, pageRect.width);
  const relX = Math.min(1, Math.max(0, (clickClientX - pageRect.left) / safePageWidth));

  // 左栏中心约在页面宽 28%，右栏中心约在 72%，中缝附近（44%–56%）居中放大
  let column: 'left' | 'center' | 'right';
  let anchorRatio: number;
  if (relX < 0.44) {
    column = 'left';
    anchorRatio = 0.28;
  } else if (relX > 0.56) {
    column = 'right';
    anchorRatio = 0.72;
  } else {
    column = 'center';
    anchorRatio = 0.5;
  }

  const safeBaseScale = Math.max(0.25, currentScale);
  const scaledPageWidth = safePageWidth * (columnScale / safeBaseScale);
  const safeViewportW = Math.max(1, viewportWidth);
  // 页面在容器中水平居中排布时，scrollContent 宽度约为 max(viewportWidth, scaledPageWidth + padding)
  const targetScrollLeft = Math.max(
    0,
    Math.round(scaledPageWidth * anchorRatio - safeViewportW / 2),
  );

  return {
    action: 'zoom_in',
    column,
    nextScale: columnScale,
    targetScrollLeft,
    baselineToSave: {
      zoomMode: currentZoomMode,
      scale: currentScale,
      scrollLeft: currentScrollLeft,
    },
  };
}

// ============================================================================
// 3. 进度条批注与搜索热力刻度（Progress-Bar Tick Marks）
// ============================================================================

export interface ProgressBarTickHighlightLike {
  pageIndex: number;
  color: string;
  text: string;
  comment?: string;
}

export interface ProgressBarTickSearchLike {
  pageIndex: number;
}

export interface ProgressBarTick {
  /** 1-based 页码 */
  page: number;
  /** 在进度条上的水平百分比位置（0–100，对齐 `progressPosToPage` 命中区间） */
  percent: number;
  /** 刻度主色（优先使用该页第一条高亮的语义色；仅搜索命中时为 null，走主题检索色） */
  color: string | null;
  /** 该页高亮批注数量 */
  highlightCount: number;
  /** 该页搜索命中数量 */
  searchCount: number;
  /** 该页首条摘录/批注摘要（供 tooltip 预览） */
  previewText: string;
}

export function buildProgressBarTicks(input: {
  numPages: number;
  highlights: readonly ProgressBarTickHighlightLike[];
  searchResults?: readonly ProgressBarTickSearchLike[];
  searchActive?: boolean;
}): ProgressBarTick[] {
  const { numPages, highlights, searchResults = [], searchActive = false } = input;
  if (numPages <= 0) return [];

  const byPage = new Map<
    number,
    {
      color: string | null;
      highlightCount: number;
      searchCount: number;
      previewText: string;
    }
  >();

  for (const hl of highlights) {
    const page = hl.pageIndex;
    if (!Number.isInteger(page) || page < 1 || page > numPages) continue;
    const snippetSource = hl.comment?.trim() ? `${hl.comment.trim()} — ${hl.text}` : hl.text;
    const cleaned = snippetSource.replace(/\s+/g, ' ').trim().slice(0, 72);
    const existing = byPage.get(page);
    if (existing) {
      existing.highlightCount += 1;
      if (!existing.color && hl.color) existing.color = hl.color;
      if (!existing.previewText && cleaned) existing.previewText = cleaned;
    } else {
      byPage.set(page, {
        color: hl.color || null,
        highlightCount: 1,
        searchCount: 0,
        previewText: cleaned,
      });
    }
  }

  if (searchActive && searchResults.length > 0) {
    for (const match of searchResults) {
      const page = match.pageIndex;
      if (!Number.isInteger(page) || page < 1 || page > numPages) continue;
      const existing = byPage.get(page);
      if (existing) {
        existing.searchCount += 1;
      } else {
        byPage.set(page, {
          color: null,
          highlightCount: 0,
          searchCount: 1,
          previewText: '',
        });
      }
    }
  }

  const ticks: ProgressBarTick[] = [];
  for (const [page, entry] of byPage.entries()) {
    const percent = Math.min(99.2, Math.max(0.8, ((page - 0.5) / numPages) * 100));
    ticks.push({
      page,
      percent: Math.round(percent * 100) / 100,
      color: entry.color,
      highlightCount: entry.highlightCount,
      searchCount: entry.searchCount,
      previewText: entry.previewText,
    });
  }

  return ticks.sort((a, b) => a.page - b.page);
}

// ============================================================================
// 4. 大幅面矢量图（A1/A2 CAD 等）画布安全像素上限与 DPR 约束
// ============================================================================

/** 大幅面页面面积阈值（pt²）：A4≈501k、A3≈1.0M、A2≈2.0M、A1≈4.0M */
export const LARGE_FORMAT_PAGE_AREA_PT2 = 1_500_000;
/** 标准页画布单边像素上限（保障 2x Retina 清晰度，同时防止 300% 缩放 OOM） */
export const STANDARD_MAX_CANVAS_EDGE_PX = 2400;
/** 标准页画布总像素预算（~19 MB RGBA 缓冲） */
export const STANDARD_MAX_CANVAS_PIXELS = 4_800_000;
/** 大幅面 CAD/工程图纸画布单边像素上限（降低重矢量栅格化耗时，杜绝 OOM） */
export const LARGE_FORMAT_MAX_CANVAS_EDGE_PX = 1800;
/** 大幅面 CAD/工程图纸画布总像素预算（~9.6 MB RGBA 缓冲） */
export const LARGE_FORMAT_MAX_CANVAS_PIXELS = 2_400_000;
/** 正常画布的首选 DPR 下限，像素预算优先 */
export const MIN_SAFE_RENDER_DPR = 0.25;

export function isLargeFormatPdfPage(widthPt?: number, heightPt?: number): boolean {
  if (
    typeof widthPt !== 'number' ||
    typeof heightPt !== 'number' ||
    !Number.isFinite(widthPt) ||
    !Number.isFinite(heightPt) ||
    widthPt <= 0 ||
    heightPt <= 0
  ) {
    return false;
  }
  return widthPt * heightPt >= LARGE_FORMAT_PAGE_AREA_PT2;
}

export interface SafeRenderDprInput {
  /** 逻辑渲染宽度（CSS px） */
  renderWidth: number;
  /** 逻辑渲染高度（CSS px） */
  renderHeight: number;
  /** 期望渲染 DPR（通常为 min(devicePixelRatio, maxDevicePixelRatio)） */
  requestedDpr: number;
  /** PDF 页面 scale=1 时的固有宽度（pt） */
  intrinsicWidth?: number;
  /** PDF 页面 scale=1 时的固有高度（pt） */
  intrinsicHeight?: number;
  /** 可选自定义单边像素上限 */
  maxEdgePx?: number;
  /** 可选自定义总像素上限 */
  maxCanvasPixels?: number;
  /** 首选 DPR 下限（默认 0.25），不能突破画布预算 */
  minDpr?: number;
}

/**
 * 计算兼顾清晰度与内存安全的画布渲染 DPR：
 * 同时约束画布最大单边像素与总像素面积，避免大幅面 A1 CAD 图纸或高倍率缩放触发 OOM / 卡死。
 */
export function computeSafeRenderDpr(input: SafeRenderDprInput): number {
  const safeW = Math.max(1, Number.isFinite(input.renderWidth) ? input.renderWidth : 1);
  const safeH = Math.max(1, Number.isFinite(input.renderHeight) ? input.renderHeight : 1);
  const requested = Math.max(
    MIN_SAFE_RENDER_DPR,
    Number.isFinite(input.requestedDpr) ? input.requestedDpr : 1,
  );
  const largeFormat = isLargeFormatPdfPage(input.intrinsicWidth, input.intrinsicHeight);
  const maxEdge =
    input.maxEdgePx ??
    (largeFormat ? LARGE_FORMAT_MAX_CANVAS_EDGE_PX : STANDARD_MAX_CANVAS_EDGE_PX);
  const maxPixels =
    input.maxCanvasPixels ??
    (largeFormat ? LARGE_FORMAT_MAX_CANVAS_PIXELS : STANDARD_MAX_CANVAS_PIXELS);
  const preferred = Math.max(input.minDpr ?? MIN_SAFE_RENDER_DPR, requested);

  const maxDprForEdge = maxEdge / Math.max(safeW, safeH);
  const maxDprForPixels = Math.sqrt(maxPixels / (safeW * safeH));
  const bounded = Math.min(preferred, maxDprForEdge, maxDprForPixels);
  // 超大图纸可能需要低于 0.01 的倍率，此时按百分位取整会得到空白画布。
  return bounded < MIN_SAFE_RENDER_DPR ? bounded : Math.floor(bounded * 100) / 100;
}

