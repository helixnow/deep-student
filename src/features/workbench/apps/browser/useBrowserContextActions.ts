/**
 * useBrowserContextActions — native & forwarded context-menu learning action
 * parser, deduplication guard, and chat/note/flashcard channel router.
 */
import { useCallback, useEffect, useRef } from 'react';
import { dispatchTypedEvent } from '@/events';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import {
  createBrowserChatHandoffId,
  enqueueBrowserChatHandoff,
  markBrowserChatHandoffConsumed,
  tryDeliverBrowserChatHandoffNow,
} from '@/shared/browserChatHandoff';
import { isWorkbenchHostEnabled, launchWorkbenchApp } from '@/shared/workbenchHost';
import { useViewStore } from '@/stores/viewStore';
import {
  BROWSER_CONTEXT_MENU_LEARNING_ACTION_EVENT,
  BROWSER_NATIVE_CONTEXT_MENU_LEARNING_ACTION_EVENT,
  type BrowserContextMenuLearningAction,
  type BrowserContextMenuLearningPayload,
} from '@/features/browser';
import { hubListenKeyed } from '../../core/eventHub';
import {
  createBrowserFlashcardAndEnqueue,
  saveBrowserExcerptAsNote,
} from './browserStudyActions';

export const BROWSER_LEARNING_ASK_AI_EVENT = 'browser:context-menu-ask-ai';

export function ensureChatSurfaceOpenForHandoff(): void {
  const workbenchEnabled =
    typeof isWorkbenchHostEnabled === 'function' ? isWorkbenchHostEnabled() : true;
  if (workbenchEnabled) {
    launchWorkbenchApp({ typeId: 'chat', reason: 'api' });
    return;
  }
  try {
    useViewStore.getState().setCurrentView('chat-v2');
  } catch {
    return;
  }
}

export function parseContextMenuLearningPayload(
  raw: unknown,
): BrowserContextMenuLearningPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const actionRaw = obj.action;
  if (
    actionRaw !== 'explain' &&
    actionRaw !== 'translate' &&
    actionRaw !== 'ask_ai' &&
    actionRaw !== 'save_to_note' &&
    actionRaw !== 'create_flashcard'
  ) {
    return null;
  }
  const selectionText =
    typeof obj.selectionText === 'string'
      ? obj.selectionText.trim()
      : typeof obj.selection_text === 'string'
        ? obj.selection_text.trim()
        : typeof obj.text === 'string'
          ? obj.text.trim()
          : '';
  const semanticMarkdown =
    typeof obj.semanticMarkdown === 'string' && obj.semanticMarkdown.trim() !== ''
      ? obj.semanticMarkdown.trim()
      : typeof obj.semantic_markdown === 'string' && obj.semantic_markdown.trim() !== ''
        ? obj.semantic_markdown.trim()
        : typeof obj.selectionMarkdown === 'string' && obj.selectionMarkdown.trim() !== ''
          ? obj.selectionMarkdown.trim()
          : typeof obj.selection_markdown === 'string' && obj.selection_markdown.trim() !== ''
            ? obj.selection_markdown.trim()
            : undefined;
  const rawTexList = Array.isArray(obj.rawTexList ?? obj.raw_tex_list)
    ? ((obj.rawTexList ?? obj.raw_tex_list) as unknown[]).filter(
        (item): item is string => typeof item === 'string',
      )
    : undefined;
  const codeBlocks = Array.isArray(obj.codeBlocks ?? obj.code_blocks)
    ? ((obj.codeBlocks ?? obj.code_blocks) as unknown[]).filter(
        (item): item is string => typeof item === 'string',
      )
    : undefined;
  const nodeSummary =
    typeof (obj.nodeSummary ?? obj.node_summary) === 'string'
      ? ((obj.nodeSummary ?? obj.node_summary) as string)
      : (obj.nodeSummary ?? obj.node_summary) === null
        ? null
        : undefined;
  const pageUrl =
    typeof obj.pageUrl === 'string' && obj.pageUrl.trim() !== ''
      ? obj.pageUrl.trim()
      : typeof obj.page_url === 'string' && obj.page_url.trim() !== ''
        ? obj.page_url.trim()
        : typeof obj.url === 'string'
          ? obj.url.trim()
          : '';
  const pageTitle =
    typeof obj.pageTitle === 'string' && obj.pageTitle.trim() !== ''
      ? obj.pageTitle.trim()
      : typeof obj.page_title === 'string' && obj.page_title.trim() !== ''
        ? obj.page_title.trim()
        : typeof obj.title === 'string'
          ? obj.title.trim()
          : '';
  const sessionId =
    typeof obj.sessionId === 'string'
      ? obj.sessionId
      : typeof obj.session_id === 'string'
        ? obj.session_id
        : typeof obj.browserSessionId === 'string'
          ? obj.browserSessionId
          : null;
  return {
    action: actionRaw as BrowserContextMenuLearningAction,
    selectionText,
    ...(semanticMarkdown ? { semanticMarkdown } : {}),
    ...(typeof obj.highlightUrl === 'string' ? { highlightUrl: obj.highlightUrl } : {}),
    ...(rawTexList ? { rawTexList } : {}),
    ...(codeBlocks ? { codeBlocks } : {}),
    ...(nodeSummary !== undefined ? { nodeSummary } : {}),
    pageUrl,
    pageTitle,
    sessionId,
  };
}

export interface BrowserContextActionsOptions {
  windowId: string;
  sessionId: string | null;
  currentUrl: string;
  title: string;
  gatesDisabled: boolean;
}

export function useBrowserContextActions({
  windowId,
  sessionId,
  currentUrl,
  title,
  gatesDisabled,
}: BrowserContextActionsOptions): void {
  const lastContextActionSigRef = useRef<{ sig: string; at: number } | null>(null);

  const dispatchContextMenuLearningAction = useCallback(
    (rawPayload: unknown) => {
      const parsed = parseContextMenuLearningPayload(rawPayload);
      if (!parsed) return;
      if (parsed.sessionId && sessionId && parsed.sessionId !== sessionId) {
        return;
      }
      const sig = `${parsed.action}|${parsed.pageUrl}|${parsed.selectionText.slice(0, 64)}`;
      const now = Date.now();
      if (
        lastContextActionSigRef.current &&
        lastContextActionSigRef.current.sig === sig &&
        now - lastContextActionSigRef.current.at < 80
      ) {
        return;
      }
      lastContextActionSigRef.current = { sig, at: now };

      const pageUrl = parsed.pageUrl || currentUrl;
      const pageTitle = parsed.pageTitle || title;

      if (parsed.action === 'save_to_note') {
        void saveBrowserExcerptAsNote({
          selectionText: parsed.selectionText,
          highlightUrl: parsed.highlightUrl,
          semanticMarkdown: parsed.semanticMarkdown,
          rawTexList: parsed.rawTexList,
          pageUrl,
          pageTitle,
        });
        return;
      }

      if (parsed.action === 'create_flashcard') {
        void createBrowserFlashcardAndEnqueue({
          selectionText: parsed.selectionText,
          highlightUrl: parsed.highlightUrl,
          semanticMarkdown: parsed.semanticMarkdown,
          rawTexList: parsed.rawTexList,
          pageUrl,
          pageTitle,
        });
        return;
      }

      const { sessionId: rawBrowserSessionId, ...restParsed } = parsed;
      const resolvedBrowserSessionId = rawBrowserSessionId ?? sessionId ?? null;
      const handoffId = createBrowserChatHandoffId();
      const handoffInput = {
        handoffId,
        kind: 'context_menu' as const,
        action: parsed.action,
        browserSessionId: resolvedBrowserSessionId,
        selectionText: parsed.selectionText,
        ...(parsed.semanticMarkdown
          ? {
              selectionMarkdown: parsed.semanticMarkdown,
              semanticMarkdown: parsed.semanticMarkdown,
            }
          : {}),
        ...(parsed.rawTexList ? { rawTexList: parsed.rawTexList } : {}),
        ...(parsed.codeBlocks ? { codeBlocks: parsed.codeBlocks } : {}),
        ...(parsed.nodeSummary !== undefined ? { nodeSummary: parsed.nodeSummary } : {}),
        pageUrl,
        pageTitle,
      };

      const immediate = tryDeliverBrowserChatHandoffNow(handoffInput);
      if (immediate.consumed) {
        return;
      }

      let acknowledged = false;
      const acknowledge = (accepted: boolean) => {
        if (accepted) {
          acknowledged = true;
          markBrowserChatHandoffConsumed(handoffId);
        }
      };
      const detail = {
        ...restParsed,
        handoffId,
        ...(resolvedBrowserSessionId ? { browserSessionId: resolvedBrowserSessionId } : {}),
        ...(parsed.semanticMarkdown ? { selectionMarkdown: parsed.semanticMarkdown } : {}),
        pageUrl,
        pageTitle,
        url: pageUrl,
        title: pageTitle,
        acknowledge,
      };
      try {
        dispatchTypedEvent(BROWSER_LEARNING_ASK_AI_EVENT, detail);
      } catch {
        acknowledged = false;
      }
      if (!acknowledged) {
        enqueueBrowserChatHandoff(handoffInput);
        ensureChatSurfaceOpenForHandoff();
      }
    },
    [currentUrl, sessionId, title],
  );

  useEffect(() => {
    if (gatesDisabled) return;
    const disposeNative = hubListenKeyed(
      BROWSER_NATIVE_CONTEXT_MENU_LEARNING_ACTION_EVENT,
      `wb-browser-ctx-native-${windowId}`,
      dispatchContextMenuLearningAction,
    );
    const disposeForwarded = hubListenKeyed(
      BROWSER_CONTEXT_MENU_LEARNING_ACTION_EVENT,
      `wb-browser-ctx-fwd-${windowId}`,
      dispatchContextMenuLearningAction,
    );
    return () => {
      disposeNative();
      disposeForwarded();
    };
  }, [dispatchContextMenuLearningAction, gatesDisabled, windowId]);

  useEventRegistry(
    !gatesDisabled
      ? [
          {
            target: 'window',
            type: BROWSER_NATIVE_CONTEXT_MENU_LEARNING_ACTION_EVENT,
            listener: (event) => {
              dispatchContextMenuLearningAction((event as CustomEvent<unknown>).detail);
            },
          },
          {
            target: 'window',
            type: BROWSER_CONTEXT_MENU_LEARNING_ACTION_EVENT,
            listener: (event) => {
              dispatchContextMenuLearningAction((event as CustomEvent<unknown>).detail);
            },
          },
        ]
      : [],
    [dispatchContextMenuLearningAction, gatesDisabled],
  );
}
