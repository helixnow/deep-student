import type { SelectionRefData } from '@/shared/selection/selectionRefData';
import { parseSemanticAnchor } from '@/ui-kernel/contracts/interop';

/** A stored link cannot redirect a checked source to a different file or location. */
export function selectionAnchor(source: SelectionRefData['source']) {
  const { sourceId, anchorUri, locator, kind } = source;
  if (!sourceId || !anchorUri) return;
  const anchor = parseSemanticAnchor(anchorUri);
  if (!anchor || anchor.resourceId !== sourceId) return;
  if (kind === 'pdf' && anchor.kind === 'pdf' && locator === `page:${anchor.page}`) return anchor;
  if (kind === 'note' && anchor.kind === 'note' && anchor.blockId && locator === `block:${anchor.blockId}`) return anchor;
  if (kind === 'document' && anchor.kind === 'custom' && anchor.namespace === 'table'
    && locator === `cells:${anchor.locator}`) return anchor;
  if (kind === 'document' && anchor.kind === 'custom' && anchor.namespace === 'office'
    && /^(?:docx|pptx|xlsx):[1-9]\d*$/.test(anchor.locator)
    && locator === `office:${anchor.locator}`) return anchor;
}
