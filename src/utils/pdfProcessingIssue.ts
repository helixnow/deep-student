import type { TFunction } from 'i18next';

/** The host persists stage summaries in Chinese. Localize known outcomes at
 * render time and keep raw provider errors and internal paths out of the UI. */
export function pdfProcessingIssueHint(t: TFunction, status?: { stage?: string; error?: string }): string | undefined {
  if (status?.stage === 'cancelled') return t('pdf:toolbar.processing_cancelled');
  if (status?.stage !== 'completed_with_issues' && status?.stage !== 'error') return undefined;
  const detail = status.error ?? '';
  const pages = /有 (\d+) 页 OCR 失败/.exec(detail);
  if (pages) return t('pdf:toolbar.ocr_pages_failed', { count: Number(pages[1]) });
  if (detail.includes('自动 OCR 未启用') || detail.includes('启用扫描版 PDF 自动 OCR')) {
    return t('pdf:toolbar.ocr_disabled');
  }
  if (detail.includes('OCR 模型未配置或不可用')) return t('pdf:toolbar.ocr_engine_unavailable');
  if (detail.includes('PDF 页面渲染失败')) return t('pdf:toolbar.ocr_render_failed');
  if (detail.includes('未提取到可检索的文本')) return t('pdf:toolbar.ocr_no_text');
  if (detail.startsWith('vector_indexing:')) return t('pdf:toolbar.index_failed');
  return t('pdf:toolbar.processing_incomplete');
}
