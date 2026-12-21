/** Keep L11's persisted id aliases, but only dereference a live file and
 * owner. The attachment DTO does not expose files.status or the raw sha256. */
import type { VfsResourceRef } from '../../agent-workspace/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { AttachmentRepository, ResourceLiveReader } from '../../vfs-repos/api.ts';
import { readableFileBinding } from '../../agent-workspace/portable.ts';

export function liveAttachment(db: SqlExecutor, attachments: Pick<AttachmentRepository, 'getById'>,
  resources: Partial<ResourceLiveReader> | undefined, sourceId: string) {
  const binding = readableFileBinding(db, sourceId);
  if (!binding) return null;
  const file = attachments.getById(db, binding.id, { resolveAlias: true });
  if (!file || file.deletedAt != null) return null;
  // The joined hash is null for a dangling resource_id. Older providers
  // without this column can still verify the owner through the live reader.
  if (file.resourceId && binding.resourceHash == null && resources?.getLiveResource
    && !resources.getLiveResource(db, file.resourceId)) return null;
  return { file, binding };
}

/** Uploads hash the bytes. Older inline resources hash their base64 text. */
export function matchesAttachmentRef(source: VfsResourceRef, current: NonNullable<ReturnType<typeof liveAttachment>>): boolean {
  const { file, binding } = current;
  return !source.resourceHash || source.resourceHash === file.contentHash
    || (!file.blobHash && source.resourceHash === binding.resourceHash);
}

export const fileSource = (source: VfsResourceRef) => ['image', 'file', 'textbook'].includes(source.type);
