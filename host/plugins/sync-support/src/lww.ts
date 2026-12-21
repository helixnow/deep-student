/**
 * 冲突解析的 LWW 比较源自 `sync/mod.rs:4612-4710`。与 sync/src/lww.ts
 * 保持排序一致，沿用本服务不接受纯数字时间戳的解析范围。
 */
import type { Json } from './json.ts';
import { parseFlexibleTimestampSqlite } from '../../../platform/time/index.ts';
import { compareUtf8, rustTrim } from '../../../platform/util/portable.ts';

/** `hlc.rs:18-63` legacy HLC：`"<millis:015>-<counter:05>"`。 */
export interface ParsedHlc {
  millis: bigint;
  counter: number;
}

/** `Hlc::parse`：`splitn(2,'-')` + `u64::from_str` + `u16::from_str`（允许前导 `+`）。 */
export function parseHlc(value: string): ParsedHlc | null {
  const index = value.indexOf('-');
  if (index < 0) return null;
  const millisText = value.slice(0, index);
  const counterText = value.slice(index + 1);
  if (!/^\+?\d+$/u.test(millisText) || !/^\+?\d+$/u.test(counterText)) return null;
  const millis = BigInt(millisText.replace('+', ''));
  const counter = Number(counterText.replace('+', ''));
  if (millis > 0xffff_ffff_ffff_ffffn) return null;
  if (!Number.isSafeInteger(counter) || counter > 65_535) return null;
  return { millis, counter };
}

function clampMillis(millis: bigint): bigint {
  const MAX = 9_223_372_036_854_775_807n;
  return millis > MAX ? MAX : millis;
}

interface CanonicalLwwKey {
  millis: bigint;
  counter: number;
  subMillisNanos: number;
  device: string | null;
  tiebreaker: string;
}

function canonicalLwwKey(timestamp: string, deviceId: string | null, contentTiebreaker: string): CanonicalLwwKey {
  const hlc = parseHlc(timestamp);
  if (hlc !== null) {
    return {
      millis: clampMillis(hlc.millis),
      counter: hlc.counter,
      subMillisNanos: 0,
      device: deviceId,
      tiebreaker: contentTiebreaker,
    };
  }
  const parsed = parseFlexibleTimestampSqlite(timestamp);
  if (parsed === null) {
    const MIN = -9_223_372_036_854_775_808n;
    return {
      millis: MIN,
      counter: 0,
      subMillisNanos: 0,
      device: deviceId,
      tiebreaker: `${timestamp}|${contentTiebreaker}`,
    };
  }
  return {
    millis: BigInt(parsed.millis),
    counter: 0,
    subMillisNanos: parsed.nanos % 1_000_000,
    device: deviceId,
    tiebreaker: contentTiebreaker,
  };
}

/**
 * `SyncManager::compare_lww_timestamps` → `std::cmp::Ordering`：
 * 返回 `-1`（Less）/ `0`（Equal）/ `1`（Greater）。
 */
export function compareLwwTimestamps(
  localTimestamp: string,
  localDeviceId: string | null,
  localContentTiebreaker: string,
  cloudTimestamp: string,
  cloudDeviceId: string | null,
  cloudContentTiebreaker: string,
): -1 | 0 | 1 {
  const local = canonicalLwwKey(localTimestamp, localDeviceId, localContentTiebreaker);
  const cloud = canonicalLwwKey(cloudTimestamp, cloudDeviceId, cloudContentTiebreaker);
  if (local.millis !== cloud.millis) return local.millis < cloud.millis ? -1 : 1;
  if (local.counter !== cloud.counter) return local.counter < cloud.counter ? -1 : 1;
  // 与同步应用端一致。SQLite 把整秒删除发布为 .999Z，秒尾所有版本必须采用同一顺序。
  const device = local.device === cloud.device ? 0
    : local.device === null ? 1 : cloud.device === null ? -1
    : compareUtf8(local.device, cloud.device);
  if (device !== 0 && (local.millis + 1n) % 1000n === 0n) return device;
  if (local.subMillisNanos !== cloud.subMillisNanos) {
    return local.subMillisNanos < cloud.subMillisNanos ? -1 : 1;
  }
  if (device !== 0) return device;
  return compareUtf8(local.tiebreaker, cloud.tiebreaker);
}

/** `SyncManager::timestamp_value_to_lww_string`：字符串或数字转字符串，其余 `null`。 */
export function timestampValueToLwwString(value: Json | undefined): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return null;
}

function nonEmpty(value: Json | undefined): string | null {
  return typeof value === 'string' && rustTrim(value) !== '' ? value : null;
}

/**
 * 按落库后仍可取得的写入者排序。无写入者的活行固定排在已知设备之后，无来源的删除排在之前。
 */
export function lwwDevicePair(
  localData: Json,
  cloudData: Json | null | undefined,
  cloudDeviceHint: string | null | undefined,
): [string | null, string | null] {
  const writer = (data: Json | undefined, hint?: string | null): string | null =>
    data == null ? nonEmpty(hint) ?? '' : isObject(data) ? nonEmpty(data.device_id) : null;
  return [writer(localData), writer(cloudData, cloudDeviceHint)];
}

function isObject(value: Json | null | undefined): value is { [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
