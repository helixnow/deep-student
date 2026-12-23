import { decodeUtf8Lossy } from '../../../platform/util/portable.ts';
import { ParsingError } from './document-errors.ts';

function encrypted(fileName: string): ParsingError {
  return new ParsingError('EncryptedDocument',
    `文件 '${fileName}' 是加密的 PDF 文档，请先解除密码保护后再上传`);
}

/** Keep the legacy marker probe separate from the diagnosis shown on import. */
function hasMarker(bytes: Uint8Array, markerOnly: boolean): boolean {
  const matches = (sample: Uint8Array): boolean => {
    const text = decodeUtf8Lossy(sample);
    if (!text.includes('/Encrypt')) return false;
    if (markerOnly) return /\/Encrypt(?=$|[\s<>()[\]/%])/.test(text);
    // An encryption dictionary is inline or an indirect reference. Ignore
    // comments, literal text (including escaped parentheses) and other names.
    const tokens = text.replace(/%[^\r\n]*|\((?:\\[\s\S]|[^\\()])*\)/g, ' ');
    return /\/Encrypt(?:\s*<<|\s+\d+\s+\d+\s+R(?=$|[\s<>()[\]/%]))/.test(tokens);
  };
  if (matches(bytes.subarray(0, 4096))) return true;
  if (bytes.length > 4096 && matches(bytes.subarray(-4096))) return true;
  const middle = Math.trunc(bytes.length / 2);
  return bytes.length > 8192 && matches(bytes.subarray(middle - 4096, middle + 4096));
}

/** Require a real password failure, or an explicit reference on a malformed PDF. */
export function pdfEncryptionError(bytes: Uint8Array, fileName: string, cause?: unknown): ParsingError | undefined {
  if (cause !== undefined) {
    if (!(cause instanceof Error)) return undefined;
    const code = cause.name === 'PdfiumError' && 'code' in cause ? cause.code : undefined;
    if (code === 4 || cause.name === 'PasswordException') return encrypted(fileName);
    if (code !== 3 && cause.name !== 'InvalidPDFException') return undefined;
  }
  return hasMarker(bytes, false) ? encrypted(fileName) : undefined;
}

export function checkPdfEncryption(bytes: Uint8Array, fileName: string, markerOnly = false): void {
  if (hasMarker(bytes, markerOnly)) throw encrypted(fileName);
}
