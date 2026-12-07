/**
 * useBrowserInputBridge — 聊天输入框消费内置浏览器 Point & Prompt 与右键「问助手」事件
 *
 * 通过 `useEventRegistry` 统一注册与清理（禁裸 `window.addEventListener`）：
 * 1. `browser:point-prompt-selected`：将裁切图 `imageDataUrl` 转为聊天图片附件，并完整消费
 *    选区 `semanticMarkdown`、`rawTexList`、`codeBlocks`、`nodeSummary` 与来源链接，
 *    聚焦输入框，并调用 `detail.acknowledge?.(true)` 返回真实消费回执。
 * 2. `browser:context-menu-ask-ai`：将网页选中引文（优先富文本 Markdown）与来源 URL 填入草稿并聚焦输入框。
 */

import { useCallback, useEffect, useMemo } from 'react';
import type { StoreApi } from 'zustand';
import { useEventRegistry, type EventRegistryEntry } from '@/hooks/useEventRegistry';
import {
  isBrowserChatHandoffConsumed,
  markBrowserChatHandoffConsumed,
  registerBrowserChatHandoffConsumer,
  type BrowserChatHandoffItem,
} from '@/shared/browserChatHandoff';
import type { ChatStore } from '../../core/types';
import type { AttachmentMeta } from '../../core/types/common';

export const BROWSER_POINT_PROMPT_SELECTED_EVENT = 'browser:point-prompt-selected';
export const BROWSER_CONTEXT_MENU_ASK_AI_EVENT = 'browser:context-menu-ask-ai';

export interface BrowserPointPromptEventDetail {
  handoffId?: string;
  kind?: 'region' | 'point';
  pageUrl?: string;
  url?: string;
  pageTitle?: string;
  title?: string;
  imageDataUrl?: string;
  semanticMarkdown?: string;
  selectionMarkdown?: string;
  rawTexList?: string[];
  codeBlocks?: string[];
  nodeSummary?: string | null;
  /** 浏览器会话 ID（与聊天 `chatSessionId` 属不同命名空间，勿作相等过滤） */
  sessionId?: string | null;
  browserSessionId?: string | null;
  /** 可选目标聊天会话 ID；仅显式指定时过滤目标对话窗口 */
  chatSessionId?: string | null;
  acknowledged?: boolean;
  acknowledge?: (accepted: boolean) => void;
}

export interface BrowserContextMenuAskAiDetail {
  handoffId?: string;
  action?: 'explain' | 'translate' | 'ask_ai';
  selectionText?: string;
  selectionMarkdown?: string;
  semanticMarkdown?: string;
  rawTexList?: string[];
  codeBlocks?: string[];
  nodeSummary?: string | null;
  text?: string;
  pageUrl?: string;
  url?: string;
  pageTitle?: string;
  title?: string;
  /** 浏览器会话 ID（与聊天 `chatSessionId` 属不同命名空间，勿作相等过滤） */
  sessionId?: string | null;
  browserSessionId?: string | null;
  /** 可选目标聊天会话 ID；仅显式指定时过滤目标对话窗口 */
  chatSessionId?: string | null;
  acknowledged?: boolean;
  acknowledge?: (accepted: boolean) => void;
}

export interface UseBrowserInputBridgeOptions {
  sessionId?: string | null;
  store: StoreApi<ChatStore>;
  addAttachment: (attachment: AttachmentMeta) => void;
  setInputValue: (value: string) => void;
}

function parseDataUrlMeta(dataUrl: string): { mimeType: string; size: number } {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(dataUrl);
  if (!match) {
    return { mimeType: 'image/png', size: 0 };
  }
  const mimeType = match[1].toLowerCase();
  const base64Body = match[2].replace(/\s+/g, '');
  const padding = base64Body.endsWith('==') ? 2 : base64Body.endsWith('=') ? 1 : 0;
  const size = Math.max(0, Math.floor((base64Body.length * 3) / 4) - padding);
  return { mimeType, size };
}

function buildSafeImageFilename(pageTitle: string | undefined, mimeType: string): string {
  const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
  const cleaned = (pageTitle ?? '')
    .trim()
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
  return `${cleaned || 'browser-region'}.${ext}`;
}

function focusChatComposerInput(sessionId?: string | null): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('CHAT_V2_FOCUS_INPUT', {
      detail: sessionId ? { sessionId } : undefined,
    }),
  );
}

function appendDraftSnippet(
  store: StoreApi<ChatStore>,
  setInputValue: (value: string) => void,
  snippet: string,
): void {
  const trimmedSnippet = snippet.trim();
  if (!trimmedSnippet) return;
  const current = store.getState().inputValue ?? '';
  const next = current.trim()
    ? `${current.trimEnd()}\n\n${trimmedSnippet}`
    : trimmedSnippet;
  setInputValue(next);
}

function formatBlockquoteLines(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n');
}

function escapeLinkTitle(title: string): string {
  return title
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?<!\\)\[/g, '\\[')
    .replace(/(?<!\\)\]/g, '\\]');
}

function formatSourceLine(pageTitle: string, pageUrl: string): string {
  if (pageTitle && pageUrl) {
    return `[${escapeLinkTitle(pageTitle)}](${pageUrl})`;
  }
  return pageUrl || pageTitle;
}

function collectRichRegionSections(detail: {
  semanticMarkdown?: string;
  selectionMarkdown?: string;
  rawTexList?: string[];
  codeBlocks?: string[];
  nodeSummary?: string | null;
  fallbackSelection?: string;
}): string[] {
  const sections: string[] = [];
  const primaryMarkdown = (
    detail.semanticMarkdown?.trim()
    || detail.selectionMarkdown?.trim()
    || detail.fallbackSelection?.trim()
    || ''
  );

  if (primaryMarkdown) {
    sections.push(
      primaryMarkdown.includes('```') || primaryMarkdown.includes('$$')
        ? primaryMarkdown
        : formatBlockquoteLines(primaryMarkdown),
    );
  }

  const nodeSummary = typeof detail.nodeSummary === 'string' ? detail.nodeSummary.trim() : '';
  if (nodeSummary && !primaryMarkdown.includes(nodeSummary)) {
    sections.push(formatBlockquoteLines(nodeSummary));
  }

  if (Array.isArray(detail.rawTexList)) {
    const texSnippets = detail.rawTexList
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((tex) => tex.length > 0 && !primaryMarkdown.includes(tex))
      .map((tex) => (tex.includes('\n') ? `$$\n${tex}\n$$` : `$$${tex}$$`));
    if (texSnippets.length > 0) {
      sections.push(texSnippets.join('\n\n'));
    }
  }

  if (Array.isArray(detail.codeBlocks)) {
    const codeSnippets = detail.codeBlocks
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((code) => code.length > 0 && !primaryMarkdown.includes(code))
      .map((code) => (code.startsWith('```') ? code : `\`\`\`\n${code}\n\`\`\``));
    if (codeSnippets.length > 0) {
      sections.push(codeSnippets.join('\n\n'));
    }
  }

  return sections;
}

function isTargetedToDifferentChatSession(
  targetChatSessionId: string | null | undefined,
  currentChatSessionId: string | null | undefined,
): boolean {
  const target = typeof targetChatSessionId === 'string' ? targetChatSessionId.trim() : '';
  const current = typeof currentChatSessionId === 'string' ? currentChatSessionId.trim() : '';
  return Boolean(target && current && target !== current);
}

export function useBrowserInputBridge({
  sessionId,
  store,
  addAttachment,
  setInputValue,
}: UseBrowserInputBridgeOptions): void {
  const consumePointPrompt = useCallback(
    (detail: BrowserPointPromptEventDetail): boolean => {
      if (detail.handoffId && isBrowserChatHandoffConsumed(detail.handoffId)) {
        return false;
      }
      if (isTargetedToDifferentChatSession(detail.chatSessionId, sessionId)) {
        return false;
      }

      const imageDataUrl = typeof detail.imageDataUrl === 'string' ? detail.imageDataUrl.trim() : '';
      if (!imageDataUrl) {
        return false;
      }

      const { mimeType, size } = parseDataUrlMeta(imageDataUrl);
      const pageTitle = (detail.pageTitle ?? detail.title ?? '').trim();
      const pageUrl = (detail.pageUrl ?? detail.url ?? '').trim();

      const attachment: AttachmentMeta = {
        id: `browser-region-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: buildSafeImageFilename(pageTitle, mimeType),
        type: 'image',
        resourceType: 'image',
        mimeType,
        size,
        previewUrl: imageDataUrl,
        status: 'ready',
        injectModes: { image: ['image'] },
      };

      addAttachment(attachment);

      const richSections = collectRichRegionSections(detail);
      const sourceLine = formatSourceLine(pageTitle, pageUrl);
      const combined = [...richSections, sourceLine].filter(Boolean).join('\n\n');
      if (combined) {
        appendDraftSnippet(store, setInputValue, combined);
      }

      if (detail.handoffId) {
        markBrowserChatHandoffConsumed(detail.handoffId);
      }
      focusChatComposerInput(sessionId);
      return true;
    },
    [addAttachment, sessionId, setInputValue, store],
  );

  const consumeContextMenuAskAi = useCallback(
    (detail: BrowserContextMenuAskAiDetail): boolean => {
      if (detail.handoffId && isBrowserChatHandoffConsumed(detail.handoffId)) {
        return false;
      }
      if (isTargetedToDifferentChatSession(detail.chatSessionId, sessionId)) {
        return false;
      }

      const fallbackSelection = (detail.selectionText ?? detail.text ?? '').trim();
      const richSections = collectRichRegionSections({
        semanticMarkdown: detail.semanticMarkdown,
        selectionMarkdown: detail.selectionMarkdown,
        rawTexList: detail.rawTexList,
        codeBlocks: detail.codeBlocks,
        nodeSummary: detail.nodeSummary,
        fallbackSelection,
      });
      const pageUrl = (detail.pageUrl ?? detail.url ?? '').trim();
      const pageTitle = (detail.pageTitle ?? detail.title ?? '').trim();
      if (richSections.length === 0 && !pageUrl) {
        return false;
      }

      const sourceLine = formatSourceLine(pageTitle, pageUrl);
      const combined = [...richSections, sourceLine].filter(Boolean).join('\n\n');

      appendDraftSnippet(store, setInputValue, combined);
      if (detail.handoffId) {
        markBrowserChatHandoffConsumed(detail.handoffId);
      }
      focusChatComposerInput(sessionId);
      return true;
    },
    [sessionId, setInputValue, store],
  );

  useEffect(() => {
    const handleHandoffItem = (item: BrowserChatHandoffItem): boolean => {
      if (item.kind === 'point_prompt') {
        return consumePointPrompt({
          handoffId: item.handoffId,
          kind: item.selectionKind,
          pageUrl: item.pageUrl,
          pageTitle: item.pageTitle,
          imageDataUrl: item.imageDataUrl,
          semanticMarkdown: item.semanticMarkdown,
          rawTexList: item.rawTexList,
          codeBlocks: item.codeBlocks,
          nodeSummary: item.nodeSummary,
          browserSessionId: item.browserSessionId,
          chatSessionId: item.chatSessionId,
        });
      }
      return consumeContextMenuAskAi({
        handoffId: item.handoffId,
        action: item.action,
        selectionText: item.selectionText,
        selectionMarkdown: item.selectionMarkdown,
        semanticMarkdown: item.semanticMarkdown,
        rawTexList: item.rawTexList,
        codeBlocks: item.codeBlocks,
        nodeSummary: item.nodeSummary,
        pageUrl: item.pageUrl,
        pageTitle: item.pageTitle,
        browserSessionId: item.browserSessionId,
        chatSessionId: item.chatSessionId,
      });
    };
    return registerBrowserChatHandoffConsumer(handleHandoffItem);
  }, [consumeContextMenuAskAi, consumePointPrompt]);

  const entries = useMemo<EventRegistryEntry[]>(() => [
    {
      target: 'window',
      type: BROWSER_POINT_PROMPT_SELECTED_EVENT,
      listener: (event: Event) => {
        const detail = (event as CustomEvent<BrowserPointPromptEventDetail>).detail;
        if (!detail || detail.acknowledged) return;
        if (isTargetedToDifferentChatSession(detail.chatSessionId, sessionId)) return;
        const accepted = consumePointPrompt(detail);
        if (accepted) {
          detail.acknowledged = true;
          detail.acknowledge?.(true);
        } else if (!detail.imageDataUrl?.trim()) {
          detail.acknowledge?.(false);
        }
      },
    },
    {
      target: 'window',
      type: BROWSER_CONTEXT_MENU_ASK_AI_EVENT,
      listener: (event: Event) => {
        const detail = (event as CustomEvent<BrowserContextMenuAskAiDetail>).detail;
        if (!detail || detail.acknowledged) return;
        if (isTargetedToDifferentChatSession(detail.chatSessionId, sessionId)) return;
        const accepted = consumeContextMenuAskAi(detail);
        if (accepted) {
          detail.acknowledged = true;
          detail.acknowledge?.(true);
        } else {
          detail.acknowledge?.(false);
        }
      },
    },
  ], [consumeContextMenuAskAi, consumePointPrompt, sessionId]);

  useEventRegistry(entries, [entries]);
}
