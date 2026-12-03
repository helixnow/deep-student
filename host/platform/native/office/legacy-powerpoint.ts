const COMPOUND_FILE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const TEXT_CHARS_ATOM = 0x0fa0;
const TEXT_BYTES_ATOM = 0x0fa8;

export async function extractLegacyPowerPointText(bytes: Uint8Array): Promise<string> {
  if (bytes.length > MAX_DOCUMENT_BYTES || !COMPOUND_FILE_SIGNATURE.every((byte, i) => bytes[i] === byte)) {
    throw new Error('Invalid legacy PowerPoint container');
  }
  const { default: cfb } = await import('cfb');
  const compound = cfb.parse(bytes);
  const content = cfb.find(compound, '/PowerPoint Document')?.content;
  if (!content) throw new Error('Missing PowerPoint Document stream');
  const stream = content instanceof Uint8Array ? content : Uint8Array.from(content);
  const records = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const unicode = new TextDecoder('utf-16le');
  const singleByte = new TextDecoder('windows-1252');
  const text = new Set<string>();
  const containerEnds = [records.byteLength];
  let textBytes = 0;
  let offset = 0;
  while (containerEnds.length > 0) {
    const end = containerEnds[containerEnds.length - 1]!;
    if (offset === end) {
      containerEnds.pop();
      continue;
    }
    if (offset + 8 > end) throw new Error('Truncated PowerPoint record header');
    const version = records.getUint16(offset, true) & 0x0f;
    const type = records.getUint16(offset + 2, true);
    const length = records.getUint32(offset + 4, true);
    offset += 8;
    const recordEnd = offset + length;
    if (recordEnd > end) throw new Error('Truncated PowerPoint record');
    if (version === 0x0f) {
      containerEnds.push(recordEnd);
      continue;
    }
    if (type === TEXT_CHARS_ATOM || type === TEXT_BYTES_ATOM) {
      textBytes += length;
      if (textBytes > MAX_TEXT_BYTES) throw new Error('PowerPoint text exceeds extraction limit');
      const decoder = type === TEXT_CHARS_ATOM ? unicode : singleByte;
      const value = decoder.decode(stream.subarray(offset, recordEnd)).replace(/[\r\v]/g, '\n').replace(/\0/g, '').trim();
      if (value) text.add(value);
    }
    offset = recordEnd;
  }
  return [...text].join('\n');
}
