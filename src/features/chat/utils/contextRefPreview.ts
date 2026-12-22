import type { ContextRefPreviewDetail } from '@/dstu/contextRefPreview';
import type { ChatPreviewSource } from '@/utils/sourceWindowId';
import type { ContextRef } from '../context/types';

export function buildContextRefPreviewDetail(
  ref: ContextRef,
  pathMap?: Record<string, string>
): ContextRefPreviewDetail {
  return {
    resourceId: ref.resourceId,
    hash: ref.hash,
    typeId: ref.typeId,
    path: pathMap?.[ref.resourceId],
  };
}

export function dispatchContextRefPreview(
  ref: ContextRef,
  pathMap?: Record<string, string>,
  source?: ChatPreviewSource,
): void {
  document.dispatchEvent(new CustomEvent('context-ref:preview', {
    detail: { ...source, ...buildContextRefPreviewDetail(ref, pathMap) },
    bubbles: true,
  }));
}
