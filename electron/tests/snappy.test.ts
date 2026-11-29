/**
 * Snappy 解压上限回归测试：防止损坏的 5 字节 varint 头声明高达 4 GiB 长度导致 OOM。
 */
import { describe, expect, it } from 'vitest';
import { MAX_SNAPPY_DECOMPRESSED_BYTES, SnappyError, snappyDecompress } from '../storage-migration/snappy.ts';

function encodeVarint32(value: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0);
  return new Uint8Array(bytes);
}

describe('snappyDecompress allocation cap', () => {
  it('rejects a corrupt 5-byte block declaring 4 GiB before allocating output', () => {
    const fourGiBHeader = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]);
    expect(() => snappyDecompress(fourGiBHeader)).toThrow(SnappyError);
    expect(() => snappyDecompress(fourGiBHeader)).toThrow(/exceeds limit/);
  });

  it('rejects declared lengths above MAX_SNAPPY_DECOMPRESSED_BYTES (64 MiB)', () => {
    const justOverCap = encodeVarint32(MAX_SNAPPY_DECOMPRESSED_BYTES + 1);
    expect(MAX_SNAPPY_DECOMPRESSED_BYTES).toBe(64 * 1024 * 1024);
    expect(() => snappyDecompress(justOverCap)).toThrow(SnappyError);
    expect(() => snappyDecompress(justOverCap)).toThrow(/exceeds limit/);
  });

  it('respects a custom maxBytes limit while still decoding valid payloads within the limit', () => {
    // 4-byte literal "abcd"
    const payload = new Uint8Array([4, 3 << 2, 0x61, 0x62, 0x63, 0x64]);
    expect(() => snappyDecompress(payload, 3)).toThrow(SnappyError);
    expect(Buffer.from(snappyDecompress(payload, 4)).toString('utf8')).toBe('abcd');
  });
});
