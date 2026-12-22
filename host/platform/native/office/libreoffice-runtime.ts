import { createRequire } from 'node:module';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Converter } from '@deepseek-ai/libreoffice-kit';
import type { OfficeFormat } from '@deepseek-ai/libreoffice-kit/editor';

const resolveInstalled = createRequire(import.meta.url).resolve;

/** The native executable and its program directory must live outside Electron's virtual archive. */
export function resolveEnginePackage(name: string): string {
  return resolveInstalled(`${name}/package.json`)
    .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

/** The Office engines are optional and must not be loaded during host startup. */
export async function loadLibreOfficeKit() {
  return import('@deepseek-ai/libreoffice-kit');
}

// @types/node in this project predates the disposable directory API (Node 24.4).
const { mkdtempDisposable } = fs as typeof fs & {
  mkdtempDisposable?: (prefix: string) => Promise<AsyncDisposable & { path: string }>;
};

export const officeConversionSupported = typeof mkdtempDisposable === 'function';

/** Bound the converter and its private input/output files to the same operation. */
export async function runWithOfficeConverter<T>(
  options: {
    bytes: Uint8Array;
    format: OfficeFormat;
    timeoutMs: number;
    maxInputBytes: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
  },
  task: (converter: Converter, inputPath: string, workDir: string) => Promise<T>,
): Promise<T> {
  const { bytes, format, timeoutMs, maxInputBytes, maxOutputBytes, signal } = options;
  if (!mkdtempDisposable) throw new Error('Office conversion requires Node 24.4 or later.');
  if (!['docx', 'xlsx', 'pptx'].includes(format) || !bytes.byteLength || bytes.byteLength > maxInputBytes) {
    throw new Error('Invalid Office input.');
  }
  signal?.throwIfAborted();
  const { createConverter } = await loadLibreOfficeKit();
  await using workspace = await mkdtempDisposable(join(tmpdir(), 'dstu-office-'));
  const inputPath = join(workspace.path, 'source.' + format);
  await fs.writeFile(inputPath, bytes, { flag: 'wx', mode: 0o600, signal });
  const converter = await createConverter({ resolveEnginePackage, timeoutMs, maxInputBytes, maxOutputBytes });
  try {
    signal?.throwIfAborted();
    return await task(converter, inputPath, workspace.path);
  } finally {
    await converter.dispose();
  }
}

export function decodeOfficeBytes(base64: string, maxBytes: number): Uint8Array | undefined {
  if (base64.length > 4 * Math.ceil(maxBytes / 3)) return;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.byteLength < 4 || bytes.byteLength > maxBytes || bytes.readUInt32LE(0) !== 0x04034b50) return;
  return bytes.toString('base64') === base64 ? bytes : undefined;
}

export function encodeOfficeBytes(bytes: Uint8Array, maxBytes: number): string {
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) throw new Error('Office output exceeds limit.');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export async function convertOfficePdf(options: Parameters<typeof runWithOfficeConverter>[0]) {
  return runWithOfficeConverter(options, async (converter, inputPath, dir) => {
    const outputPath = join(dir, 'preview.pdf');
    const { pageCount } = await converter.render({ inputPath, outputPath }, options.signal);
    if (!pageCount) throw new Error('Office conversion did not produce pages.');
    const pdf = await fs.readFile(outputPath, { signal: options.signal });
    return { base64: encodeOfficeBytes(pdf, options.maxOutputBytes), pageCount };
  });
}
