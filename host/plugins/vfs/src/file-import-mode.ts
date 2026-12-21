import { nanoid } from './nanoid.ts';

export type FileDuplicateMode = 'shared' | 'independent';

/** Use the existing copy-key convention for a logical file, never for the blob address. */
export function fileImportKey(hash: string, mode: unknown): string {
  if (mode === 'independent') return `${hash}_copy_${nanoid(16)}`;
  if (mode === undefined || mode === 'shared') return hash;
  throw new Error('INVALID_ARGUMENT: duplicateMode must be shared or independent');
}
