import { resolveChatPreviewSource } from '@/utils/sourceWindowId';
import { dispatchOpenMediaRef } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { publishMindmapNodeTarget } from '@/features/mindmap/nodeTargetBridge';
import { publishNotesQuoteTarget } from '@/features/notes/quoteTarget';
import { extractCitationLocator } from './citationLocator';
import type { RetrievalSource } from './types';

/** 历史/变体的独立检索卡没有统一来源面板。只使用显式目标，不按同名文件或卡片序号猜测。 */
export function localCitationAction(source: RetrievalSource, mobileHost: string | null) {
  if (source.type !== 'rag' && source.type !== 'multimodal') return null;
  return precisionCitationAction(source, mobileHost);
}

/** 正文和独立检索卡共用已解析的定位动作，面板另有手动的知识库入口。 */
export function precisionCitationAction(source: RetrievalSource, mobileHost: string | null) {
  const { kind, sourceId: id, mediaSeconds, pageNumber, mediaTimestamp } = extractCitationLocator(source);
  if (!id) return null;
  const quote = source.snippet?.trim();
  const title = source.title || id;
  if (kind === 'page' && pageNumber !== null) {
    return {
      label: `P.${pageNumber}`,
      open: (element: HTMLElement) => {
        document.dispatchEvent(new CustomEvent('pdf-ref:open', {
          detail: { sourceId: id, pageNumber, quote: quote || undefined, ...resolveChatPreviewSource(element) },
        }));
      },
    };
  }
  if (kind === 'media' && mediaSeconds !== null) {
    return {
      label: mediaTimestamp,
      open: (element: HTMLElement) => dispatchOpenMediaRef(id, mediaSeconds, undefined, resolveChatPreviewSource(element)),
    };
  }
  if (kind !== 'note' && kind !== 'mindmap' && kind !== 'markdown') return null;
  const type = kind === 'markdown' ? (id.startsWith('tb_') ? 'textbook' : 'file') : kind;
  return {
    label: null,
    open: (element: HTMLElement) => {
      if (kind === 'mindmap') {
        if (quote) publishMindmapNodeTarget({
          mindmapId: id, chunkText: quote,
          ...(mobileHost && { storeInstanceId: `${mobileHost}:${id}` }),
        });
      } else if (quote) {
        publishNotesQuoteTarget({ noteId: id, quote });
      }
      const origin = resolveChatPreviewSource(element);
      window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
        detail: { id, type, title, ...((origin.sourceSessionId || origin.sourceMessageId) && origin) },
      }));
    },
  };
}
