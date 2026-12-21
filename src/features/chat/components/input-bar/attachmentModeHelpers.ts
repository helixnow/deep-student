/**
 * 附件名称、注入模式和处理进度的展示辅助函数（从 InputBarUI.tsx 拆出）
 *
 * InputBarUI（派生发送可用性）与 AttachmentPanelBody（附件面板行渲染）共用。
 * ★ N3：模式集合计算已统一到 injectModeUtils（SSOT），这里是适配
 * InputBarUI 系调用签名的薄层委托 + 纯展示辅助。
 */

import type { TFunction } from 'i18next';
import type { AttachmentMeta, PdfProcessingStatus } from '../../core/types/common';
import {
  type MediaInjectMode,
  getMediaTypeForAttachment,
  getSelectedInjectModes as ssotGetSelectedModes,
  getEffectiveReadyModes as ssotGetEffectiveReadyModes,
} from './injectModeUtils';

const INTERNAL_ATTACHMENT_ID_RE =
  /^(?:note|file|tb|textbook|exam|essay|trans|translation|mm|mindmap|att|res|doc|folder|card|vfs)[_-][a-zA-Z0-9_-]{4,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getReadableAttachmentName(
  attachment: AttachmentMeta,
  t: TFunction,
): string {
  const rawName = (attachment.name || '').trim();
  if (rawName && (attachment.mimeType === 'inode/directory' || !INTERNAL_ATTACHMENT_ID_RE.test(rawName))) {
    return rawName;
  }
  if (attachment.type === 'image' || getMediaTypeForAttachment(attachment) === 'image') {
    return t('chatV2:contextRef.type.image', { defaultValue: '图片' });
  }
  if (rawName.startsWith('note_')) {
    return t('chatV2:contextRef.type.note', { defaultValue: '笔记' });
  }
  if (attachment.mimeType === 'application/pdf') {
    return t('chatV2:contextRef.type.textbook', { defaultValue: 'PDF' });
  }
  return t('chatV2:contextRef.type.file', { defaultValue: '文件' });
}

// Keep cues local to the composer. Two restored wrappers can share both a
// readable title and a cue, even if their original names were different IDs.
export function getAttachmentDisplayNames(attachments: AttachmentMeta[], t: TFunction): string[] {
  const names = attachments.map(file => getReadableAttachmentName(file, t));
  const labels = names.map((name, index) => {
    const duplicate = names.indexOf(name) !== names.lastIndexOf(name);
    const cue = attachments[index].fileCue?.trim() || (duplicate ? `#${index + 1}` : '');
    return cue ? `${cue} · ${name}` : name;
  });
  return labels.map((label, index) => labels.indexOf(label) === labels.lastIndexOf(label)
    ? label : `${label} (#${index + 1})`);
}

export function getDirectoryStage(t: TFunction, attachment: AttachmentMeta): string {
  if (attachment.mimeType !== 'inode/directory') return '';
  if (attachment.uploadStage === 'creating') return t('drag_drop:messages.folder_linking');
  if (attachment.uploadStage === 'reading') return t('drag_drop:messages.folder_reading');
  return t('drag_drop:messages.folder_importing');
}

export function clampPercent(value?: number): number {
  const safe = Number.isFinite(value) ? (value as number) : 0;
  return Math.min(100, Math.max(0, Math.round(safe)));
}

export function getStageLabel(
  t: TFunction,
  status: PdfProcessingStatus | undefined,
  isPdf: boolean,
  isImage: boolean
): string | undefined {
  if (!status?.stage) return undefined;
  const current = status.currentPage;
  const total = status.totalPages;
  switch (status.stage) {
    case 'text_extraction':
      return t('chatV2:inputBar.stage.textExtraction');
    case 'page_rendering':
      return current && total
        ? t('chatV2:inputBar.stage.pageRenderingProgress', { current, total })
        : t('chatV2:inputBar.stage.pageRendering');
    case 'page_compression':
      return current && total
        ? t('chatV2:inputBar.stage.pageCompressionProgress', { current, total })
        : t('chatV2:inputBar.stage.pageCompression');
    case 'image_compression':
      return t('chatV2:inputBar.stage.imageCompression');
    case 'ocr_processing':
      if (isImage) return t('learningHub:processing.ocrRecognizing');
      return current && total
        ? t('chatV2:inputBar.stage.ocrProcessingProgress', { current, total })
        : t('learningHub:processing.ocrRecognizing');
    case 'vector_indexing':
      return t('chatV2:inputBar.stage.vectorIndexing');
    case 'completed':
      return t('chatV2:inputBar.stage.completed');
    case 'cancelled':
      return t('common:cancelled');
    case 'error':
      return t('chatV2:inputBar.stage.error');
    default:
      return isPdf
        ? t('chatV2:inputBar.stage.pdfProcessing')
        : t('chatV2:inputBar.stage.imageProcessing');
  }
}

export function getDisplayPercent(
  status: PdfProcessingStatus | undefined,
  isPdf: boolean
): number {
  if (!status) return 0;
  // Page numbers restart at each stage. The host weights rendering, OCR and
  // indexing separately, so 100/100 rendered pages can still mean only 5%.
  if (Number.isFinite(status.percent)) return clampPercent(status.percent);
  if (isPdf) {
    const current = status.currentPage;
    const total = status.totalPages;
    const isPageStage = status.stage === 'page_rendering'
      || status.stage === 'page_compression'
      || status.stage === 'ocr_processing';
    if (isPageStage && current && total && total > 0) {
      return clampPercent((current / total) * 100);
    }
  }
  return 0;
}

// Local files upload first (0–50%). Direct library references and directory
// imports have a single phase. An absent reading is indeterminate.
export function getAttachmentProgress(
  attachment: AttachmentMeta,
  status: PdfProcessingStatus | undefined,
  isPdf: boolean,
): number | null {
  if (attachment.status === 'uploading' || attachment.status === 'pending') {
    if (!Number.isFinite(attachment.uploadProgress)) return null;
    const maximum = attachment.mimeType === 'inode/directory' ? 100 : 50;
    return Math.min(maximum, clampPercent(attachment.uploadProgress));
  }
  if (attachment.status !== 'processing' || !status) return null;
  const percent = getDisplayPercent(status, isPdf);
  // The picker also creates UUIDs. A manual mode choice changes its library
  // flag from true to false without adding an upload phase.
  if (attachment.id.startsWith('vfs-') || attachment.autoSelectPdfMode !== undefined) {
    return percent > 0 ? percent : null;
  }
  return 50 + Math.round(percent * 0.5);
}

export function getSelectedModes(
  attachment: AttachmentMeta,
  isPdf: boolean,
  isImage: boolean
): MediaInjectMode[] {
  const mediaType = isPdf ? 'pdf' : isImage ? 'image' : null;
  if (!mediaType) return [];
  return ssotGetSelectedModes(attachment, mediaType);
}

/**
 * InputBarUI 专用适配器：将 (attachment, status, mediaType) 委托给 SSOT
 */
export function getEffectiveReadyModes(
  status: PdfProcessingStatus | undefined,
  mediaType: 'pdf' | 'image',
  attachment: AttachmentMeta
): MediaInjectMode[] | undefined {
  return ssotGetEffectiveReadyModes(attachment, mediaType, status);
}

export function getMissingModes(
  selectedModes: MediaInjectMode[],
  readyModes?: MediaInjectMode[]
): MediaInjectMode[] {
  if (!selectedModes.length) return [];
  if (!readyModes) return selectedModes;
  const readySet = new Set(readyModes);
  return selectedModes.filter((mode) => !readySet.has(mode));
}

export function hasAnyReadyMode(
  selectedModes: MediaInjectMode[],
  readyModes?: MediaInjectMode[]
): boolean {
  if (!selectedModes.length) return true;
  if (!readyModes || !readyModes.length) return false;
  const readySet = new Set(readyModes);
  return selectedModes.some((mode) => readySet.has(mode));
}
