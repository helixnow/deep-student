import type { NativePdfium, PdfiumDocument } from '../../../platform/native/pdfium/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { LaneLogger } from './logger.ts';

export async function openPdfWithEmptyPassword(bytes: Uint8Array, pdfium?: Pick<NativePdfium, 'open'>) {
  if (pdfium === undefined) {
    if (typeof Worker !== 'function' || typeof globalThis.location === 'undefined') {
      throw new Error('PDF 阅读器不可用');
    }
    pdfium = (await import('../../../platform/native/pdfium/web.ts')).webPdf;
  }
  // A PDF with an owner password can still grant access with a blank user password.
  return pdfium.open(bytes, '');
}

export async function readPdfText(
  bytes: Uint8Array,
  pdfium?: Pick<NativePdfium, 'open'>,
  logger?: Pick<LaneLogger, 'warn'>,
  signal?: AbortSignal,
): Promise<{ pageCount: number; text: string | null }> {
  const document = await openPdfWithEmptyPassword(bytes, pdfium);
  try {
    return await readOpenPdfText(document, logger, signal);
  } finally {
    await document.close();
  }
}

/** The caller owns the document and may reuse it for rendering. */
export async function readOpenPdfText(
  document: PdfiumDocument,
  logger?: Pick<LaneLogger, 'warn'>,
  signal?: AbortSignal,
): Promise<{ pageCount: number; text: string | null }> {
  const pages: string[] = [];
  for (let index = 0; index < document.pageCount && !signal?.aborted; index += 1) {
    try {
      const page = await document.page(index);
      pages.push(rustTrim((await page.text()).replaceAll('\f', '\n')));
    } catch (error) {
      logger?.warn(`Failed to read PDF page ${index + 1}: ${String(error)}`);
      pages.push('');
    }
  }
  return { pageCount: document.pageCount, text: pages.some(Boolean) ? pages.join('\f') : null };
}
