/**
 * Crepe 编辑器插件扩展
 * 集成额外的 Milkdown 插件以增强功能
 *
 * 接线清单见 docs/revamp/W1-editor-wiring.md
 */

import type { Crepe } from '@milkdown/crepe';
import type { SlotEntry } from '@/ui-kernel/slots';
import { addTypedEventListener } from '@/events';
import {
  editorContributions,
  editorEntriesForPurpose,
  resolveEditorExtensionGroups,
  type EditorContributionError,
  type EditorExtensionContribution,
  type EditorPurpose,
} from '@/ui-plugins/official/editor/editorSlots';

// 插件导入
import { defaultValueCtx, editorStateOptionsCtx, inputRulesCtx, parserCtx, prosePluginsCtx } from '@milkdown/kit/core';
import * as automdPlugin from '@milkdown/plugin-automd';
import type { InlineSyncConfig, ShouldSyncNode } from '@milkdown/plugin-automd';
import type { Node as ProseNode } from '@milkdown/prose/model';
import { NodeSelection, Plugin, type PluginView } from '@milkdown/prose/state';
import type { EditorView as ProseEditorView } from '@milkdown/prose/view';
import { patchCrepeLatexInputRules } from './latexInputRules';
import { searchHighlightPlugin } from './searchHighlight';
import { agentHighlightPlugin } from './agentHighlight';
import { calloutPlugin } from './callout';
import { togglePlugin } from './toggle';
import { pasteLinkPlugin } from './pasteLink';
import { imageLightboxPlugin } from './imageLightbox';
import { linkKeymapPlugin } from './linkKeymap';
import { wikilinkPlugin } from './wikilink';
import type { WikilinkPluginConfig } from './wikilink';
import { mentionPlugin } from './mention';
import type { MentionPluginConfig } from './mention';
import { pdfRefPlugin } from './pdfRef';
import { mediaRefPlugin } from './mediaRef';
import { internalLinkSchema } from './internalLinkSchemes';
import { defaultWikilinkGetNotes } from './wikilink/defaultGetNotes';
import { loadNoteContent } from './wikilink/noteContent';
import { normalizeResolve, type WikilinkNoteCandidate } from './wikilink/types';
import { blockIdentityPlugin } from './blockIdentity';
import { blockSelectionPlugin } from './blockSelection';
import { typedPlaceholderPlugin } from './typedPlaceholder';
import { listItemHasCheckedPlugin } from './listItemHasChecked';
import { columnsPlugin } from './columns';
import { inlineCardsPlugin } from './inlineCards';
import { highlightPlugin } from './highlight';
import {
  clearTransclusionCache,
  createTransclusionPlugin,
  createTransclusionProsePlugin,
  extractTransclusionExcerpt,
  transclusionPluginKey,
  type TransclusionPluginOptions,
  type TransclusionQuery,
  type TransclusionResolvedEmbed,
} from './transclusion';
import {
  attachMathLivePreviewHost,
  createMathLivePreviewPlugin,
  createMathLivePreviewProsePlugin,
  MATH_LIVE_PREVIEW_PLUGIN_KEY,
  type MathLivePreviewOptions,
} from './mathLivePreview';
import {
  attachTableEnhancementsHost,
  createTableEnhancementsPlugin,
  createTableEnhancementsProsePlugin,
  escapeTableMathLatex,
  escapeUnescapedPipesInTableMath,
  TABLE_ENHANCEMENTS_PLUGIN_KEY,
  type TableEnhancementsOptions,
} from './tableEnhancements';
import { canonicalDocumentPlugin } from '../canonicalDocument';
import { crepeExecuteCommand, crepeCommandBindingsPlugin } from '../commandRegistry';
import { installMilkdownCtxCompat } from '../milkdownCtxCompat';
import type { CrepePluginsOptions } from './options';
import './transclusion/transclusion.css';
import './mathLivePreview/mathLivePreview.css';
import './tableEnhancements/tableEnhancements.css';

export type { CrepePluginsOptions } from './options';
export {
  attachMathLivePreviewHost,
  attachTableEnhancementsHost,
  clearTransclusionCache,
  createMathLivePreviewPlugin,
  createMathLivePreviewProsePlugin,
  createTableEnhancementsPlugin,
  createTableEnhancementsProsePlugin,
  createTransclusionPlugin,
  createTransclusionProsePlugin,
  escapeTableMathLatex,
  escapeUnescapedPipesInTableMath,
  MATH_LIVE_PREVIEW_PLUGIN_KEY,
  TABLE_ENHANCEMENTS_PLUGIN_KEY,
  transclusionPluginKey,
};
export type {
  MathLivePreviewOptions,
  TableEnhancementsOptions,
  TransclusionPluginOptions,
  TransclusionQuery,
  TransclusionResolvedEmbed,
};

type ExtensionFactory = EditorExtensionContribution['create'];

function officialEntry(id: string, order: number, create: ExtensionFactory): SlotEntry<EditorExtensionContribution> {
  return { id, order, owner: 'dstu.ui.editor', origin: 'builtin', value: { create } };
}

const enabled = (flag: boolean | undefined) => flag ?? true;

/**
 * 官方编辑器插件栈（`editor.extensions`，契约见 ui-kernel/contracts/editor.ts）。
 * 每个编辑器实例按 order 调用一次工厂；顺序即 Milkdown 的注册顺序。
 */
export const officialEditorExtensionEntries: readonly SlotEntry<EditorExtensionContribution>[] = [
  // 自动 Markdown 格式化：输入 **text** 自动应用粗体，输入 `code` 自动应用代码等
  officialEntry('editor:automd', 10, ({ options }) => (enabled(options.automd) ? automdPlugin.automd : null)),
  // 查找高亮（FindReplacePanel 通过 transaction meta 驱动）
  officialEntry('editor:search-highlight', 20, () => searchHighlightPlugin),
  // ACR AI 光标 / 插入高亮（noteDriver 经 agentInsert / agentSignal 驱动）— R1-12
  officialEntry('editor:agent-highlight', 30, () => agentHighlightPlugin),
  // A5：粘贴 URL 智能链接（内部 prepend prosePluginsCtx，须在 create 前注册）
  officialEntry('editor:paste-link', 40, ({ options }) => (enabled(options.pasteLink) ? pasteLinkPlugin() : null)),
  // A3 / A4：Callout + Toggle（remark 各吃白名单 marker，互不吞噬）
  officialEntry('editor:callout', 50, ({ options }) => (enabled(options.callout) ? calloutPlugin() : null)),
  officialEntry('editor:toggle', 60, ({ options }) => (enabled(options.toggle) ? togglePlugin() : null)),
  // A2：[[wikilink]]
  officialEntry('editor:wikilink', 70, ({ options }) => {
    if (options.wikilink === false) return null;
    const config: WikilinkPluginConfig = typeof options.wikilink === 'object' && options.wikilink ? options.wikilink : {};
    return wikilinkPlugin({
      getNotes: config.getNotes ?? defaultWikilinkGetNotes,
      resolve: config.resolve,
      maxSuggestions: config.maxSuggestions,
    });
  }),
  // A8：@mention（默认 DSTU searchNotes）
  officialEntry('editor:mention', 80, ({ options }) => {
    if (options.mention === false) return null;
    const config: MentionPluginConfig = typeof options.mention === 'object' && options.mention ? options.mention : {};
    return mentionPlugin({
      searchNotes: config.searchNotes,
      maxSuggestions: config.maxSuggestions,
      debounceMs: config.debounceMs,
    });
  }),
  // A6：图片 lightbox
  officialEntry('editor:image-lightbox', 90, ({ options }) => (enabled(options.imageLightbox) ? imageLightboxPlugin() : null)),
  // A7：Mod-K 链接快捷键（依赖 LinkTooltip feature）
  officialEntry('editor:link-keymap', 100, ({ options }) => (enabled(options.linkKeymap) ? linkKeymapPlugin() : null)),
  // pdfref:// / note:// 内部链接保留 href（Milkdown 默认把非 http 协议清空，回链与提及点击失效）
  officialEntry('editor:internal-link-schema', 110, () => internalLinkSchema),
  // r5-S4：pdfref:// 来源行回链（点击回到 PDF 对应页，复用 pdf-ref:open 链路）
  officialEntry('editor:pdf-ref', 120, ({ options }) => (enabled(options.pdfRefLink) ? pdfRefPlugin() : null)),
  // 讲义笔记的 [媒体@id:mm:ss] 锚点 / mediaref:// 链接 → 音视频跳到该时间
  officialEntry('editor:media-ref', 130, ({ options }) => (enabled(options.mediaRefLink) ? mediaRefPlugin() : null)),
  officialEntry('editor:columns', 140, ({ options }) => columnsPlugin(options.columns)),
  officialEntry('editor:block-identity', 150, () => blockIdentityPlugin()),
  // Notion 式块选择：Esc 选块、↑↓/Shift 扩选、Backspace 删除、Mod-D 复制
  officialEntry('editor:block-selection', 160, () => blockSelectionPlugin()),
  officialEntry('editor:typed-placeholder', 170, () => typedPlaceholderPlugin()),
  officialEntry('editor:canonical-document', 180, () => canonicalDocumentPlugin),
  officialEntry('editor:command-execute', 190, () => crepeExecuteCommand),
  officialEntry('editor:command-bindings', 200, () => crepeCommandBindingsPlugin),
  // 列表项「本项或后代已勾选」写成 data-has-checked（只有属性，供样式代替 :has()）
  officialEntry('editor:list-item-has-checked', 210, () => listItemHasCheckedPlugin()),
  // RemNote 式内联制卡胶囊指示器（默认关闭，仅在显式开启 inlineCards 时挂载）
  officialEntry('editor:inline-cards', 220, ({ options }) => (
    options.inlineCards ? inlineCardsPlugin(options.inlineCards) : null
  )),
  // 荧光笔高亮（==text==，Live Preview 折叠定界符 + Mod-Shift-H；默认关闭，笔记编辑器按需开启）
  officialEntry('editor:highlight', 230, ({ options }) => (
    options.highlight ? highlightPlugin() : null
  )),
];

for (const entry of officialEditorExtensionEntries) editorContributions.announce({ slot: 'editor.extensions', entry });

const ignoreErrors: EditorContributionError = () => {};

const AUTOMD_UNSAFE_INLINE_NODES = new Set(['math_inline', 'wikilink']);

function nodeContainsUnsafeAutomdTarget(
  node: ProseNode,
  placeholders: readonly string[],
): boolean {
  let unsafe = false;
  node.descendants((child) => {
    if (unsafe) return false;
    if (AUTOMD_UNSAFE_INLINE_NODES.has(child.type.name)) {
      unsafe = true;
      return false;
    }
    if (child.isAtom && !child.isText && child.attrs) {
      for (const value of Object.values(child.attrs)) {
        if (typeof value === 'string' && placeholders.some((p) => value.includes(p))) {
          unsafe = true;
          return false;
        }
      }
    }
    return true;
  });
  return unsafe;
}

function countMatchingDelimiterMarks(node: ProseNode, delimiter: string): number {
  let count = 0;
  for (const mark of node.marks) {
    const name = mark.type.name;
    const marker = mark.attrs?.marker;
    if (delimiter === '*' && (name === 'emphasis' || name === 'strong') && (marker === undefined || marker === '*')) {
      count += 1;
    } else if (delimiter === '_' && (name === 'emphasis' || name === 'strong') && marker === '_') {
      count += 1;
    } else if (delimiter === '~' && (name === 'strike_through' || name === 'strikethrough')) {
      count += 1;
    }
  }
  return count;
}

/**
 * 检测段落内是否存在紧贴已解析格式区段的未配对对称分隔符（如输入 `**bold*` 第一个闭合 `*` 时，
 * Remark 会抢先拆成孤立 `"*"` + `<em>bold</em>`，导致随后输入第二个 `*` 退化为斜体）。
 */
function nodeHasUnbalancedSymmetricDelimiters(node: ProseNode): boolean {
  for (let i = 0; i + 1 < node.childCount; i += 1) {
    const left = node.child(i);
    const right = node.child(i + 1);
    if (!left.isText || !right.isText || !left.text || !right.text) continue;

    const tail = left.text[left.text.length - 1];
    if (tail === '*' || tail === '_' || tail === '~') {
      if (countMatchingDelimiterMarks(right, tail) > countMatchingDelimiterMarks(left, tail)) {
        return true;
      }
    }

    const head = right.text[0];
    if (head === '*' || head === '_' || head === '~') {
      if (countMatchingDelimiterMarks(left, head) > countMatchingDelimiterMarks(right, head)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 包装 `@milkdown/plugin-automd` 的 `shouldSyncNode` 判定：
 * 当段落包含 `$`（LaTeX 行内/块级数学语法）、`math_inline` / `wikilink` 原子节点、
 * 处于 `NodeSelection`、原子节点属性吞没占位符或对称标记尚未闭合时跳过 automd 重写，
 * 避免 `calcOffset` 越界抛出 `RangeError`、占位符残留或将 `**bold**` 提前降级为斜体。
 */
export function createSafeAutomdShouldSyncNode(prevCfg: InlineSyncConfig): ShouldSyncNode {
  const baseShouldSync = prevCfg.shouldSyncNode;
  const placeholders = [
    prevCfg.placeholderConfig?.hole,
    prevCfg.placeholderConfig?.punctuation,
    prevCfg.placeholderConfig?.char,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);

  return (context) => {
    if (!baseShouldSync(context)) return false;
    const { prevNode, nextNode, tr, text } = context;
    if (tr?.selection instanceof NodeSelection) return false;
    if (!text || nextNode.content.size === 0 || !nextNode.textContent) return false;
    if (placeholders.some((p) => text.includes(p) && !nextNode.textContent.includes(p))) {
      return false;
    }
    if (
      text.includes('$') ||
      prevNode.textContent.includes('$') ||
      nextNode.textContent.includes('$') ||
      text.includes('[[') ||
      prevNode.textContent.includes('[[') ||
      nextNode.textContent.includes('[[')
    ) {
      return false;
    }
    if (
      nodeContainsUnsafeAutomdTarget(prevNode, placeholders) ||
      nodeContainsUnsafeAutomdTarget(nextNode, placeholders)
    ) {
      return false;
    }
    if (
      nodeHasUnbalancedSymmetricDelimiters(nextNode) &&
      !nodeHasUnbalancedSymmetricDelimiters(prevNode)
    ) {
      return false;
    }
    return true;
  };
}

/**
 * 应用编辑器插件到 Crepe 实例（每个实例调用一次，须在 crepe.create() 之前）。
 * `entries` 缺省为官方插件栈；CrepeEditor 有 UI 内核时传入 `editor.extensions` 槽位。
 */
export const applyCrepePlugins = (
  crepe: Crepe,
  options: CrepePluginsOptions = {},
  entries: readonly SlotEntry<EditorExtensionContribution>[] = officialEditorExtensionEntries,
  onError: EditorContributionError = ignoreErrors,
  purpose: EditorPurpose = 'editor',
  wave2Host?: Wave2CrepeEnhancementsOptions & { onCleanupReady?: (cleanup: () => void) => void },
): void => {
  // RUST-FIX(RF-W18-diff-extension-purpose): omitted purposes means ['editor'].
  const groups = resolveEditorExtensionGroups(
    editorEntriesForPurpose(entries, purpose), { options, purpose }, onError,
  );
  installMilkdownCtxCompat(crepe.editor?.ctx);
  for (const group of groups) crepe.editor.use(group);
  const inlineSyncConfigSlice = (() => {
    try {
      return 'inlineSyncConfig' in automdPlugin ? automdPlugin.inlineSyncConfig : undefined;
    } catch {
      return undefined;
    }
  })();
  if (typeof crepe.editor?.config === 'function') {
    crepe.editor.config((ctx) => {
      if (
        enabled(options.automd) &&
        inlineSyncConfigSlice?.key &&
        (typeof ctx.isInjected !== 'function' || ctx.isInjected(inlineSyncConfigSlice.key))
      ) {
        ctx.update(inlineSyncConfigSlice.key, (prevCfg) => ({
          ...prevCfg,
          shouldSyncNode: createSafeAutomdShouldSyncNode(prevCfg),
        }));
      }
      if (
        typeof ctx.isInjected === 'function' &&
        ctx.isInjected(editorStateOptionsCtx) &&
        ctx.isInjected(inputRulesCtx)
      ) {
        ctx.update(editorStateOptionsCtx, (prevStateOpts) => (stateOptions) => {
          const resolved = prevStateOpts(stateOptions);
          if (resolved.schema) {
            patchCrepeLatexInputRules(ctx.get(inputRulesCtx), resolved.schema);
          }
          return resolved;
        });
      }
    });
  }
  if (wave2Host) {
    const cleanup = applyWave2CrepeEnhancements(crepe, {
      ...wave2Host,
      pluginsOptions: wave2Host.pluginsOptions ?? options,
      purpose,
    });
    wave2Host.onCleanupReady?.(cleanup);
  }
};

/**
 * 仅对真正的 GFM 表格块（含对齐分隔行 `| --- |`）执行表格行内公式竖线转义，
 * 严禁改动普通正文段落中的绝对值 `$|x|$` 或围栏代码块中的内容。
 */
const GFM_TABLE_DELIMITER_LINE_RE = /^\s*\|?(?:\s*:?-{1,}:?\s*\|)+\s*:?-{1,}:?\s*\|?\s*$/;

export function sanitizeGfmTableMathPipes(markdown: string): string {
  if (!markdown || !markdown.includes('|') || !markdown.includes('$')) {
    return markdown;
  }

  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.split(/\r?\n/);
  const inCodeFence = new Array<boolean>(lines.length).fill(false);
  let activeFence: string | null = null;
  let hasTableDelimiter = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!activeFence) {
        activeFence = marker[0]!.repeat(marker.length);
      } else if (line.trimStart().startsWith(activeFence)) {
        activeFence = null;
      }
      inCodeFence[i] = true;
      continue;
    }
    if (activeFence) {
      inCodeFence[i] = true;
      continue;
    }
    if (GFM_TABLE_DELIMITER_LINE_RE.test(line)) {
      hasTableDelimiter = true;
    }
  }

  if (!hasTableDelimiter) {
    return markdown;
  }

  const isTableCandidateLine = (idx: number): boolean => {
    if (idx < 0 || idx >= lines.length || inCodeFence[idx]) return false;
    const trimmed = lines[idx]!.trim();
    return trimmed.length > 0 && trimmed.includes('|');
  };

  let changed = false;
  let cursor = 0;
  const outputLines = [...lines];

  while (cursor < lines.length) {
    if (!isTableCandidateLine(cursor)) {
      cursor += 1;
      continue;
    }
    let end = cursor;
    let blockHasDelimiter = false;
    while (end < lines.length && isTableCandidateLine(end)) {
      if (GFM_TABLE_DELIMITER_LINE_RE.test(lines[end]!)) {
        blockHasDelimiter = true;
      }
      end += 1;
    }
    // GFM 表格至少包含表头行 + 分隔行（分隔行不能是块的第 0 行）
    if (blockHasDelimiter && end - cursor >= 2 && !GFM_TABLE_DELIMITER_LINE_RE.test(lines[cursor]!)) {
      const blockText = lines.slice(cursor, end).join(lineEnding);
      const sanitizedBlock = escapeUnescapedPipesInTableMath(blockText);
      if (sanitizedBlock !== blockText) {
        changed = true;
        const replaced = sanitizedBlock.split(/\r?\n/);
        for (let k = 0; k < replaced.length && cursor + k < end; k += 1) {
          outputLines[cursor + k] = replaced[k]!;
        }
      }
    }
    cursor = end;
  }

  return changed ? outputLines.join(lineEnding) : markdown;
}

export interface Wave2CrepeEnhancementsOptions {
  /** 当前笔记 ID（或惰性读取函数），用于透视嵌入自循环守卫与表格列宽缓存命名空间 */
  noteId?: string | (() => string | null | undefined);
  /** 当前笔记标题（或惰性读取函数），用于标题级自循环守卫 */
  noteTitle?: string | (() => string | null | undefined);
  /** 编辑器宿主根容器读取函数，供行内公式实时预览挂载局部 DOM 观察器 */
  resolveHostRoot?: (view: ProseEditorView) => HTMLElement | null | undefined;
  /** 当前实例插件配置（自动复用 wikilink 的 getNotes / resolve 回调） */
  pluginsOptions?: CrepePluginsOptions;
  /** 透视嵌入插件开关或覆盖配置（默认在 wikilink !== false 时自动启用） */
  transclusion?: boolean | TransclusionPluginOptions;
  /** 行内公式实时预览与 IME 守卫开关或覆盖配置（默认启用） */
  mathLivePreview?: boolean | MathLivePreviewOptions;
  /** GFM 表格列宽拖拽、公式竖线转义与空表防崩插件开关或覆盖配置（默认启用） */
  tableEnhancements?: boolean | TableEnhancementsOptions;
  /** 实例用途：仅在 'editor' 模式下挂载交互增强，'diff' 审阅投影保持纯净 */
  purpose?: EditorPurpose;
}

type ExtendedCandidate = WikilinkNoteCandidate & {
  path?: string;
  aliases?: readonly string[];
};

function stripCandidateMdExt(value: string): string {
  return value.replace(/\.(?:md|markdown)$/i, '').trim();
}

function normalizeCandidateSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
}

function matchCandidateForTransclusion(
  candidates: readonly WikilinkNoteCandidate[],
  rawTarget: string,
  preferredId?: string | null,
): WikilinkNoteCandidate | null {
  if (preferredId) {
    const byId = candidates.find((c) => c.id === preferredId);
    if (byId) return byId;
  }

  const trimmed = rawTarget.trim();
  if (!trimmed) return null;
  const bare = stripCandidateMdExt(trimmed);
  const normLower = bare.toLocaleLowerCase();

  const exact = candidates.find(
    (c) =>
      c.id === trimmed ||
      c.id === bare ||
      c.title.trim().toLocaleLowerCase() === normLower ||
      stripCandidateMdExt(c.title).toLocaleLowerCase() === normLower,
  );
  if (exact) return exact;

  const byAlias = candidates.find((c) => {
    const aliases = (c as ExtendedCandidate).aliases;
    return Array.isArray(aliases) && aliases.some((alias) => alias.trim().toLocaleLowerCase() === normLower);
  });
  if (byAlias) return byAlias;

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    const normPath = normalizeCandidateSlashes(bare);
    const slashIdx = normPath.lastIndexOf('/');
    const targetFolder = slashIdx > 0 ? normPath.slice(0, slashIdx).toLocaleLowerCase() : '';
    const leafLower = (slashIdx >= 0 ? normPath.slice(slashIdx + 1) : normPath).trim().toLocaleLowerCase();

    const byPath = candidates.find((c) => {
      const candidatePath = (c as ExtendedCandidate).path;
      if (candidatePath && normalizeCandidateSlashes(stripCandidateMdExt(candidatePath)).toLocaleLowerCase() === normPath.toLocaleLowerCase()) {
        return true;
      }
      if (!leafLower) return false;
      const folderRaw = candidatePath ? normalizeCandidateSlashes(candidatePath) : '';
      const fIdx = folderRaw.lastIndexOf('/');
      const entryFolder = fIdx > 0 ? folderRaw.slice(0, fIdx).toLocaleLowerCase() : '';
      const folderMatches = !targetFolder || entryFolder === targetFolder || entryFolder.endsWith(`/${targetFolder}`);
      if (!folderMatches) return false;
      return c.id.toLocaleLowerCase() === leafLower || stripCandidateMdExt(c.title).toLocaleLowerCase() === leafLower;
    });
    if (byPath) return byPath;
  }

  return null;
}

function buildLayerSafeTransclusionOptions(
  config: Wave2CrepeEnhancementsOptions,
): TransclusionPluginOptions | null {
  const runtimeExtras = config.pluginsOptions as
    | (CrepePluginsOptions & { transclusion?: boolean | TransclusionPluginOptions })
    | undefined;
  const explicitTransclusion = config.transclusion ?? runtimeExtras?.transclusion;
  if (explicitTransclusion === false) return null;
  if (explicitTransclusion === undefined && config.pluginsOptions?.wikilink === false) {
    return null;
  }

  const overrides: TransclusionPluginOptions =
    typeof explicitTransclusion === 'object' && explicitTransclusion ? explicitTransclusion : {};

  const wikilinkCfg: WikilinkPluginConfig =
    typeof config.pluginsOptions?.wikilink === 'object' && config.pluginsOptions.wikilink
      ? config.pluginsOptions.wikilink
      : {};

  const customResolver = overrides.resolveNoteEmbed;
  let inflightFallbackNotes: Promise<readonly WikilinkNoteCandidate[]> | null = null;

  const readFallbackNotesCoalesced = (): Promise<readonly WikilinkNoteCandidate[]> => {
    if (!inflightFallbackNotes) {
      inflightFallbackNotes = defaultWikilinkGetNotes().finally(() => {
        inflightFallbackNotes = null;
      });
    }
    return inflightFallbackNotes;
  };

  const resolveNoteEmbed = async (query: TransclusionQuery): Promise<TransclusionResolvedEmbed | null> => {
    if (customResolver) {
      return customResolver(query);
    }

    let resolvedId: string | null = null;
    let resolvedTitle = query.target;

    const wikilinkResolver = overrides.resolveWikilink ?? wikilinkCfg.resolve;
    if (wikilinkResolver) {
      try {
        const res = normalizeResolve(wikilinkResolver, query.target);
        if (res.resolved && res.noteId) {
          resolvedId = res.noteId;
        }
      } catch {
        // Ignore synchronous cache miss or host resolver errors; fallback below will verify DSTU notes.
      }
    }

    const primaryGetNotes = overrides.getNotes ?? wikilinkCfg.getNotes;
    if (primaryGetNotes) {
      try {
        const primaryList = await Promise.resolve(primaryGetNotes());
        const matched = matchCandidateForTransclusion(primaryList, query.target, resolvedId);
        if (matched) {
          resolvedId = matched.id;
          resolvedTitle = matched.title;
        }
      } catch {
        // Ignore host candidate read errors and fall through to DSTU default list.
      }
    }

    if (!resolvedId || resolvedTitle === query.target) {
      try {
        const fallbackList = await readFallbackNotesCoalesced();
        const matched = matchCandidateForTransclusion(fallbackList, query.target, resolvedId);
        if (matched) {
          resolvedId = matched.id;
          resolvedTitle = matched.title;
        }
      } catch {
        // Ignore fallback candidate errors.
      }
    }

    if (!resolvedId) return null;

    if (
      query.sourceNoteId &&
      resolvedId === query.sourceNoteId &&
      !query.heading &&
      !query.blockId
    ) {
      console.error('[DIAG-SELF-CYCLE]', { query, resolvedId, resolvedTitle });
      return {
        noteId: resolvedId,
        title: resolvedTitle,
        excerpt: '',
      };
    }

    const markdown = await loadNoteContent(resolvedId);
    if (markdown === null) return null;

    const extracted = extractTransclusionExcerpt(markdown, {
      heading: query.heading,
      blockId: query.blockId,
      maxChars: overrides.maxPreviewChars,
    });
    if (!extracted) return null;

    return {
      noteId: resolvedId,
      title: resolvedTitle,
      excerpt: extracted.excerpt,
      ...(query.heading ? { heading: query.heading } : {}),
      ...(query.blockId ? { blockId: query.blockId } : {}),
      truncated: extracted.truncated,
    };
  };

  return {
    ...overrides,
    currentNoteId: overrides.currentNoteId ?? config.noteId,
    currentNoteTitle: overrides.currentNoteTitle ?? config.noteTitle,
    resolveNoteEmbed,
  };
}

function wrapPluginWithManagedCleanup(
  plugin: Plugin,
  cleanups: Set<() => void>,
  extraMount?: (view: ProseEditorView) => (() => void) | undefined,
): Plugin {
  const baseViewFactory = plugin.spec.view;
  plugin.spec.view = (editorView: ProseEditorView): PluginView => {
    const innerView = baseViewFactory ? baseViewFactory(editorView) : {};
    const extraCleanup = extraMount ? extraMount(editorView) : undefined;
    let disposed = false;

    const runDestroy = () => {
      if (disposed) return;
      disposed = true;
      cleanups.delete(runDestroy);
      try {
        if (typeof extraCleanup === 'function') {
          extraCleanup();
        }
      } catch {
        // Ignore teardown errors during unmount.
      }
      try {
        innerView.destroy?.();
      } catch {
        // Ignore teardown errors during unmount.
      }
    };

    cleanups.add(runDestroy);

    return {
      update(view, prevState) {
        if (!disposed) {
          innerView.update?.(view, prevState);
        }
      },
      destroy() {
        runDestroy();
      },
    };
  };
  return plugin;
}

/**
 * 将第二波三大核心增强插件（`transclusion` 原位透视嵌入、`mathLivePreview` 行内公式实时预览与 IME 守卫、
 * `tableEnhancements` GFM 表格列宽拖拽 / 竖线转义保护 / 空表防崩）挂载到 Crepe 实例，并返回同步幂等清理句柄。
 *
 * 设计要点：
 * - 通过 `editorStateOptionsCtx` 在 `MILKDOWN_STATE_TRACKER` / `baseKeymap` 之前注入 ProseMirror 插件，
 *   保持 `editor.extensions` 官方 23 槽位计数契约不变，且确保表格安全删除快捷键优先于默认 `baseKeymap`；
 * - 同步包装 `defaultValueCtx` 与 `parserCtx`，使初始化与 `setMarkdown` / `normalizeMarkdown` 读入含 `$P(A | B)$`
 *   的 GFM 表格时均在 Remark 切分单元格前无损转义为 `\vert`；
 * - 所有 `MutationObserver` 与捕获期监听器在组件卸载或 `crepe.destroy()` 时同步幂等释放，零残留泄漏。
 */
export function applyWave2CrepeEnhancements(
  crepe: Crepe,
  config: Wave2CrepeEnhancementsOptions = {},
): () => void {
  const purpose = config.purpose ?? 'editor';
  if (purpose !== 'editor' || typeof crepe.editor?.config !== 'function') {
    return () => {};
  }

  const activeViewCleanups = new Set<() => void>();
  const runtimeExtras = config.pluginsOptions as
    | (CrepePluginsOptions & {
        mathLivePreview?: boolean | MathLivePreviewOptions;
        tableEnhancements?: boolean | TableEnhancementsOptions;
      })
    | undefined;

  const mathCfgRaw = config.mathLivePreview ?? runtimeExtras?.mathLivePreview;
  const tableCfgRaw = config.tableEnhancements ?? runtimeExtras?.tableEnhancements;
  const protectTableMathPipes =
    tableCfgRaw === false
      ? false
      : (typeof tableCfgRaw === 'object' && tableCfgRaw ? (tableCfgRaw.protectMathPipesInCells ?? true) : true);

  const transclusionOpts = buildLayerSafeTransclusionOptions(config);
  const readScopeId = (): string | undefined => {
    const raw = typeof config.noteId === 'function' ? config.noteId() : config.noteId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  };

  crepe.editor.config((ctx) => {
    if (typeof ctx.isInjected !== 'function') return;

    if (protectTableMathPipes && ctx.isInjected(defaultValueCtx)) {
      ctx.update(defaultValueCtx, (prevDefault) =>
        typeof prevDefault === 'string' ? sanitizeGfmTableMathPipes(prevDefault) : prevDefault,
      );
    }

    if (!ctx.isInjected(editorStateOptionsCtx)) return;

    ctx.update(editorStateOptionsCtx, (prevStateOpts) => (stateOptions) => {
      const resolved = prevStateOpts(stateOptions);

      if (protectTableMathPipes && ctx.isInjected(parserCtx)) {
        ctx.update(parserCtx, (baseParser) => {
          const flagged = baseParser as ((md: string) => ProseNode) & { __dsTablePipeProtected?: boolean };
          if (flagged.__dsTablePipeProtected) return baseParser;
          const wrappedParser = ((markdown: string) =>
            baseParser(typeof markdown === 'string' ? sanitizeGfmTableMathPipes(markdown) : markdown)) as typeof flagged;
          wrappedParser.__dsTablePipeProtected = true;
          return wrappedParser;
        });
      }

      const existingPlugins = resolved.plugins ?? [];
      const existingKeys = new Set(
        existingPlugins.map((p) => (p as unknown as { key?: string }).key).filter(Boolean),
      );
      const wave2Plugins: Plugin[] = [];

      if (transclusionOpts) {
        const transclusionProse = wrapPluginWithManagedCleanup(
          createTransclusionProsePlugin(transclusionOpts),
          activeViewCleanups,
          (editorView) => {
            if (typeof window === 'undefined') return undefined;
            return addTypedEventListener('notes:wikilink-index-updated', () => {
              if (editorView.isDestroyed || editorView.composing) return;
              clearTransclusionCache();
              const tr = editorView.state.tr
                .setMeta(transclusionPluginKey, { forceRebuild: true })
                .setMeta('addToHistory', false);
              editorView.dispatch(tr);
            });
          },
        );
        const keyName = (transclusionProse as unknown as { key?: string }).key;
        if (!keyName || !existingKeys.has(keyName)) {
          wave2Plugins.push(transclusionProse);
        }
      }

      if (mathCfgRaw !== false) {
        const mathOverrides: MathLivePreviewOptions =
          typeof mathCfgRaw === 'object' && mathCfgRaw ? mathCfgRaw : {};
        const mathProse = wrapPluginWithManagedCleanup(
          createMathLivePreviewProsePlugin({
            ...mathOverrides,
            resolveRoot:
              mathOverrides.resolveRoot ??
              ((view) =>
                config.resolveHostRoot?.(view) ??
                view.dom.closest<HTMLElement>('.crepe-editor-wrapper, .milkdown') ??
                view.dom.parentElement ??
                view.dom.ownerDocument.body),
          }),
          activeViewCleanups,
        );
        const keyName = (mathProse as unknown as { key?: string }).key;
        if (!keyName || !existingKeys.has(keyName)) {
          wave2Plugins.push(mathProse);
        }
      }

      if (tableCfgRaw !== false) {
        const tableOverrides: TableEnhancementsOptions =
          typeof tableCfgRaw === 'object' && tableCfgRaw ? tableCfgRaw : {};
        const tableProse = wrapPluginWithManagedCleanup(
          createTableEnhancementsProsePlugin({
            ...tableOverrides,
            scopeId: tableOverrides.scopeId ?? readScopeId(),
          }),
          activeViewCleanups,
        );
        const keyName = (tableProse as unknown as { key?: string }).key;
        if (!keyName || !existingKeys.has(keyName)) {
          wave2Plugins.push(tableProse);
        }
      }

      if (wave2Plugins.length === 0) {
        return resolved;
      }

      const trackerIdx = existingPlugins.findIndex((p) =>
        String((p as unknown as { key?: string }).key ?? '').startsWith('MILKDOWN_STATE_TRACKER'),
      );
      const nextPlugins =
        trackerIdx >= 0
          ? [
              ...existingPlugins.slice(0, trackerIdx),
              ...wave2Plugins,
              ...existingPlugins.slice(trackerIdx),
            ]
          : [...existingPlugins, ...wave2Plugins];

      if (ctx.isInjected(prosePluginsCtx)) {
        ctx.set(prosePluginsCtx, nextPlugins);
      }

      return {
        ...resolved,
        plugins: nextPlugins,
      };
    });
  });

  return () => {
    Array.from(activeViewCleanups).forEach((fn) => {
      try {
        fn();
      } catch {
        // Best-effort cleanup during teardown.
      }
    });
    activeViewCleanups.clear();
  };
}

/**
 * 默认插件配置
 */
export const defaultPluginOptions: CrepePluginsOptions = {
  automd: true,
  wikilink: true,
  mention: true,
  callout: true,
  toggle: true,
  pasteLink: true,
  imageLightbox: true,
  linkKeymap: true,
  pdfRefLink: true,
  mediaRefLink: true,
  inlineCards: false,
};
