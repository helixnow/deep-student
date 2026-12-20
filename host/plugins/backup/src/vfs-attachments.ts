import {
  markPartial, predatesAnkiMediaCoverage, updateCoverage, validateUntrusted, type BackupFile, type BackupManifest,
} from './manifest-model.ts';
import { ANKI_MEDIA_MAX_BYTES } from '../../anki/api.ts';
import { VfsAttachmentError, type DatabaseAssetReference } from '../repository/vfs-attachments.ts';
export { VfsAttachmentError, databaseAssetReferences, workspaceDatabaseMatches, type DatabaseAssetReference } from '../repository/vfs-attachments.ts';

class MissingAnkiMedia extends VfsAttachmentError {}

/** Only the checked, extracted copy of an early v3 ZIP can be kept this way.
 * The original ZIP remains untouched and a partial archive cannot replace a slot. */
export function retainLegacyAnkiArchive(manifest: BackupManifest, error: unknown): boolean {
  if (!(error instanceof MissingAnkiMedia) || manifest.snapshot_kind !== 'full'
    || manifest.version !== '3.0.0' || !predatesAnkiMediaCoverage(manifest)) return false;
  updateCoverage(manifest, error.domain, 'failed', [], '旧版备份未收录卡片引用的媒体文件');
  markPartial(manifest);
  validateUntrusted(manifest);
  return true;
}

/** Match VFS references to the same verified evidence used to extract the files. */
export function assertDatabaseAssetEvidence(
  references: readonly DatabaseAssetReference[],
  evidence: readonly Pick<BackupFile, 'path' | 'size' | 'sha256'>[],
  ownsWorkspace: (path: string) => boolean,
  check?: () => void,
): void {
  if (!references.length) return;
  const attachments = new Map<string, Pick<BackupFile, 'size' | 'sha256'>>();
  for (const entry of evidence) {
    const path = entry.path.replace(/\\/g, '/').replace(/^assets\//, '');
    attachments.set(path, entry);
  }
  // Missing media must not conceal a second, unrelated validation error.
  let missingMedia: MissingAnkiMedia | undefined;
  for (const reference of references) {
    check?.();
    const entry = attachments.get(reference.path);
    if ('domain' in reference) {
      if (reference.domain === 'asset-root:anki_media') {
        if (!entry) missingMedia ??= new MissingAnkiMedia(`备份缺少卡片媒体: ${reference.path}`, reference.domain);
        else if (!entry.size || entry.size > ANKI_MEDIA_MAX_BYTES) {
          throw new VfsAttachmentError(`备份无法读取卡片媒体: ${reference.path}`, reference.domain);
        }
        continue;
      }
      if (!entry) {
        const kind = reference.domain === 'workspaces-root' ? '工作区数据库'
          : reference.domain === 'asset-root:notes_assets' ? '笔记附件' : '聊天或学习附件';
        throw new VfsAttachmentError(`备份缺少${kind}: ${reference.path}`, reference.domain);
      }
      if (reference.domain === 'workspaces-root' && !ownsWorkspace(reference.path)) {
        throw new VfsAttachmentError(`备份的工作区数据库为空或标识不一致: ${reference.path}`, reference.domain);
      }
      continue;
    }
    if (!entry) throw new VfsAttachmentError(`备份缺少 VFS 附件: ${reference.path}`);
    if (reference.size !== entry.size || reference.sha256 !== entry.sha256.toLowerCase()) {
      throw new VfsAttachmentError(`备份 VFS 附件内容损坏: ${reference.path}`);
    }
  }
  if (missingMedia) throw missingMedia;
}
