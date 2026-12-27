/**
 * 思维导图剪贴板 Hook（Cmd+C / Cmd+X / Cmd+V / Cmd+Shift+V）
 *
 * 复制 / 剪切：经 clipboardCodec 同时写入 Markdown 文本与结构化载荷，
 * 并记录写入文本的指纹。
 *
 * 粘贴优先级（修复「内存剪贴板永远优先」的旧 bug）：
 * 1. 系统剪贴板文本指纹 == 本实例最近一次写入 → 走 store 内部粘贴
 *    （保留 cut 的「粘贴后清空」语义，无损）；
 * 2. 结构化载荷（自定义 MIME 或指纹匹配的 localStorage 侧车）→ 灌回本实例
 *    剪贴板后复用 pasteNodes，实现跨导图带样式 / 挖空 / 完成态粘贴；
 * 3. text/html 大纲（办公文档 / 网页）→ 转 Markdown 层级粘贴；
 * 4. Markdown 列表文本 → 层级粘贴；
 * 5. 普通文本 → 逐行粘贴为子节点。
 * 系统剪贴板完全不可读时才退化为直接粘内部剪贴板（旧行为）。
 *
 * Cmd+Shift+V：忽略结构化载荷，强制按纯文本 / Markdown 粘贴。
 *
 * 大纲编辑态（textarea 带 data-mm-outline-input 标记，B2）：
 * - 有文本选区 → 完全交给原生文本复制/剪切/粘贴；
 * - 无文本选区 → Cmd+C/X 作用于当前节点子树（复制主题语义），
 *   Cmd+V 走上面的粘贴仲裁（内部新鲜 → 粘节点树；外部更新 → 结构化/文本解析；
 *   外部为单行纯文本 → 插入光标处）；Cmd+Shift+V 保持原生文本粘贴。
 */

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { isMobileToolbarTarget } from '../constants/shortcuts';
import { useMindMapStoreApi } from '../store';
import { getCachedNodeIndex } from '../store/mindmapStoreHelpers';
import { useMindMapIsActive } from '../MindMapActiveContext';
import {
  copyNodesWithSystemClipboard,
  cutNodesWithSystemClipboard,
  pasteNodesWithSystemClipboard,
} from './mindMapClipboardActions';

export function useMindMapClipboard(): void {
  const isActive = useMindMapIsActive();
  const storeApi = useMindMapStoreApi();
  const { t } = useTranslation('mindmap');

  useEffect(() => {
    if (!isActive) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isMobileToolbarTarget(e.target)) return;
      // IME 组字期间短路，避免组字确认键误触发剪贴板操作
      if (e.isComposing || e.keyCode === 229) return;
      // 全局应用面板或模态弹窗开启时，不拦截剪贴板快捷键
      if (
        typeof globalThis.document !== 'undefined' &&
        globalThis.document.querySelector('[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"]')
      ) {
        return;
      }

      const state = storeApi.getState();
      const { document, focusedNodeId, selection, editingNodeId } = state;

      const activeNodes = selection.length > 0
        ? selection
        : focusedNodeId
          ? [focusedNodeId]
          : [];

      const target = e.target as HTMLElement;
      const isMod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      // 大纲编辑态节点级剪贴板（B2）
      const isOutlineInput =
        target instanceof HTMLTextAreaElement &&
        target.dataset.mmOutlineInput === 'true';
      if (isOutlineInput) {
        if (!isMod || e.altKey) return;
        if (target.selectionStart !== target.selectionEnd) return;
        // 大纲首次输入同样会设置 editingNodeId。只允许焦点行提交自己的草稿。
        if (!focusedNodeId || target.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId !== focusedNodeId) return;
        if (editingNodeId && editingNodeId !== focusedNodeId) return;
        // 行编辑器的草稿默认在 blur 提交；节点剪切会先卸载编辑器，需提前保存。
        if (!e.shiftKey && (key === 'c' || key === 'x' || (key === 'v' && state.clipboard))) {
          const live = getCachedNodeIndex(document.root).nodeById.get(focusedNodeId);
          const text = target.value.trim() ? target.value : '';
          if (live && text !== live.text) state.updateNode(focusedNodeId, { text });
        }
        if (key === 'c' && !e.shiftKey) {
          e.preventDefault();
          copyNodesWithSystemClipboard(storeApi, [focusedNodeId], t);
        } else if (key === 'x' && !e.shiftKey && focusedNodeId !== document.root.id) {
          e.preventDefault();
          cutNodesWithSystemClipboard(storeApi, [focusedNodeId], t);
        } else if (key === 'v' && !e.shiftKey && state.clipboard) {
          e.preventDefault();
          void pasteNodesWithSystemClipboard(storeApi, focusedNodeId, t, { inlineSingleLineTarget: target });
        }
        return;
      }

      // 其余输入控件（搜索框、画布编辑 textarea 等）保持原生行为
      if (editingNodeId) return;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;

      // Alt 组合（如 Cmd+Alt+C 拷贝样式类快捷键）不在此处理
      if (!isMod || e.altKey) return;

      if (key === 'c' && !e.shiftKey) {
        if (activeNodes.length === 0) return;
        e.preventDefault();
        copyNodesWithSystemClipboard(storeApi, activeNodes, t);
      } else if (key === 'x' && !e.shiftKey) {
        if (activeNodes.length === 0) return;
        e.preventDefault();
        cutNodesWithSystemClipboard(storeApi, activeNodes, t);
      } else if (key === 'v') {
        const pasteTargetId =
          (focusedNodeId &&
          (selection.length === 0 || selection.includes(focusedNodeId))
            ? focusedNodeId
            : null) ||
          activeNodes[0] ||
          document.root.id;
        if (!pasteTargetId) return;
        e.preventDefault();
        void pasteNodesWithSystemClipboard(storeApi, pasteTargetId, t, { forceText: e.shiftKey });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isActive, storeApi, t]);
}
