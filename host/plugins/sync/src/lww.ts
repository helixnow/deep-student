import { Hlc } from './hlc.ts';
import { parseFlexibleTimestampMillis, parseFlexibleTimestampPublic } from '../../../platform/time/index.ts';
import { rustTrim } from '../../../platform/util/index.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';
export { parseFlexibleTimestampMillis } from '../../../platform/time/index.ts';

/** sync/mod.rs:84-93 threshold shift between second and millisecond values. */
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/** sync/mod.rs:71-95, including the SQLite and integer-millisecond formats. */
export function parseFlexibleTimestamp(value: string): Date | null {
  const millis = parseFlexibleTimestampMillis(value);
  return millis === null ? null : new Date(millis);
}

export interface LwwKey {
  readonly millis: bigint;
  readonly counter: number;
  readonly subMillisNanos: number;
  readonly deviceId: string | null;
  readonly tiebreaker: string;
}

/** sync/mod.rs:4626-4655. */
export function canonicalLwwKey(timestamp: string, deviceId: string | null, contentTiebreaker: string): LwwKey {
  const hlc = Hlc.parse(timestamp);
  if (hlc) {
    return {
      millis: hlc.millis > I64_MAX ? I64_MAX : hlc.millis,
      counter: hlc.counter,
      subMillisNanos: 0,
      deviceId,
      tiebreaker: contentTiebreaker,
    };
  }
  const parsed = parseFlexibleTimestampPublic(timestamp);
  return {
    millis: parsed === null ? I64_MIN : BigInt(parsed.millis),
    counter: 0,
    subMillisNanos: parsed === null ? 0 : parsed.nanos % 1_000_000,
    deviceId,
    tiebreaker: parsed === null ? `${timestamp}|${contentTiebreaker}` : contentTiebreaker,
  };
}

/** sync/mod.rs:4657-4670. Returns -1, 0 or 1. */
export function compareLwwTimestamps(
  localTimestamp: string, localDeviceId: string | null, localContentTiebreaker: string,
  cloudTimestamp: string, cloudDeviceId: string | null, cloudContentTiebreaker: string,
): number {
  const local = canonicalLwwKey(localTimestamp, localDeviceId, localContentTiebreaker);
  const cloud = canonicalLwwKey(cloudTimestamp, cloudDeviceId, cloudContentTiebreaker);
  if (local.millis !== cloud.millis) return local.millis < cloud.millis ? -1 : 1;
  if (local.counter !== cloud.counter) return local.counter < cloud.counter ? -1 : 1;
  // SQLite publishes second-only deletions at .999Z. Every version in that
  // millisecond needs the same writer-first order, or two edits and a delete
  // can form a cycle. Neutral clocks still compare at full precision.
  const device = local.deviceId === cloud.deviceId ? 0
    : local.deviceId === null ? 1 : cloud.deviceId === null ? -1
    : compareUtf8(local.deviceId, cloud.deviceId);
  if (device !== 0 && (local.millis + 1n) % 1000n === 0n) return device;
  if (local.subMillisNanos !== cloud.subMillisNanos) {
    return local.subMillisNanos < cloud.subMillisNanos ? -1 : 1;
  }
  if (device !== 0) return device;
  return Math.sign(compareUtf8(local.tiebreaker, cloud.tiebreaker));
}

/** sync/mod.rs:4605-4609: neutral device components keep ties symmetric. */
export function compareTimestamps(local: string, cloud: string): number {
  return compareLwwTimestamps(local, '', '', cloud, '', '');
}

/** sync/mod.rs:4672-4678. */
export function timestampValueToLwwString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function dataDeviceId(data: unknown): string | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const value = (data as Record<string, unknown>).device_id;
  return typeof value === 'string' && rustTrim(value) !== '' ? value : null;
}

/** Upserts keep their row writer after replay. Only a deletion has no row
 * and uses the publisher stored in the delete ledger. Unknown live writers
 * (null) sort last, retaining the legacy preference for content over an
 * unattributable deletion. Unknown delete origins use the empty key. */
export function lwwWriterId(data: unknown, sourceDeviceId: string | null | undefined): string | null {
  if (data != null) return dataDeviceId(data);
  return sourceDeviceId && rustTrim(sourceDeviceId) !== '' ? sourceDeviceId : '';
}

export function lwwDevicePair(
  localData: unknown,
  cloudData: unknown,
  cloudDeviceHint: string | null | undefined,
): [string | null, string | null] {
  return [lwwWriterId(localData, null), lwwWriterId(cloudData, cloudDeviceHint)];
}

/** sync/mod.rs:4711-4716. */
export function lwwTimestampMillis(timestamp: string): bigint | null {
  const hlc = Hlc.parse(timestamp);
  if (hlc) return hlc.millis > I64_MAX ? null : hlc.millis;
  const parsed = parseFlexibleTimestampMillis(timestamp);
  return parsed === null ? null : BigInt(parsed);
}
