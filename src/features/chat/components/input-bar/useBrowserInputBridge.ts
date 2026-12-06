/**
 * useBrowserInputBridge — 聊天输入框消费内置浏览器 Point & Prompt 与右键「问 AI」事件
 *
 * 通过 `useEventRegistry` 统一注册与清理（禁裸 `window.addEventListener`）：
 * 1. `browser:point-prompt-selected`：将裁切图 `imageDataUrl` 转为聊天图片附件并附带来源摘要，
 *    聚焦输入框，并调用 `detail.acknowledge?.(true)` 返回真实消费回执。
 * 2. `browser:context-menu-ask-ai`：将网页选中引文与来源 URL 填入草稿并聚焦输入框。
 */

import { useMemo } from 'react';
import type { StoreApi } from 'zustand';
import { useEventRegistry, type EventRegistryEntry } from '@/hooks/useEventRegistry';
import type { ChatStore } from '../../core/types';
import type { AttachmentMeta } from '../../core/types/common';

export const BROWSER_POINT_PROMPT_SELECTED_EVENT = 'browser:point-prompt-selected';
export const BROWSER_CONTEXT_MENU_ASK_AI_EVENT = 'browser:context-menu-ask-ai';

export interface BrowserPointPromptEventDetail {
  kind?: 'region' | 'point';
  pageUrl?: string;
  pageTitle?: string;
  imageDataUrl?: string;
  sessionId?: string;
  acknowledged?: boolean;
  acknowledge?: (accepted: boolean) => void;
}

export interface BrowserContextMenuAskAiDetail {
  selectionText?: string;
  text?: string;
  pageUrl?: string;
  url?: string;
  pageTitle?: string;
  title?: string;
  sessionId?: string;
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
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) {
    return { mimeType: 'image/png', size: 0 };
  }
  const mimeType = match[1].toLowerCase();
  const base64Body = match[2];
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

export function useBrowserInputBridge({
  sessionId,
  store,
  addAttachment,
  setInputValue,
}: UseBrowserInputBridgeOptions): void {
  const entries = useMemo<EventRegistryEntry[]>(() => [
    {
      target: 'window',
      type: BROWSER_POINT_PROMPT_SELECTED_EVENT,
      listener: (event: Event) => {
        const detail = (event as CustomEvent<BrowserPointPromptEventDetail>).detail;
        if (!detail || detail.acknowledged) return;
        if (detail.sessionId && sessionId && detail.sessionId !== sessionId) return;

        const imageDataUrl = typeof detail.imageDataUrl === 'string' ? detail.imageDataUrl.trim() : '';
        if (!imageDataUrl) {
          detail.acknowledge?.(false);
          return;
        }

        const { mimeType, size } = parseDataUrlMeta(imageDataUrl);
        const pageTitle = typeof detail.pageTitle === 'string' ? detail.pageTitle.trim() : '';
        const pageUrl = typeof detail.pageUrl === 'string' ? detail.pageUrl.trim() : '';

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

        if (pageTitle || pageUrl) {
          const sourceLine = pageTitle && pageUrl
            ? `[${pageTitle}](${pageUrl})`
            : pageUrl || pageTitle;
          appendDraftSnippet(store, setInputValue, sourceLine);
        }

        detail.acknowledged = true;
        detail.acknowledge?.(true);
        focusChatComposerInput(sessionId);
      },
    },
    {
      target: 'window',
      type: BROWSER_CONTEXT_MENU_ASK_AI_EVENT,
      listener: (event: Event) => {
        const detail = (event as CustomEvent<BrowserContextMenuAskAiDetail>).detail;
        if (!detail || detail.acknowledged) return;
        if (detail.sessionId && sessionId && detail.sessionId !== sessionId) return;

        const selection = (detail.selectionText ?? detail.text ?? '').trim();
        const pageUrl = (detail.pageUrl ?? detail.url ?? '').trim();
        const pageTitle = (detail.pageTitle ?? detail.title ?? '').trim();
        if (!selection && !pageUrl) {
          detail.acknowledge?.(false);
          return;
        }

        const quoteLines = selection
          ? selection.split(/\r?\n/).map((line) => `> ${line}`).join('\n')
          : '';
        const sourceLine = pageTitle && pageUrl
          ? `[${pageTitle}](${pageUrl})`
          : pageUrl || pageTitle;
        const combined = [quoteLines, sourceLine].filter(Boolean).join('\n\n');

        appendDraftSnippet(store, setInputValue, combined);
        detail.acknowledged = true;
        detail.acknowledge?.(true);
        focusChatComposerInput(sessionId);
      },
    },
  ], [addAttachment, sessionId, setInputValue, store]);

  useEventRegistry(entries, [entries]);
}
