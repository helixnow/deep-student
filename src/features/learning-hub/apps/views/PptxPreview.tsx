/**
 * PPTX 演示文稿预览组件
 * 使用 pptx-preview 库将 PPTX 文档渲染为 HTML
 *
 * 工具栏已移至 FileContentView 统一管理
 * 幻灯片导航已移至底部 UnifiedPreviewToolbar
 *
 * 布局：左侧内联缩略图导航栏（文档流内收缩主内容区，md 及以上显示）
 * + 主滚动区（幻灯片卡片纵向堆叠）+ 右下角当前页浮标（滚动时淡入淡出）。
 *
 * 样式存活说明：pptx-preview 库的所有幻灯片样式均通过
 * element.style.setProperty 以行内样式写入（不注入 <style> 标签），
 * 而 sanitizeRenderedDom 的 ALLOWED_ATTR 包含 style，因此消毒后视觉不丢失。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { init as initPptxPreview } from 'pptx-preview';
import type JSZip from 'jszip';
import { preferredScrollBehavior } from '@/styles/motion-springs';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import { DsButton } from '@/components/ui/DsButton';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import {
  normalizeBase64,
  decodeBase64ToArrayBuffer,
  waitForNextFrame,
} from './previewUtils';
import { inspectOfficeZipContainer, inspectOfficeZipRanges } from './officeZipContainer';
import { sanitizeRenderedDom } from './sanitizeRenderedDom';
import { OFFICE_MATH, renderOfficeMath } from './officeMath';
import { parseSlideXml, readSlidePaths, selectAlternateContent } from './office/slideReadXml';
import { desktopSlideSource, type SlideSource } from './office/slideSource';
import { inlineSlideSource, openSlideArchive } from './office/slideArchive';
import { createSlideViewport } from './office/slideViewport';
import type { SlideNavInfo } from './UnifiedPreviewToolbar';

// PPTX 幻灯片选择器（pptx-preview 库生成的结构）
const PPTX_SLIDE_SELECTOR = '.pptx-preview-slide-wrapper';

// pptx-preview 的 preview() 和 destroy() 都会广播全局 destroy，清空其他实例
// 尚未消毒成静态 DOM 的图表。只保护图表初始化到 SVG 快照这一帧，不串行解包或 XML 回退。
const chartPaints = new Set<Promise<void>>();

async function waitForChartSnapshots(): Promise<void> {
  while (chartPaints.size) await Promise.allSettled(chartPaints);
}

function prepareStaticCharts(previewer: ReturnType<typeof initPptxPreview>): Promise<void> {
  // 库在 setTimeout(0) 中把节点的 options 交给 ECharts。静态快照必须直接绘制
  // 最终值，否则会把入场动画中高度仍接近 0 的柱状图永久保留下来。
  const source = previewer.pptx;
  const layers = [...(source?.slides ?? []), ...(source?.slideLayouts ?? []), ...(source?.slideMaster ?? [])];
  for (const layer of layers) {
    const nodes = [...(layer.nodes ?? [])];
    while (nodes.length) {
      const node = nodes.pop();
      if (node?.nodes) nodes.push(...node.nodes);
      const options = node?.options;
      if (!options?.series) continue;
      options.animation = false;
      // A missing Office color scheme becomes an empty array. Let ECharts
      // choose its palette, otherwise every bar and line has no paint.
      if (Array.isArray(options.color) && !options.color.length) delete options.color;
    }
  }
  return new Promise<void>((resolve) => window.setTimeout(resolve, 0)).then(waitForNextFrame);
}

// SVG paint opacity is lost when rebuilding the sanitized DOM. ECharts uses
// a transparent black path behind each title and legend. Preserve only these
// numeric properties as CSS, which passes through the existing style sanitizer.
function preserveChartOpacity(container: HTMLElement) {
  for (const property of ['fill-opacity', 'stroke-opacity']) {
    container.querySelectorAll<SVGElement>(`.chart-node svg [${property}]`).forEach(element => {
      const value = Number(element.getAttribute(property));
      if (value >= 0 && value <= 1 && !element.style.getPropertyValue(property)) {
        element.style.setProperty(property, String(value));
      }
    });
  }
}

/** 缩略图画布固定宽度（px），克隆节点按此宽度等比缩放 */
const THUMB_WIDTH = 104;

/** 当前页浮标在最后一次滚动/跳转后保持可见的时长（ms） */
const PAGE_BADGE_LINGER_MS = 1400;

/** 程序化平滑滚动的静止判定窗口（ms）：超过该时长无滚动事件即视为到位 */
const PROGRAMMATIC_SCROLL_SETTLE_MS = 160;

const CORRUPT_ARCHIVE_ERROR_RE =
  /central directory|corrupted zip|invalid zip|unexpected end|bad archive|invalid signature|not a valid|malformed|truncated|xml|invalid (?:block|stored|distance|code|bit|literal)|incorrect (?:header|data) check|unknown compression|uncompressed data size mismatch|data size mismatch|crc|deflate|inflate/i;

/** 判断 pptx-preview 渲染后的幻灯片是否存在任何可见内容（文字/图片/矢量/表格）。 */
function hasVisiblePptxContent(slides: NodeListOf<Element>): boolean {
  for (let i = 0; i < slides.length; i += 1) {
    const slide = slides[i];
    if ((slide.textContent ?? '').trim().length > 0) return true;
    if (slide.querySelector('img, svg, canvas, table, video, audio')) return true;
  }
  return false;
}

interface FallbackPptxSlide {
  index: number;
  blocks: HTMLElement[];
}

// 仅恢复文字、换行和展示型公式，不能让幻灯片内容直接进入 innerHTML。
function paragraphContent(paragraph: Element, rendered?: Element): DocumentFragment {
  const content = document.createDocumentFragment();
  // Reuse sanitized text runs when inserting omitted equations. Replacing them
  // with plain text would discard the document's own font and foreground.
  const runs = rendered?.querySelectorAll<HTMLElement>(':scope > span');
  let runIndex = 0;
  const nodes = paragraph.getElementsByTagName('*');
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.namespaceURI === OFFICE_MATH && node.localName === 'oMath') {
      const formula = renderOfficeMath(node);
      const color = runs?.[runIndex - 1]?.style.color || runs?.[runIndex]?.style.color;
      if (color) formula.setAttribute('style', `color: ${color}`);
      content.append(formula);
      i += node.getElementsByTagName('*').length;
    } else if (node.localName === 't') {
      const text = node.textContent ?? '';
      const run = runs?.[runIndex++];
      content.append(run?.textContent?.replace(/\u00a0/g, ' ') === text ? run : text);
    } else if (node.localName === 'br') {
      content.append(document.createElement('br'));
    }
  }
  return content;
}

// pptx-preview 的解析结果仍含公式，但渲染时直接略过。只读取有公式的页，
// 保留原布局、图片和图表，避免为文本框重新构造整份文稿。
function containsOfficeMath(source: unknown): boolean {
  return !!source && typeof source === 'object' && Object.entries(source)
    .some(([key, value]) => key.endsWith(':oMath') || containsOfficeMath(value));
}

type PresentationModel = ReturnType<typeof initPptxPreview>['pptx'];
type SlideModel = PresentationModel['slides'][number];

function subtitleSize(shape: SlideModel['nodes'][number] | undefined, level: string) {
  const levelSize = shape?.textBody?.lstStyle?.[level]?.defRPr?.size;
  if (levelSize != null) return levelSize;
  // The parser exposes level styles but leaves the default paragraph in DrawingML.
  const raw = shape?.source?.['p:txBody']?.['a:lstStyle']?.['a:defPPr']?.['a:defRPr']?.attrs?.sz;
  const points = Number(raw) / 100;
  return Number.isFinite(points) && points > 0 ? points : undefined;
}

// pptx-preview applies titleStyle to subTitle too. A subtitle inherits the
// body size unless the placeholder or paragraph defines its own size.
function restoreSubtitleSize(slide: SlideModel, node: SlideModel['nodes'][number]) {
  if (node.type !== 'subTitle' || !node.textBody) return;
  const layout = slide.slideLayout;
  const master = layout?.slideMaster;
  if (!master) return;
  const layoutSubtitle = layout.nodes.find(shape => shape.type === 'subTitle');
  const masterSubtitle = master.nodes.find(shape => shape.type === 'subTitle');
  for (const paragraph of node.textBody.paragraphs) {
    const level = `lvl${Number(paragraph.props.level ?? 0) + 1}`;
    const size = paragraph.props.defRPr?.size ?? subtitleSize(node, level) ??
      subtitleSize(layoutSubtitle, level) ?? subtitleSize(masterSubtitle, level) ??
      master.textStyles.bodyStyle[level]?.defRPr?.size;
    if (size) paragraph.inheritRProps.size = size;
  }
}

// pptx-preview only reads direct drawing nodes. PowerPoint can place an entire
// text box (including its placeholder and surrounding prose) inside mc:Choice.
// Choose the math-bearing version where supported, otherwise the fallback.
// Rebuild only affected slide nodes; never recompress the entire media archive.
async function restoreAlternateShapes(slide: SlideModel) {
  const tree = slide.source?.['p:sld']?.['p:cSld']?.['p:spTree'];
  const alternate = tree?.['mc:AlternateContent'];
  if (!alternate) return;
  const keys = ['p:sp', 'p:pic', 'p:graphicFrame', 'p:grpSp', 'p:cxnSp'];
  let changed = false;
  for (const item of [alternate].flat()) {
    const choices = [item['mc:Choice']].flat().filter(Boolean);
    const branch = [choices.find(containsOfficeMath), item['mc:Fallback'], ...choices]
      .find(candidate => candidate && keys.some(key => candidate[key]));
    for (const key of keys) {
      if (!branch?.[key]) continue;
      tree[key] = [tree[key] ?? [], branch[key]].flat();
      changed = true;
    }
  }
  if (changed) {
    slide.nodes = [];
    await slide._loadNodes();
  }
}

type Transform = Record<string, { attrs?: Record<string, string> } | undefined>;
interface DrawingNode {
  source?: Record<string, { 'a:xfrm'?: Transform }>;
  offset: { x: number; y: number };
  extend: { w: number; h: number };
  nodes?: DrawingNode[];
}

// Nested groups may use tiny local units. Converting each coordinate to whole
// pixels before applying the parent scale collapses a valid child to zero.
function positionGroup(group: DrawingNode) {
  const transform = group.source?.['p:grpSpPr']?.['a:xfrm'];
  const origin = transform?.['a:chOff']?.attrs;
  const extent = transform?.['a:chExt']?.attrs;
  if (!group.nodes || !origin || !extent || !(+extent.cx > 0 && +extent.cy > 0)) return;
  const scaleX = group.extend.w / +extent.cx;
  const scaleY = group.extend.h / +extent.cy;
  for (const child of group.nodes) {
    const local = child.source?.['p:grpSpPr']?.['a:xfrm'] ?? child.source?.['p:spPr']?.['a:xfrm'];
    const off = local?.['a:off']?.attrs;
    const ext = local?.['a:ext']?.attrs;
    if (!off || !ext) continue;
    const x = (+off.x - +origin.x) * scaleX;
    const y = (+off.y - +origin.y) * scaleY;
    const w = +ext.cx * scaleX;
    const h = +ext.cy * scaleY;
    if (![x, y, w, h].every(Number.isFinite) || w < 0 || h < 0) continue;
    child.offset = { x, y };
    child.extend = { w, h };
    positionGroup(child);
  }
}

// Read only numeric cache values already embedded in this presentation. Two
// axes may omit different points, so join by OOXML index, never array position.
function scatterPoints(series: Element, axis: 'xVal' | 'yVal') {
  const points = new Map<number, number>();
  const source = series.getElementsByTagNameNS('*', axis)[0];
  for (const point of Array.from(source?.getElementsByTagNameNS('*', 'pt') ?? [])) {
    const index = point.getAttribute('idx');
    const value = point.getElementsByTagNameNS('*', 'v')[0]?.textContent?.trim();
    if (index && Number.isSafeInteger(+index) && value && Number.isFinite(+value)) points.set(+index, +value);
  }
  return points;
}

async function restoreScatterChart(zip: JSZip, path: string | undefined) {
  if (!path || !/^ppt\/charts\/[^/\\]+\.xml$/i.test(path)) return;
  const xml = await zip.file(path)?.async('string');
  if (!xml) return;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const chart = doc.getElementsByTagNameNS('*', 'scatterChart')[0];
  if (!chart) return;
  const style = chart.getElementsByTagNameNS('*', 'scatterStyle')[0]?.getAttribute('val') || 'marker';
  const lines = /^(line|smooth)/.test(style);
  const series = Array.from(chart.getElementsByTagNameNS('*', 'ser'), item => {
    const x = scatterPoints(item, 'xVal');
    const y = scatterPoints(item, 'yVal');
    const data = Array.from(x.keys()).sort((a, b) => a - b)
      .filter(index => y.has(index)).map(index => [x.get(index), y.get(index)]);
    const label = item.getElementsByTagNameNS('*', 'tx')[0];
    return {
      type: lines ? 'line' : 'scatter', data,
      name: label?.getElementsByTagNameNS('*', 'v')[0]?.textContent ?? '',
      showSymbol: /marker/i.test(style), smooth: style.startsWith('smooth'), silent: true,
    };
  }).filter(item => item.data.length);
  if (!series.length) return;
  return {
    series, animation: false, tooltip: { show: false },
    xAxis: { type: 'value', scale: true }, yAxis: { type: 'value', scale: true },
    grid: { top: 20, bottom: 12, left: 12, right: 24, containLabel: true },
    legend: { show: series.length > 1 },
  };
}

async function renderSlideModel(
  previewer: ReturnType<typeof initPptxPreview>, buffer: ArrayBuffer,
  emptyChart: string, isCurrent: () => boolean,
) {
  // Older preview adapters expose only the combined entry point.
  if (typeof previewer.load !== 'function') return previewer.preview(buffer);
  const source = await previewer.load(buffer);
  for (const slide of source.slides) {
    if (!isCurrent()) return;
    await restoreAlternateShapes(slide);
    for (const node of slide.nodes) {
      positionGroup(node);
      restoreSubtitleSize(slide, node);
      if (node.options?.series?.length !== 0) continue;
      const id = node.source?.['a:graphic']?.['a:graphicData']?.['c:chart']?.attrs?.['r:id'];
      if (!id) continue;
      const chart = await restoreScatterChart(source._zipContents, slide.rels[id]?.target);
      node.options = chart ?? {
        series: [], animation: false,
        title: { text: emptyChart, left: 'center', top: 'middle', textStyle: { fontSize: 14, fontWeight: 'normal' } },
      };
    }
  }
  if (!isCurrent()) return;
  source.slides.forEach((_, index) => previewer.htmlRender.renderSlide(index));
}

async function restoreSlideMath(zip: JSZip, path: string, slide: Element): Promise<void> {
  const xml = await zip.file(path)?.async('string');
  if (!xml) return;
  const source = parseSlideXml(xml, 'sld');
  selectAlternateContent(source);
  const paragraphs = source.getElementsByTagNameNS('*', 'p');
  const rendered = slide.querySelectorAll('.slide-wrapper p');
  if (paragraphs.length !== rendered.length) return;
  rendered.forEach((target, index) => {
    const paragraph = paragraphs[index];
    if (paragraph.getElementsByTagNameNS(OFFICE_MATH, 'oMath').length) {
      target.replaceChildren(paragraphContent(paragraph, target));
    }
  });
}

async function embeddedSlideImages(zip: JSZip, path: string): Promise<Map<string, string>> {
  const images = new Map<string, string>();
  const rels = await zip.file(path.replace(/([^/]+)$/, '_rels/$1.rels'))?.async('string');
  if (!rels) return images;
  const xml = new DOMParser().parseFromString(rels, 'application/xml');
  for (const rel of Array.from(xml.getElementsByTagNameNS('*', 'Relationship'))) {
    const id = rel.getAttribute('Id');
    if (!id || rel.getAttribute('TargetMode') === 'External' || !rel.getAttribute('Type')?.endsWith('/image')) continue;
    const target = rel.getAttribute('Target') ?? '';
    const match = /^(?:\.\.\/|\/?ppt\/)(media\/[^/\\]+\.(png|jpe?g|gif|webp|bmp))$/i.exec(target);
    if (!match) continue;
    const data = await zip.file('ppt/' + match[1])?.async('base64');
    const type = match[2].toLowerCase().replace(/^jpg$/, 'jpeg');
    if (data) images.set(id, 'data:image/' + type + ';base64,' + data);
  }
  return images;
}

// 部分 PptxGenJS 文稿为每页声明一个母版，实际共用第一个。pptx-preview
// 遇到不存在的母版就停止加载，返回 0 页。只在内存副本中过滤未引用的
// 孤立类型声明，不能移除被引用的母版或跳过原稿中的页面。
async function withoutUnusedMasterDeclarations(zip: JSZip): Promise<ArrayBuffer | null> {
  const typePath = '[Content_Types].xml';
  const types = await zip.file(typePath)?.async('string');
  const rels = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
  if (!types || !rels) return null;
  const parser = new DOMParser();
  const relationships = parser.parseFromString(rels, 'application/xml');
  if (relationships.documentElement.localName !== 'Relationships') return null;
  const used = new Set(Array.from(relationships.getElementsByTagNameNS('*', 'Relationship'),
    rel => rel.getAttribute('Target')?.split('/').pop()));
  const doc = parser.parseFromString(types, 'application/xml');
  const unused = Array.from(doc.getElementsByTagNameNS('*', 'Override')).filter(node => {
    const path = node.getAttribute('PartName')?.match(/^\/ppt\/slideMasters\/(slideMaster\d+\.xml)$/);
    return path && !used.has(path[1]) && !zip.file(path[0].slice(1));
  });
  if (!unused.length) return null;
  unused.forEach(node => node.remove());
  zip.file(typePath, new XMLSerializer().serializeToString(doc));
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
}

// pptx-preview 按文件编号排序，且部分解析失败时仍可能成功返回前几张。
// 复用已解包的目录按文稿顺序排列。缺页时交给完整的 XML 回退路径处理。
async function orderRenderedSlides(
  previewer: ReturnType<typeof initPptxPreview>,
  slides: NodeListOf<Element>,
): Promise<boolean> {
  const source = previewer.pptx;
  if (!source?._zipContents) return true;
  const paths = await readSlidePaths(source._zipContents);
  if (paths.length !== slides.length) return false;
  for (const [index, slide] of source.slides.entries()) {
    if (slides[index] && containsOfficeMath(slide.source)) {
      await restoreSlideMath(source._zipContents, slide.name, slides[index]);
    }
  }
  if (paths.every((path, i) => source.slides[i]?.name === path)) return true;
  const byPath = new Map(source.slides.map((slide, i) => [slide.name, slides[i]]));
  const ordered = paths.map((path) => byPath.get(path));
  if (!ordered.every((slide): slide is Element => !!slide)) return false;
  slides[0].parentElement?.replaceChildren(...ordered);
  return true;
}

/**
 * 极简/非标准 PPTX 回退渲染器：
 * 部分无母版/无坐标框（<a:xfrm>）的合法 OOXML 演示文稿会被 pptx-preview 渲染成空画布。
 * 按演示顺序保留段落和表格。所有文本通过 textContent 写入，不复制 XML 属性和样式。
 */
async function renderMinimalPptxFallback(
  container: HTMLElement,
  buffer: ArrayBuffer,
  renderWidth: number,
  isCurrent: () => boolean,
): Promise<number> {
  if (typeof DOMParser === 'undefined') return 0;
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(buffer);
  const slidePaths = await readSlidePaths(zip);
  if (slidePaths.length === 0) return 0;

  const slides: FallbackPptxSlide[] = [];
  for (let i = 0; i < slidePaths.length; i += 1) {
    if (!isCurrent()) return 0;
    const xml = await zip.file(slidePaths[i])?.async('string');
    if (!isCurrent()) return 0;
    if (!xml) throw new Error('Missing slide XML');
    const doc = parseSlideXml(xml, 'sld');
    selectAlternateContent(doc);
    const blocks: FallbackPptxSlide['blocks'] = [];
    const images = doc.getElementsByTagNameNS('*', 'pic').length
      ? await embeddedSlideImages(zip, slidePaths[i]) : null;
    if (!isCurrent()) return 0;
    const allNodes = doc.getElementsByTagName('*');
    for (let j = 0; j < allNodes.length; j += 1) {
      const el = allNodes[j];
      if (el.localName === 'tbl') {
        const scroll = document.createElement('div');
        scroll.style.overflowX = 'auto';
        const table = document.createElement('table');
        table.style.width = '100%';
        table.style.whiteSpace = 'pre-wrap';
        table.style.overflowWrap = 'anywhere';
        for (const tr of Array.from(el.children).filter(row => row.localName === 'tr')) {
          const row = table.insertRow();
          for (const tc of Array.from(tr.children).filter(cell => cell.localName === 'tc')) {
            if (['hMerge', 'vMerge'].some(attr => ['1', 'true'].includes(tc.getAttribute(attr) ?? ''))) continue;
            const cell = row.insertCell();
            cell.style.minWidth = '5em';
            if (tc.hasAttribute('gridSpan')) cell.colSpan = Math.max(1, Number(tc.getAttribute('gridSpan')) || 1);
            if (tc.hasAttribute('rowSpan')) cell.rowSpan = Math.max(1, Number(tc.getAttribute('rowSpan')) || 1);
            Array.from(tc.getElementsByTagNameNS('*', 'p')).forEach((paragraph, index) => {
              if (index) cell.append('\n');
              cell.append(paragraphContent(paragraph));
            });
          }
        }
        scroll.append(table);
        if (table.querySelector('td')) blocks.push(scroll);
        // Cell paragraphs belong to this table and must not be repeated below it.
        j += el.getElementsByTagName('*').length;
      } else if (el.localName === 'pic' && images) {
        const blip = el.getElementsByTagNameNS('*', 'blip')[0];
        const src = images.get(blip?.getAttribute('r:embed') ?? '');
        if (src) {
          const image = document.createElement('img');
          image.alt = el.getElementsByTagNameNS('*', 'cNvPr')[0]?.getAttribute('descr') ?? '';
          image.loading = 'lazy';
          image.src = src;
          blocks.push(image);
        }
      } else if (el.localName === 'p') {
        const line = paragraphContent(el);
        if (!line.textContent?.trim()) continue;
        const p = document.createElement(blocks.length === 0 ? 'h2' : 'p');
        p.append(line);
        blocks.push(p);
      }
    }
    slides.push({ index: i + 1, blocks });
  }

  if (!slides.some(slide => slide.blocks.length)) return 0;

  const width = Math.max(320, Math.min(960, Math.round(renderWidth || 960)));
  const height = Math.round((width * 9) / 16);

  container.innerHTML = '';
  const wrapper = document.createElement('div');
  wrapper.className = 'pptx-preview-wrapper';

  for (const slide of slides) {
    const card = document.createElement('div');
    card.className = `pptx-preview-slide-wrapper pptx-preview-slide-wrapper-${slide.index - 1} pptx-fallback-slide`;
    card.style.width = `${width}px`;
    card.style.minHeight = `${height}px`;
    card.style.position = 'relative';
    card.style.boxSizing = 'border-box';
    card.style.padding = width < 480 ? '24px' : '40px 48px';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.justifyContent = 'center';
    card.style.gap = '14px';
    card.style.color = 'hsl(var(--card-foreground))';
    card.style.background = 'hsl(var(--card))';

    const inner = document.createElement('div');
    inner.className = 'slide-wrapper';
    inner.style.display = 'flex';
    inner.style.flexDirection = 'column';
    inner.style.gap = '12px';

    slide.blocks.forEach((p, pIdx) => {
      inner.appendChild(p);
      if (p.tagName !== 'P' && p.tagName !== 'H2') return;
      p.style.margin = '0';
      p.style.overflowX = 'auto';
      p.style.lineHeight = pIdx === 0 ? '1.35' : '1.6';
      p.style.fontSize = pIdx === 0 ? '24px' : '16px';
      p.style.fontWeight = pIdx === 0 ? '600' : '400';
      p.style.color = pIdx === 0 ? 'hsl(var(--card-foreground))' : 'hsl(var(--muted-foreground))';
      p.style.wordBreak = 'break-word';
    });

    card.appendChild(inner);
    wrapper.appendChild(card);
  }

  container.appendChild(wrapper);
  return slides.length;
}

async function renderPresentation(
  normalizedBuffer: ArrayBuffer, renderWidth: number, emptyChart: string, current: () => boolean,
) {
  await waitForChartSnapshots();
  if (!current()) return;
  // 主库和 XML 回退都只写入本次渲染的离屏节点。消毒、页序校正和
  // 异步读取全部完成后再提交，旧文稿的迟到结果不能触及新文稿。
  const detached = document.createElement('div');
  const previewer = initPptxPreview(detached, { width: renderWidth });
  let primaryFailedError: unknown = null;
  try {
    try {
      await renderSlideModel(previewer, normalizedBuffer, emptyChart, current);
      const source = previewer.pptx;
      if (current() && source?._zipContents && !source.slides.length) {
        const repaired = await withoutUnusedMasterDeclarations(source._zipContents);
        if (repaired) {
          await waitForChartSnapshots();
          if (!current()) return;
          await renderSlideModel(previewer, repaired, emptyChart, current);
        }
      }
    } catch (previewErr: unknown) {
      primaryFailedError = previewErr;
    }

    // 图表由库的 setTimeout(0) + zrender 下一帧生成。消毒重建节点前
    // 保留 SVG 快照，即使期间卸载也须等实例完成初始化后再销毁。
    if (detached.querySelector('.chart-node')) {
      const paint = prepareStaticCharts(previewer);
      chartPaints.add(paint);
      try {
        await paint;
        preserveChartOpacity(detached);
      } finally {
        chartPaints.delete(paint);
      }
    }
    if (!current()) return;
    if (!primaryFailedError) sanitizeRenderedDom(detached);
    const primarySlides = detached.querySelectorAll(PPTX_SLIDE_SELECTOR);
    const complete = !primaryFailedError && primarySlides.length > 0 &&
      await orderRenderedSlides(previewer, primarySlides);
    if (!current()) return;
    if (!complete || !hasVisiblePptxContent(primarySlides)) {
      const fallbackCount = await renderMinimalPptxFallback(
        detached, normalizedBuffer, renderWidth, current,
      );
      if (!current()) return;
      if (!complete && !fallbackCount) {
        throw primaryFailedError ?? new Error('No previewable slides');
      }
    }
  } finally {
    // 消毒后展示的是静态 DOM，原图表不再参与交互或布局。
    try {
      await waitForChartSnapshots();
      for (const url of Object.values(previewer.pptx?.medias ?? {})) {
        if (url.startsWith('blob:')) URL.revokeObjectURL(url);
      }
      previewer.destroy();
    } catch {
      // 清理失败不能阻止展示已生成的内容。
    }
  }
  return detached;
}

/** 缩略图元数据：原始幻灯片尺寸（未缩放的 CSS 像素）。克隆节点惰性生成 */
interface SlideThumbMeta {
  width: number;
  height: number;
}

/** 缩略图惰性挂载的预取边距：进入该范围才克隆 DOM，离开则卸载回收 */
const THUMB_LAZY_ROOT_MARGIN = '160px 0px';

interface PptxPreviewProps {
  /** Base64 编码的 PPTX 文件内容 */
  base64Content: string;
  slideSource?: SlideSource;
  /** 文件名 */
  fileName: string;
  /** 自定义类名 */
  className?: string;
  /** 外部控制：缩放比例（由 FileContentView 管理） */
  zoomScale?: number;
  /** 幻灯片导航信息变更回调（用于底部工具栏显示页码控制） */
  onSlideInfoChange?: (info: SlideNavInfo | null) => void;
}

/**
 * 单个幻灯片缩略图按钮
 *
 * 缩略图通过克隆主内容 DOM + CSS transform 缩放实现（成本最低，
 * 无需 canvas 快照）。克隆惰性进行：仅当缩略图滚入预取范围时才
 * 从主渲染区克隆对应幻灯片，滚出后立即卸载回收——大型演示文稿
 * （上百页）的活跃克隆体因此恒定在可视区规模，不随页数线性增长。
 * 克隆节点去除了 pptx-preview-slide-wrapper 类，避免污染选区定位契约
 * （FilePreviewAppWindow.getPreviewSelectionMetadata 依赖该类）。
 */
const SlideThumbnail: React.FC<{
  index: number;
  isActive: boolean;
  meta: SlideThumbMeta | undefined;
  cloneSlide: (index: number, show: (node: HTMLElement) => void) => (() => void) | undefined;
  onSelect: (index: number) => void;
  label: string;
}> = ({ index, isActive, meta, cloneSlide, onSelect, label }) => {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);

  const thumbWidth = meta?.width || 960;
  const thumbHeight = meta
    ? Math.max(1, Math.round((THUMB_WIDTH / meta.width) * meta.height))
    : Math.round((THUMB_WIDTH * 9) / 16);

  // 惰性挂载哨兵：观察按钮自身是否接近可视区（含祖先滚动容器裁剪）
  useEffect(() => {
    const button = buttonRef.current;
    if (!button) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setInView(entry.isIntersecting);
        }
      },
      { rootMargin: THUMB_LAZY_ROOT_MARGIN }
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, []);

  // 进入预取范围时克隆并挂载（受控 DOM 注入，源节点已消毒），离开时卸载
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.replaceChildren();
    if (!inView || !meta) return;
    const stop = cloneSlide(index, node => {
      node.style.position = 'absolute';
      node.style.top = '0';
      node.style.left = '0';
      node.style.transform = `scale(${THUMB_WIDTH / thumbWidth})`;
      node.style.transformOrigin = 'top left';
      canvas.replaceChildren(node);
    });
    return () => {
      stop?.();
      canvas.replaceChildren();
    };
  }, [inView, meta, index, cloneSlide, thumbWidth]);

  // 当前页变化时让活动缩略图保持在可视范围内
  useEffect(() => {
    if (!isActive) return;
    buttonRef.current?.scrollIntoView({
      block: 'nearest',
      behavior: preferredScrollBehavior(),
    });
  }, [isActive]);

  return (
    <DsButton
      ref={buttonRef}
      variant="ghost"
      size="sm"
      type="button"
      onClick={() => onSelect(index)}
      aria-label={label}
      aria-current={isActive ? 'true' : undefined}
      tabIndex={isActive ? 0 : -1}
      className={`relative !h-auto self-center overflow-hidden rounded-md border !p-0 focus-visible:ring-offset-1 focus-visible:ring-offset-background ${
        isActive
          ? 'border-primary shadow-sm ring-1 ring-primary'
          : 'border-border/60 hover:border-border hover:shadow-sm'
      }`}
    >
      <div
        ref={canvasRef}
        aria-hidden
        className="pptx-thumb-canvas relative overflow-hidden bg-white"
        style={{ width: THUMB_WIDTH, height: thumbHeight }}
      />
      <span
        aria-hidden
        className={`absolute left-1 top-1 rounded px-1 text-2xs font-medium leading-4 tabular-nums shadow-sm transition-colors duration-150 ${
          isActive
            ? 'bg-primary text-primary-foreground'
            : 'bg-background/85 text-muted-foreground'
        }`}
      >
        {index + 1}
      </span>
    </DsButton>
  );
};

/**
 * PPTX 演示文稿预览组件
 * 将 PPTX 文件渲染为可视化的幻灯片内容
 */
export const PptxPreview: React.FC<PptxPreviewProps> = ({
  base64Content,
  slideSource,
  fileName,
  className = '',
  zoomScale: externalZoomScale,
  onSlideInfoChange,
}) => {
  const { t } = useTranslation(['learningHub']);
  const emptyChart = t('learningHub:docPreview.chartUnavailable', { defaultValue: t('learningHub:file.loadFailed') });
  const slideError = t('learningHub:docPreview.renderPptxFailed');
  const slideViewportRef = useRef<ReturnType<typeof createSlideViewport> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const renderTokenRef = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const thumbMetasRef = useRef<SlideThumbMeta[]>([]);
  const [thumbsVersion, setThumbsVersion] = useState(0);
  const [thumbnailsOpen, setThumbnailsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const error = errorKey ? t(errorKey) : null;
  const [currentSlide, setCurrentSlide] = useState(0);
  const [totalSlides, setTotalSlides] = useState(0);
  const [autoScale, setAutoScale] = useState(1);
  const [badgeVisible, setBadgeVisible] = useState(false);
  const badgeTimerRef = useRef<number | null>(null);
  // ★ 程序化跳转期间抑制 IntersectionObserver 回写 currentSlide：
  //   平滑滚动途经的中间幻灯片不应闪烁高亮（缩略图会跟着逐张 scrollIntoView 抖动）
  const programmaticScrollRef = useRef(false);
  const programmaticSettleTimerRef = useRef<number | null>(null);

  const armProgrammaticSettleTimer = useCallback(() => {
    if (programmaticSettleTimerRef.current) {
      window.clearTimeout(programmaticSettleTimerRef.current);
    }
    programmaticSettleTimerRef.current = window.setTimeout(() => {
      programmaticScrollRef.current = false;
      programmaticSettleTimerRef.current = null;
    }, PROGRAMMATIC_SCROLL_SETTLE_MS);
  }, []);

  // 使用外部控制的缩放值（由 FileContentView 统一管理）
  const zoomScale = externalZoomScale ?? 1;

  const effectiveScale = useMemo(
    () => Number((autoScale * zoomScale).toFixed(3)),
    [autoScale, zoomScale]
  );

  // 当前页浮标：滚动/跳转时短暂显示，随后淡出
  const flashBadge = useCallback(() => {
    setBadgeVisible(true);
    if (badgeTimerRef.current) window.clearTimeout(badgeTimerRef.current);
    badgeTimerRef.current = window.setTimeout(
      () => setBadgeVisible(false),
      PAGE_BADGE_LINGER_MS
    );
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;

    let isMounted = true;
    const controller = new AbortController();
    const renderToken = ++renderTokenRef.current;
    const container = containerRef.current;

    const renderPptx = async () => {
      setIsLoading(true);
      setErrorKey(null);
      setAutoScale(1);
      // 切换文件时立即清除旧的幻灯片导航信息，避免工具栏显示过期页码
      setTotalSlides(0);
      setCurrentSlide(0);
      setThumbnailsOpen(false);
      setBadgeVisible(false);
      thumbMetasRef.current = [];
      setThumbsVersion((v) => v + 1);

      try {
        const normalizedBase64 = slideSource ? '' : normalizeBase64(base64Content);
        if (!slideSource && !normalizedBase64) {
          if (isMounted && renderToken === renderTokenRef.current) {
            setErrorKey('learningHub:docPreview.emptyContent');
            setIsLoading(false);
          }
          return;
        }

        // 先让加载指示器完成绘制，再进行重解码/渲染
        await waitForNextFrame();
        if (!isMounted || renderToken !== renderTokenRef.current) return;

        // Inspect small packages in memory. For large packages only decode ZIP ranges.
        const source = slideSource
          ? await desktopSlideSource(slideSource, controller.signal)
          : inlineSlideSource(normalizedBase64);
        const inline = !slideSource && source.size < 8 * 1024 * 1024;
        const inspected = inline
          ? inspectOfficeZipContainer(decodeBase64ToArrayBuffer(normalizedBase64))
          : await inspectOfficeZipRanges(source);
        const containerIssue = inspected.issue;
        if (containerIssue) {
          if (isMounted && renderToken === renderTokenRef.current) {
            setErrorKey(
              containerIssue === 'encrypted-or-legacy'
                ? 'learningHub:officePreview.encryptedOrLegacy'
                : containerIssue === 'truncated'
                  ? 'learningHub:officePreview.corruptedOrTruncated'
                  : 'learningHub:officePreview.invalidFormat'
            );
            setIsLoading(false);
          }
          return;
        }

        // 渲染宽度跟容器走：移动端/窄侧栏不再先按固定 960px 溢出（后续
        // autoScale 负责容器尺寸变化，无须旋转屏幕时重新解析文件）
        const containerWidth = viewportRef.current?.clientWidth || container.clientWidth;
        const renderWidth = Math.max(320, Math.min(960, Math.round(containerWidth || 960)));
        const current = () => isMounted && renderToken === renderTokenRef.current;
        if (!current()) return;
        const normalizedBuffer = 'normalizedBuffer' in inspected ? inspected.normalizedBuffer : undefined;
        const archive = await openSlideArchive('size' in inspected
          ? { ...source, size: inspected.size } : inspected.normalizedBuffer, current);
        if (!current()) return;
        if (archive) {
          const viewport = createSlideViewport(
            archive, viewportRef.current, renderWidth,
            (bytes, visible) => renderPresentation(bytes, renderWidth, emptyChart, visible),
            slideError,
          );
          slideViewportRef.current = viewport;
          container.replaceChildren(viewport.wrapper);
          viewport.start();
        } else if (normalizedBuffer) {
          const detached = await renderPresentation(normalizedBuffer, renderWidth, emptyChart, current);
          if (!detached || !current()) return;
          container.replaceChildren(...Array.from(detached.childNodes));
        }

        if (isMounted && renderToken === renderTokenRef.current) {
          const slides = container.querySelectorAll(PPTX_SLIDE_SELECTOR);

          // 记录缩略图元数据（仅尺寸数字，克隆惰性进行——见 SlideThumbnail）。
          // 高度用 rect 宽高比换算，与祖先 zoom 缩放无关（比例不变量）
          const metas: SlideThumbMeta[] = [];
          slides.forEach((slide) => {
            const el = slide as HTMLElement;
            const rect = el.getBoundingClientRect();
            const width = parseFloat(el.style.width) || 960;
            const height =
              parseFloat(el.style.height) ||
              (rect.width > 0 ? (rect.height / rect.width) * width : (width * 9) / 16);
            metas.push({ width, height });
          });
          thumbMetasRef.current = metas;
          setThumbsVersion((v) => v + 1);

          setTotalSlides(slides.length);
          setCurrentSlide(0);
          setIsLoading(false);
        }
      } catch (err: unknown) {
        debugLog.warn('[PptxPreview] Failed to render PPTX:', err);
        if (isMounted && renderToken === renderTokenRef.current) {
          // 清除可能残留的部分渲染内容
          container.innerHTML = '';
          const rawMessage = err instanceof Error ? err.message : '';
          setErrorKey(
            CORRUPT_ARCHIVE_ERROR_RE.test(rawMessage)
              ? 'learningHub:officePreview.corruptedOrTruncated'
              : 'learningHub:docPreview.renderPptxFailed',
          );
          setIsLoading(false);
        }
      }
    };

    void renderPptx();

    return () => {
      isMounted = false;
      controller.abort();
      slideViewportRef.current?.dispose();
      slideViewportRef.current = null;
      renderTokenRef.current += 1;
      if (badgeTimerRef.current) window.clearTimeout(badgeTimerRef.current);
      if (programmaticSettleTimerRef.current) window.clearTimeout(programmaticSettleTimerRef.current);
      programmaticScrollRef.current = false;
      thumbMetasRef.current = [];
      // 清空容器内容（使用 effect 内捕获的引用，避免 cleanup 时 ref 已变化）
      container.innerHTML = '';
    };
  }, [base64Content, slideSource, emptyChart, slideError]);

  // 自适应宽度计算
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let frame = 0;
    let debounceTimer = 0;
    let resizeObserver: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;

    const getScaleTarget = () =>
      (container.querySelector('.pptx-preview-wrapper') as HTMLElement | null);

    const updateScale = () => {
      const viewport = viewportRef.current;
      const target = getScaleTarget();
      if (!viewport || !target) return;
      const availableWidth = viewport.clientWidth;
      const targetWidth = target.scrollWidth || target.clientWidth;
      if (!availableWidth || !targetWidth) return;
      // 首次按窄屏渲染后，横屏或拉宽分栏也应能恢复到新的适配宽度。
      const nextAutoScale = Math.min(960, availableWidth) / targetWidth;
      setAutoScale((prev) => {
        if (Math.abs(prev - nextAutoScale) < 0.01) return prev;
        return Number(nextAutoScale.toFixed(3));
      });
    };

    const scheduleUpdate = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateScale);
    };

    // ★ 渲染大 PPT 时整树 mutation 非常频繁，防抖收敛为尾沿触发，
    //   避免逐条 mutation 反复 schedule 造成 rAF 抖动
    const debouncedSchedule = () => {
      if (debounceTimer) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(scheduleUpdate, 120);
    };

    mutationObserver = new MutationObserver(debouncedSchedule);
    mutationObserver.observe(container, { childList: true, subtree: true });

    if (viewportRef.current) {
      // 视口尺寸变化需要即时响应（rAF 已合并同帧多次触发）
      resizeObserver = new ResizeObserver(scheduleUpdate);
      resizeObserver.observe(viewportRef.current);
    }

    scheduleUpdate();

    return () => {
      if (frame) cancelAnimationFrame(frame);
      if (debounceTimer) window.clearTimeout(debounceTimer);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [base64Content, slideSource]);

  // ★ IntersectionObserver 同步滚动位置与当前幻灯片指示。
  //   按各幻灯片的可见比例取最大者，而不是"可见即命中"——
  //   放大后单张幻灯片可能永远达不到固定阈值（如 50%），固定阈值会导致指示失灵
  useEffect(() => {
    const container = containerRef.current;
    const viewport = viewportRef.current;
    if (!container || !viewport || totalSlides === 0) return;

    const slides = Array.from(container.querySelectorAll(PPTX_SLIDE_SELECTOR));
    if (!slides.length) return;

    const ratios = new Map<Element, number>();
    const renderToken = renderTokenRef.current;
    const observer = new IntersectionObserver(
      (entries) => {
        // disconnect 后，上一份文档已排队的可见性回调仍可能送达。
        if (renderToken !== renderTokenRef.current) return;
        for (const entry of entries) {
          ratios.set(entry.target, entry.isIntersecting ? entry.intersectionRatio : 0);
        }
        // 程序化跳转途中不回写：目标页已在 navigateToSlide 中同步设置
        if (programmaticScrollRef.current) return;
        let bestIndex = -1;
        let bestRatio = 0;
        slides.forEach((slide, index) => {
          const ratio = ratios.get(slide) ?? 0;
          if (ratio > bestRatio) {
            bestRatio = ratio;
            bestIndex = index;
          }
        });
        if (bestIndex >= 0) {
          setCurrentSlide(bestIndex);
        }
      },
      { root: viewport, threshold: [0, 0.25, 0.5, 0.75, 1] }
    );

    slides.forEach((slide) => observer.observe(slide));
    return () => observer.disconnect();
  }, [totalSlides]);

  // 滚动主视口时显示当前页浮标；程序化滚动期间持续顺延静止判定计时
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || totalSlides === 0) return;
    const handleScroll = () => {
      flashBadge();
      if (programmaticScrollRef.current) armProgrammaticSettleTimer();
    };
    viewport.addEventListener('scroll', handleScroll, { passive: true });
    return () => viewport.removeEventListener('scroll', handleScroll);
  }, [totalSlides, flashBadge, armProgrammaticSettleTimer]);

  // 导航到指定幻灯片（平滑滚动，reduced-motion 时退化为瞬时跳转）
  const navigateToSlide = useCallback((index: number) => {
    if (!containerRef.current) return;
    const slides = containerRef.current.querySelectorAll(PPTX_SLIDE_SELECTOR);
    if (slides[index]) {
      programmaticScrollRef.current = true;
      // 目标已在可视位置时不会产生滚动事件，兜底计时器保证标志位释放
      armProgrammaticSettleTimer();
      slides[index].scrollIntoView({
        behavior: preferredScrollBehavior(),
        block: 'start',
      });
      setCurrentSlide(index);
      flashBadge();
    }
  }, [flashBadge, armProgrammaticSettleTimer]);

  // 惰性克隆指定幻灯片：从主渲染区（已消毒）取源节点。
  // 去除幻灯片选择器类：选区定位（getPreviewSelectionMetadata）与
  // IntersectionObserver 都不应命中缩略图克隆体
  const cloneSlide = useCallback((index: number, show: (node: HTMLElement) => void) => {
    const slide = containerRef.current?.querySelectorAll(PPTX_SLIDE_SELECTOR)[index];
    if (!slide) return;
    const ready = () => {
      const clone = slide.cloneNode(true) as HTMLElement;
      clone.inert = true;
      clone.classList.remove('pptx-preview-slide-wrapper');
      clone.classList.add('pptx-thumb-slide');
      show(clone);
    };
    if (slideViewportRef.current) return slideViewportRef.current.watch(index, ready);
    ready();
  }, []);

  // 向父组件报告幻灯片导航信息（用于底部工具栏页码控制与缩略图抽屉开关）
  const onSlideInfoChangeRef = useRef(onSlideInfoChange);
  onSlideInfoChangeRef.current = onSlideInfoChange;
  const toggleThumbnails = useCallback(() => setThumbnailsOpen((prev) => !prev), []);

  useEffect(() => {
    if (!thumbnailsOpen) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      // 另一分屏的选区不属于本预览，连程序化聚焦也可能使它折叠。
      if (!containerRef.current?.contains(selection.anchorNode)) return;
      selection.removeAllRanges();
    }
    rootRef.current?.querySelector<HTMLButtonElement>('.pptx-thumb-rail [aria-current="true"]')
      ?.focus({ preventScroll: true });
  }, [thumbnailsOpen]);

  useEffect(() => {
    if (!onSlideInfoChange) return;
    if (totalSlides > 0) {
      onSlideInfoChange({
        current: currentSlide,
        total: totalSlides,
        navigateTo: navigateToSlide,
        thumbnailsOpen,
        onToggleThumbnails: toggleThumbnails,
      });
    } else {
      onSlideInfoChange(null);
    }
  }, [currentSlide, totalSlides, navigateToSlide, thumbnailsOpen, toggleThumbnails, onSlideInfoChange]);

  // 卸载时清除导航信息，避免父组件残留过期的页码状态
  useEffect(() => {
    return () => {
      onSlideInfoChangeRef.current?.(null);
    };
  }, []);

  // 键盘导航：PageUp/PageDown/方向左右 = 上/下一张；Home/End = 首/末张
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (totalSlides === 0 || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape' && thumbnailsOpen) {
      e.preventDefault();
      e.stopPropagation();
      setThumbnailsOpen(false);
      rootRef.current?.focus({ preventScroll: true });
      return;
    }
    // 防御：不吞可编辑目标内的按键（方向键/Home/End 在输入框内是光标移动）
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    ) {
      return;
    }
    const rail = target?.closest('.pptx-thumb-rail');
    if (!rail && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return;
    let index: number;
    switch (e.key) {
      case 'PageDown':
      case 'ArrowDown':
      case 'ArrowRight':
        index = Math.min(totalSlides - 1, currentSlide + 1);
        break;
      case 'PageUp':
      case 'ArrowUp':
      case 'ArrowLeft':
        index = Math.max(0, currentSlide - 1);
        break;
      case 'Home':
        index = 0;
        break;
      case 'End':
        index = totalSlides - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    navigateToSlide(index);
    rail?.querySelectorAll('button')[index]?.focus({ preventScroll: true });
  };

  const showThumbRail = !error && totalSlides > 0;

  // 注意：出错时不能整体卸载渲染容器（containerRef 需保持挂载，
  // 否则切换到正常文件后 effect 因拿不到容器而无法恢复渲染）
  return (
    <div
      className={`relative flex h-full min-h-0 flex-col overflow-hidden bg-muted/30 ${className}`}
      aria-busy={isLoading && !error}
      ref={rootRef}
      role="region"
      aria-label={fileName ? t('learningHub:docPreview.pptxPreviewLabel', { name: fileName }) : t('learningHub:docPreview.pptxPreviewDefault')}
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      {isLoading && !error && (
        <div
          className="absolute inset-0 z-10 flex flex-col items-center gap-6 overflow-hidden bg-background/90 px-8 py-10"
          role="status"
          aria-label={t('learningHub:docPreview.pptxLoading')}
        >
          {[0, 1, 2].map((i) => (
            <Skeleton
              key={i}
              className="aspect-video w-full max-w-xl shrink-0 rounded-lg"
              style={{ opacity: 1 - i * 0.28 }}
            />
          ))}
        </div>
      )}
      {error && (
        <div className="absolute inset-0 flex items-center justify-center overflow-auto p-4 text-destructive bg-background z-10" role="alert">
          <p>{t('learningHub:docPreview.cannotPreviewSlides')}: {error}</p>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-row">
        {/* 幻灯片缩略图导航抽屉：纯 GPU transform 覆层滑出，不挤压主画布、不触发 ResizeObserver 重排 */}
        {showThumbRail && (
          <nav
            data-open={thumbnailsOpen}
            aria-hidden={!thumbnailsOpen}
            className={`pptx-thumb-rail absolute inset-y-0 left-0 z-20 flex min-h-0 w-[8.5rem] flex-col overflow-hidden border-r border-border/60 bg-background/95 shadow-md transition-[transform,opacity] duration-200 ease-out motion-reduce:transition-none ${
              thumbnailsOpen
                ? 'translate-x-0 opacity-100'
                : 'pointer-events-none -translate-x-full opacity-0'
            }`}
            aria-label={t('learningHub:docPreview.pptxThumbnails')}
          >
            <CustomScrollArea className="min-h-0 flex-1" orientation="vertical">
              <div className="flex flex-col items-center gap-2.5 px-3 py-3">
                {thumbnailsOpen &&
                  Array.from({ length: totalSlides }, (_, index) => (
                    <SlideThumbnail
                      key={`${thumbsVersion}-${index}`}
                      index={index}
                      isActive={index === currentSlide}
                      meta={thumbMetasRef.current[index]}
                      cloneSlide={cloneSlide}
                      onSelect={(idx) => {
                        navigateToSlide(idx);
                        if ((viewportRef.current?.clientWidth ?? 0) < 840) {
                          setThumbnailsOpen(false);
                          rootRef.current?.focus({ preventScroll: true });
                        }
                      }}
                      label={t('learningHub:docPreview.pptxThumbnailItem', { index: index + 1 })}
                    />
                  ))}
              </div>
            </CustomScrollArea>
          </nav>
        )}

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <CustomScrollArea
            className="pptx-container min-h-0 flex-1"
            viewportRef={viewportRef}
            orientation="both"
          >
            <div
              ref={containerRef}
              className="pptx-content-wrapper"
              style={{
                ['--pptx-scale' as string]: effectiveScale,
              }}
            />
          </CustomScrollArea>

          {/* 当前页浮标：滚动/跳转时淡入，静止后淡出（信息已由底部工具栏承载，浮标仅作视觉辅助） */}
          {showThumbRail && (
            <div
              aria-hidden
              data-wb-blur-surface
              className={`pointer-events-none absolute bottom-3 right-4 z-10 select-none rounded-full border border-border/60 bg-background/90 px-2.5 py-1 text-xs font-medium tabular-nums text-foreground shadow-sm backdrop-blur transition-opacity duration-150 ${
                badgeVisible ? 'opacity-100' : 'opacity-0'
              }`}
            >
              {currentSlide + 1} / {totalSlides}
            </div>
          )}
        </div>
      </div>
      <style>{`
        /* 整体容器 */
        .pptx-container .pptx-content-wrapper {
          min-height: 200px;
          overflow: visible;
          width: max-content;
          margin: 0 auto;
        }
        
        /* pptx-preview 库生成的主包装器 - 覆盖其内联样式。
           缩放使用 zoom 而非 transform:scale——zoom 参与布局，
           滚动范围随缩放同步变化，且等比缩放保持幻灯片纵横比 */
        .pptx-container .pptx-preview-wrapper {
          background: transparent !important;
          height: auto !important;
          overflow: visible !important;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 32px;
          padding: 16px 0 32px 0;
          zoom: var(--pptx-scale, 1);
          width: max-content;
        }
        
        /* Slide paper and its thumbnail must not inherit the app's dark-mode
           text color. Inline slide and run colors still take precedence. */
        .pptx-container .pptx-preview-slide-wrapper,
        .pptx-thumb-canvas .pptx-thumb-slide {
          color: #000;
        }

        /* 每个幻灯片容器：默认白底卡片（无 !important，保留内联/主题背景）+ 柔投影 + 圆角 */
        .pptx-container .pptx-preview-wrapper > .pptx-preview-slide-wrapper,
        .pptx-container .pptx-preview-wrapper > div[class*="slide"] {
          background: #ffffff;
          border-radius: 8px;
          box-shadow: 
            0 4px 6px -1px hsl(var(--foreground) / 0.08),
            0 2px 4px -2px hsl(var(--foreground) / 0.06),
            0 0 0 1px hsl(var(--border) / 0.5);
          overflow: hidden;
          flex-shrink: 0;
          scroll-margin-top: 16px;
          transition: box-shadow 150ms ease;
        }
        .pptx-container .pptx-preview-wrapper > .pptx-preview-slide-wrapper:hover,
        .pptx-container .pptx-preview-wrapper > div[class*="slide"]:hover {
          box-shadow: 
            0 8px 18px -4px hsl(var(--foreground) / 0.12),
            0 2px 4px -2px hsl(var(--foreground) / 0.06),
            0 0 0 1px hsl(var(--ring) / 0.35);
        }
        
        /* 内容/母版/版式前景层保持透明，避免遮挡 .slide-background 主题背景（如深蓝底白字） */
        .pptx-container .slide-wrapper,
        .pptx-container .slide-master-wrapper,
        .pptx-container .slide-layout-wrapper {
          background: transparent;
        }
        
        /* 隐藏 pptx-preview 内置的翻页按钮和分页 */
        .pptx-container .pptx-preview-wrapper-next,
        .pptx-container .pptx-preview-wrapper-pagination {
          display: none !important;
        }
        
        /* 图片样式 */
        .pptx-container img {
          max-width: 100%;
          height: auto;
        }
        
        /* 主库已按幻灯片坐标定位表格，并在格内的 text-wrapper 上设置原始边距。 */
        .pptx-container table, .pptx-thumb-canvas table {
          border-collapse: collapse;
          table-layout: fixed;
          width: 100%;
          margin: 0;
        }
        .pptx-container td, .pptx-thumb-canvas td {
          padding: 0;
        }
        .pptx-fallback-slide table {
          table-layout: auto;
        }
        .pptx-fallback-slide td, .pptx-fallback-slide th {
          border: 1px solid hsl(var(--border));
          padding: 8px;
        }

        /* 缩略图克隆体：纯展示，不参与交互与选区，保留幻灯片原有主题背景 */
        .pptx-thumb-canvas .pptx-thumb-slide {
          background: #ffffff;
          pointer-events: none;
          user-select: none;
        }
      `}</style>
    </div>
  );
};

export default PptxPreview;
