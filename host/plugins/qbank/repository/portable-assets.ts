import { fromBase64 } from '../../../platform/crypto/encoding.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import * as path from '../../../platform/util/path.ts';
import {
  base64ByteLength, lookupVfsImageAsset, MAX_IMAGE_BYTES, normalizeAttachmentBase64, readBlobRelativePath,
} from '../../vfs-repos/api.ts';
import { qbankLocalRuntime } from '../src/local-runtime.ts';
import type { ExportDocument } from './export.ts';
import { collectHashes, ExportNotFound, ExportValidation, PORTABLE_LIMIT_BYTES } from './portable-shared.ts';

// Keep the original portable format signatures (including RIFF for WebP) and both GIF versions.
const IMAGE_FORMATS = [
  { mime: 'image/png', extension: 'png', signature: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] },
  { mime: 'image/jpeg', extension: 'jpg', signature: [0xFF, 0xD8, 0xFF] },
  { mime: 'image/webp', extension: 'webp', signature: [0x52, 0x49, 0x46, 0x46] },
  { mime: 'image/gif', extension: 'gif', signature: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] },
  { mime: 'image/gif', extension: 'gif', signature: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
];

export function portableImageFormat(bytes: Uint8Array) {
  return IMAGE_FORMATS.find(format => format.signature.every((byte, index) => bytes[index] === byte));
}

// Only resolve attachment IDs from declared images, never from provenance or source descriptors.
function imageReferences(document: ExportDocument) {
  const references = new Map<string, Set<string>>();
  for (const item of [...document.questions, ...document.materials]) {
    for (const image of item.images) {
      const ids = references.get(image.hash) ?? new Set<string>();
      ids.add(image.id);
      references.set(image.hash, ids);
    }
  }
  return references;
}

function readAsset(db: SqlExecutor, blobsDir: string, hash: string, ids: Iterable<string>): Uint8Array {
  const relative = readBlobRelativePath(db, hash);
  if (relative !== null) {
    const bytes = qbankLocalRuntime().readFile(path.join(blobsDir, relative));
    if (sha256HexSync(bytes) !== hash) throw new ExportValidation('源资产哈希校验失败，已停止导出');
    return bytes;
  }
  // Small manual uploads live in resources.data. A reused ID can point to another revision.
  for (const id of ids) {
    const asset = lookupVfsImageAsset(db, id);
    if (!asset?.inlineData || !asset.mimeType?.startsWith('image/')) continue;
    const encoded = normalizeAttachmentBase64(asset.inlineData);
    if (!encoded || base64ByteLength(encoded) > MAX_IMAGE_BYTES) throw new ExportValidation('题目配图资产无效或过大');
    const bytes = fromBase64(encoded);
    if (sha256HexSync(bytes) !== hash) continue;
    if (!portableImageFormat(bytes)) throw new ExportValidation('题目配图资产类型无效');
    return bytes;
  }
  throw new ExportNotFound(`导出缺少源资产: ${hash}`);
}

export function collectPortableAssets(db: SqlExecutor, blobsDir: string, document: ExportDocument) {
  const hashes = new Set<string>();
  collectHashes(document, hashes);
  const images = imageReferences(document);
  const assets = new Map<string, Uint8Array>();
  let total = 0;
  for (const hash of [...hashes].sort()) {
    const bytes = readAsset(db, blobsDir, hash, images.get(hash) ?? []);
    total += bytes.length;
    if (total > PORTABLE_LIMIT_BYTES) throw new ExportValidation('便携题库超过200MB安全限制，请减少来源资产后导出');
    assets.set(hash, bytes);
  }
  return assets;
}
