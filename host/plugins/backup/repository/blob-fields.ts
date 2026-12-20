import { fromBase64 } from '../../../platform/crypto/encoding.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { base64ByteLength, MAX_IMAGE_BYTES, normalizeAttachmentBase64 } from '../../vfs-repos/api.ts';

/** A content hash can name an inline image as well as a file-backed one.
 * Verify the bytes before treating the reference as self-contained. */
export function matchesInlineImage(hash: string, size: unknown, data: unknown): boolean {
  if (typeof data !== 'string') return false;
  const encoded = normalizeAttachmentBase64(data, size == null ? undefined : Number(size));
  return !!encoded && base64ByteLength(encoded) <= MAX_IMAGE_BYTES && sha256HexSync(fromBase64(encoded)) === hash;
}

// Column names come from the VFS schema. Each is optional on older snapshots.
export const VFS_BLOB_FIELDS = {
  files: ['blob_hash', 'compressed_blob_hash', 'preview_json'],
  exam_sheets: ['preview_json', 'import_state_json'],
  questions: ['images_json', 'user_answer'],
  answer_submissions: ['user_answer'],
  review_history: ['user_answer'],
  qbank_materials: ['images_json'],
  qbank_sources: ['descriptor_json'],
  qbank_papers: ['document_json'],
  qbank_practice_drafts: ['document_json'],
  qbank_practice_attempts: ['document_json'],
  qbank_import_jobs: ['document_json', 'metadata_json'],
} as const;

/** Return false if a structured field could not be read. Free-text answers are valid. */
export function collectBlobField(
  raw: unknown, field: string, references: Set<string>, imageReferences: Set<string> = references,
  includeCompressed = true,
): boolean {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return true;
  if (!includeCompressed && field === 'compressed_blob_hash') return true;
  if (field === 'blob_hash' || field === 'compressed_blob_hash' || field === 'image_blob_hash') {
    references.add(String(raw).toLowerCase());
    return true;
  }
  const stack: unknown[] = [];
  try {
    const parsed = JSON.parse(String(raw));
    // Free-text answers can contain JSON examples, including arbitrary hashes.
    if (field === 'user_answer' && parsed?.type !== 'image_answer') return true;
    if (field === 'preview_json') {
      // serde also accepts the field-order sequence form of PdfPreviewJson
      // and individual pages. A page stores the two image hashes at 1 and 5.
      const pages = Array.isArray(parsed) ? parsed[0] : parsed?.pages;
      if (Array.isArray(pages)) {
        for (const page of pages) {
          if (Array.isArray(page)) stack.push({ blobHash: page[1], compressedBlobHash: page[5] });
        }
      }
    }
    stack.push(parsed);
  }
  catch {
    return field === 'user_answer';
  }
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item)) { for (const entry of item) stack.push(entry); continue; }
    for (const [key, value] of Object.entries(item)) {
      if (!includeCompressed && (key === 'compressedBlobHash' || key === 'compressed_blob_hash')) continue;
      // content_hash is also used for source text and composite fingerprints.
      if (['blob_hash', 'blobHash', 'compressed_blob_hash', 'compressedBlobHash', 'hash'].includes(key)
        && typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)) {
        (key === 'hash' ? imageReferences : references).add(value.toLowerCase());
      }
      if (value && typeof value === 'object') {
        stack.push(value);
        // A practice answer can be a JSON-encoded image_answer inside the outer document.
        if (key === 'answers') for (const answer of Object.values(value)) {
          if (typeof answer !== 'string' || !answer.trimStart().startsWith('{')) continue;
          try {
            const parsed = JSON.parse(answer);
            // Early practice documents omitted the type on image envelopes.
            if (parsed?.type === 'image_answer' || (parsed?.type == null && Array.isArray(parsed?.images))) {
              stack.push(parsed);
            }
          }
          catch { continue; } // Plain-text answers may begin with a brace.
        }
      }
    }
  }
  return true;
}
