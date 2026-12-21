import { isAndroidMobileShell } from '@/utils/platform';
import { DEFAULT_LAYOUT_CONFIG } from '../constants';
import type { CanvasExportLayout, MindMapDocument, MindMapNode } from '../types';
import { createPngArchive, MAX_TILE_PIXELS, MAX_TILE_SIDE, type PngArchiveSink, type PngExportProgress } from './largePngExport';
import { exportToPureVectorSvg, type PureVectorSvgExportOptions } from './sotaIoFormats';

export interface BranchPngOptions extends PureVectorSvgExportOptions {
  layout: CanvasExportLayout;
  scale: number;
  /** 调用方已导出当前视图的 SVG 时可直接复用。 */
  wholeSvg?: Blob;
}

type BranchLinks = Pick<MindMapDocument, 'associations' | 'summaries'>;

// 每条关联和总结只归类一次。跨分支的关系由整图 SVG 保留。
function indexBranchLinks(doc: MindMapDocument, root: MindMapNode) {
  const owner = new Map<string, BranchLinks>();
  if (!doc.associations?.length && !doc.summaries?.length) return owner;
  for (const branch of root.children) {
    const links: BranchLinks = {};
    const stack = [branch];
    while (stack.length) {
      const node = stack.pop()!;
      owner.set(node.id, links);
      if (!node.collapsed) {
        for (const child of node.children) stack.push(child);
      }
    }
  }
  for (const edge of doc.associations ?? []) {
    const links = owner.get(edge.source === root.id ? edge.target : edge.source);
    if (links && (edge.target === root.id || links === owner.get(edge.target))) {
      (links.associations ??= []).push(edge);
    }
  }
  for (const summary of doc.summaries ?? []) {
    const links = owner.get(summary.startChildId);
    if (links && links === owner.get(summary.endChildId)) (links.summaries ??= []).push(summary);
  }
  return owner;
}

function branchFilename(node: MindMapNode, index: number, total: number): string {
  const number = String(index + 1).padStart(Math.max(3, String(total).length), '0');
  const safe = node.text.replace(/[<>:"/\\|?*.\p{Cc}\p{Cf}]+/gu, ' ').trim().replace(/\s+/g, ' ');
  const title = Array.from(safe).slice(0, 48).join('').trim();
  return title ? `${number}-${title}` : number;
}

function svgBlob(svg: string) {
  return new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
}

type BranchSvgOptions = PureVectorSvgExportOptions & { layout: CanvasExportLayout };

function createBranchRenderer(
  doc: MindMapDocument,
  options: BranchSvgOptions,
  links?: Map<string, BranchLinks>,
) {
  const { layout, nodeHeights, ...vector } = options;
  const { root, direction, styleId, edgeType } = layout;
  // 只合并一次实测高度和布局参数。独立分支没有整图的布局坐标，由 SVG 导出器重新排版。
  const config = layout.config ?? doc.meta.renderConfig?.layoutConfig ?? DEFAULT_LAYOUT_CONFIG;
  const meta = {
    ...doc.meta,
    renderConfig: {
      ...doc.meta.renderConfig,
      layoutId: vector.layoutId ?? doc.meta.renderConfig?.layoutId ?? 'balanced',
      direction, styleId, edgeType,
      layoutConfig: {
        ...config, direction, edgeType,
        measuredNodeHeights: nodeHeights
          ? { ...config.measuredNodeHeights, ...nodeHeights }
          : config.measuredNodeHeights,
      },
    },
  };
  return (index: number) => {
    const branch = root.children[index];
    if (root.collapsed || !branch) throw new RangeError('No visible branch at this index');
    const related = links ? links.get(branch.id) : { associations: doc.associations, summaries: doc.summaries };
    return exportToPureVectorSvg({
      version: doc.version, meta, root: { ...root, children: [branch] }, ...related,
    }, { ...vector, direction, styleId, branchIndexOffset: index });
  };
}

/** 只为选定的分支计算预览。index 从 0 开始。 */
export function renderBranchSvg(doc: MindMapDocument, options: BranchSvgOptions, index: number): string {
  return createBranchRenderer(doc, options)(index);
}

/** 预览和导出使用相同的像素上限。低于原尺寸时保留矢量图。 */
export function branchPngSize(width: number, height: number, scale: number): { width: number; height: number } | null {
  if (!(width > 0 && height > 0 && scale >= 1)) return null;
  const ratio = Math.min(
    scale, MAX_TILE_SIDE / Math.max(width, height), Math.sqrt(MAX_TILE_PIXELS / (width * height)),
  );
  if (ratio < 1) return null;
  return { width: Math.floor(width * ratio), height: Math.floor(height * ratio) };
}

interface Region { width: number; height: number; y: number }
interface SvgPage { svg: string; regions?: Region[] }

// 限制连续同步排版量。解码后仍按原顺序逐个裁切、编码、检查取消。
const BATCH_SIZE = 16;

/** 每次解码独立 SVG 都会创建浏览器文档。按原坐标系纵向拼接小图，减少文档与回收开销。 */
function* branchSvgPages(total: number, scale: number, render: (index: number) => string): Generator<SvgPage> {
  let parts: string[] = [];
  let regions: Region[] = [];
  let width = 0, height = 0;
  const finish = (): SvgPage => {
    const page = parts.length === 1 ? { svg: parts[0]! } : {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
        parts.map((part, i) => part.replace('<svg ', `<svg y="${regions[i]!.y}" `)).join('') + '</svg>',
      regions,
    };
    parts = [];
    regions = [];
    width = height = 0;
    return page;
  };
  const fits = (w: number, h: number) =>
    w * scale <= MAX_TILE_SIDE && h * scale <= MAX_TILE_SIDE && w * h * scale * scale <= MAX_TILE_PIXELS;
  for (let index = 0; index < total; index++) {
    const svg = render(index);
    // 第一张单独确认编码与取消状态。只合并本地矢量导出器生成的、可整数倍原样裁切的小图。
    const dimensions = index > 0 && total >= BATCH_SIZE && Number.isInteger(scale) && scale >= 1 &&
      /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="(\d+)" height="(\d+)" /.exec(svg);
    const w = dimensions ? Number(dimensions[1]) : 0;
    const h = dimensions ? Number(dimensions[2]) : 0;
    // 嵌套 SVG 共享文档命名空间；定义、引用、内嵌样式与图片仍独立解码。
    if (!w || !h || !fits(w, h) || /<(?:defs|style|image|marker|use|foreignObject)\b|\sid=|url\(/.test(svg)) {
      if (parts.length) yield finish();
      yield { svg };
      continue;
    }
    if (!fits(Math.max(width, w), height + h)) yield finish();
    parts.push(svg);
    regions.push({ width: w, height: h, y: height });
    width = Math.max(width, w);
    height += h;
    if (parts.length === BATCH_SIZE) yield finish();
  }
  if (parts.length) yield finish();
}

/** 保留当前根作上下文，单独排版每个可见一级分支。分支过大时保留可缩放的 SVG。 */
export function exportBranchPng(
  doc: MindMapDocument, options: BranchPngOptions, onProgress?: PngExportProgress,
): Promise<Uint8Array>;
export function exportBranchPng(
  doc: MindMapDocument, options: BranchPngOptions, onProgress: PngExportProgress | undefined, sink: PngArchiveSink,
): Promise<void>;
export function exportBranchPng(
  doc: MindMapDocument, options: BranchPngOptions, onProgress?: PngExportProgress, sink?: PngArchiveSink,
): Promise<Uint8Array | void>;
export async function exportBranchPng(
  doc: MindMapDocument,
  options: BranchPngOptions,
  onProgress?: PngExportProgress,
  sink?: PngArchiveSink,
): Promise<Uint8Array | void> {
  const { layout, scale, wholeSvg } = options;
  const { root } = layout;
  const total = root.children.length;
  if (!total || root.collapsed) throw new Error('No visible branches to export');
  // 整图 SVG 占一条，65535 是 ZIP64 的条目数哨兵。
  if (total + 1 >= 65535) throw new RangeError('Too many branches for a ZIP archive');
  const archive = createPngArchive(total, onProgress, sink);
  await archive.add('mindmap.svg', wholeSvg ?? svgBlob(exportToPureVectorSvg(doc, options)));
  const render = createBranchRenderer(doc, { ...options, forRasterization: true }, indexBranchLinks(doc, root));
  const image = new Image();
  const canvas = document.createElement('canvas');
  // Android WebView 在每个 toBlob 调用内同步读回硬件画布，和触摸合成争用 GPU。
  const contextOptions: CanvasRenderingContext2DSettings | undefined =
    isAndroidMobileShell() ? { willReadFrequently: true } : undefined;
  // toBlob 在调用时取像素快照，异步编码期间可以复用同一画布。
  // 小图允许几张同时编码，大图仍受单片的总像素预算限制。始终按原序写入 ZIP。
  const pending: { filename: string; pixels: number; png: Promise<Blob | null> }[] = [];
  let pendingPixels = 0;
  let written = 0;
  const writeNext = async () => {
    const next = pending.shift()!;
    const png = await next.png;
    if (!png) throw new Error('Failed to encode branch PNG');
    await archive.add(next.filename, png);
    pendingPixels -= next.pixels;
    archive.progress(++written);
  };
  let index = 0;
  try {
    for (const page of branchSvgPages(total, scale, render)) {
      const svg = svgBlob(page.svg);
      const url = URL.createObjectURL(svg);
      try {
        image.src = url;
        await image.decode();
        const regions = page.regions ?? [{ width: image.naturalWidth, height: image.naturalHeight, y: 0 }];
        for (const { width, height, y } of regions) {
          const filename = branchFilename(root.children[index]!, index, total);
          if (!width || !height) throw new Error('Empty branch SVG');
          const size = branchPngSize(width, height, scale);
          if (!size) {
            while (pending.length) await writeNext();
            await archive.add(`${filename}.svg`, svg);
            archive.progress(++written);
          } else {
            const { width: w, height: h } = size;
            const pixels = w * h;
            while (pendingPixels + pixels > MAX_TILE_PIXELS) await writeNext();
            if (canvas.width !== w || canvas.height !== h) {
              // 在竖长图与横长图之间切换时，避免临时申请两条长边的乘积。
              canvas.width = 0;
              canvas.height = h;
              canvas.width = w;
            }
            const ctx = canvas.getContext('2d', contextOptions);
            if (!ctx) throw new Error('Canvas unavailable');
            ctx.clearRect(0, 0, w, h);
            if (page.regions) ctx.drawImage(image, 0, y, width, height, 0, 0, w, h);
            else ctx.drawImage(image, 0, 0, w, h);
            let encoded!: BlobCallback;
            const png = new Promise<Blob | null>(resolve => { encoded = resolve; });
            canvas.toBlob(encoded, 'image/png');
            pending.push({ filename: `${filename}.png`, pixels, png });
            pendingPixels += pixels;
            if (index === 0 || pending.length === 4) await writeNext();
          }
          index++;
        }
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    while (pending.length) await writeNext();
  } finally {
    canvas.width = canvas.height = 0;
  }
  return archive.finish();
}
