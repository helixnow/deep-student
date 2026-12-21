/**
 * 布局辅助函数
 */

import type { MindMapNode, LayoutConfig, SpacingTier, SubtreeSize } from '../../types';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { resolveNodeShowCheckbox } from '../nodeDecorations';
import {
  DEFAULT_DEPTH_GAP_SCALING,
  NODE_DECORATION_ALLOWANCE,
  NOTE_FONT_SIZE,
  NOTE_LINE_HEIGHT_RATIO,
  ROOT_TEXT_RENDER_ALLOWANCE,
  depthGapScale,
  getSiblingGap,
  type DepthGapScalingConfig,
  type SemanticSpacingConfig,
} from '../../constants/layout';
import {
  getThemeFontMetrics,
  MM_NODE_LINE_HEIGHT_RATIO,
  type ThemeFontMetrics,
} from '../../styles/themes';
import {
  measureMindMapTextWidth,
  measureMindMapWrappedLines,
} from './glyphMeasure';

/** 异构子树合成阶段使用的内部扩展布局配置（允许为虚拟宏节点指定精确外包围盒宽度） */
export interface MacroLayoutConfig extends LayoutConfig {
  macroNodeWidths?: Readonly<Record<string, number>>;
  /** 异构子结构合成时将子引擎根节点按分支字号/内边距（而非全图主根 18px/64px）度量 */
  subRootAsBranch?: boolean;
  /** 标记已应用过间距密度缩放的档位（跨 Worker 结构化克隆保持单次幂等缩放） */
  _spacingTierApplied?: SpacingTier;
}

const tierAppliedConfigs = new WeakSet<object>();

/**
 * 解析三档间距密度缩放系数
 * - compact:  { h: 0.76, v: 0.72 }
 * - default:  { h: 1,    v: 1 }
 * - spacious: { h: 1.32, v: 1.35 }
 */
export function resolveSpacingTierMultipliers(tier?: SpacingTier): { h: number; v: number } {
  if (tier === 'compact') {
    return { h: 0.76, v: 0.72 };
  }
  if (tier === 'spacious') {
    return { h: 1.32, v: 1.35 };
  }
  return { h: 1, v: 1 };
}

/**
 * 将 `config.spacingTier` 按比例缩放应用至水平/垂直（及语义化 levelGap/siblingGap）间距。
 * 同时通过 WeakSet 与可序列化标记 `_spacingTierApplied` 保证幂等性：
 * 无论主线程嵌套调用、buildCanvasLayoutConfig 预构造，还是经 postMessage 结构化克隆传入 Web Worker，
 * 同一档位均严格只缩放一次，彻底杜绝 h² / v² 双重累乘。
 */
export function applySpacingTierToConfig<T extends LayoutConfig>(config: T): T {
  if (!config) {
    return config;
  }
  const targetTier: SpacingTier = config.spacingTier ?? 'default';
  const appliedTier = (config as MacroLayoutConfig)._spacingTierApplied;

  if (appliedTier === targetTier) {
    return config;
  }
  if (!appliedTier && targetTier === 'default') {
    return config;
  }
  if (!appliedTier && tierAppliedConfigs.has(config)) {
    return config;
  }

  const prevScale = appliedTier ? resolveSpacingTierMultipliers(appliedTier) : { h: 1, v: 1 };
  const nextScale = resolveSpacingTierMultipliers(targetTier);
  const ratioH = nextScale.h / prevScale.h;
  const ratioV = nextScale.v / prevScale.v;

  if (ratioH === 1 && ratioV === 1) {
    return config;
  }

  const sem = config as unknown as SemanticSpacingConfig;
  const scaled: T = {
    ...config,
    horizontalGap: Math.round(config.horizontalGap * ratioH * 1000) / 1000,
    verticalGap: Math.round(config.verticalGap * ratioV * 1000) / 1000,
    ...(typeof sem.levelGap === 'number' && Number.isFinite(sem.levelGap)
      ? { levelGap: Math.round(sem.levelGap * ratioH * 1000) / 1000 }
      : {}),
    ...(typeof sem.siblingGap === 'number' && Number.isFinite(sem.siblingGap)
      ? { siblingGap: Math.round(sem.siblingGap * ratioV * 1000) / 1000 }
      : {}),
    _spacingTierApplied: targetTier,
  };
  tierAppliedConfigs.add(scaled);
  return scaled;
}

/**
 * 最大递归深度限制
 * ★ P0 修复：防止深嵌套数据导致栈溢出
 */
const MAX_HELPER_DEPTH = 500;

/**
 * 默认主题字体度量缓存（root 18 / branch 15）
 *
 * 字号/padding 的权威数据源是 styles/themes 的 getThemeFontMetrics；
 * 布局估算目前不携带主题上下文，统一取默认主题度量。
 * 内置主题为静态常量，模块级缓存安全。
 */
let defaultMetricsCache: { root: ThemeFontMetrics; branch: ThemeFontMetrics } | null = null;
function defaultFontMetrics(isRoot: boolean): ThemeFontMetrics {
  if (!defaultMetricsCache) {
    defaultMetricsCache = {
      root: getThemeFontMetrics(null, true),
      branch: getThemeFontMetrics(null, false),
    };
  }
  return isRoot ? defaultMetricsCache.root : defaultMetricsCache.branch;
}

/**
 * 布局入口的根节点规范化：children 缺失时补空数组
 *
 * 文档模型约定始终提供 children: []，但外部导入/损坏数据可能缺失；
 * 引擎入口统一调用，避免 root.children.length 直接解引用抛错。
 * 仅在缺失时浅拷贝根节点（不影响 WeakMap 缓存——根节点本就不进缓存）。
 */
export function normalizeLayoutRoot(root: MindMapNode): MindMapNode {
  return Array.isArray(root.children) ? root : { ...root, children: [] };
}

/**
 * 判断 BMP 码点是否属于全角/东亚宽字符区间（零正则开销）
 * 覆盖：CJK 部首补充、康熙部首、CJK 标点符号 (3000..303F)、平片假名、注音、
 * 兼容谚文、CJK 扩展 A、统一表意文字 (4E00..9FFF)、韩文音节 (AC00..D7AF)、
 * 兼容表意文字 (F900..FAFF)、竖排兼容标点 (FE30..FE4F)、全角 ASCII/标点 (FF00..FF60) 及全角符号 (FFE0..FFE6)。
 */
function isFullWidthBmpCode(code: number): boolean {
  if (code < 0x2e80) return false;
  return (
    code <= 0x9fff ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  );
}

/** 计算节点文本宽度（估算，基于 charCodeAt 整数区间，零子串分配、零正则）；fontSize 缺省取主题分支字号 */
export function estimateTextWidth(text: string, fontSize?: number): number {
  // 安全检查：防止 text 为 undefined 或 null
  if (!text) {
    return 0;
  }
  const size = fontSize ?? defaultFontMetrics(false).fontSize;
  const narrowSize = size * 0.6;
  const len = text.length;
  let wideCount = 0;
  let narrowCount = 0;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x2e80) {
      narrowCount++;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // UTF-16 代理对（Emoji / CJK 扩展 B–I 等辅助平面字符）：成对步进并按宽字符计
      if (i + 1 < len) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i++;
        }
      }
      wideCount++;
    } else if (isFullWidthBmpCode(code)) {
      wideCount++;
    } else {
      narrowCount++;
    }
  }
  return wideCount * size + narrowCount * narrowSize;
}

/** 估算文本在指定宽度下的行数（单趟 charCodeAt 扫描，零 split 数组分配） */
function estimateWrappedLines(text: string, fontSize: number, maxWidth: number): number {
  if (!text) {
    return 0;
  }
  const safeWidth = Math.max(1, maxWidth);
  const narrowSize = fontSize * 0.6;
  const len = text.length;
  let totalLines = 0;
  let wideCount = 0;
  let narrowCount = 0;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      const lineWidth = wideCount * fontSize + narrowCount * narrowSize;
      totalLines += Math.max(1, Math.ceil(lineWidth / safeWidth));
      wideCount = 0;
      narrowCount = 0;
    } else if (code < 0x2e80) {
      narrowCount++;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i++;
        }
      }
      wideCount++;
    } else if (isFullWidthBmpCode(code)) {
      wideCount++;
    } else {
      narrowCount++;
    }
  }

  const lastLineWidth = wideCount * fontSize + narrowCount * narrowSize;
  totalLines += Math.max(1, Math.ceil(lastLineWidth / safeWidth));
  return totalLines;
}

/** 节点估算字号（主题权威值根 18 / 分支 15，节点级样式可覆盖） */
function resolveNodeFontSize(node: MindMapNode, isRoot: boolean): number {
  const heading = node.style?.headingLevel;
  if (heading === 'h1') return 22;
  if (heading === 'h2') return 18;
  if (heading === 'h3') return 16;
  return node.style?.fontSize || defaultFontMetrics(isRoot).fontSize;
}

/** 节点估算字重（对接 glyphMeasure 比例字宽与 OffscreenCanvas 字体描述符） */
function resolveNodeFontWeight(node: MindMapNode, isRoot: boolean): string {
  if (node.style?.fontWeight === 'bold') return '700';
  if (node.style?.fontWeight === 'normal') return '400';
  return defaultFontMetrics(isRoot).fontWeight || (isRoot ? '600' : '500');
}

/** 节点水平占位合计（主题 paddingX + 分支装饰预留 / 根节点文本渲染预留） */
function resolveNodeHPadding(isRoot: boolean): number {
  return defaultFontMetrics(isRoot).paddingX
    + (isRoot ? ROOT_TEXT_RENDER_ALLOWANCE : NODE_DECORATION_ALLOWANCE);
}

/** NodeContent 标题行的非收缩项，每项含 gap-1。图标、触屏复选框和链接按 20px 预留。 */
function titleDecorationWidth(node: MindMapNode, isRoot: boolean): number {
  const checkbox = isRoot ? node.style?.showCheckbox : resolveNodeShowCheckbox(node);
  return (node.style?.icon ? 24 : 0)
    + (checkbox ? 24 : 0)
    + (node.priority != null ? 19 : 0)
    + (node.progress != null ? 18 : 0)
    + (node.href ? 24 : 0);
}

interface IntrinsicNodeSizeEntry {
  sizeKey: string;
  width: number;
  height: number;
  textRef: string | undefined;
  noteRef: string | undefined;
  refsLen: number;
  decorationWidth: number;
  fontSize: number | undefined;
  fontWeight: string | undefined;
  headingLevel: string | undefined;
  overflow?: Map<string, IntrinsicNodeSizeEntry>;
}

const MAX_PER_NODE_SIZE_VARIANTS = 4;
/**
 * 节点纯估算固有尺寸缓存（主槽直挂 WeakMap，省去单配置场景下每节点分配 Map 实例的开销；
 * 多配置档位切换时再惰性挂载有界 overflow Map）
 */
const intrinsicNodeSizeCache = new WeakMap<MindMapNode, IntrinsicNodeSizeEntry>();

let cachedSizeKeyConfig: LayoutConfig | null = null;
let cachedRootPrefix = '';
let cachedBranchPrefix = '';

let hotIntrinsicNode: MindMapNode | null = null;
let hotIntrinsicKey = '';
let hotIntrinsicEntry: IntrinsicNodeSizeEntry | null = null;

function resolveStaticSizeKey(node: MindMapNode, config: LayoutConfig, isRoot: boolean): string {
  if (config !== cachedSizeKeyConfig) {
    cachedSizeKeyConfig = config;
    cachedRootPrefix = `1|${config.nodeMinWidth}|${config.nodeMaxWidth}|${config.rootNodeHeight}`;
    cachedBranchPrefix = `0|${config.nodeMinWidth}|${config.nodeMaxWidth}|${config.nodeHeight}`;
  }
  const prefix = isRoot ? cachedRootPrefix : cachedBranchPrefix;
  if (node.text) {
    return prefix;
  }
  return config.unnamedNodeLabel ? `${prefix}|${config.unnamedNodeLabel}` : prefix;
}

function matchesIntrinsicNodeState(
  entry: IntrinsicNodeSizeEntry,
  node: MindMapNode,
  refsLen: number,
  decorationWidth: number,
  styleFontSize: number | undefined,
  styleFontWeight: string | undefined,
  headingLevel: string | undefined
): boolean {
  return (
    entry.textRef === node.text &&
    entry.noteRef === node.note &&
    entry.refsLen === refsLen &&
    entry.decorationWidth === decorationWidth &&
    entry.fontSize === styleFontSize &&
    entry.fontWeight === styleFontWeight &&
    entry.headingLevel === headingLevel
  );
}

function getIntrinsicNodeSize(
  node: MindMapNode,
  config: LayoutConfig,
  isRoot: boolean
): IntrinsicNodeSizeEntry {
  const sizeKey = resolveStaticSizeKey(node, config, isRoot);
  const refsLen = node.refs ? node.refs.length : 0;
  const decorationWidth = titleDecorationWidth(node, isRoot);
  const styleFontSize = node.style?.fontSize;
  const styleFontWeight = node.style?.fontWeight;
  const headingLevel = node.style?.headingLevel;

  // 紧邻调用（如 calculateNodeWidth 后紧跟 calculateNodeHeight）寄存器级 O(1) 直通，免 WeakMap 哈希查找
  if (
    node === hotIntrinsicNode &&
    sizeKey === hotIntrinsicKey &&
    hotIntrinsicEntry !== null &&
    matchesIntrinsicNodeState(hotIntrinsicEntry, node, refsLen, decorationWidth, styleFontSize, styleFontWeight, headingLevel)
  ) {
    return hotIntrinsicEntry;
  }

  const primary = intrinsicNodeSizeCache.get(node);
  if (primary) {
    if (
      primary.sizeKey === sizeKey &&
      matchesIntrinsicNodeState(primary, node, refsLen, decorationWidth, styleFontSize, styleFontWeight, headingLevel)
    ) {
      hotIntrinsicNode = node;
      hotIntrinsicKey = sizeKey;
      hotIntrinsicEntry = primary;
      return primary;
    }
    const alt = primary.overflow?.get(sizeKey);
    if (
      alt !== undefined &&
      matchesIntrinsicNodeState(alt, node, refsLen, decorationWidth, styleFontSize, styleFontWeight, headingLevel)
    ) {
      hotIntrinsicNode = node;
      hotIntrinsicKey = sizeKey;
      hotIntrinsicEntry = alt;
      return alt;
    }
  }

  const baseHeight = isRoot ? config.rootNodeHeight : config.nodeHeight;
  const unnamedFallback = node.text ? '' : (config.unnamedNodeLabel || '');
  const fontSize = resolveNodeFontSize(node, isRoot);
  const fontWeight = resolveNodeFontWeight(node, isRoot);
  const rawText = node.text || unnamedFallback;
  const textWidth = measureMindMapTextWidth(rawText, fontSize, fontWeight);
  const padding = resolveNodeHPadding(isRoot) + decorationWidth;
  const rawWidth = textWidth + padding;
  const finalWidth = node.note ? Math.max(rawWidth, 100) : rawWidth;
  const width = Math.max(config.nodeMinWidth, Math.min(finalWidth, config.nodeMaxWidth));

  // 文本折行估算：使用 glyphMeasure 词元/公式感知折行；+0.5px 消除未触顶节点的浮点相减舍入误折行
  const textLineHeight = Math.ceil(fontSize * MM_NODE_LINE_HEIGHT_RATIO);
  const contentWidth = Math.max(1, width - padding);
  const textLines =
    rawText.length === 0
      ? 1
      : rawText.indexOf('\n') === -1 && rawWidth <= config.nodeMaxWidth
        ? 1
        : Math.max(1, measureMindMapWrappedLines(rawText, contentWidth + 0.5, fontSize, fontWeight).lines);
  let height = baseHeight + (textLines - 1) * textLineHeight;

  if (node.note) {
    // 备注独占一行，扣除容器内边距、边框和自身 px-1，不扣标题图标。
    const noteContentWidth = Math.max(1, width - defaultFontMetrics(isRoot).paddingX - 10);
    const noteLines = Math.max(
      1,
      measureMindMapWrappedLines(node.note, noteContentWidth + 0.5, NOTE_FONT_SIZE, '400').lines
    );
    const noteLineHeight = Math.ceil(NOTE_FONT_SIZE * NOTE_LINE_HEIGHT_RATIO);
    height += noteLines * noteLineHeight + 4;
  }

  if (refsLen > 0) {
    height += refsLen * 24 + 4;
  }

  const entry: IntrinsicNodeSizeEntry = {
    sizeKey,
    width,
    height,
    textRef: node.text,
    noteRef: node.note,
    refsLen,
    decorationWidth,
    fontSize: styleFontSize,
    fontWeight: styleFontWeight,
    headingLevel,
  };

  if (!primary) {
    intrinsicNodeSizeCache.set(node, entry);
  } else if (primary.sizeKey === sizeKey) {
    entry.overflow = primary.overflow;
    intrinsicNodeSizeCache.set(node, entry);
  } else {
    let overflow = primary.overflow;
    if (!overflow) {
      overflow = new Map();
      primary.overflow = overflow;
    } else if (overflow.size >= MAX_PER_NODE_SIZE_VARIANTS) {
      overflow.clear();
    }
    overflow.set(sizeKey, entry);
  }

  hotIntrinsicNode = node;
  hotIntrinsicKey = sizeKey;
  hotIntrinsicEntry = entry;
  return entry;
}

/** 计算节点实际宽度 */
export function calculateNodeWidth(
  node: MindMapNode,
  config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
  isRoot: boolean = false
): number {
  const macroWidth = (config as MacroLayoutConfig).macroNodeWidths?.[node.id];
  if (typeof macroWidth === 'number' && Number.isFinite(macroWidth) && macroWidth > 0) {
    return macroWidth;
  }
  const effectiveIsRoot = isRoot && !(config as MacroLayoutConfig).subRootAsBranch;
  return getIntrinsicNodeSize(node, config, effectiveIsRoot).width;
}

/** 计算节点高度 */
export function calculateNodeHeight(
  node: MindMapNode,
  isRoot: boolean,
  config: LayoutConfig = DEFAULT_LAYOUT_CONFIG
): number {
  const measuredHeight = config.measuredNodeHeights?.[node.id];
  if (typeof measuredHeight === 'number' && Number.isFinite(measuredHeight) && measuredHeight > 0) {
    return measuredHeight;
  }
  const effectiveIsRoot = isRoot && !(config as MacroLayoutConfig).subRootAsBranch;
  return getIntrinsicNodeSize(node, config, effectiveIsRoot).height;
}

/**
 * 多槽有界子树高度/宽度缓存（8 槽 LRU，按静态布局度量值签名 metricKey 索引）
 *
 * 解决上游每次构造新 `{ ...DEFAULT_LAYOUT_CONFIG }` 字面量，以及主画布与 Ghost 预览层交替调用
 * 导致的单槽 `config !== prevConfig` 100% 跨帧失效问题：
 * - 同一 metricKey 下分离 `unmeasuredMap`（无实测覆盖）与 `measuredMap`（绑定 `measuredNodeHeights` 引用）；
 * - 单点编辑节点时，未变子树保持 MindMapNode 引用与 measuredNodeHeights 引用不变，命中率 >99.8%，
 *   复杂度从 O(N) 降至 O(D)。
 */
const MAX_METRIC_CACHE_SLOTS = 8;

interface SubtreeMetricCacheEntry {
  depth: number;
  value: number;
  childrenLen: number;
  collapsed: boolean;
}

interface SubtreeHeightCacheSlot {
  unmeasuredMap: WeakMap<MindMapNode, SubtreeMetricCacheEntry>;
  heightsRef: Record<string, number> | null;
  measuredMap: WeakMap<MindMapNode, SubtreeMetricCacheEntry>;
}

const subtreeHeightCacheSlots = new Map<string, SubtreeHeightCacheSlot>();
const subtreeWidthCacheSlots = new Map<string, WeakMap<MindMapNode, SubtreeMetricCacheEntry>>();

function resolveDepthScalingKey(config: LayoutConfig): string {
  const raw = (config as DepthGapScalingConfig).depthGapScaling;
  if (raw === false) return 'off';
  if (!raw) return 'def';
  const ratio =
    Number.isFinite(raw.ratio) && raw.ratio > 0 && raw.ratio <= 1
      ? raw.ratio
      : DEFAULT_DEPTH_GAP_SCALING.ratio;
  const min =
    Number.isFinite(raw.min) && raw.min > 0 && raw.min <= 1
      ? raw.min
      : DEFAULT_DEPTH_GAP_SCALING.min;
  return `${ratio}:${min}`;
}

function hasAnyRecordEntries(
  record: Readonly<Record<string, number>> | undefined
): record is Readonly<Record<string, number>> {
  if (!record) return false;
  for (const _ in record) {
    return true;
  }
  return false;
}

function getSubtreeHeightCacheMap(
  config: LayoutConfig,
  baseSiblingGap: number
): WeakMap<MindMapNode, SubtreeMetricCacheEntry> {
  const macroWidths = (config as MacroLayoutConfig).macroNodeWidths;
  if (hasAnyRecordEntries(macroWidths)) {
    return new WeakMap();
  }
  const tierKey = config.spacingTier ?? 'default';
  const metricKey = `${tierKey}|${config.nodeMinWidth}|${config.nodeMaxWidth}|${config.nodeHeight}|${config.rootNodeHeight}|${config.unnamedNodeLabel ?? ''}|${baseSiblingGap}|${resolveDepthScalingKey(config)}`;
  let slot = subtreeHeightCacheSlots.get(metricKey);
  if (slot) {
    subtreeHeightCacheSlots.delete(metricKey);
    subtreeHeightCacheSlots.set(metricKey, slot);
  } else {
    if (subtreeHeightCacheSlots.size >= MAX_METRIC_CACHE_SLOTS) {
      const oldestKey = subtreeHeightCacheSlots.keys().next().value;
      if (oldestKey !== undefined) {
        subtreeHeightCacheSlots.delete(oldestKey);
      }
    }
    slot = {
      unmeasuredMap: new WeakMap(),
      heightsRef: null,
      measuredMap: new WeakMap(),
    };
    subtreeHeightCacheSlots.set(metricKey, slot);
  }

  const heights = config.measuredNodeHeights;
  if (!hasAnyRecordEntries(heights)) {
    return slot.unmeasuredMap;
  }
  if (slot.heightsRef !== heights) {
    slot.heightsRef = heights;
    slot.measuredMap = new WeakMap();
  }
  return slot.measuredMap;
}

function getSubtreeWidthCacheMap(
  config: LayoutConfig,
  baseSiblingGap: number
): WeakMap<MindMapNode, SubtreeMetricCacheEntry> {
  const macroWidths = (config as MacroLayoutConfig).macroNodeWidths;
  if (hasAnyRecordEntries(macroWidths)) {
    return new WeakMap();
  }
  const tierKey = config.spacingTier ?? 'default';
  const metricKey = `${tierKey}|${config.nodeMinWidth}|${config.nodeMaxWidth}|${config.unnamedNodeLabel ?? ''}|${baseSiblingGap}|${resolveDepthScalingKey(config)}`;
  let map = subtreeWidthCacheSlots.get(metricKey);
  if (map) {
    subtreeWidthCacheSlots.delete(metricKey);
    subtreeWidthCacheSlots.set(metricKey, map);
    return map;
  }
  if (subtreeWidthCacheSlots.size >= MAX_METRIC_CACHE_SLOTS) {
    const oldestKey = subtreeWidthCacheSlots.keys().next().value;
    if (oldestKey !== undefined) {
      subtreeWidthCacheSlots.delete(oldestKey);
    }
  }
  map = new WeakMap();
  subtreeWidthCacheSlots.set(metricKey, map);
  return map;
}

function computeSubtreeHeightCached(
  node: MindMapNode,
  config: LayoutConfig,
  isRoot: boolean,
  depth: number,
  baseSiblingGap: number,
  cacheMap: WeakMap<MindMapNode, SubtreeMetricCacheEntry>
): number {
  if (depth > MAX_HELPER_DEPTH) {
    console.warn(`[helpers] calculateSubtreeHeight depth exceeds limit (${MAX_HELPER_DEPTH})`);
    return config.nodeHeight;
  }

  const children = node.children;
  const childrenLen = children ? children.length : 0;
  const isCollapsed = !!node.collapsed;

  if (!isRoot) {
    const cached = cacheMap.get(node);
    if (
      cached !== undefined &&
      cached.depth === depth &&
      cached.childrenLen === childrenLen &&
      cached.collapsed === isCollapsed
    ) {
      return cached.value;
    }
  }

  const nodeHeight = calculateNodeHeight(node, isRoot, config);

  let result: number;
  if (isCollapsed || !children || childrenLen === 0) {
    result = nodeHeight;
  } else {
    const siblingGap = baseSiblingGap * depthGapScale(config, depth);
    let totalHeight = 0;
    for (let i = 0; i < childrenLen; i++) {
      totalHeight += computeSubtreeHeightCached(
        children[i],
        config,
        false,
        depth + 1,
        baseSiblingGap,
        cacheMap
      );
      if (i < childrenLen - 1) {
        totalHeight += siblingGap;
      }
    }
    result = Math.max(nodeHeight, totalHeight);
  }

  if (!isRoot) {
    cacheMap.set(node, { depth, value: result, childrenLen, collapsed: isCollapsed });
  }
  return result;
}

/** 计算子树高度（递归，带多槽 WeakMap 缓存 → 单次布局 O(n)、跨帧增量 O(d)）
 * ★ P0 修复：添加深度限制参数
 *
 * @param depth 节点的绝对层级（根 = 0）。除递归防御外还决定深度间距收敛：
 *   本节点的直接子节点之间的兄弟距 = baseSiblingGap × depthGapScale(config, depth)。
 * @param baseSiblingGap 兄弟间距基准值（缺省 config.verticalGap；水平组织图可传语义化 siblingGap）
 */
export function calculateSubtreeHeight(
  node: MindMapNode,
  config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
  isRoot: boolean = false,
  depth: number = 0,
  baseSiblingGap?: number
): number {
  const effectiveConfig = applySpacingTierToConfig(config);
  const resolvedSiblingGap = baseSiblingGap ?? effectiveConfig.verticalGap;
  const cacheMap = getSubtreeHeightCacheMap(effectiveConfig, resolvedSiblingGap);
  return computeSubtreeHeightCached(node, effectiveConfig, isRoot, depth, resolvedSiblingGap, cacheMap);
}

function computeSubtreeWidthCached(
  node: MindMapNode,
  config: LayoutConfig,
  isRoot: boolean,
  depth: number,
  baseSiblingGap: number,
  cacheMap: WeakMap<MindMapNode, SubtreeMetricCacheEntry>
): number {
  if (depth > MAX_HELPER_DEPTH) {
    console.warn(`[helpers] calculateSubtreeWidth depth exceeds limit (${MAX_HELPER_DEPTH})`);
    return calculateNodeWidth(node, config, isRoot);
  }

  const children = node.children;
  const childrenLen = children ? children.length : 0;
  const isCollapsed = !!node.collapsed;

  if (!isRoot) {
    const cached = cacheMap.get(node);
    if (
      cached !== undefined &&
      cached.depth === depth &&
      cached.childrenLen === childrenLen &&
      cached.collapsed === isCollapsed
    ) {
      return cached.value;
    }
  }

  const nodeWidth = calculateNodeWidth(node, config, isRoot);

  let result: number;
  if (isCollapsed || !children || childrenLen === 0) {
    result = nodeWidth;
  } else {
    const siblingGap = baseSiblingGap * depthGapScale(config, depth);
    let childrenWidth = 0;
    for (let i = 0; i < childrenLen; i++) {
      childrenWidth += computeSubtreeWidthCached(
        children[i],
        config,
        false,
        depth + 1,
        baseSiblingGap,
        cacheMap
      );
      if (i > 0) {
        childrenWidth += siblingGap;
      }
    }
    result = Math.max(nodeWidth, childrenWidth);
  }

  if (!isRoot) {
    cacheMap.set(node, { depth, value: result, childrenLen, collapsed: isCollapsed });
  }
  return result;
}

/** 计算子树水平占用宽度（垂直组织结构图使用，带多槽 WeakMap 缓存 → 单次布局 O(n)、跨帧增量 O(d)） */
export function calculateSubtreeWidth(
  node: MindMapNode,
  config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
  isRoot: boolean = false,
  depth: number = 0,
  baseSiblingGap?: number
): number {
  const effectiveConfig = applySpacingTierToConfig(config);
  const resolvedSiblingGap = baseSiblingGap ?? getSiblingGap(effectiveConfig);
  const cacheMap = getSubtreeWidthCacheMap(effectiveConfig, resolvedSiblingGap);
  return computeSubtreeWidthCached(node, effectiveConfig, isRoot, depth, resolvedSiblingGap, cacheMap);
}

/**
 * 子树尺寸缓存（与 subtreeHeightCache 同一套「节点对象 + config 对象」双身份键策略，
 * 依赖 immer 结构共享保证节点变更时对象身份变化 → WeakMap 天然失效）
 */
let subtreeSizeCacheConfig: LayoutConfig | null = null;
let subtreeSizeCache = new WeakMap<MindMapNode, SubtreeSize>();

/** 计算子树尺寸信息（递归，带 WeakMap 缓存 → 单次布局 O(n)）
 * ★ P0 修复：添加深度限制参数
 *
 * 注意：本函数是均匀间距下的包络估算（无生产调用方），
 * 不应用深度间距收敛（depthGapScaling）——收敛开启时估算值可能略偏大。
 */
export function calculateSubtreeSize(
  node: MindMapNode,
  config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
  isRoot: boolean = false,
  depth: number = 0
): SubtreeSize {
  // 深度限制检查
  if (depth > MAX_HELPER_DEPTH) {
    console.warn(`[helpers] calculateSubtreeSize depth exceeds limit (${MAX_HELPER_DEPTH})`);
    return {
      width: config.nodeMinWidth,
      height: config.nodeHeight,
      childHeights: [],
    };
  }

  if (subtreeSizeCacheConfig !== config) {
    subtreeSizeCacheConfig = config;
    subtreeSizeCache = new WeakMap();
  }
  // 根节点尺寸受 isRoot 影响且每次布局只算一次，不进缓存
  if (!isRoot) {
    const cached = subtreeSizeCache.get(node);
    if (cached !== undefined) return cached;
  }

  const nodeWidth = calculateNodeWidth(node, config, isRoot);
  // ★ 2026-01-31 修复：使用实际节点高度
  const nodeHeight = calculateNodeHeight(node, isRoot, config);

  if (node.collapsed || !node.children || node.children.length === 0) {
    const leafSize: SubtreeSize = {
      width: nodeWidth,
      height: nodeHeight,
      childHeights: [],
    };
    if (!isRoot) {
      subtreeSizeCache.set(node, leafSize);
    }
    return leafSize;
  }

  const childSizes = node.children.map(child => calculateSubtreeSize(child, config, false, depth + 1));
  const childHeights = childSizes.map(size => size.height);
  const maxChildWidth = Math.max(...childSizes.map(size => size.width));

  const totalChildHeight = childHeights.reduce((sum, h, i) =>
    sum + h + (i > 0 ? config.verticalGap : 0), 0
  );

  const result: SubtreeSize = {
    width: nodeWidth + config.horizontalGap + maxChildWidth,
    height: Math.max(nodeHeight, totalChildHeight),
    childHeights,
  };
  if (!isRoot) {
    subtreeSizeCache.set(node, result);
  }
  return result;
}

/** 计算布局边界 */
export function calculateBounds(
  nodes: Array<{ x: number; y: number; width?: number; height?: number }>
): { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number } {
  if (nodes.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const node of nodes) {
    const width = node.width || 100;
    const height = node.height || 36;

    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + width);
    maxY = Math.max(maxY, node.y + height);
  }

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

/** 直接从已放置的 ReactFlow 节点数组单趟零分配计算布局包围盒（省去中间 layoutBoxes 数组分配与重复宽高计算） */
export function calculatePlacedNodesBounds(
  nodes: ReadonlyArray<{ position: { x: number; y: number }; width?: number; height?: number }>
): { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number } {
  const len = nodes.length;
  if (len === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < len; i++) {
    const node = nodes[i];
    const x = node.position.x;
    const y = node.position.y;
    const width = node.width || 100;
    const height = node.height || 36;

    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + width > maxX) maxX = x + width;
    if (y + height > maxY) maxY = y + height;
  }

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

interface LayoutNodeLike {
  id: string;
  position: { x: number; y: number };
  width?: number;
  height?: number;
  data?: { isRoot?: boolean };
}

interface SubtreeBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function getNodeBounds(
  node: MindMapNode,
  layoutNode: LayoutNodeLike | undefined,
  config: LayoutConfig,
  isRoot: boolean
): SubtreeBounds {
  // ★ P0 修复：宽度估算需传入 isRoot（根节点字号/内边距更大），
  //   否则重叠检测使用的包围盒与实际渲染宽度不一致
  const width = calculateNodeWidth(node, config, isRoot);
  const height = calculateNodeHeight(node, isRoot, config);
  const x = layoutNode?.position.x ?? 0;
  const y = layoutNode?.position.y ?? 0;
  return {
    minX: x,
    maxX: x + width,
    minY: y,
    maxY: y + height,
  };
}

function mergeBounds(a: SubtreeBounds, b: SubtreeBounds): SubtreeBounds {
  return {
    minX: Math.min(a.minX, b.minX),
    maxX: Math.max(a.maxX, b.maxX),
    minY: Math.min(a.minY, b.minY),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

function shiftBounds(bounds: SubtreeBounds, deltaX: number, deltaY: number): SubtreeBounds {
  return {
    minX: bounds.minX + deltaX,
    maxX: bounds.maxX + deltaX,
    minY: bounds.minY + deltaY,
    maxY: bounds.maxY + deltaY,
  };
}

/**
 * 单趟自顶向下应用延迟的子树 X/Y 偏移（消除逐层 shiftSubtree 造成的 O(N²) 重复子树遍历）
 */
function applyDeferredSubtreeShifts(
  node: MindMapNode,
  nodesById: Map<string, LayoutNodeLike>,
  deltaXByNodeId: ReadonlyMap<string, number> | null,
  deltaYByNodeId: ReadonlyMap<string, number> | null,
  inheritedX: number,
  inheritedY: number,
  depth: number
): void {
  if (depth > MAX_HELPER_DEPTH) {
    return;
  }

  const layoutNode = nodesById.get(node.id);
  if (!layoutNode) {
    return;
  }

  const accX = inheritedX + (deltaXByNodeId ? (deltaXByNodeId.get(node.id) ?? 0) : 0);
  const accY = inheritedY + (deltaYByNodeId ? (deltaYByNodeId.get(node.id) ?? 0) : 0);

  if (accX !== 0 || accY !== 0) {
    layoutNode.position.x += accX;
    layoutNode.position.y += accY;
  }

  if (node.collapsed || !node.children || node.children.length === 0) {
    return;
  }

  for (let i = 0; i < node.children.length; i++) {
    applyDeferredSubtreeShifts(
      node.children[i],
      nodesById,
      deltaXByNodeId,
      deltaYByNodeId,
      accX,
      accY,
      depth + 1
    );
  }
}

/**
 * 递归消除子树重叠（按实际节点高度，延迟偏移单趟 O(N) 下发）
 * 仅在同侧（X 范围重叠）时施加垂直分离
 * ★ P0 修复：添加深度限制参数与截断未入表子节点过滤
 * @param depth 节点绝对层级（引擎从根调用时为 0，递归层数 == 层级）；
 *   node 的直接子节点间实际分离间距 = siblingGap × depthGapScale(config, depth)，
 *   与初排的深度收敛间距一致（收敛关闭时 scale 恒 1，保持旧行为）
 * @param siblingGap 兄弟子树最小垂直间距基准值（缺省使用 config.verticalGap）
 */
export function resolveSubtreeOverlaps(
  node: MindMapNode,
  nodesById: Map<string, LayoutNodeLike>,
  config: LayoutConfig,
  isRoot: boolean = false,
  depth: number = 0,
  siblingGap: number = config.verticalGap
): SubtreeBounds {
  const deltaYByNodeId = new Map<string, number>();

  const resolveBottomUp = (
    current: MindMapNode,
    currentIsRoot: boolean,
    currentDepth: number
  ): SubtreeBounds => {
    const layoutNode = nodesById.get(current.id);
    const nodeBounds = getNodeBounds(current, layoutNode, config, currentIsRoot);

    if (currentDepth > MAX_HELPER_DEPTH) {
      console.warn(`[helpers] resolveSubtreeOverlaps depth exceeds limit (${MAX_HELPER_DEPTH})`);
      return nodeBounds;
    }

    if (
      currentDepth === MAX_HELPER_DEPTH ||
      current.collapsed ||
      !current.children ||
      current.children.length === 0
    ) {
      return nodeBounds;
    }

    const parentCenterX = (nodeBounds.minX + nodeBounds.maxX) / 2;
    const leftChildren: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];
    const rightChildren: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];
    const overlapChildren: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];
    const allPlacedChildren: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];

    for (let i = 0; i < current.children.length; i++) {
      const child = current.children[i];
      if (!nodesById.has(child.id)) continue;
      const item = {
        node: child,
        bounds: resolveBottomUp(child, false, currentDepth + 1),
      };
      allPlacedChildren.push(item);
      if (item.bounds.maxX <= parentCenterX) {
        leftChildren.push(item);
      } else if (item.bounds.minX >= parentCenterX) {
        rightChildren.push(item);
      } else {
        overlapChildren.push(item);
      }
    }

    if (allPlacedChildren.length === 0) {
      return nodeBounds;
    }

    const gapAtDepth = siblingGap * depthGapScale(config, currentDepth);
    const applySeparation = (items: Array<{ node: MindMapNode; bounds: SubtreeBounds }>) => {
      let prev: SubtreeBounds | null = null;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (prev && item.bounds.minY < prev.maxY + gapAtDepth) {
          const delta = prev.maxY + gapAtDepth - item.bounds.minY;
          deltaYByNodeId.set(item.node.id, (deltaYByNodeId.get(item.node.id) ?? 0) + delta);
          item.bounds = shiftBounds(item.bounds, 0, delta);
        }
        prev = item.bounds;
      }
    };

    applySeparation(leftChildren);
    applySeparation(rightChildren);
    applySeparation(overlapChildren);

    let combined = nodeBounds;
    for (let i = 0; i < allPlacedChildren.length; i++) {
      combined = mergeBounds(combined, allPlacedChildren[i].bounds);
    }
    return combined;
  };

  const bounds = resolveBottomUp(node, isRoot, depth);
  if (deltaYByNodeId.size > 0) {
    applyDeferredSubtreeShifts(node, nodesById, null, deltaYByNodeId, 0, 0, depth);
  }
  return bounds;
}

function rebalanceProtrudingSubtreesY(
  rootNode: MindMapNode,
  nodesById: Map<string, LayoutNodeLike>,
  config: LayoutConfig,
  isRoot: boolean,
  siblingGap: number,
): void {
  const deltaYByNodeId = new Map<string, number>();

  const walk = (
    current: MindMapNode,
    currentIsRoot: boolean,
    currentDepth: number,
  ): SubtreeBounds => {
    const layoutNode = nodesById.get(current.id);
    let nodeBounds = getNodeBounds(current, layoutNode, config, currentIsRoot);
    if (
      currentDepth >= MAX_HELPER_DEPTH ||
      current.collapsed ||
      !current.children ||
      current.children.length === 0
    ) {
      return nodeBounds;
    }

    const parentCenterX = (nodeBounds.minX + nodeBounds.maxX) / 2;
    const leftChildren: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];
    const rightChildren: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];
    const overlapChildren: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];
    const allPlacedChildren: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];

    for (let i = 0; i < current.children.length; i++) {
      const child = current.children[i];
      if (!nodesById.has(child.id)) continue;
      const item = {
        node: child,
        bounds: walk(child, false, currentDepth + 1),
      };
      allPlacedChildren.push(item);
      if (item.bounds.maxX <= parentCenterX) {
        leftChildren.push(item);
      } else if (item.bounds.minX >= parentCenterX) {
        rightChildren.push(item);
      } else {
        overlapChildren.push(item);
      }
    }

    if (allPlacedChildren.length === 0) {
      return nodeBounds;
    }

    const gapAtDepth = siblingGap * depthGapScale(config, currentDepth);
    const applySeparation = (items: Array<{ node: MindMapNode; bounds: SubtreeBounds }>) => {
      let prev: SubtreeBounds | null = null;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (prev && item.bounds.minY < prev.maxY + gapAtDepth - 0.5) {
          const delta = prev.maxY + gapAtDepth - item.bounds.minY;
          deltaYByNodeId.set(item.node.id, (deltaYByNodeId.get(item.node.id) ?? 0) + delta);
          item.bounds = shiftBounds(item.bounds, 0, delta);
        }
        prev = item.bounds;
      }
    };

    applySeparation(leftChildren);
    applySeparation(rightChildren);
    applySeparation(overlapChildren);

    if (layoutNode) {
      const firstItem = allPlacedChildren[0];
      const lastItem = allPlacedChildren[allPlacedChildren.length - 1];
      const firstLayout = nodesById.get(firstItem.node.id)!;
      const lastLayout = nodesById.get(lastItem.node.id)!;
      const firstShift = deltaYByNodeId.get(firstItem.node.id) ?? 0;
      const lastShift = deltaYByNodeId.get(lastItem.node.id) ?? 0;
      const parentHeight = calculateNodeHeight(current, currentIsRoot, config);
      const lastChildHeight = calculateNodeHeight(lastItem.node, false, config);
      const firstChildY = firstLayout.position.y + firstShift;
      const lastChildBottom = lastLayout.position.y + lastShift + lastChildHeight;
      const newY = (firstChildY + lastChildBottom) / 2 - parentHeight / 2;
      layoutNode.position.y = newY;
      nodeBounds = {
        ...nodeBounds,
        minY: newY,
        maxY: newY + parentHeight,
      };
    }

    let combined = nodeBounds;
    for (let i = 0; i < allPlacedChildren.length; i++) {
      combined = mergeBounds(combined, allPlacedChildren[i].bounds);
    }
    return combined;
  };

  walk(rootNode, isRoot, 0);
  if (deltaYByNodeId.size > 0) {
    applyDeferredSubtreeShifts(rootNode, nodesById, null, deltaYByNodeId, 0, 0, 0);
  }
}

/**
 * 重叠消除后，将每个父节点重新居中于其子节点的实际垂直范围
 * ★ 2026-02 新增：确保分支点视觉居中；若存在超高父节点超越其子节点跨度而侵入相邻兄弟净距，自动执行 O(N) 刚性推开校正
 */
export function recenterParents(
  node: MindMapNode,
  nodesById: Map<string, LayoutNodeLike>,
  config: LayoutConfig,
  isRoot: boolean = false,
  depth: number = 0
): void {
  let hasProtrudingParent = false;

  const recenterInner = (
    current: MindMapNode,
    currentIsRoot: boolean,
    currentDepth: number,
  ): void => {
    if (currentDepth > MAX_HELPER_DEPTH) return;
    if (current.collapsed || !current.children || current.children.length === 0) return;

    for (let i = 0; i < current.children.length; i++) {
      recenterInner(current.children[i], false, currentDepth + 1);
    }

    const parentNode = nodesById.get(current.id);
    if (!parentNode) return;

    let firstLayout: LayoutNodeLike | undefined;
    let lastLayout: LayoutNodeLike | undefined;
    let lastChildModel: MindMapNode | undefined;
    for (let i = 0; i < current.children.length; i++) {
      const childModel = current.children[i];
      const childLayout = nodesById.get(childModel.id);
      if (!childLayout) continue;
      if (!firstLayout) firstLayout = childLayout;
      lastLayout = childLayout;
      lastChildModel = childModel;
    }
    if (!firstLayout || !lastLayout || !lastChildModel) return;

    const parentHeight = calculateNodeHeight(current, currentIsRoot, config);
    const firstChildY = firstLayout.position.y;
    const lastChildHeight = calculateNodeHeight(lastChildModel, false, config);
    const lastChildBottom = lastLayout.position.y + lastChildHeight;

    const childrenMidY = (firstChildY + lastChildBottom) / 2;
    const newY = childrenMidY - parentHeight / 2;
    if (!currentIsRoot && (newY < firstChildY - 0.5 || newY + parentHeight > lastChildBottom + 0.5)) {
      hasProtrudingParent = true;
    }
    parentNode.position.y = newY;
  };

  recenterInner(node, isRoot, depth);

  if (depth === 0 && hasProtrudingParent) {
    rebalanceProtrudingSubtreesY(node, nodesById, config, isRoot, getSiblingGap(config));
  }
}

/**
 * 递归消除子树重叠（水平排列版本，垂直组织图使用，延迟偏移单趟 O(N) 下发）
 *
 * 兄弟子树沿 X 轴顺序排列，若相邻子树的水平包围盒间距不足 siblingGap
 * 则整体右移后者。与 resolveSubtreeOverlaps 的 Y 轴逻辑对称
 * （含相同的深度间距收敛：实际间距 = siblingGap × depthGapScale(config, depth)）。
 */
export function resolveSubtreeOverlapsX(
  node: MindMapNode,
  nodesById: Map<string, LayoutNodeLike>,
  config: LayoutConfig,
  siblingGap: number,
  isRoot: boolean = false,
  depth: number = 0
): SubtreeBounds {
  const deltaXByNodeId = new Map<string, number>();

  const resolveBottomUpX = (
    current: MindMapNode,
    currentIsRoot: boolean,
    currentDepth: number
  ): SubtreeBounds => {
    const layoutNode = nodesById.get(current.id);
    const nodeBounds = getNodeBounds(current, layoutNode, config, currentIsRoot);

    if (currentDepth > MAX_HELPER_DEPTH) {
      console.warn(`[helpers] resolveSubtreeOverlapsX depth exceeds limit (${MAX_HELPER_DEPTH})`);
      return nodeBounds;
    }

    if (
      currentDepth === MAX_HELPER_DEPTH ||
      current.collapsed ||
      !current.children ||
      current.children.length === 0
    ) {
      return nodeBounds;
    }

    const childrenWithBounds: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];
    for (let i = 0; i < current.children.length; i++) {
      const child = current.children[i];
      if (!nodesById.has(child.id)) continue;
      childrenWithBounds.push({
        node: child,
        bounds: resolveBottomUpX(child, false, currentDepth + 1),
      });
    }

    if (childrenWithBounds.length === 0) {
      return nodeBounds;
    }

    // 组织图兄弟按文档顺序从左到右排列，直接按序分离（间距随层级收敛）
    const gapAtDepth = siblingGap * depthGapScale(config, currentDepth);
    let prev: SubtreeBounds | null = null;
    for (let i = 0; i < childrenWithBounds.length; i++) {
      const item = childrenWithBounds[i];
      if (prev && item.bounds.minX < prev.maxX + gapAtDepth) {
        const delta = prev.maxX + gapAtDepth - item.bounds.minX;
        deltaXByNodeId.set(item.node.id, (deltaXByNodeId.get(item.node.id) ?? 0) + delta);
        item.bounds = shiftBounds(item.bounds, delta, 0);
      }
      prev = item.bounds;
    }

    let combined = nodeBounds;
    for (let i = 0; i < childrenWithBounds.length; i++) {
      combined = mergeBounds(combined, childrenWithBounds[i].bounds);
    }
    return combined;
  };

  const bounds = resolveBottomUpX(node, isRoot, depth);
  if (deltaXByNodeId.size > 0) {
    applyDeferredSubtreeShifts(node, nodesById, deltaXByNodeId, null, 0, 0, depth);
  }
  return bounds;
}

function rebalanceProtrudingSubtreesX(
  rootNode: MindMapNode,
  nodesById: Map<string, LayoutNodeLike>,
  config: LayoutConfig,
  isRoot: boolean,
  siblingGap: number,
): void {
  const deltaXByNodeId = new Map<string, number>();

  const walk = (
    current: MindMapNode,
    currentIsRoot: boolean,
    currentDepth: number,
  ): SubtreeBounds => {
    const layoutNode = nodesById.get(current.id);
    let nodeBounds = getNodeBounds(current, layoutNode, config, currentIsRoot);
    if (
      currentDepth >= MAX_HELPER_DEPTH ||
      current.collapsed ||
      !current.children ||
      current.children.length === 0
    ) {
      return nodeBounds;
    }

    const childrenWithBounds: Array<{ node: MindMapNode; bounds: SubtreeBounds }> = [];
    for (let i = 0; i < current.children.length; i++) {
      const child = current.children[i];
      if (!nodesById.has(child.id)) continue;
      childrenWithBounds.push({
        node: child,
        bounds: walk(child, false, currentDepth + 1),
      });
    }

    if (childrenWithBounds.length === 0) {
      return nodeBounds;
    }

    const gapAtDepth = siblingGap * depthGapScale(config, currentDepth);
    let prev: SubtreeBounds | null = null;
    for (let i = 0; i < childrenWithBounds.length; i++) {
      const item = childrenWithBounds[i];
      if (prev && item.bounds.minX < prev.maxX + gapAtDepth - 0.5) {
        const delta = prev.maxX + gapAtDepth - item.bounds.minX;
        deltaXByNodeId.set(item.node.id, (deltaXByNodeId.get(item.node.id) ?? 0) + delta);
        item.bounds = shiftBounds(item.bounds, delta, 0);
      }
      prev = item.bounds;
    }

    if (layoutNode) {
      const firstItem = childrenWithBounds[0];
      const lastItem = childrenWithBounds[childrenWithBounds.length - 1];
      const firstLayout = nodesById.get(firstItem.node.id)!;
      const lastLayout = nodesById.get(lastItem.node.id)!;
      const firstShift = deltaXByNodeId.get(firstItem.node.id) ?? 0;
      const lastShift = deltaXByNodeId.get(lastItem.node.id) ?? 0;
      const parentWidth = calculateNodeWidth(current, config, currentIsRoot);
      const lastChildWidth = calculateNodeWidth(lastItem.node, config, false);
      const firstChildX = firstLayout.position.x + firstShift;
      const lastChildRight = lastLayout.position.x + lastShift + lastChildWidth;
      const newX = (firstChildX + lastChildRight) / 2 - parentWidth / 2;
      layoutNode.position.x = newX;
      nodeBounds = {
        ...nodeBounds,
        minX: newX,
        maxX: newX + parentWidth,
      };
    }

    let combined = nodeBounds;
    for (let i = 0; i < childrenWithBounds.length; i++) {
      combined = mergeBounds(combined, childrenWithBounds[i].bounds);
    }
    return combined;
  };

  walk(rootNode, isRoot, 0);
  if (deltaXByNodeId.size > 0) {
    applyDeferredSubtreeShifts(rootNode, nodesById, deltaXByNodeId, null, 0, 0, 0);
  }
}

/**
 * 将每个父节点重新水平居中于其子节点的实际 X 范围（垂直组织图使用）
 * 与 recenterParents 的 Y 轴逻辑对称。
 */
export function recenterParentsX(
  node: MindMapNode,
  nodesById: Map<string, LayoutNodeLike>,
  config: LayoutConfig,
  isRoot: boolean = false,
  depth: number = 0
): void {
  let hasProtrudingParent = false;

  const recenterInner = (
    current: MindMapNode,
    currentIsRoot: boolean,
    currentDepth: number,
  ): void => {
    if (currentDepth > MAX_HELPER_DEPTH) return;
    if (current.collapsed || !current.children || current.children.length === 0) return;

    for (let i = 0; i < current.children.length; i++) {
      recenterInner(current.children[i], false, currentDepth + 1);
    }

    const parentNode = nodesById.get(current.id);
    if (!parentNode) return;

    let firstLayout: LayoutNodeLike | undefined;
    let lastLayout: LayoutNodeLike | undefined;
    let lastChildModel: MindMapNode | undefined;
    for (let i = 0; i < current.children.length; i++) {
      const childModel = current.children[i];
      const childLayout = nodesById.get(childModel.id);
      if (!childLayout) continue;
      if (!firstLayout) firstLayout = childLayout;
      lastLayout = childLayout;
      lastChildModel = childModel;
    }
    if (!firstLayout || !lastLayout || !lastChildModel) return;

    const parentWidth = calculateNodeWidth(current, config, currentIsRoot);
    const firstChildX = firstLayout.position.x;
    const lastChildWidth = calculateNodeWidth(lastChildModel, config, false);
    const lastChildRight = lastLayout.position.x + lastChildWidth;

    const childrenMidX = (firstChildX + lastChildRight) / 2;
    const newX = childrenMidX - parentWidth / 2;
    if (!currentIsRoot && (newX < firstChildX - 0.5 || newX + parentWidth > lastChildRight + 0.5)) {
      hasProtrudingParent = true;
    }
    parentNode.position.x = newX;
  };

  recenterInner(node, isRoot, depth);

  if (depth === 0 && hasProtrudingParent) {
    rebalanceProtrudingSubtreesX(node, nodesById, config, isRoot, getSiblingGap(config));
  }
}
