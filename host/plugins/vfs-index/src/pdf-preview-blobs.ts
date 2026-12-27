import type { VfsReposService } from '../../vfs-repos/api.ts';
import { JPEG_MIME, messageOf, type PdfNativeRuntimeDeps } from './pdf-runtime-deps.ts';

/** Keep page references balanced until the owner publishes the new preview.
 * Identical pages each own a reference, so these lists must retain duplicates. */
export class PreviewBlobWrites {
  private readonly acquired: string[] = [];
  private readonly replaced: string[] = [];
  private readonly deps: PdfNativeRuntimeDeps;
  readonly repos: VfsReposService;

  constructor(deps: PdfNativeRuntimeDeps) {
    const repos = deps.repositories();
    if (!repos) throw new Error('L11 vfsRepo service is not available');
    this.repos = repos;
    this.deps = deps;
  }

  async store(bytes: Uint8Array, mime: string): Promise<string> {
    const { db, blobsDir } = this.deps;
    const extension = mime === JPEG_MIME ? 'jpg' : 'png';
    const { blobs } = this.repos;
    const path = await blobs.persistBlob(db, blobsDir, bytes, extension);
    try {
      const { hash } = blobs.storeBlob(db, blobsDir, bytes, mime, extension, path);
      this.acquired.push(hash);
      return hash;
    } catch (error) {
      try {
        blobs.removeUnregisteredBlobFile(db, blobsDir, this.repos.attachments.computeHash(bytes));
      } catch (cleanupError) {
        this.deps.logger?.warn(`Failed to remove unregistered preview image: ${messageOf(cleanupError)}`);
      }
      throw error;
    }
  }

  /** Check before store() can recreate a missing row with the same hash. */
  replace(hash: string): void {
    const blob = this.repos.blobs.getBlob(this.deps.db, hash);
    if (blob && blob.refCount > 0) this.replaced.push(hash);
  }

  finish(published: boolean): void {
    const { db, blobsDir } = this.deps;
    const { blobs } = this.repos;
    for (const hash of published ? this.replaced : this.acquired) {
      try {
        if (blobs.decrementRef(db, hash) === 0) blobs.cleanupBlob(db, blobsDir, hash);
      } catch (error) {
        this.deps.logger?.warn(`Failed to release preview blob ${hash}: ${messageOf(error)}`);
      }
    }
  }
}
