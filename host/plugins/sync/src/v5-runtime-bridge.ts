import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type {
  CloudStorage,
  KeyringSecrets,
  RangeReader,
  RuntimeCloudStorageConfig,
} from '../../sync-providers/api.ts';
import {
  ensureV5RuntimeStateDb,
  ensureV5TargetDatabaseTables,
  listV5RuntimeReceipts,
  readV5RuntimeHlc,
} from '../repository/v5-runtime-bridge.ts';
import { v5DatabasePath } from '../repository/v5-head-commit.ts';
import { parseSyncChange, type EngineChange } from './change-payload.ts';
import type { PairingSettings } from './device-pairing.ts';
import type { RepoHeadAnchor } from './dspair2.ts';
import { Hlc, HlcClock } from './hlc.ts';
import { MultiIncarnationVersionVector } from './version-vector.ts';
import {
  DeduplicatedIntervalTree,
  MAX_V5_PACK_PLAINTEXT_BYTES,
  consumeDevicePairingV5,
  createPairingOfferFromHeadV5,
  decodeV5Json,
  restoreRemoteV5Head,
  storageWithV5Ranges,
  unsealV5IndexObject,
  writerKeyOf,
  type RemoteHead,
  type V5RuntimeOperation,
} from './sync/blob-sync.ts';
import {
  applyIncomingRowV5,
  applyIncomingTombstoneV5,
  pullAndApplyFromV5CloudImpl,
  rehydrateUnknownFieldsV5,
  type V5PullEnv,
} from './sync/pull-pipeline.ts';
import {
  assertV5OutboxScope,
  captureUnboundLocalChangeLogsV5,
  mergeKnownRowWithUnknownVault,
  publishChangesToV5CloudImpl,
  refreshV5HeadCommitRecords,
} from './sync/push-pipeline.ts';

export {
  DeduplicatedIntervalTree,
  MAX_V5_PACK_PLAINTEXT_BYTES,
  applyIncomingRowV5,
  applyIncomingTombstoneV5,
  mergeKnownRowWithUnknownVault,
  rehydrateUnknownFieldsV5,
  storageWithV5Ranges,
  type V5RuntimeOperation,
};

export interface SyncV5RuntimeOptions {
  repoId: string;
  deviceId: string;
  stateDb: DatabaseHandle;
  databases: ReadonlyMap<string, DatabaseHandle>;
  storage: CloudStorage & RangeReader;
  secrets: KeyringSecrets;
  contentEpoch?: number;
  now?: () => number;
  supersededRetentionGenerations?: number;
  maxPackPlaintextBytes?: number;
}

interface RuntimeQueue {
  tail: Promise<unknown>;
  revision: symbol;
}

const runtimeQueues = new WeakMap<DatabaseHandle, RuntimeQueue>();
const fileRuntimeQueues = new Map<string, RuntimeQueue>();

/** Explicit L20/L23 bridge coordinating push/pull/pairing pipelines. */
export class SyncV5RuntimeCoordinator {
  readonly versionVector = new MultiIncarnationVersionVector();
  readonly intervals = new DeduplicatedIntervalTree();
  readonly incarnationId: string;
  private readonly queue: RuntimeQueue;
  private stateRevision: symbol;
  private clock: HlcClock;
  private options: SyncV5RuntimeOptions;

  constructor(options: SyncV5RuntimeOptions) {
    if (!/^[A-Za-z0-9_-]+$/.test(options.deviceId) || !/^[A-Za-z0-9_-]+$/.test(options.repoId)) {
      throw new Error('Invalid repository/device ID');
    }
    if (typeof options.storage.getRange !== 'function') throw new Error('Native V5 range reads required');
    const maxPackBytes = options.maxPackPlaintextBytes ?? MAX_V5_PACK_PLAINTEXT_BYTES;
    if (!Number.isSafeInteger(maxPackBytes) || maxPackBytes <= 0 || maxPackBytes > MAX_V5_PACK_PLAINTEXT_BYTES) {
      throw new Error('Invalid V5 pack plaintext limit');
    }
    this.options = options;
    if (!Number.isSafeInteger(options.supersededRetentionGenerations ?? 2) || (options.supersededRetentionGenerations ?? 2) < 0) {
      throw new Error('Invalid index retention');
    }
    const { state, receipts } = ensureV5RuntimeStateDb(
      options.stateDb,
      options.repoId,
      options.deviceId,
      globalThis.crypto.randomUUID(),
      Hlc.ZERO.toString(),
      payloadJson => parseSyncChange(decodeV5Json<V5RuntimeOperation>(payloadJson).change),
    );
    this.incarnationId = state.incarnation;
    this.clock = new HlcClock(Hlc.parse(state.hlc)!);
    this.versionVector.resumeWriter(options.deviceId, state.incarnation, 0n);
    for (const target of new Set(options.databases.values())) {
      ensureV5TargetDatabaseTables(target);
    }
    refreshV5HeadCommitRecords(options, false);
    for (const row of receipts) {
      this.observe({ deviceId: row.device, incarnationId: row.incarnation, seq: BigInt(row.seq) });
    }
    const statePath = v5DatabasePath(options.stateDb.path);
    const queue = (statePath === undefined ? runtimeQueues.get(options.stateDb) : fileRuntimeQueues.get(statePath))
      ?? { tail: Promise.resolve(), revision: Symbol() };
    if (statePath === undefined) runtimeQueues.set(options.stateDb, queue);
    else fileRuntimeQueues.set(statePath, queue);
    this.queue = queue;
    this.stateRevision = queue.revision;
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const { stateDb, repoId, deviceId } = this.options;
    const queue = this.queue;
    const next = queue.tail.then(async () => {
      // Another coordinator may have committed while this instance was waiting.
      if (this.stateRevision !== queue.revision) {
        this.clock = new HlcClock(Hlc.parse(readV5RuntimeHlc(stateDb, repoId, deviceId))!);
        for (const row of listV5RuntimeReceipts(stateDb, repoId)) {
          this.observe({ deviceId: row.device, incarnationId: row.incarnation, seq: BigInt(row.seq) });
        }
      }
      try {
        return await run();
      } finally {
        queue.revision = Symbol();
        this.stateRevision = queue.revision;
      }
    });
    queue.tail = next.catch(() => undefined);
    return next;
  }

  private headKey(): string {
    return `sync-v5/${this.options.repoId}/heads/${this.options.deviceId}_${this.incarnationId}.json`;
  }

  private observe(op: { deviceId: string; incarnationId: string; seq: bigint }): void {
    this.intervals.add(writerKeyOf(op), op.seq);
    this.versionVector.observe(op.deviceId, op.incarnationId, this.intervals.contiguous(writerKeyOf(op)));
  }

  private pipelineEnv(): V5PullEnv {
    assertV5OutboxScope(this.options.stateDb, this.options.repoId);
    return {
      repoId: this.options.repoId,
      deviceId: this.options.deviceId,
      incarnationId: this.incarnationId,
      stateDb: this.options.stateDb,
      databases: this.options.databases,
      storage: this.options.storage,
      secrets: this.options.secrets,
      contentEpoch: this.options.contentEpoch ?? 0,
      supersededRetentionGenerations: this.options.supersededRetentionGenerations ?? 2,
      maxPackPlaintextBytes: this.options.maxPackPlaintextBytes ?? MAX_V5_PACK_PLAINTEXT_BYTES,
      clock: this.clock,
      intervals: this.intervals,
      now: () => (this.options.now ?? Date.now)(),
      observe: op => this.observe(op),
    };
  }

  captureUnboundLocalChangeLogs(table?: string): void {
    captureUnboundLocalChangeLogsV5(this.pipelineEnv(), table);
  }

  publishChangesToV5Cloud(
    changes: readonly EngineChange[],
    options?: { isolateOversize?: boolean },
  ): Promise<{
    published: number;
    quarantinedOversize?: number;
  }> {
    return this.exclusive(() => publishChangesToV5CloudImpl(this.pipelineEnv(), changes, options));
  }

  pullAndApplyFromV5Cloud(): ReturnType<typeof pullAndApplyFromV5CloudImpl> {
    return this.exclusive(() => pullAndApplyFromV5CloudImpl(this.pipelineEnv()));
  }

  unseal<T>(bytes: Uint8Array): T {
    return unsealV5IndexObject<T>(bytes, this.options.repoId, this.options.secrets);
  }

  async pairingAnchorV5(ownerPubkeyHex: string): Promise<RepoHeadAnchor> {
    const bytes = await this.options.storage.get(this.headKey());
    if (!bytes) throw new Error('Missing pairing head');
    const head = this.unseal<RemoteHead>(bytes);
    return {
      repoId: this.options.repoId,
      repoHeadGeneration: BigInt(head.chain.generation),
      repoHeadSha256: sha256HexSync(bytes),
      ownerPubkeyHex,
    };
  }

  async verifyPairingAnchorV5(headKey: string, anchor: RepoHeadAnchor): Promise<void> {
    if (anchor.repoId !== this.options.repoId || !headKey.startsWith(`sync-v5/${this.options.repoId}/heads/`)) {
      throw new Error('Pairing repository mismatch');
    }
    const bytes = await this.options.storage.get(headKey);
    if (!bytes || sha256HexSync(bytes) !== anchor.repoHeadSha256) throw new Error('Pairing anchor mismatch');
    const head = await restoreRemoteV5Head(
      this.unseal<RemoteHead>(bytes),
      this.options.storage,
      this.options.repoId,
      this.options.secrets,
    );
    if (head.chain.generation !== BigInt(anchor.repoHeadGeneration)) {
      throw new Error('Pairing anchor generation mismatch');
    }
  }

  async createPairingOfferV5(args: {
    sourceSettings: PairingSettings;
    anchor: RepoHeadAnchor;
    cloudConfig: RuntimeCloudStorageConfig;
    pin?: string;
  }) {
    return createPairingOfferFromHeadV5({
      ...args,
      headKey: this.headKey(),
      secrets: this.options.secrets,
      contentEpoch: this.options.contentEpoch ?? 0,
      verifyAnchor: (hk, anchor) => this.verifyPairingAnchorV5(hk, anchor),
    });
  }
}

export async function pairAndBootstrapDeviceV5(args: {
  packet: string;
  secret: string;
  pin: string;
  targetSettings: PairingSettings;
  target: Omit<SyncV5RuntimeOptions, 'secrets' | 'repoId' | 'storage' | 'contentEpoch'>;
  createStorage: (config: RuntimeCloudStorageConfig) => Promise<CloudStorage>;
}) {
  return consumeDevicePairingV5({
    packet: args.packet,
    secret: args.secret,
    pin: args.pin,
    targetSettings: args.targetSettings,
    createStorage: args.createStorage,
    buildCoordinator: ({ storage, repoId, secrets, contentEpoch }) =>
      new SyncV5RuntimeCoordinator({ ...args.target, storage, repoId, secrets, contentEpoch }),
  });
}
