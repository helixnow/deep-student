import type { createPreviewController } from './previewLifetime';
import type { ChatPreviewSource } from '@/utils/sourceWindowId';

export interface PdfRefOpenEvent extends CustomEvent<ChatPreviewSource & {
  sourceId?: string;
  pageNumber: number;
  quote?: string;
}> {
  /** 旧引用需由聊天页解析。桌面在捕获阶段绑定点击所属的窗口和会话，避免从主窗猜测。 */
  sourceLookup?: ReturnType<typeof createPreviewController> & { sessionId: string | null };
}

/** PDF 阅读器可能尚在懒加载。按来源与目标实例重发跳页，收到成功回执即停止。 */
const RETRY_DELAYS_MS = [0, 250, 800, 1600, 3000, 5000];

export interface PdfFocusTarget {
  sourceId: string;
  pageNumber: number;
  quote?: string;
  /** 只让指定实例响应（聊天面板或阅读器窗口） */
  targetScopeId?: string;
  isStale?: () => boolean;
}

export function requestPdfFocusUntilHandled(target: PdfFocusTarget): void {
  const { sourceId, pageNumber, quote, targetScopeId } = target;
  const path = sourceId.startsWith('/') ? sourceId : `/${sourceId}`;
  let handled = false;
  for (const delay of RETRY_DELAYS_MS) {
    window.setTimeout(() => {
      if (handled || target.isStale?.()) return;
      document.dispatchEvent(
        new CustomEvent('pdf-ref:focus', {
          detail: {
            sourceId,
            pageNumber,
            quote,
            path,
            targetScopeId,
            isStale: target.isStale,
            acknowledge: (ok: boolean) => {
              if (ok) handled = true;
            },
          },
        }),
      );
    }, delay);
  }
}
