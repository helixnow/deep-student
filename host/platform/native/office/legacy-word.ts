const COMPOUND_FILE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_CHARACTERS = 8 * 1024 * 1024;
// MS-DOC FibRgFcLcb97 stores the CLX location in the 34th offset/length pair.
const CLX_PAIR_INDEX = 33;

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function invalidDocument(): Error {
  return new Error('无法读取 Word 97–2003 文档的正文');
}

/** Extract the main story from OLE Word 97–2003 documents without invoking Office. */
export async function extractLegacyWordText(bytes: Uint8Array): Promise<string> {
  if (bytes.length > MAX_DOCUMENT_BYTES || !COMPOUND_FILE_SIGNATURE.every((byte, i) => bytes[i] === byte)) {
    throw invalidDocument();
  }
  const { default: cfb } = await import('cfb');
  const container = cfb.parse(bytes);
  const readStream = (name: string) => {
    const content = cfb.find(container, `/${name}`)?.content;
    if (!content) throw invalidDocument();
    return content instanceof Uint8Array ? content : Uint8Array.from(content);
  };

  const word = readStream('WordDocument');
  const fib = view(word);
  if (word.length < 34 || fib.getUint16(0, true) !== 0xa5ec || fib.getUint16(2, true) < 0x00c1) {
    throw invalidDocument();
  }
  const flags = fib.getUint16(10, true);
  if (flags & 0x8100) throw new Error('请先解除 Word 文档的密码保护');
  const longCountOffset = 34 + fib.getUint16(32, true) * 2;
  if (longCountOffset + 18 > word.length) throw invalidDocument();
  const longCount = fib.getUint16(longCountOffset, true);
  if (longCount < 4) throw invalidDocument();
  const characterCount = fib.getInt32(longCountOffset + 14, true);
  if (characterCount === 0) return '';
  if (characterCount < 0 || characterCount > MAX_TEXT_CHARACTERS) throw invalidDocument();

  const pairCountOffset = longCountOffset + 2 + longCount * 4;
  const clxPair = pairCountOffset + 2 + CLX_PAIR_INDEX * 8;
  if (clxPair + 8 > word.length || fib.getUint16(pairCountOffset, true) <= CLX_PAIR_INDEX) {
    throw invalidDocument();
  }
  const table = readStream(flags & 0x0200 ? '1Table' : '0Table');
  const clxStart = fib.getUint32(clxPair, true);
  const clxEnd = clxStart + fib.getUint32(clxPair + 4, true);
  if (clxEnd > table.length || clxStart >= clxEnd) throw invalidDocument();
  const clx = view(table.subarray(clxStart, clxEnd));
  let position = 0;
  // Skip optional formatting runs before the piece table.
  while (position + 3 <= clx.byteLength && clx.getUint8(position) === 1) {
    position += 3 + clx.getUint16(position + 1, true);
  }
  if (position + 5 > clx.byteLength || clx.getUint8(position) !== 2) throw invalidDocument();
  const tableLength = clx.getUint32(position + 1, true);
  position += 5;
  if (tableLength < 16 || (tableLength - 4) % 12 !== 0 || position + tableLength > clx.byteLength) {
    throw invalidDocument();
  }
  const pieceCount = (tableLength - 4) / 12;
  const descriptors = position + (pieceCount + 1) * 4;
  const unicode = new TextDecoder('utf-16le', { ignoreBOM: true });
  const ansi = new TextDecoder('windows-1252');
  const pieces: string[] = [];
  let from = clx.getInt32(position, true);
  if (from !== 0) throw invalidDocument();
  for (let index = 0; index < pieceCount && from < characterCount; index++) {
    const to = Math.min(characterCount, clx.getInt32(position + (index + 1) * 4, true));
    if (to <= from) throw invalidDocument();
    const location = clx.getUint32(descriptors + index * 8 + 2, true);
    const compressed = (location & 0x40000000) !== 0;
    const offset = (location & 0x3fffffff) / (compressed ? 2 : 1);
    const end = offset + (to - from) * (compressed ? 1 : 2);
    if (!Number.isInteger(offset) || end > word.length) throw invalidDocument();
    pieces.push((compressed ? ansi : unicode).decode(word.subarray(offset, end)));
    from = to;
  }
  if (from !== characterCount) throw invalidDocument();
  return pieces.join('').replace(/[\r\v\f]/g, '\n').replace(/\x07/g, '\t')
    .replace(/[\x00-\x08\x0e-\x1f]/g, '').trim();
}
