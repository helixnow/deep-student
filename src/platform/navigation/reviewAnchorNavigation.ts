import { dispatchTypedEvent } from '@/events/registry';
import type { SemanticAnchor } from '@/ui-kernel/contracts/interop';
import { isWorkbenchHostEnabled } from '@/shared/workbenchHost';

/** A reader can accept a reveal in a mounted, hidden tab. Show it without replacing the precise target. */
export function showMountedReviewSource(anchor: SemanticAnchor, source: string): void {
  if (anchor.kind === 'note') {
    dispatchTypedEvent('DSTU_OPEN_NOTE', {
      noteId: anchor.resourceId,
      blockId: anchor.blockId,
      heading: anchor.heading,
      source,
    });
  } else if (!isWorkbenchHostEnabled() && (
    ['pdf', 'media', 'epub', 'mindmap'].includes(anchor.kind)
    || (anchor.kind === 'custom' && (anchor.namespace === 'table' || anchor.namespace === 'office'))
  )) {
    dispatchTypedEvent('NAVIGATE_TO_VIEW', {
      view: 'learning-hub',
      openResource: anchor.resourceId.startsWith('/') ? anchor.resourceId : '/' + anchor.resourceId,
      ...(source === 'flashcards-review' ? { returnTo: 'flashcards' } : {}),
    });
  }
}
