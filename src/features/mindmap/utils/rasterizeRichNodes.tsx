import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { ReactFlow, ReactFlowProvider, type Node } from '@xyflow/react';
import { snapdom, type SnapdomPlugin } from '@zumer/snapdom';
import { withTimeout } from '@/utils/concurrency';
import { loadKatexStyles } from '@/utils/lazyStyles';
import { buildCanvasThemeVars } from '../components/mindmap/CanvasBottomControls';
import { nodeTypes } from '../components/mindmap/nodes';
import {
  MindMapThemeContext,
  useMindMapDarkMode,
  useMindMapTheme,
  useStableCanvasThemeContext,
} from '../hooks/useMindMapTheme';
import { createMindMapStore, MindMapStoreContext } from '../store';
import type { CanvasExportLayout, MindMapNode } from '../types';
import { getCachedNodeIndex } from './node/traverse';
import { nativeMathSvg, type NativeMathNode } from './nativeMathSvg';

// 两个节点共享一次字体内联和 SVG 解码，缩短密集公式截图时的连续主线程占用。
const BATCH_SIZE = 2;

function RichNodeBatch({ nodes, styleId }: { nodes: Node[]; styleId: string }) {
  const theme = useMindMapTheme(styleId);
  const dark = useMindMapDarkMode();
  const context = useStableCanvasThemeContext(styleId, theme, dark, true, false);
  return (
    <MindMapThemeContext.Provider value={context}>
      <div
        className="mindmap-container mm-exporting mm-rich-export"
        data-large-graph="true"
        style={{ ...buildCanvasThemeVars(theme, dark), width: '100%', height: '100%' }}
      >
        {/* 离屏节点不需要触控按钮的最小尺寸。引用允许换行，图片按实际内容宽度等比缩放。 */}
        <style>{`
          .mm-rich-export [data-testid="mm-node-images"] button {
            max-width: 100%; min-width: 0 !important; height: auto !important;
            min-height: 0 !important; border: none; border-radius: 0;
          }
          .mm-rich-export [data-testid="mm-node-images"] img {
            max-width: min(100%, 160px) !important; height: auto;
          }
          .mm-rich-export [class~="group/ref"] { min-height: 0; padding-inline: 3px; gap: 3px; }
          .mm-rich-export [class~="group/ref"] > button { display: none !important; }
          .mm-rich-export [class~="group/ref"] > span {
            white-space: normal; text-wrap: balance; overflow-wrap: anywhere; min-width: 0; text-overflow: clip;
          }
          .mm-rich-export span.flex-shrink-0.text-base {
            font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", emoji !important;
          }
        `}</style>
        <ReactFlow
          nodes={nodes}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          panOnDrag={false}
          zoomOnScroll={false}
        />
      </div>
    </MindMapThemeContext.Provider>
  );
}

async function prepareContent(atlas: HTMLElement) {
  if (atlas.querySelector('.katex')) {
    await loadKatexStyles();
    // SVG 内嵌字体时系统回退栈中的 KaTeX_Main 会丢失等号等符号。
    // 仅固定使用该回退栈的公式字形，保留 KaTeX_Math、Size 等专用字体。
    const mainGlyphs = Array.from(atlas.querySelectorAll<HTMLElement>('.katex-html *'))
      .filter(el => getComputedStyle(el).fontFamily.includes('KaTeX_Main'));
    for (const glyph of mainGlyphs) glyph.style.fontFamily = 'KaTeX_Main, serif';
  }
  await Promise.all(Array.from(atlas.querySelectorAll('img'), async (image) => {
    // 画布节点默认懒加载，离屏元素不会进入视口。
    image.loading = 'eager';
    await image.decode();
  }));
  // 先让新加载的公式样式参与排版，再等本次排版实际用到的字体。
  void atlas.offsetHeight;
  await document.fonts?.ready;
}

// KaTeX 每个字形都有多层 span。只复制实际排版样式，避免逐层枚举数百个浏览器属性。
const GLYPH_PROPERTIES = [
  'display', 'position', 'color', 'font-size', 'line-height', 'font-style', 'font-weight',
  'font-family', 'white-space', 'vertical-align', 'text-align', 'height', 'width', 'min-width',
  'max-width', 'border', 'padding', 'margin', 'top', 'left', 'right', 'bottom', 'overflow',
  'transform', 'transform-origin', 'box-sizing', 'text-indent', 'visibility', 'letter-spacing',
  'text-decoration',
];

function simpleMathPlugin(atlas: HTMLElement): SnapdomPlugin | undefined {
  const formulas = Array.from(atlas.querySelectorAll<HTMLElement>('.katex > .katex-html'));
  // 分式、矩阵、SVG、拉伸符号以及显式颜色/边线需保留完整样式，整批交回 snapdom。
  // KaTeX 的上/下划线和方框通过各边的独立属性绘制，border 简写无法完整表示。
  const complex = ':not(span), .mfrac, .mtable, .stretchy, [style*="color"], [style*="border"]';
  if (!formulas.length || formulas.length !== atlas.querySelectorAll('.katex').length ||
      formulas.some(formula => formula.querySelector(complex))) {
    return undefined;
  }
  return {
    name: 'mindmap-math',
    beforeRender(context) {
      const parents = context.clone?.querySelectorAll('.katex');
      if (parents?.length !== formulas.length) throw new Error('Missing formula in export');
      // 仅在副本中清除 snapdom 的标签默认值，保留原有字体内联和外层样式。
      context.baseCSS = (context.baseCSS ?? '') + '.katex-html,.katex-html *{all:revert}';
      formulas.forEach((formula, index) => {
        const copy = formula.cloneNode(true) as HTMLElement;
        const source = [formula, ...formula.querySelectorAll<HTMLElement>('span')];
        const target = [copy, ...copy.querySelectorAll<HTMLElement>('span')];
        source.forEach((element, i) => {
          const style = getComputedStyle(element);
          target[i].style.cssText = GLYPH_PROPERTIES.map(key => `${key}:${style.getPropertyValue(key)}`).join(';');
        });
        parents[index].appendChild(copy);
      });
    },
  };
}

async function captureBatch(
  host: HTMLElement,
  batch: Node[],
  scale: number,
  output: Map<string, string>,
  heights: Map<string, number>,
  vectors: Map<string, NativeMathNode>,
  sources?: ReadonlyMap<string, MindMapNode>,
  isCancelled?: () => boolean,
) {
  const atlas = host.querySelector<HTMLElement>('.react-flow__nodes');
  const cells = atlas?.querySelectorAll<HTMLElement>('.react-flow__node[data-id]');
  if (!atlas || !cells || cells.length !== batch.length) throw new Error('Missing rich export nodes');
  atlas.style.height = 'auto';
  atlas.style.width = `${Math.ceil(Math.max(...batch.map(node => node.width!)))}px`;
  await prepareContent(atlas);
  // 把 React 挂载和截图克隆分到两个任务，让浏览器有机会在两者之间处理输入。
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  if (isCancelled?.()) return;
  if (sources) {
    for (const cell of cells) {
      const id = cell.dataset.id!;
      const source = sources.get(id);
      if (!source) continue;
      const vector = await nativeMathSvg(cell, source).catch(() => undefined);
      if (isCancelled?.()) return;
      if (vector) {
        vectors.set(id, vector);
        heights.set(id, cell.getBoundingClientRect().height);
      }
    }
    if (batch.every(node => vectors.has(node.id))) return;
  }
  // 混合批次只截取剩下的节点，避免 snapdom 重新克隆已经矢量化的公式和内嵌路径。
  const bitmapCells = Array.from(cells).filter(cell => !vectors.has(cell.dataset.id!));
  const target = bitmapCells.length === 1 && cells.length > 1 ? bitmapCells[0] : atlas;
  const bounds = target.getBoundingClientRect();
  if (!bounds.width || !bounds.height) throw new Error('Empty rich export batch');
  const math = simpleMathPlugin(target);
  const canvas = await snapdom.toCanvas(target, {
    scale: Math.min(scale, 8192 / Math.max(bounds.width, bounds.height)),
    dpr: 1,
    fast: true,
    embedFonts: true,
    plugins: math ? [math] : [],
    // 默认 hide 会为折叠控件保留占位。公式只需可见的 KaTeX HTML，跳过隐藏的读屏副本。
    excludeMode: 'remove',
    exclude: [
      '.react-flow__handle', '.mm-node-actions', '.mm-collapse-wrap',
      '.katex-mathml', '[class~="group/ref"] > button',
      ...(math ? ['.katex-html'] : []),
    ],
  });
  if (isCancelled?.()) return;
  const sx = canvas.width / bounds.width;
  const sy = canvas.height / bounds.height;
  const crop = document.createElement('canvas');
  const ctx = crop.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable for rich export');
  for (const cell of bitmapCells) {
    const rect = cell.getBoundingClientRect();
    const x = Math.round((rect.left - bounds.left) * sx);
    const y = Math.round((rect.top - bounds.top) * sy);
    crop.width = Math.round((rect.right - bounds.left) * sx) - x;
    crop.height = Math.round((rect.bottom - bounds.top) * sy) - y;
    if (!crop.width || !crop.height || x < 0 || y < 0 ||
        x + crop.width > canvas.width || y + crop.height > canvas.height) {
      throw new Error('Invalid rich export node bounds');
    }
    ctx.drawImage(canvas, -x, -y);
    const png = crop.toDataURL('image/png');
    if (!png.startsWith('data:image/png;')) throw new Error('Could not encode rich export node');
    output.set(cell.dataset.id!, png);
    heights.set(cell.dataset.id!, rect.height);
  }
}

/** 仅挂载富内容节点。任一批次失败都应终止此次导出，不返回残缺的图片集。 */
export async function rasterizeRichNodes(
  layout: CanvasExportLayout,
  richNodeIds: readonly string[],
  scale = 2,
  onMeasure?: (id: string, height: number) => void,
  isCancelled?: () => boolean,
  onProgress?: (done: number, total: number) => void,
  onVector?: (id: string, vector: NativeMathNode) => void,
): Promise<ReadonlyMap<string, string>> {
  const output = new Map<string, string>();
  const heights = new Map<string, number>();
  const vectors = new Map<string, NativeMathNode>();
  if (!richNodeIds.length) return output;
  const sources = onVector && getCachedNodeIndex(layout.root).nodeById;
  const ids = new Set(richNodeIds);
  const rich = layout.nodes.filter(node => ids.has(node.id));
  if (rich.length !== ids.size) throw new Error('Missing rich export layout');

  // 共享只读根引用，隔离编辑、选中与测高。节点仍可从原树读取图片、摘录、复选框和分支颜色。
  const store = createMindMapStore();
  store.setState({
    document: { ...store.getState().document, root: layout.root },
    styleId: layout.styleId,
    setMeasuredNodeHeight: () => {},
  });
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;right:100%;top:0;width:640px;height:480px;pointer-events:none';
  const root = createRoot(host);
  document.body.appendChild(host);
  try {
    for (let i = 0; i < rich.length; i += BATCH_SIZE) {
      if (isCancelled?.()) throw new DOMException('Export cancelled', 'AbortError');
      const batch = rich.slice(i, i + BATCH_SIZE).map(node => {
        if (!node.width || !node.height) throw new Error('Missing rich export dimensions');
        return {
          ...node,
          position: { x: 0, y: 0 },
          measured: { width: node.width, height: node.height },
          // 未进入视口的图片和公式只有估算高度，保持画布宽度并允许内容自然撑高。
          height: undefined,
          style: { ...node.style, position: 'relative' as const, minHeight: node.height, height: 'auto' },
        };
      });
      flushSync(() => root.render(
        <MindMapStoreContext.Provider value={store}>
          <ReactFlowProvider key={i} initialNodes={batch}>
            <RichNodeBatch nodes={batch} styleId={layout.styleId} />
          </ReactFlowProvider>
        </MindMapStoreContext.Provider>,
      ));
      const result = await withTimeout(
        captureBatch(host, batch, scale, output, heights, vectors, sources, isCancelled), 15_000, 'Rich node export',
      );
      // 在超时包装外抛出取消，避免被捕获成截图失败并触发整图回退。
      if (isCancelled?.()) throw new DOMException('Export cancelled', 'AbortError');
      if (!result.ok) throw result.error;
      onProgress?.(output.size + vectors.size, rich.length);
    }
    if (isCancelled?.()) throw new DOMException('Export cancelled', 'AbortError');
    if (output.size + vectors.size !== ids.size) throw new Error('Incomplete rich export');
    if (onVector) for (const [id, vector] of vectors) onVector(id, vector);
    if (onMeasure) for (const [id, height] of heights) onMeasure(id, height);
    return output;
  } finally {
    root.unmount();
    host.remove();
  }
}
