/**
 * [R4-verified-publish] Verified cloud object publication (verified_publish.rs).
 *
 * `put` returning Ok does not mean the remote bytes are right. Publication is split
 * into four checkable steps and any mismatch fails closed:
 *   1. PUT to `<key>.tmp-<op>`;
 *   2. bounded read-back (stat, then bounded get) and byte comparison;
 *   3. PUT the final key;
 *   4. bounded read-back of the final key.
 */

import type { CloudStorage } from '../api.ts';
import { CloudStorageError } from './errors.ts';
import { defaultLogSink } from './logging.ts';
import { randomHex } from './random.ts';
import { bytesEqual } from './bytes.ts';

export const VERIFIED_PUBLISH_UNCONDITIONAL_WRITE_CODE = 'E_VERIFIED_PUBLISH_UNCONDITIONAL_WRITE';
export const VERIFIED_PUBLISH_CONFLICT_CODE = 'E_VERIFIED_PUBLISH_CONFLICT';
export const VERIFIED_PUBLISH_UNCONFIRMED_CODE = 'E_VERIFIED_PUBLISH_UNCONFIRMED';
export const VERIFIED_PUBLISH_MISMATCH_CODE = 'E_VERIFIED_PUBLISH_MISMATCH';
export const VERIFIED_PUBLISH_OVERSIZE_CODE = 'E_VERIFIED_PUBLISH_OVERSIZE';
/** Sentinel `expectedGeneration` requiring the target key not to exist (`If-None-Match: *`). */
export const EXPECTED_GENERATION_ABSENT = '';

export type PublishRecovery = 'KeepTmp' | 'IsolateBad';

export interface PublishSpec {
  key: string;
  maxBytes: number;
  expectedGeneration?: string | null;
  recovery: PublishRecovery;
  /**
   * When the caller already holds a repository/sync lease and explicitly opts in,
   * providers that ignore conditional headers or only return weak ETags gracefully
   * fall back to pre-write `stat` verification + verified write + read-back instead
   * of throwing `E_VERIFIED_PUBLISH_UNCONDITIONAL_WRITE`.
   */
  allowLeaseReadBackFallback?: boolean;
  /**
   * Probe the requested precondition on a temporary object. Explicit opt-in
   * also permits probing transports with conditional methods but no blanket
   * guarantee that the configured endpoint enforces them.
   */
  probeConditionalHeaders?: boolean;
  /** A provider that stages internally can supply the current bytes from
   * that session. Undefined means the caller must read the target itself. */
  beforeFinalPut?: (current?: Uint8Array | null) => Promise<void>;
}

/** Optional atomic conditional-write extension supported by CAS-capable providers. */
export interface ConditionalCasStorage extends CloudStorage {
  /** A final check on an existing transfer session narrows the race before
   * an unconditional rename. It does not provide atomic compare-and-swap. */
  putWithFinalCheck?(
    key: string, data: Uint8Array, maxBytes: number, check: (current: Uint8Array | null) => Promise<void>,
  ): Promise<void>;
  /**
   * Atomic conditional PUT matching an existing strong ETag/generation (`If-Match`).
   * Returns `true` if written, or `false` if the server rejected with 412 / generation mismatch.
   */
  putIfMatch?(key: string, data: Uint8Array, expectedGeneration: string): Promise<boolean>;
  /**
   * Optional provider-specific capability probe confirming mismatch `If-Match` fails closed.
   */
  verifyConditionalPutSupport?(probeKey?: string): Promise<boolean>;
}

/** Per-storage cache for WebDAV/probed conditional `If-Match` enforcement results. */
const conditionalIfMatchProbeCache = new WeakMap<CloudStorage, boolean>();
const conditionalIfAbsentProbeCache = new WeakMap<CloudStorage, boolean>();

export function isWeakEtag(etag: string | null | undefined): boolean {
  return etag != null && /^\s*w\//i.test(etag);
}

export function normalizeStrongEtag(etag: string): string {
  const trimmed = etag.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function unconditionalSpec(key: string, maxBytes: number, recovery: PublishRecovery): PublishSpec {
  return { key, maxBytes, expectedGeneration: null, recovery };
}

export function conditionalSpec(
  key: string,
  maxBytes: number,
  expectedGeneration: string,
  recovery: PublishRecovery,
  options?: { allowLeaseReadBackFallback?: boolean; probeConditionalHeaders?: boolean },
): PublishSpec {
  return {
    key,
    maxBytes,
    expectedGeneration,
    recovery,
    ...(options?.allowLeaseReadBackFallback === undefined ? {} : { allowLeaseReadBackFallback: options.allowLeaseReadBackFallback }),
    ...(options?.probeConditionalHeaders === undefined ? {} : { probeConditionalHeaders: options.probeConditionalHeaders }),
  };
}

function publishError(code: string, message: string): CloudStorageError {
  return new CloudStorageError('Unknown', `[${code}] ${message}`, { code });
}

function publishConflict(message: string): CloudStorageError {
  return new CloudStorageError('Conflict', `[${VERIFIED_PUBLISH_CONFLICT_CODE}] 条件发布冲突：${message}`,
    { code: VERIFIED_PUBLISH_CONFLICT_CODE });
}

function unconfirmedPublish(error: unknown, key: string, tmpKey: string, disposition?: string): CloudStorageError {
  const detail = error instanceof Error ? error.message : String(error);
  const retained = disposition ?? `已保留验证过的暂存对象 ${tmpKey} 供恢复`;
  return publishError(VERIFIED_PUBLISH_UNCONFIRMED_CODE,
    `发布最终键 ${key} 的结果不确定：${detail}。${retained}。请刷新历史并巡检云端仓库，核实后再重试`);
}

function validateSpec(spec: PublishSpec, dataLen: number): void {
  const key = spec.key.trim();
  if (!key) throw new CloudStorageError('Validation', '验证式发布：对象键不能为空');
  if (key.startsWith('/') || key.includes('..') || key.includes('\\')) {
    throw new CloudStorageError('Validation', `验证式发布：对象键含非法路径成分，已拒绝：${key}`);
  }
  if (spec.maxBytes === 0) {
    throw new CloudStorageError('Validation', '验证式发布：max_bytes 必须大于零（有界回读上限）');
  }
  if (dataLen > spec.maxBytes) {
    throw publishError(VERIFIED_PUBLISH_OVERSIZE_CODE,
      `待发布数据 ${dataLen} 字节超过 max_bytes=${spec.maxBytes} 上限，已在任何写入前拒绝`);
  }
}

async function readBackAndCompare(
  storage: CloudStorage,
  key: string,
  expected: Uint8Array,
  maxBytes: number,
  stage: string,
): Promise<void> {
  const info = await storage.stat(key);
  if (info === null) {
    throw publishError(VERIFIED_PUBLISH_MISMATCH_CODE, `${stage}回读：PUT 成功后对象不存在：${key}`);
  }
  if (info.size > maxBytes) {
    throw publishError(VERIFIED_PUBLISH_OVERSIZE_CODE,
      `${stage}回读：远端对象 ${key} 为 ${info.size} 字节，超过 max_bytes=${maxBytes} 上限，拒绝下载核对`);
  }
  if (info.size !== expected.byteLength) {
    throw publishError(VERIFIED_PUBLISH_MISMATCH_CODE,
      `${stage}回读：远端对象 ${key} 声明 ${info.size} 字节，本地为 ${expected.byteLength} 字节`);
  }
  const bytes = await storage.getBounded(key, maxBytes);
  if (bytes === null) {
    throw publishError(VERIFIED_PUBLISH_MISMATCH_CODE, `${stage}回读：stat 可见但 get 不到对象：${key}`);
  }
  if (bytes.byteLength > maxBytes) {
    throw publishError(VERIFIED_PUBLISH_OVERSIZE_CODE,
      `${stage}回读：远端对象 ${key} 实收 ${bytes.byteLength} 字节超过 max_bytes=${maxBytes} 上限`);
  }
  if (!bytesEqual(bytes, expected)) {
    throw publishError(VERIFIED_PUBLISH_MISMATCH_CODE,
      `${stage}回读：远端对象 ${key} 字节内容与本地不一致（${bytes.byteLength} vs ${expected.byteLength} 字节，或同长不同内容）`);
  }
}

/** `<key>.bad-<UTC timestamp>-<8 hex>`, so concurrent isolations never collide. */
export function badKeyFor(key: string): string {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace('.', '');
  return `${key}.bad-${ts}-${randomHex(4)}`;
}

async function isolateBadObject(storage: CloudStorage, fromKey: string, maxBytes: number): Promise<string> {
  const info = await storage.stat(fromKey).catch(error => {
    throw new Error(`stat 坏对象 ${fromKey} 失败：${String(error)}，原件保留在原位`);
  });
  if (info === null) throw new Error(`坏对象 ${fromKey} 已不存在，无需隔离`);
  if (info.size > maxBytes) {
    throw new Error(`坏对象 ${fromKey} 为 ${info.size} 字节，超过 max_bytes=${maxBytes}，拒绝下载复制，原件保留在原位`);
  }
  const bytes = await storage.getBounded(fromKey, maxBytes).catch(error => {
    throw new Error(`读取坏对象 ${fromKey} 失败：${String(error)}，原件保留在原位`);
  });
  if (bytes === null) throw new Error(`坏对象 ${fromKey} 在隔离期间消失，未做处理`);
  const badKey = badKeyFor(fromKey);
  try { await storage.put(badKey, bytes); }
  catch (error) { throw new Error(`写隔离副本 ${badKey} 失败：${String(error)}，原件 ${fromKey} 保留在原位`); }
  const copy = await storage.stat(badKey).catch(() => null);
  if (copy === null || copy.size !== bytes.byteLength) {
    throw new Error(`隔离副本 ${badKey} 核对失败，原件 ${fromKey} 与副本均保留`);
  }
  try { await storage.delete(fromKey); }
  catch (error) { throw new Error(`删除原坏对象 ${fromKey} 失败：${String(error)}（隔离副本 ${badKey} 已就位）`); }
  return badKey;
}

async function applyRecovery(
  storage: CloudStorage,
  recovery: PublishRecovery,
  badObjectKey: string,
  tmpKey: string,
  maxBytes: number,
): Promise<string> {
  const tmpNote = badObjectKey === tmpKey ? '' : `；暂存对象 ${tmpKey} 保留供恢复（其内容已验证）`;
  if (recovery === 'KeepTmp') return `已按 KeepTmp 保留可疑对象 ${badObjectKey} 供诊断${tmpNote}`;
  try {
    const badKey = await isolateBadObject(storage, badObjectKey, maxBytes);
    return `已把坏对象 ${badObjectKey} 隔离为 ${badKey}${tmpNote}`;
  } catch (error) {
    return `隔离失败（fail-closed，原件未删）：${error instanceof Error ? error.message : String(error)}${tmpNote}`;
  }
}

const MISMATCH_IF_MATCH_PROBE_ETAG = '"__ds_cas_mismatch_probe__00000000"';

function unconditionalWriteError(
  storage: CloudStorage,
  key: string,
  expectedGeneration: string,
  reason?: string,
): CloudStorageError {
  const detail = reason ? `（${reason}）` : '';
  return new CloudStorageError('Configuration',
    `[${VERIFIED_PUBLISH_UNCONDITIONAL_WRITE_CODE}] 后端 ${storage.providerName()} 只支持无条件写${detail}：`
    + `没有 conditional PUT / If-Match / generation，无法按期望版本 ${JSON.stringify(expectedGeneration)} 条件发布 ${key}。`
    + '请上层先经租约（sync_lease / backup-v2 仓库租约）串行化，再以无条件规格重试；本原语拒绝假装完成 CAS');
}

async function deleteTmpBestEffort(storage: CloudStorage, tmpKey: string): Promise<void> {
  try {
    await storage.delete(tmpKey);
  } catch (error) {
    defaultLogSink().warn(
      `[VerifiedPublish] 清理暂存对象失败（不影响结果）: ${tmpKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function verifyConditionalEnforcement(
  storage: ConditionalCasStorage,
  tmpKey: string,
  data: Uint8Array,
  creating: boolean,
): Promise<boolean> {
  const cache = creating ? conditionalIfAbsentProbeCache : conditionalIfMatchProbeCache;
  const cached = cache.get(storage);
  if (cached !== undefined) return cached;
  let enforced = false;
  try {
    if (creating) {
      // This temporary object already exists. A compliant endpoint must
      // reject If-None-Match:* independently of If-Match support.
      enforced = !await storage.putIfAbsent(tmpKey, data);
    } else if (typeof storage.verifyConditionalPutSupport === 'function') {
      enforced = await storage.verifyConditionalPutSupport(tmpKey);
    } else if (typeof storage.putIfMatch === 'function') {
      // Probe against the temporary staging object we just wrote: a compliant server
      // MUST reject the bogus If-Match ETag (returning false / 412).
      const overwritten = await storage.putIfMatch(tmpKey, data, MISMATCH_IF_MATCH_PROBE_ETAG);
      enforced = !overwritten;
    }
  } catch {
    enforced = false;
  }
  cache.set(storage, enforced);
  return enforced;
}

async function verifyStatGenerationMatches(
  storage: CloudStorage,
  key: string,
  expectedGeneration: string,
  tmpKey: string,
): Promise<void> {
  const current = await storage.stat(key);
  if (expectedGeneration === EXPECTED_GENERATION_ABSENT) {
    if (current !== null) {
      await deleteTmpBestEffort(storage, tmpKey);
      throw publishConflict(`目标对象 ${key} 已存在（期望不存在）`);
    }
    return;
  }
  if (current === null) {
    await deleteTmpBestEffort(storage, tmpKey);
    throw publishConflict(`远端对象 ${key} 不存在（期望 ${JSON.stringify(expectedGeneration)}）`);
  }
  // A strong revision that disappears or becomes weak cannot establish that
  // the bytes inspected before staging are still current. An initially weak
  // tag is usable only for the explicitly leased fallback, and must match.
  const matches = current.etag != null && (isWeakEtag(expectedGeneration)
    ? current.etag.trim() === expectedGeneration.trim()
    : !isWeakEtag(current.etag) && normalizeStrongEtag(current.etag) === normalizeStrongEtag(expectedGeneration));
  if (!matches) {
    await deleteTmpBestEffort(storage, tmpKey);
    throw publishConflict(`远端对象 ${key} 版本已变更（期望 ${JSON.stringify(expectedGeneration)}，实际 ${JSON.stringify(current.etag)}）`);
  }
}

/**
 * Verified publication. Succeeds only when the final key's remote bytes equal `data`.
 *
 * When `expectedGeneration` is specified:
 * - Uses atomic conditional writes (`putIfAbsent` for `''`, or `putIfMatch` for strong ETags)
 *   when the provider supports CAS (WebDAV/probed providers are verified via a mismatch
 *   `If-Match` probe against the temporary staging key);
 * - Fails closed with `E_VERIFIED_PUBLISH_CONFLICT` on ETag/generation mismatch;
 * - For providers that lack CAS, ignore conditional headers, or return weak ETags, gracefully
 *   falls back to lease + pre-write stat + verified read-back when `allowLeaseReadBackFallback`
 *   is enabled, otherwise fails closed with `E_VERIFIED_PUBLISH_UNCONDITIONAL_WRITE`.
 */
export async function verifiedPublish(storage: CloudStorage, spec: PublishSpec, data: Uint8Array): Promise<void> {
  validateSpec(spec, data.byteLength);
  const key = spec.key.trim();
  const casStorage = storage as ConditionalCasStorage;

  type PublishMode = 'unconditional' | 'put-if-absent' | 'put-if-match' | 'lease-readback-fallback';
  let mode: PublishMode = 'unconditional';
  const expectedGen = spec.expectedGeneration;
  if (expectedGen != null) {
    const isCreateIfAbsent = expectedGen === EXPECTED_GENERATION_ABSENT;
    const probeAvailable = spec.probeConditionalHeaders === true && typeof casStorage.putIfMatch === 'function';
    if (!storage.supportsConditionalPut() && !probeAvailable) {
      if (!spec.allowLeaseReadBackFallback) {
        throw unconditionalWriteError(storage, key, expectedGen);
      }
      mode = 'lease-readback-fallback';
    } else if (isCreateIfAbsent) {
      mode = 'put-if-absent';
    } else if (isWeakEtag(expectedGen)) {
      if (!spec.allowLeaseReadBackFallback) {
        throw unconditionalWriteError(storage, key, expectedGen, '弱 ETag 不支持强 If-Match CAS');
      }
      mode = 'lease-readback-fallback';
    } else if (typeof casStorage.putIfMatch === 'function') {
      mode = 'put-if-match';
    } else if (spec.allowLeaseReadBackFallback) {
      mode = 'lease-readback-fallback';
    } else {
      throw unconditionalWriteError(storage, key, expectedGen);
    }
  }

  const tmpKey = `${key}.tmp-${randomHex(6)}`;

  await storage.put(tmpKey, data);
  try {
    await readBackAndCompare(storage, tmpKey, data, spec.maxBytes, '暂存');
  } catch (error) {
    const disposition = await applyRecovery(storage, spec.recovery, tmpKey, tmpKey, spec.maxBytes);
    throw new CloudStorageError('Unknown',
      `${error instanceof Error ? error.message : String(error)}；最终键 ${key} 未被触碰。${disposition}`);
  }

  if (mode === 'put-if-match' || mode === 'put-if-absent') {
    const needsProbe = spec.probeConditionalHeaders === true
      || storage.providerName().toLowerCase().includes('webdav')
      || typeof casStorage.verifyConditionalPutSupport === 'function';
    if (needsProbe) {
      const header = mode === 'put-if-absent' ? 'If-None-Match' : 'If-Match';
      const enforced = await verifyConditionalEnforcement(casStorage, tmpKey, data, mode === 'put-if-absent');
      if (!enforced) {
        if (spec.allowLeaseReadBackFallback) {
          defaultLogSink().warn(
            `[VerifiedPublish] 后端 ${storage.providerName()} 未确认 ${header} 条件头，已降级为租约+回读校验发布: ${key}`,
          );
          mode = 'lease-readback-fallback';
        } else {
          await deleteTmpBestEffort(storage, tmpKey);
          throw unconditionalWriteError(storage, key, expectedGen!, `远端服务端未确认 ${header} 条件头`);
        }
      }
    }
  }

  const check = spec.beforeFinalPut;
  const stagedPut = mode === 'unconditional' && check ? casStorage.putWithFinalCheck?.bind(casStorage) : undefined;
  if (check && !stagedPut) {
    try {
      await check();
    } catch (error) {
      await deleteTmpBestEffort(storage, tmpKey);
      throw error;
    }
  }

  if (mode === 'unconditional') {
    let publishing = !stagedPut;
    try {
      if (stagedPut && check) {
        await stagedPut(key, data, spec.maxBytes, async current => {
          await check(current);
          publishing = true;
        });
      } else await storage.put(key, data);
    } catch (error) {
      if (!publishing) {
        await deleteTmpBestEffort(storage, tmpKey);
        throw error;
      }
      throw unconfirmedPublish(error, key, tmpKey);
    }
  } else if (mode === 'put-if-absent') {
    let created: boolean;
    try { created = await storage.putIfAbsent(key, data); }
    catch (error) { throw unconfirmedPublish(error, key, tmpKey); }
    if (!created) {
      await deleteTmpBestEffort(storage, tmpKey);
      throw publishConflict(`目标对象 ${key} 已存在（期望不存在）`);
    }
  } else if (mode === 'put-if-match') {
    let written: boolean;
    try { written = await casStorage.putIfMatch!(key, data, expectedGen!); }
    catch (error) { throw unconfirmedPublish(error, key, tmpKey); }
    if (!written) {
      // A rejected If-Match is a conflict, even if a subsequent HEAD would
      // now expose a weak ETag. Never repeat the write unconditionally.
      await deleteTmpBestEffort(storage, tmpKey);
      throw publishConflict(`远端对象 ${key} 版本已变更（期望 ${JSON.stringify(expectedGen)}）`);
    }
  } else {
    // lease-readback-fallback: verify expected generation via stat, then perform verified put + read-back.
    await verifyStatGenerationMatches(storage, key, expectedGen!, tmpKey);
    defaultLogSink().warn(
      `[VerifiedPublish] 后端 ${storage.providerName()} 使用租约+回读校验降级发布: ${key}`,
    );
    try { await storage.put(key, data); }
    catch (error) { throw unconfirmedPublish(error, key, tmpKey); }
  }

  try {
    await readBackAndCompare(storage, key, data, spec.maxBytes, '发布后');
  } catch (error) {
    const disposition = await applyRecovery(storage, spec.recovery, key, tmpKey, spec.maxBytes);
    throw unconfirmedPublish(error, key, tmpKey, disposition);
  }

  await deleteTmpBestEffort(storage, tmpKey);
}
