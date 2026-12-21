import { sha256HexSync } from '../../../../platform/crypto/sync.ts';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { resourceEvidence } from '../../repository/resource-evidence.ts';

type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);

/** Bind a single projected result, never the surrounding batch or rank count.
 * This detects stale or mispaired output. A digest isn't an authorization
 * token or a signature: the caller must independently recheck live access. */
function payloadDigest(row: Row, evidence: Row): string {
  const signed: Row = { ...row, evidence: { ...evidence, payloadHash: undefined } };
  if (typeof signed.source_type === 'string') {
    // Keep in sync with sanitizeRetrievalOutputForLlm.
    for (const key of ['imageUrl', 'imageCitation', 'blob_hash', 'retrievalProvenance']) delete signed[key];
    if (typeof signed.url !== 'string' || !/^https?:\/\//.test(signed.url)) delete signed.url;
  }
  if (Array.isArray(signed.previewImages) && signed.content === '') delete signed.hint;
  delete signed.imageDelivery;
  return sha256HexSync(JSON.stringify(signed, (_key, value: unknown) => {
    if (!object(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  }));
}

export function bindPayload(row: Row): void {
  const info = row.evidence;
  if (object(info)) row.evidence = { ...info, payloadHash: payloadDigest(row, info) };
}

export function verifyPayload(row: unknown): boolean {
  if (!object(row) || !object(row.evidence) || typeof row.evidence.payloadHash !== 'string') return false;
  try { return row.evidence.payloadHash === payloadDigest(row, row.evidence); }
  catch { return false; }
}

export function attachRetrievalEvidence(conn: SqlExecutor, rows: Row[]): void {
  const evidence = resourceEvidence(conn, rows.flatMap(r => typeof r.resourceId === 'string' ? [r.resourceId] : []));
  for (const row of rows) {
    if (typeof row.resourceId !== 'string') continue;
    const info = evidence.get(row.resourceId);
    if (!info) continue;
    row.evidence = info;
    bindPayload(row);
  }
}
