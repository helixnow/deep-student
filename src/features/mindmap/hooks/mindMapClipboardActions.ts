/** 画布、大纲、触屏工具条和快捷键共用的节点剪贴板。 */
import type { TFunction } from 'i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { MindMapStoreApi, MindMapStoreState } from '../store';
import { countNodes, getCachedNodeIndex } from '../store/mindmapStoreHelpers';
import { looksLikeMarkdownList, markdownListToNodes } from '../utils/pasteMarkdown';
import { fingerprintText, readMindMapClipboard, writeMindMapClipboard } from '../utils/clipboardCodec';

type Clipboard = NonNullable<MindMapStoreState['clipboard']>;

// 写入可能仍在进行。按实际剪贴板对象匹配，视图切换、异步乱序均不会覆盖下一次剪切。
const writes = new WeakMap<Clipboard, ReturnType<typeof writeMindMapClipboard>>();

function publishNodes(store: MindMapStoreApi, t: TFunction<'mindmap'>, previous: Clipboard | null) {
  const { clipboard } = store.getState();
  if (!clipboard || clipboard === previous) return;
  writes.set(clipboard, writeMindMapClipboard(clipboard.nodes));
  const count = clipboard.nodes.reduce((sum, node) => sum + countNodes(node), 0);
  showGlobalNotification('success', clipboard.sourceOperation === 'cut'
    ? t('shellV2.clipboard.cutNodes', { count, defaultValue: '已剪切 {{count}} 个节点' })
    : t('shellV2.clipboard.copiedNodes', { count, defaultValue: '已复制 {{count}} 个节点' }));
}

export function copyNodesWithSystemClipboard(store: MindMapStoreApi, ids: string[], t: TFunction<'mindmap'>) {
  const state = store.getState();
  const root = state.document.root;
  state.copyNodes(ids.includes(root.id) && root.children.length ? root.children.map(node => node.id) : ids);
  publishNodes(store, t, state.clipboard);
}

export function cutNodesWithSystemClipboard(store: MindMapStoreApi, ids: string[], t: TFunction<'mindmap'>) {
  const state = store.getState();
  state.cutNodes(ids);
  publishNodes(store, t, state.clipboard);
}

export async function pasteNodesWithSystemClipboard(
  store: MindMapStoreApi,
  targetId: string,
  t: TFunction<'mindmap'>,
  options: { forceText?: boolean; inlineSingleLineTarget?: HTMLTextAreaElement } = {},
): Promise<boolean> {
  const { clipboard, mindmapId, document: original } = store.getState();
  const target = options.inlineSingleLineTarget;
  const value = target?.value;
  const start = target?.selectionStart;
  const end = target?.selectionEnd;
  const written = clipboard && await writes.get(clipboard);
  const read = await readMindMapClipboard();
  const state = store.getState();
  // 权限对话框可能延迟返回。整图导入会复用节点 ID，后一次剪切也不能被旧回执覆盖。
  if (state.mindmapId !== mindmapId || state.document.meta !== original.meta || state.clipboard !== clipboard ||
      !getCachedNodeIndex(state.document.root).nodeById.has(targetId)) return false;
  if (target && (document.activeElement !== target || target.value !== value ||
      target.selectionStart !== start || target.selectionEnd !== end)) return false;

  const internal = clipboard && written && (
    read.kind === 'structured'
      ? read.payload.copiedAt === written.copiedAt && read.payload.fingerprint === written.fingerprint
      : read.text !== null && fingerprintText(read.text) === written.fingerprint
  );
  if (read.kind === 'empty' || (!options.forceText && internal)) {
    if (clipboard) {
      state.pasteNodes(targetId);
      return store.getState().document !== state.document;
    }
    showGlobalNotification('info', t('clipboard.empty', { defaultValue: '剪贴板为空' }));
    return false;
  }

  if (!options.forceText && read.kind === 'structured') {
    store.setState({
      clipboard: { nodes: read.payload.nodes, sourceOperation: 'copy', copiedAt: read.payload.copiedAt },
    });
    state.pasteNodes(targetId);
    return store.getState().document !== state.document;
  }

  const text = read.text;
  if (!text?.trim()) return false;
  const markdown = read.kind === 'markdown' ? read.markdown : looksLikeMarkdownList(text) ? text : null;
  if (markdown) {
    try {
      if (!markdownListToNodes(markdown).length) return false;
      state.pasteMarkdownChildren(targetId, markdown);
      return store.getState().document !== state.document;
    } catch {
      showGlobalNotification('warning', t('clipboard.pasteParseFailed', {
        defaultValue: '粘贴内容过大或层级过深，无法解析',
      }));
      return false;
    }
  }

  const lines = read.kind === 'lines' ? read.lines : text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return false;
  if (lines.length === 1 && target) {
    try {
      if (document.execCommand('insertText', false, lines[0])) return true;
    } catch {
      // 部分 WebView 未实现 execCommand。保持行内插入，避免意外创建子节点。
    }
    target.setRangeText(lines[0], target.selectionStart, target.selectionEnd, 'end');
    target.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }
  state.pasteTextChildren(targetId, lines);
  return store.getState().document !== state.document;
}
