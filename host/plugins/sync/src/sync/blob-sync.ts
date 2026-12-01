import { fromBase64, fromHex, toBase64, toHex, utf8Decode, utf8Encode } from '../../../../platform/crypto/encoding.ts';
import { sha256HexSync } from '../../../../platform/crypto/sync.ts';
import { parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../../platform/util/lossless-json.ts';
import {
  decodeObjectHeader,
  decodeShardedIndex,
  decryptFramedEntry,
  deriveObjectDek,
  encodeFramedPack,
  type CloudStorage,
  type IndexChainState,
  type KeyringSecrets,
  type PackContext,
  type PackEntryLocation,
  type RangeReader,
  type RuntimeCloudStorageConfig,
} from '../../../sync-providers/api.ts';
import type { EngineChange } from '../change-payload.ts';
import { isJsonObject } from '../../../../platform/util/lossless-json.ts';
import { applyPairingCode, createPairingCode, type PairingSettings } from '../device-pairing.ts';
import { createDSPAIR2Pairing, createDSPAIR2Receiver, type RepoHeadAnchor } from '../dspair2.ts';
import { Hlc } from '../hlc.ts';
import type { UnknownFieldVersion } from '../unknown-fields.ts';
import type { WriterKey } from '../version-vector.ts';

export type Versions = Record<string, UnknownFieldVersion>;

export interface V5RuntimeOperation {
  deviceId: string;
  incarnationId: string;
  seq: bigint;
  change: string;
  /** Original mutation time for an operation captured from the local journal. */
  sourceChangedAt?: string;
  versions: Versions;
}

export interface ChunkReference {
  deviceId: string;
  incarnationId: string;
  seq: bigint;
  chunk: string;
  packKey: string;
  context: PackContext;
  location: PackEntryLocation;
}

export interface RemoteHead {
  chain: IndexChainState;
  refs?: ChunkReference[];
  incarnationId: string;
  retired?: string[][];
  pendingGc?: string[];
}

export interface RestoredHead extends RemoteHead {
  refs: ChunkReference[];
}

interface SealedObject {
  context: PackContext;
  location: PackEntryLocation;
  bytes: string;
}

export class MissingCommittedIndex extends Error {}

export class MissingV5Pack extends Error {
  constructor(key: string) {
    super(`Missing V5 pack: ${key}`);
  }
}

export const MAX_V5_PACK_PLAINTEXT_BYTES = 4 * 1024 * 1024;
export const V5_CDC_PARAMS = { gearSeed: 'sync-v5-runtime-v1', min: 65536, avg: 262144, max: 1048576 };

export const encodeV5Json = (value: unknown): string => stringifyJsonLossless(value as DbJson);
export const decodeV5Json = <T>(value: string): T => parseJsonLossless(value) as unknown as T;
export const hexBytes = (value: Uint8Array): string => toHex(value);
export const valueHashV5 = (value: DbJson): string => sha256HexSync(encodeV5Json(value));
export const writerKeyOf = (op: { deviceId: string; incarnationId: string }): WriterKey =>
  `${op.deviceId}@${op.incarnationId}`;

const REVIEW_SCHEDULE_COLUMNS = [
  'ease_factor', 'interval_days', 'repetitions', 'next_review_date', 'last_review_date', 'status',
  'total_reviews', 'total_correct', 'consecutive_failures', 'is_difficult',
];
const FSRS_SCHEDULE_COLUMNS = [
  'fsrs_stability', 'fsrs_difficulty', 'fsrs_phase', 'fsrs_learning_step', 'fsrs_lapses',
  'fsrs_due_at', 'fsrs_last_review_at', 'fsrs_plan_revision',
];

function sameWriterVersion(a: UnknownFieldVersion | undefined, b: UnknownFieldVersion): boolean {
  return a?.hlc === b.hlc && a.dev === b.dev;
}

export function reviewScheduleVersions(
  table: string,
  data: DbJson,
  versions: Versions,
  writer: UnknownFieldVersion,
): Versions {
  if (table !== 'review_plans' || !isJsonObject(data) || typeof data.updated_at !== 'string') return versions;
  const revision = versions.updated_at;
  if (!revision || !sameWriterVersion(revision, writer)) return versions;
  const hasColumn = (col: string) => Object.hasOwn(data, col) && Object.hasOwn(versions, col);
  if (!REVIEW_SCHEDULE_COLUMNS.every(hasColumn)) return versions;
  const grouped = { ...versions };
  for (const col of REVIEW_SCHEDULE_COLUMNS) grouped[col] = revision;
  if (
    data.fsrs_plan_revision === data.updated_at
    && sameWriterVersion(versions.fsrs_plan_revision, revision)
    && FSRS_SCHEDULE_COLUMNS.every(hasColumn)
  ) {
    for (const col of FSRS_SCHEDULE_COLUMNS) grouped[col] = revision;
  }
  return grouped;
}

export function validateColumnHlc(versions: Versions): void {
  for (const version of Object.values(versions)) {
    try {
      const hlc = Hlc.parse(version.hlc);
      if (!hlc) throw new Error('Invalid HLC');
      hlc.toU64();
    } catch (_err) {
      throw new Error('Invalid remote V5 column HLC');
    }
  }
}

/** A sparse, merged interval set; holes never advance a contiguous watermark. */
export class DeduplicatedIntervalTree {
  private writers = new Map<string, Array<[bigint, bigint]>>();
  has(writer: string, seq: bigint): boolean {
    return (this.writers.get(writer) ?? []).some(([lo, hi]) => seq >= lo && seq <= hi);
  }
  add(writer: string, seq: bigint): void {
    const ranges = [...(this.writers.get(writer) ?? []), [seq, seq] as [bigint, bigint]]
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const merged: Array<[bigint, bigint]> = [];
    for (const range of ranges) {
      const last = merged.at(-1);
      if (last && range[0] <= last[1] + 1n) last[1] = last[1] > range[1] ? last[1] : range[1];
      else merged.push([...range]);
    }
    this.writers.set(writer, merged);
  }
  contiguous(writer: string): bigint {
    const first = this.writers.get(writer)?.[0];
    return first && first[0] <= 1n ? first[1] : 0n;
  }
}

export function resolveV5IndexPath(repoId: string, incarnationId: string, key: string): string {
  if (
    !/^[A-Za-z0-9_-]+$/.test(incarnationId)
    || !/^sync-v2\/indices\/[A-Za-z0-9_-]+\/(?:base|delta)_[0-9]+_[a-f0-9]+\.dsix$/.test(key)
  ) {
    throw new Error('Invalid V5 index path');
  }
  return `sync-v5/${repoId}/indices/${incarnationId}/${key.split('/').slice(2).join('/')}`;
}

export function requireMasterKey(secrets: KeyringSecrets, epoch: number): Uint8Array {
  const key = secrets.masterKeys.get(epoch);
  if (!key) throw new Error(`Missing master key epoch ${epoch}`);
  return key;
}

export function sealV5IndexObject(
  value: unknown,
  params: { repoId: string; deviceId: string; incarnationId: string; contentEpoch: number; secrets: KeyringSecrets },
): Uint8Array {
  const context: PackContext = {
    magic: 'DSIX',
    repoId: params.repoId,
    deviceId: params.deviceId,
    incarnationId: params.incarnationId,
    containerId: globalThis.crypto.randomUUID(),
    contentEpoch: params.contentEpoch,
  };
  const pack = encodeFramedPack(
    [utf8Encode(encodeV5Json(value))],
    requireMasterKey(params.secrets, params.contentEpoch),
    params.secrets.kCid,
    context,
  );
  return utf8Encode(
    encodeV5Json({
      context,
      location: { ...pack.entries[0]!, chunkId: hexBytes(pack.entries[0]!.chunkId) },
      bytes: toBase64(pack.bytes),
    }),
  );
}

export function unsealV5IndexObject<T>(
  bytes: Uint8Array,
  repoId: string,
  secrets: KeyringSecrets,
): T {
  const sealed = decodeV5Json<SealedObject>(utf8Decode(bytes));
  const context = sealed.context;
  if (context.repoId !== repoId || context.magic !== 'DSIX') throw new Error('Repository/index mismatch');
  const location = { ...sealed.location, chunkId: fromHex(sealed.location.chunkId as unknown as string) };
  const packed = fromBase64(sealed.bytes);
  const masterKey = requireMasterKey(secrets, context.contentEpoch);
  const header = decodeObjectHeader(packed.subarray(0, 64), masterKey);
  if (
    BigInt(packed.length) !== 64n + header.totalCiphertextLen
    || header.entryOrFrameCount !== 1
    || header.magic !== 'DSIX'
    || header.contentEpoch !== context.contentEpoch
  ) {
    throw new Error('Invalid sealed index header');
  }
  const plain = decryptFramedEntry(
    packed.subarray(64),
    deriveObjectDek(masterKey, header.objectSalt, context),
    { ...context, ...location },
    secrets.kCid,
  );
  return decodeV5Json<T>(utf8Decode(plain));
}

export async function restoreRemoteV5Head(
  raw: RemoteHead,
  storage: CloudStorage,
  repoId: string,
  secrets: KeyringSecrets,
): Promise<RestoredHead> {
  const frameRefs: ChunkReference[] = [];
  const restore = async (value: unknown) => {
    const item = value as { key: string };
    let sealed: Uint8Array | null;
    try {
      sealed = await storage.get(resolveV5IndexPath(repoId, raw.incarnationId, item.key));
    } catch (error) {
      const missing = error as {
        code?: string;
        status?: number;
        error_type?: string;
        value?: { type?: string; error_type?: string };
      };
      if (
        missing.code === 'notFound'
        || missing.code === 'NotFound'
        || missing.error_type === 'NotFound'
        || missing.value?.type === 'NotFound'
        || missing.value?.error_type === 'NotFound'
        || missing.status === 404
      ) {
        throw new MissingCommittedIndex(`Missing committed V5 index: ${item.key}`);
      }
      throw error;
    }
    if (!sealed) throw new MissingCommittedIndex(`Missing committed V5 index: ${item.key}`);
    const payload = unsealV5IndexObject<{ binary: string; refs?: ChunkReference[] }>(sealed, repoId, secrets);
    frameRefs.push(...(payload.refs ?? []));
    const bytes = fromBase64(payload.binary);
    return { key: item.key, bytes, index: decodeShardedIndex(bytes) };
  };
  if (raw.chain.deltas.length > 8) throw new Error('V5 index chain exceeds 1 base + 8 deltas');
  const base = await restore(raw.chain.base);
  const deltas = await Promise.all(raw.chain.deltas.map(restore));
  const refs = [...(raw.refs ?? []), ...frameRefs].map(ref => ({
    ...ref,
    seq: BigInt(ref.seq),
    location: { ...ref.location, chunkId: fromHex(ref.location.chunkId as unknown as string) },
  }));
  const indexed = new Map(
    [base, ...deltas].flatMap(source =>
      source.index.entries.map(entry => [hexBytes(entry.chunkId), { entry, packKey: source.index.packKeys[entry.packTableIndex] }] as const),
    ),
  );
  for (const ref of refs) {
    const hit = indexed.get(ref.chunk);
    if (
      !hit
      || hexBytes(ref.location.chunkId) !== ref.chunk
      || hit.packKey !== ref.packKey
      || hit.entry.entryDataOffset !== BigInt(ref.location.entryDataOffset)
      || hit.entry.entryIndex !== ref.location.entryIndex
      || hit.entry.plaintextLength !== ref.location.plaintextLength
      || hit.entry.entryCiphertextLength !== ref.location.entryCiphertextLength
      || hit.entry.contentEpoch !== ref.location.contentEpoch
    ) {
      throw new Error('V5 operation reference differs from binary index');
    }
  }
  return {
    incarnationId: raw.incarnationId,
    chain: { generation: BigInt(raw.chain.generation), base, deltas },
    refs,
    retired: raw.retired,
    pendingGc: raw.pendingGc,
  };
}

/** Keep native range implementations; legacy providers explicitly fall back to a full GET. */
export function storageWithV5Ranges(storage: CloudStorage): CloudStorage & RangeReader {
  if (typeof (storage as Partial<RangeReader>).getRange === 'function') return storage as CloudStorage & RangeReader;
  return new Proxy(storage, {
    get(target, property) {
      if (property === 'getRange') {
        return async (key: string, offset: number, length: number) => {
          const bytes = await target.get(key);
          if (!bytes) throw new MissingV5Pack(key);
          return bytes.subarray(offset, offset + length);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as CloudStorage & RangeReader;
}

function randomPin(): string {
  for (;;) {
    const value = globalThis.crypto.getRandomValues(new Uint32Array(1))[0]!;
    if (value < 4_294_000_000) return String(value % 1_000_000).padStart(6, '0');
  }
}

export async function createPairingOfferFromHeadV5(args: {
  sourceSettings: PairingSettings;
  anchor: RepoHeadAnchor;
  cloudConfig: RuntimeCloudStorageConfig;
  headKey: string;
  secrets: KeyringSecrets;
  contentEpoch: number;
  pin?: string;
  verifyAnchor: (headKey: string, anchor: RepoHeadAnchor) => Promise<void>;
}) {
  await args.verifyAnchor(args.headKey, args.anchor);
  const pin = args.pin ?? randomPin();
  const config = await createPairingCode(args.sourceSettings, { pin });
  const offer = createDSPAIR2Pairing({
    repoHeadAnchor: args.anchor,
    secrets: {
      config: config.pairingCode,
      cloudConfig: args.cloudConfig as unknown as DbJson,
      headKey: args.headKey,
      kCid: hexBytes(args.secrets.kCid),
      masterKeys: [...args.secrets.masterKeys].map(([epoch, key]) => [epoch, hexBytes(key)]),
      contentEpoch: args.contentEpoch,
    },
  });
  return { pin, ...offer };
}

export async function consumeDevicePairingV5<TCoordinator extends {
  verifyPairingAnchorV5: (headKey: string, anchor: RepoHeadAnchor) => Promise<void>;
  pullAndApplyFromV5Cloud: () => Promise<{ applied: number; downloadedEntries: number }>;
}>(args: {
  packet: string;
  secret: string;
  pin: string;
  targetSettings: PairingSettings;
  createStorage: (config: RuntimeCloudStorageConfig) => Promise<CloudStorage>;
  buildCoordinator: (params: {
    storage: CloudStorage & RangeReader;
    repoId: string;
    secrets: KeyringSecrets;
    contentEpoch: number;
  }) => TCoordinator;
}) {
  const payload = createDSPAIR2Receiver().consume(args.packet, args.secret);
  const secrets = payload.secrets as unknown as {
    config: string;
    cloudConfig: RuntimeCloudStorageConfig;
    headKey: string;
    kCid: string;
    masterKeys: [number, string][];
    contentEpoch: number;
  };
  const storage = storageWithV5Ranges(await args.createStorage(secrets.cloudConfig));
  const coordinator = args.buildCoordinator({
    storage,
    repoId: payload.repoHeadAnchor.repoId,
    secrets: {
      kCid: fromHex(secrets.kCid),
      masterKeys: new Map(secrets.masterKeys.map(([epoch, key]) => [Number(epoch), fromHex(key)])),
    },
    contentEpoch: Number(secrets.contentEpoch),
  });
  await coordinator.verifyPairingAnchorV5(secrets.headKey, payload.repoHeadAnchor);
  await applyPairingCode(args.targetSettings, { pin: args.pin, pairingCode: secrets.config });
  await args.targetSettings.saveSecret(
    'cloud_sync.v5_root',
    encodeV5Json({
      repoId: payload.repoHeadAnchor.repoId,
      kCid: secrets.kCid,
      masterKeys: secrets.masterKeys,
      contentEpoch: secrets.contentEpoch,
    }),
  );
  return { coordinator, sync: await coordinator.pullAndApplyFromV5Cloud() };
}

export type { EngineChange };
