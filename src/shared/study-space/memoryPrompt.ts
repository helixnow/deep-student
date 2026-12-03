import type { StudySpaceMemoryScope } from './types';

export function sanitizeSpaceMemoryFolderSegment(spaceName: string): string {
  const cleaned = spaceName
    .replace(/[\p{Cc}"\\/]+/gu, ' ')
    .replace(/\.\.+/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'DefaultSpace';
}

export function buildStudySpaceMemoryBindingKey(spaceId: string): string {
  return `space:${spaceId.trim()}`;
}

export function buildStudySpaceMemoryPromptBlock(
  memoryScope: StudySpaceMemoryScope,
  spaceName: string,
  spaceId?: string | null,
): string | null {
  if (memoryScope === 'global_only') return null;
  const label = sanitizeSpaceMemoryFolderSegment(spaceName);
  const bindingTag = spaceId?.trim() ? ` | binding="space:${spaceId.trim()}"` : '';
  if (memoryScope === 'space_isolated') {
    return `[Study Space Memory Scope: Isolated | space="${label}"${bindingTag}] Memory reads and writes are physically isolated to this Study Space by the host. Pass relative category folders directly (do not prepend "Spaces/...") and do not mix unrelated spaces.`;
  }
  return `[Study Space Memory Scope: Space + Global | space="${label}"${bindingTag}] Memory writes belong to this Study Space's bound namespace while consulting global learner preferences. Pass relative category folders directly (do not prepend "Spaces/...").`;
}
