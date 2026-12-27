import { isTerminalTransferError, type CloudStorage, type PutRetryCheck } from '../../sync-providers/api.ts';
import { timingSafeEqual } from '../../../platform/crypto/encoding.ts';
import { encodeUtf8 } from '../../../platform/util/portable.ts';
import { PublicationConflict } from './remote-retry.ts';

/** A successful create alone cannot distinguish servers that ignore the header.
 * An unverified marker or a backend without conditional DELETE must be left alone. */
export async function probeConditionalWrite(
  storage: CloudStorage, key: string, active: () => void, replacing = false,
): Promise<false | { canDelete: boolean }> {
  const probe = key + '.tmp-' + globalThis.crypto.randomUUID();
  const marker = encodeUtf8(globalThis.crypto.randomUUID());
  const different = encodeUtf8(globalThis.crypto.randomUUID());
  active();
  if (!await storage.putIfAbsent(probe, marker)) return false;
  active();
  if (await storage.putIfAbsent(probe, different)) return false;
  active();
  if (replacing) {
    if (!storage.putIfMatch || await storage.putIfMatch(probe, different, `"${globalThis.crypto.randomUUID()}"`)) return false;
    active();
  }
  const item = storage.getWithEtag
    ? await storage.getWithEtag(probe, marker.byteLength)
    : { bytes: await storage.getBounded(probe, marker.byteLength), etag: undefined };
  active();
  if (!item?.bytes || !timingSafeEqual(item.bytes, marker)) return false;
  if (!item.etag || !storage.deleteIfMatch) return { canDelete: false };
  // DELETE and PUT may implement different preconditions. A successful
  // deletion with the right tag alone proves nothing about a stale tag.
  try {
    const ignored = await storage.deleteIfMatch(probe, `"${globalThis.crypto.randomUUID()}"`);
    active();
    if (ignored) return { canDelete: false };
    if (!await storage.deleteIfMatch(probe, item.etag)) return false;
    active();
    return { canDelete: true };
  } catch (error) {
    // A lost cleanup reply cannot grant permission to delete a real object.
    // PUT was independently verified, so a create can still proceed.
    active();
    if (storage.providerName().toLowerCase() !== 's3' || isTerminalTransferError(error, 'probe-cleanup')) throw error;
    return { canDelete: false };
  }
}

/** One publication, including any retries inside the transport and a possible outer fallback. */
export function publicationRetry(
  storage: CloudStorage, key: string, payload: Uint8Array, active: () => void,
  { original = null, conflict, checkAlias }: {
    original?: Uint8Array | null;
    conflict?: string;
    checkAlias?: () => Promise<void>;
  } = {},
) {
  const guard = publicationGuard(storage, key, active, async current => {
    if (current === undefined) current = await storage.get(key);
    if (current && timingSafeEqual(current, payload)) return true;
    if (original === null) return current === null ? null : false;
    return current && timingSafeEqual(current, original) ? 'original' : false;
  }, conflict, checkAlias);
  return {
    get confirmed() { return guard.confirmed; },
    put: (send: (beforeRetry: PutRetryCheck) => Promise<unknown> = check => storage.put(key, payload, check)) => guard.put(send),
    resumeCreation: (current?: Uint8Array | null) => guard.resumeCreation(payload, current),
  };
}

// A matching body, a conflicting one, absence, or the unchanged revision of an update.
type Comparison = boolean | null | 'original';

export function publicationGuard(
  storage: CloudStorage, key: string, active: () => void, compare: (current?: Uint8Array | null) => Promise<Comparison>,
  conflict = `上传重试前云端对象已更换，已停止写入: ${key}`, checkAlias?: () => Promise<void>,
) {
  let createOnly = false;
  let confirmed = false;
  const unconfirmed = (cause?: unknown): never => {
    active();
    if (cause instanceof PublicationConflict || (cause instanceof Error && cause.name === 'AbortError')) throw cause;
    const detail = cause ? `（${cause instanceof Error ? cause.message : String(cause)}）` : '';
    throw new PublicationConflict(`[E_SYNC_UPLOAD_UNCONFIRMED] 无法确认云端对象的写入结果，已停止上传。请核对云端目录和条件写入支持后重试。${detail}`, { cause });
  };

  const check = async (current?: Uint8Array | null) => {
    active();
    if (current === undefined && checkAlias) { await checkAlias(); active(); }
    let result = await compare(current);
    active();
    if (result === null && ['webdav', 's3'].includes(storage.providerName().toLowerCase())) {
      // A 404 may hide a committed PUT. A visible entry requires a matching
      // body. Even if both reads miss, only a proven create can fill the gap.
      const entry = await storage.stat(key).catch(unconfirmed);
      active();
      if (!entry) {
        createOnly ||= !!await probeConditionalWrite(storage, key, active).catch(unconfirmed);
        active();
        if (!createOnly) unconfirmed();
        // The alias can change while the server is proving its preconditions.
        if (checkAlias) { await checkAlias(); active(); }
        return 'create-only' as const;
      }
      result = await compare().catch(unconfirmed);
      active();
      if (result === null) unconfirmed();
    }
    if (result === true) {
      confirmed = true;
      return 'already-written' as const;
    }
    if (result === false) throw new PublicationConflict(conflict);
  };

  return {
    get confirmed() { return confirmed; },
    async put<T>(send: (beforeRetry: PutRetryCheck) => Promise<T>) {
      // Inside the transport a failed check must halt the PUT. The outer
      // verification loop may still retry a read without resending the body.
      const beforeRetry = (current?: Uint8Array | null) => check(current).catch(unconfirmed);
      try { return await send(beforeRetry); }
      catch (error) {
        if (createOnly) unconfirmed(error);
        throw error;
      }
    },
    // A first WebDAV write may also fail outside the transport's retry loop.
    async resumeCreation(payload: Uint8Array, current?: Uint8Array | null) {
      const result = await check(current);
      if (result === 'already-written') return;
      active();
      if (result !== 'create-only' || !await storage.putIfAbsent(key, payload).catch(unconfirmed)) unconfirmed();
    },
  };
}
