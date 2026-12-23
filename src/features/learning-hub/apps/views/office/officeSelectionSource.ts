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
  params?: Readonly<Record<string, string>>;
  selection: string;
}

export function officeSelectionLocation({ part, partName, locator }: OfficeSelection): string {
  return [partName || `#${part + 1}`, locator && locator !== partName ? locator : '']
    .filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim();
}

export function officeSelectionSource(input: OfficeSelection): SelectionRefData['source'] {
  const { format, fileName, part, resourceId, locator } = input;
  const position = `${format}:${part + 1}`;
  const location = officeSelectionLocation(input);
  const title = [fileName.replace(/\s+/g, ' ').trim(), location].filter(Boolean).join(' · ');
  let anchorUri: string | undefined;
  if (resourceId && Number.isSafeInteger(part) && part >= 0) {
    try {
      anchorUri = serializeSemanticAnchor({
        kind: 'custom', namespace: 'office', resourceId, locator: position, label: location,
        params: locator ? { ...input.params, position: locator } : input.params,
      });
    } catch {
      // A temporary file can have no usable VFS identity. Keep the excerpt readable.
    }
  }
  return { kind: 'document', sourceId: resourceId, locator: `office:${position}`, title, anchorUri };
}

/** CardForge forwards source_ref unchanged, and review prefers its semantic anchor to the file. */
export function officeSelectionCardSource(input: OfficeSelection) {
  if (!input.resourceId) return;
  const { anchorUri } = officeSelectionSource(input);
  return {
    kind: 'resource' as const, id: input.resourceId, title: input.fileName,
    quote: Array.from(input.selection).slice(0, 120).join(''),
    ...(anchorUri && { anchorUri }),
  };
}

/** Keep document text literal, including Markdown links and fences provided by a file. */
export function officeSelectionNote(input: OfficeSelection, markdown?: string): SaveAsNoteRequest {
  const { sourceId, title, locator, anchorUri } = officeSelectionSource(input);
  const label = (title || input.fileName).replace(/\s+/g, ' ').trim().replace(/[\\[\]*_`<>]/g, '\\$&');
  const link = anchorUri?.replace(/\(/g, '%28').replace(/\)/g, '%29');
  let width = 3;
  for (const run of input.selection.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
  const fence = '`'.repeat(width);
  return {
    title, suggestedTitle: title,
    content: `${markdown ?? `${fence}\n${input.selection}\n${fence}`}\n\n${link ? `[${label}](${link})` : label}`,
    origin: sourceId ? { kind: 'resource', resourceId: sourceId, title: input.fileName, locator, anchorUri } : undefined,
  };
}
