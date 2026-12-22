import type { SaveAsNoteRequest } from '@/shared/notes/useSaveAsNoteFlow';
import type { SelectionRefData } from '@/shared/selection/selectionRefData';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';

export interface OfficeSelection {
  format: 'docx' | 'pptx' | 'xlsx';
  fileName: string;
  resourceId?: string;
  /** The native editor reports zero-based pages, slides and sheets. */
  part: number;
  partName: string;
  locator?: string;
  selection: string;
}

export function officeSelectionLocation({ part, partName, locator }: OfficeSelection): string {
  return [partName || `#${part + 1}`, locator && locator !== partName ? locator : ''].filter(Boolean).join(' · ');
}

export function officeSelectionSource(input: OfficeSelection): SelectionRefData['source'] {
  const { format, fileName, part, resourceId, locator } = input;
  const position = `${format}:${part + 1}`;
  const title = [fileName, officeSelectionLocation(input)].filter(Boolean).join(' · ');
  let anchorUri: string | undefined;
  if (resourceId && Number.isSafeInteger(part) && part >= 0) {
    try {
      anchorUri = serializeSemanticAnchor({
        kind: 'custom', namespace: 'office', resourceId, locator: position,
        params: locator ? { position: locator } : undefined,
      });
    } catch {
      // A temporary file can have no usable VFS identity. Keep the excerpt readable.
    }
  }
  return { kind: 'document', sourceId: resourceId, locator: `office:${position}`, title, anchorUri };
}

/** Keep document text literal, including Markdown links and fences provided by a file. */
export function officeSelectionNote(input: OfficeSelection): SaveAsNoteRequest {
  const { sourceId, title, locator, anchorUri } = officeSelectionSource(input);
  const label = (title || input.fileName).replace(/\s+/g, ' ').trim().replace(/[\\[\]*_`<>]/g, '\\$&');
  const link = anchorUri?.replace(/\(/g, '%28').replace(/\)/g, '%29');
  let width = 3;
  for (const run of input.selection.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
  const fence = '`'.repeat(width);
  return {
    title, suggestedTitle: title,
    content: `${fence}\n${input.selection}\n${fence}\n\n${link ? `[${label}](${link})` : label}`,
    origin: sourceId ? { kind: 'resource', resourceId: sourceId, title: input.fileName, locator, anchorUri } : undefined,
  };
}
