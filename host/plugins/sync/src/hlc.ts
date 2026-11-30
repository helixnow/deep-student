import type { HlcValue } from '../api.ts';
import { toRfc3339Opts } from '../../../platform/time/index.ts';

export const MAX_DRIFT_MS = 60_000;
export const MAX_HLC_MILLIS = (1n << 48n) - 1n;
export const MAX_HLC_COUNTER = 0xffff;
const EPOCH_MS_THRESHOLD = 100_000_000_000;
const EPOCH_SEC_THRESHOLD = 1_000_000_000;

/**
 * Compute the next strictly monotonic physical millisecond timestamp above any
 * observed remote HLC/LWW floor: `max(wallClockMs, observedFloorMs + 1)`.
 */
export function advanceMonotonicPhysicalMs(wallClockMs: number, observedFloorMs: number): number {
  const safeWall = Number.isFinite(wallClockMs) && wallClockMs > 0 ? Math.trunc(wallClockMs) : 0;
  const safeFloor = Number.isFinite(observedFloorMs) && observedFloorMs > 0 ? Math.trunc(observedFloorMs) : 0;
  return safeFloor > 0 ? Math.max(safeWall, safeFloor + 1) : safeWall;
}

/**
 * Format a monotonic physical millisecond timestamp matching the representation of
 * `sampleValue` (RFC 3339 string, HLC string, epoch-ms integer, or epoch-sec integer).
 */
export function formatMonotonicTimestampLike(sampleValue: unknown, physicalMs: number): string | number {
  const ms = Math.trunc(physicalMs);
  if (typeof sampleValue === 'number' && Number.isFinite(sampleValue)) {
    if (sampleValue >= EPOCH_MS_THRESHOLD) return ms;
    if (sampleValue >= EPOCH_SEC_THRESHOLD) return Math.ceil(ms / 1000);
    return sampleValue;
  }
  if (typeof sampleValue === 'string') {
    const trimmed = sampleValue.trim();
    if (Hlc.parse(trimmed) !== null) {
      return new Hlc(BigInt(ms), 0).toString();
    }
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= EPOCH_MS_THRESHOLD) return String(ms);
      if (parsed >= EPOCH_SEC_THRESHOLD) return String(Math.ceil(ms / 1000));
      return sampleValue;
    }
  }
  return toRfc3339Opts(BigInt(ms) * 1_000_000n, 'Millis', true);
}

/** sync/hlc.rs:25-61. This is a legacy parser, not a writable clock. */
export class Hlc implements HlcValue {
  static readonly ZERO = new Hlc(0n, 0);
  readonly millis: bigint;
  readonly counter: number;

  constructor(millis: bigint, counter: number) {
    this.millis = millis;
    this.counter = counter;
  }

  toString(): string {
    return `${this.millis.toString().padStart(15, '0')}-${this.counter.toString().padStart(5, '0')}`;
  }

  static parse(value: string): Hlc | null {
    const match = /^(\+?[0-9]+)-(\+?[0-9]+)$/.exec(value);
    if (!match || match[0] !== value) return null;
    const millis = BigInt(match[1]!);
    const counter = BigInt(match[2]!);
    if (millis > 0xffffffffffffffffn || counter > 0xffffn) return null;
    return new Hlc(millis, Number(counter));
  }

  toU64(): bigint {
    if (this.millis < 0n || this.millis > MAX_HLC_MILLIS) throw new RangeError('HLC millis exceeds 48-bit range');
    return BigInt.asUintN(64, (this.millis << 16n) | BigInt(this.counter));
  }

  static fromU64(value: bigint): Hlc {
    return new Hlc(value >> 16n, Number(value & 0xffffn));
  }
}

/** Writable clock; the legacy parser intentionally retains its wider input range. */
export class HlcClock {
  private lastMillis = 0n;
  private lastCounter = 0;
  private initialized = false;

  constructor(initial: Hlc = Hlc.ZERO) {
    this.validate(initial.millis, initial.counter);
    this.commit(initial.millis, initial.counter);
    this.initialized = initial.millis !== 0n || initial.counter !== 0;
  }

  tick(wallClockMillis: bigint, monotonicDeltaMs?: bigint): Hlc {
    if (wallClockMillis < 0n || (monotonicDeltaMs !== undefined && monotonicDeltaMs < 0n)) {
      throw new RangeError('Clock time and monotonic delta must be non-negative');
    }
    let wall = wallClockMillis;
    if (this.initialized && monotonicDeltaMs !== undefined) {
      const ceiling = this.lastMillis + monotonicDeltaMs;
      if (wall > ceiling) wall = ceiling;
    }
    const nextMillis = wall > this.lastMillis ? wall : this.lastMillis;
    const nextCounter = nextMillis === this.lastMillis ? this.lastCounter + 1 : 0;
    return this.commit(nextMillis, nextCounter);
  }

  receive(remote: Hlc, wallClockMillis: bigint): {
    decision: 'absorb' | 'defer_skew'; localHlc: Hlc; preservedRemoteHlc: Hlc; driftMs: bigint;
  } {
    this.validate(remote.millis, remote.counter);
    if (wallClockMillis < 0n) throw new RangeError('Negative wall clock');
    const driftMs = remote.millis > wallClockMillis ? remote.millis - wallClockMillis : 0n;
    if (driftMs > BigInt(MAX_DRIFT_MS)) {
      return { decision: 'defer_skew', localHlc: new Hlc(this.lastMillis, this.lastCounter), preservedRemoteHlc: remote, driftMs };
    }
    return { decision: 'absorb', localHlc: this.forceAbsorb(remote, wallClockMillis), preservedRemoteHlc: remote, driftMs };
  }

  forceAbsorb(remote: Hlc, wallClockMillis: bigint): Hlc {
    this.validate(remote.millis, remote.counter);
    if (wallClockMillis < 0n) throw new RangeError('Negative wall clock');
    let nextMillis = wallClockMillis > this.lastMillis ? wallClockMillis : this.lastMillis;
    if (remote.millis > nextMillis) nextMillis = remote.millis;
    let nextCounter = 0;
    if (nextMillis === this.lastMillis) nextCounter = this.lastCounter;
    if (nextMillis === remote.millis) nextCounter = Math.max(nextCounter, remote.counter);
    return this.commit(nextMillis, nextCounter);
  }

  private validate(millis: bigint, counter: number): void {
    if (millis < 0n || millis > MAX_HLC_MILLIS || !Number.isInteger(counter) || counter < 0 || counter > MAX_HLC_COUNTER) {
      throw new RangeError('HLC exceeds 48-bit millis / 16-bit counter');
    }
  }

  private commit(millis: bigint, counter: number): Hlc {
    if (counter > MAX_HLC_COUNTER) { millis += 1n; counter = 0; }
    this.validate(millis, counter);
    this.lastMillis = millis;
    this.lastCounter = counter;
    this.initialized = true;
    return new Hlc(millis, counter);
  }
}
