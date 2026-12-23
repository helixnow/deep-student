import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import { useAttachmentUploadScope } from './useAttachmentUploadScope';
import { usePdfProcessingProgress } from '@/hooks/usePdfProcessingProgress';
import { usePdfProcessingStore } from '@/features/pdf/stores/pdfProcessingStore';
import { isCurrentChatModelMultimodal } from '@/features/chat/hooks/useAvailableModels';
import { useTauriDragAndDrop, type DroppedLibraryImportItem, type DroppedPathFile } from '@/hooks/useTauriDragAndDrop';
import { resolveFileMimeType } from '@/shared/fileMime';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import {
  INBOX_FOLDER_ID,
  INBOX_SPACE_FILTER_KEY,
  inferLegacyRootFolderId,
} from '@/shared/study-space/types';
import { getErrorMessage } from '@/utils/errorUtils';
import { describeHeicConversionError, isHeicFile, prepareHeicFiles } from '@/utils/heicConversion';
import { getBatchPdfProcessingStatus, retryPdfProcessing, type PdfProcessingStatusResponse } from '@/api/vfsPdfProcessingApi';
import { needsProcessingStatusHydration, resolveLibraryAttachmentProcessing } from './libraryAttachmentProcessing';
import { vfsRefApi, type UploadAttachmentResult } from '../../context/vfsRefApi';
import { importComposerDirectory } from './composerDirectoryImport';
import { isSourceInDroppedFolder, isSourceInPendingReferences } from '../../core/store/attachmentBlobUtils';
import { closedDraftUsesSource } from '../../core/store/queueDraftStorage';
import { abortStagedUpload, shouldUseStagedUpload, stageBlobUpload, stagePathUpload } from '@/utils/stagedUpload';
import { isWebUiShell } from '@/utils/platform';
import { buildFileAccept } from '@/utils/fileAccept';
import { resourceStoreApi, type ContextRef } from '../../resources';
import { IMAGE_TYPE_ID } from '../../context/definitions/image';
import { FILE_TYPE_ID } from '../../context/definitions/file';
import { FOLDER_TYPE_ID } from '../../context/definitions/folder';
import { sessionManager } from '../../core/session/sessionManager';
import { cancelUnlinkedAttachmentProcessing } from '../../core/store/sessionActions';
import { groupCache } from '../../core/store/groupCache';
import { logAttachment } from '../../debug/chatV2Logger';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import type { AttachmentInjectModes, AttachmentMeta } from '../../core/types/common';
import {
  type MediaInjectMode,
  getAttachmentMediaType,
  getMediaTypeForAttachment,
  getMissingInjectModesForAttachment,
  buildDefaultInjectModes,
  isCompletedProcessingStage,
  isTerminalProcessingStage,
} from './injectModeUtils';
import { INPUT_BAR_CONFIG, getFileExtension } from './inputBarConfig';
import {
  getSelectedModes,
  getEffectiveReadyModes,
  getMissingModes,
  hasAnyReadyMode,
} from './attachmentModeHelpers';
import {
  classifyUnsupportedChatAttachment,
  formatUnsupportedChatAttachmentMessage,
  isUnsupportedFileTypeError,
} from './attachmentUploadValidation';
import {
  ATTACHMENT_MAX_SIZE,
  getAttachmentSizeLimit,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_ALLOWED_TYPES,
  ATTACHMENT_ALLOWED_EXTENSIONS,
  ATTACHMENT_AUDIO_TYPES,
  ATTACHMENT_AUDIO_EXTENSIONS,
  ATTACHMENT_VIDEO_TYPES,
  ATTACHMENT_VIDEO_EXTENSIONS,
  ATTACHMENT_ARCHIVE_TYPES,
  ATTACHMENT_ARCHIVE_EXTENSIONS,
  ATTACHMENT_MINDMAP_EXTENSIONS,
  ATTACHMENT_MINDMAP_TEXT_EXTENSIONS,
  formatFileSize,
} from '../../core/constants';
import {
  createPastedTextPill,
  expandInputWithPills,
  isCameraImageFile,
  MAX_PASTED_PILLS,
  shouldCollapsePasteAsPill,
  type PastedTextPill,
} from './composerDraftAndPaste';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

// Both the host job and the progress store belong to the source, even when
// the initiating composer unmounts or another session uses the same file.
const startingRetries = new Set<string>();

// Only one concurrent upload sees isNew. Keep that information until the
// last pending reference links or is abandoned, regardless of removal order.
const creatingSources = new Map<string, { count: number; isNew: boolean }>();
function trackCreatingSource(sourceId: string, isNew: boolean): () => boolean {
  const pending = creatingSources.get(sourceId) ?? { count: 0, isNew: false };
  pending.count++;
  pending.isNew ||= isNew;
  creatingSources.set(sourceId, pending);
  return () => {
    pending.count--;
    if (pending.count > 0) return false;
    creatingSources.delete(sourceId);
    return pending.isNew;
  };
}

interface UseComposerAttachmentPipelineOptions {
  t: TFunction;
  sessionId?: string;
  sessionSwitchKey: number;
  isReady: boolean;
  isMobile: boolean;
  inputValue: string;
  onInputChange: (value: string) => void;
  setComposerCaretPos: (pos: number) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  dropZoneRef: React.RefObject<HTMLDivElement | null>;
  attachments: AttachmentMeta[];
  attachmentsRef: React.MutableRefObject<AttachmentMeta[]>;
  pendingContextRefs?: ContextRef[];
  effectiveChatModelId?: string;
  onAddAttachment: (attachment: AttachmentMeta) => void;
  onUpdateAttachment: (attachmentId: string, updates: Partial<AttachmentMeta>) => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onFilesUpload?: (files: File[]) => void;
  onContextRefCreated?: (payload: { contextRef: ContextRef; attachmentId: string }) => void;
  pastedPillsRef: React.MutableRefObject<PastedTextPill[]>;
  setPastedPills: React.Dispatch<React.SetStateAction<PastedTextPill[]>>;
}

export function useComposerAttachmentPipeline({
  t,
  sessionId,
  sessionSwitchKey,
  isReady,
  isMobile,
  inputValue,
  onInputChange,
  setComposerCaretPos,
  textareaRef,
  dropZoneRef,
  attachments,
  attachmentsRef,
  pendingContextRefs,
  effectiveChatModelId,
  onAddAttachment,
  onUpdateAttachment,
  onRemoveAttachment,
  onFilesUpload,
  onContextRefCreated,
  pastedPillsRef,
  setPastedPills,
}: UseComposerAttachmentPipelineOptions) {
  usePdfProcessingProgress();
  const pdfStatusMap = usePdfProcessingStore((state) => state.statusMap);

  const modeLabelMap = useMemo<Record<MediaInjectMode, string>>(() => ({
    text: t('chatV2:injectMode.pdf.text'),
    ocr: t('chatV2:injectMode.image.ocr'),
    image: t('chatV2:injectMode.image.image'),
  }), [t]);

  const formatModeList = useCallback((modes: MediaInjectMode[]): string => {
    const separator = t('chatV2:inputBar.modeSeparator');
    return modes.map((mode) => modeLabelMap[mode]).join(separator);
  }, [modeLabelMap, t]);

  const [longPasteCandidate, setLongPasteCandidate] = useState<{ text: string } | null>(null);
  const longPasteArmedRef = useRef(false);

  const [flashcardHintDismissed, setFlashcardHintDismissed] = useState(false);
  const flashcardHintKind = useMemo<'apkg' | 'document' | null>(() => {
    let kind: 'apkg' | 'document' | null = null;
    for (const att of attachments) {
      if (att.status === 'error' || att.mimeType === 'inode/directory') continue;
      const ext = getFileExtension(att.name);
      if (ext === 'apkg') return 'apkg';
      if (ext === 'pdf' || ext === 'docx') kind = 'document';
    }
    return kind;
  }, [attachments]);
  useEffect(() => {
    if (!flashcardHintKind) setFlashcardHintDismissed(false);
  }, [flashcardHintKind]);

  const [mediaHintDismissed, setMediaHintDismissed] = useState(false);
  const mediaHintKind = useMemo<'audio' | 'video' | null>(() => {
    let kind: 'audio' | 'video' | null = null;
    for (const att of attachments) {
      if (att.status === 'error') continue;
      if (att.type === 'audio') return 'audio';
      if (att.type === 'video') kind = 'video';
    }
    return kind;
  }, [attachments]);
  useEffect(() => {
    if (!mediaHintKind) setMediaHintDismissed(false);
  }, [mediaHintKind]);

  const [mindmapHintDismissed, setMindmapHintDismissed] = useState(false);
  const hasMindmapAttachment = useMemo(() => attachments.some((att) => (
    att.status !== 'error' && att.mimeType !== 'inode/directory' && ATTACHMENT_MINDMAP_EXTENSIONS.includes(getFileExtension(att.name))
  )), [attachments]);
  useEffect(() => {
    if (!hasMindmapAttachment) setMindmapHintDismissed(false);
  }, [hasMindmapAttachment]);

  const fileAccept = useMemo(() => buildFileAccept(
    ATTACHMENT_ALLOWED_TYPES,
    ATTACHMENT_ALLOWED_EXTENSIONS,
    { androidExtraMimeTypes: ['application/octet-stream'] },
  ), []);

  const { beginUpload, isCurrent: isUploadScopeCurrent, isOwnerAlive, ownerStore, directoryPaths } =
    useAttachmentUploadScope(sessionId, attachments);
  const liveAttachmentCountRef = useRef(attachments.length);
  useEffect(() => {
    liveAttachmentCountRef.current = attachments.length;
  }, [attachments.length, sessionId]);

  const availableAttachmentSlots = useCallback(() => {
    const state = ownerStore?.getState();
    const folders = (state?.pendingContextRefs ?? pendingContextRefs)?.filter(ref => ref.typeId === 'folder' && !ref.autoLoaded);
    return ATTACHMENT_MAX_COUNT - (state?.attachments.length ?? liveAttachmentCountRef.current) - (folders?.length ?? 0);
  }, [ownerStore, pendingContextRefs]);

  const multimodalRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    void isCurrentChatModelMultimodal(effectiveChatModelId).then((mm) => {
      if (!cancelled) multimodalRef.current = mm;
    });
    return () => { cancelled = true; };
  }, [effectiveChatModelId]);

  type AttachmentUploadSource =
    | { kind: 'file'; file: File; name: string; mimeType: string; size: number }
    | { kind: 'path'; path: string; name: string; mimeType: string; size: number };

  const discardDuplicateUpload = useCallback((
    attachmentId: string, sourceId: string, resourceId: string, name: string,
  ) => {
    // Only the host can tell whether two reads of the same path still refer
    // to the same resource. Preserve the original chip and its chosen modes.
    const state = ownerStore?.getState();
    const linkedByFolder = state && isSourceInDroppedFolder(state.pendingContextRefs, sourceId);
    const existing = (state?.attachments ?? attachmentsRef.current)
      .some(file => file.id !== attachmentId && file.resourceId === resourceId);
    if (!linkedByFolder && !existing) return false;
    onRemoveAttachment(attachmentId);
    if (!ownerStore) liveAttachmentCountRef.current = Math.max(0, liveAttachmentCountRef.current - 1);
    if (isUploadScopeCurrent()) showGlobalNotification('info', linkedByFolder
      ? t('drag_drop:messages.file_already_in_folder', { name })
      : t('drag_drop:messages.file_already_attached', { name }));
    return true;
  }, [attachmentsRef, ownerStore, onRemoveAttachment, isUploadScopeCurrent, t]);

  const processPreparedSourcesToAttachments = useCallback((sources: AttachmentUploadSource[]) => {
    if (!sources.length || !isOwnerAlive()) return;

    if (useSystemStatusStore.getState().maintenanceMode) {
      if (isUploadScopeCurrent()) showGlobalNotification('warning', t('common:maintenance.blocked_file_upload'));
      return;
    }

    const availableSlots = availableAttachmentSlots();
    if (availableSlots <= 0) {
      console.warn(`[InputBarUI] Attachment limit reached (${ATTACHMENT_MAX_COUNT})`);
      if (isUploadScopeCurrent()) showGlobalNotification('warning', t('analysis:input_bar.attachments.limit_reached', { count: ATTACHMENT_MAX_COUNT }));
      return;
    }
    const sourcesToProcess = sources.slice(0, availableSlots);
    if (sourcesToProcess.length < sources.length) {
      console.warn(`[InputBarUI] Truncated ${sources.length - sourcesToProcess.length} files due to limit`);
      if (isUploadScopeCurrent()) showGlobalNotification('warning', t('analysis:input_bar.attachments.limit_reached', { count: ATTACHMENT_MAX_COUNT }));
    }

    sourcesToProcess.forEach((source) => {
      const fileName = source.name;
      const fileSize = source.size;
      const fileExt = getFileExtension(fileName);
      const mediaType = getAttachmentMediaType(source.mimeType, fileName);
      const fileMime = mediaType ? resolveFileMimeType(fileName, source.mimeType) : source.mimeType;
      const isImage = mediaType === 'image';
      const isAudio = fileMime.startsWith('audio/') || ATTACHMENT_AUDIO_TYPES.includes(fileMime) || ATTACHMENT_AUDIO_EXTENSIONS.includes(fileExt);
      const isVideo = fileMime.startsWith('video/') || ATTACHMENT_VIDEO_TYPES.includes(fileMime) || ATTACHMENT_VIDEO_EXTENSIONS.includes(fileExt);
      const isArchive = ATTACHMENT_ARCHIVE_TYPES.includes(fileMime) || ATTACHMENT_ARCHIVE_EXTENSIONS.includes(fileExt);
      const isBinaryMindmap = ATTACHMENT_MINDMAP_EXTENSIONS.includes(fileExt)
        && !ATTACHMENT_MINDMAP_TEXT_EXTENSIONS.includes(fileExt);
      const attachmentType: AttachmentMeta['type'] = isImage ? 'image' : isAudio ? 'audio' : isVideo ? 'video' : (isArchive || isBinaryMindmap) ? 'other' : 'document';
      const attachmentId = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

      const maxSize = getAttachmentSizeLimit(isImage);
      if (fileSize > maxSize) {
        console.warn(`[InputBarUI] File too large: ${fileName} (${formatFileSize(fileSize)})`);
        const errorAttachment: AttachmentMeta = {
          id: attachmentId,
          name: fileName,
          type: attachmentType,
          resourceType: isImage ? 'image' : 'file',
          mimeType: fileMime,
          size: fileSize,
          status: 'error',
          error: t('analysis:input_bar.attachments.file_too_large', { size: formatFileSize(maxSize) }),
        };
        onAddAttachment(errorAttachment);
        if (!ownerStore) liveAttachmentCountRef.current += 1;
        return;
      }

      const unsupported = classifyUnsupportedChatAttachment(fileName, fileMime);
      if (unsupported) {
        console.warn(`[InputBarUI] Unsupported file type: ${fileName} (${fileMime || fileExt || 'unknown'})`);
        if (!isUploadScopeCurrent()) return;
        showGlobalNotification(
          'warning',
          formatUnsupportedChatAttachmentMessage(
            { fileName, fileMime, kind: unsupported.kind },
            t,
          ),
        );
        return;
      }

      const pendingAttachment: AttachmentMeta = {
        id: attachmentId,
        name: fileName,
        type: attachmentType,
        resourceType: isImage ? 'image' : 'file',
        mimeType: fileMime || 'application/octet-stream',
        size: fileSize,
        status: 'uploading',
        uploadProgress: 0,
        uploadStage: source.kind === 'path' ? 'uploading' : 'reading',
        injectModes: buildDefaultInjectModes(mediaType, { multimodal: multimodalRef.current }),
      };
      onAddAttachment(pendingAttachment);
      if (!ownerStore) liveAttachmentCountRef.current += 1;

      let upload: ReturnType<typeof beginUpload>;
      try {
        upload = source.kind === 'path'
          ? beginUpload(attachmentId, null, isImage ? convertFileSrc(source.path) : undefined)
          : beginUpload(attachmentId, source.file);
      } catch (error) {
        onUpdateAttachment(attachmentId, {
          status: 'error',
          error: t('chatV2:input.attachmentUploadFailedDetail', { detail: getErrorMessage(error) }),
          uploadProgress: undefined,
          uploadStage: undefined,
        });
        return;
      }
      const blobPreviewUrl = upload.previewUrl;

      const reader = upload.reader;
      let lastReportedPercent = 0;
      reader.onprogress = (e) => {
        if (!upload.isActive()) return;
        if (e.lengthComputable) {
          const readPercent = Math.round((e.loaded / e.total) * 20);
          if (readPercent - lastReportedPercent >= 3 || readPercent >= 20) {
            lastReportedPercent = readPercent;
            onUpdateAttachment(attachmentId, {
              uploadProgress: readPercent,
              uploadStage: 'reading',
            });
          }
        }
      };

      const runVfsUpload = async (uploadContent: () => Promise<UploadAttachmentResult>) => {
        let creatingReference = false;
        try {
          const typeId = isImage ? IMAGE_TYPE_ID : FILE_TYPE_ID;

          logAttachment('ui', 'vfs_upload_start', {
            fileName,
            typeId,
          });

          onUpdateAttachment(attachmentId, {
            uploadProgress: 20,
            uploadStage: 'uploading',
          });

          const uploadResult = await uploadContent();
          // OCR may start before the upload IPC returns. A reused source
          // can already belong to another consumer.
          if (mediaType) {
            const { sourceId } = uploadResult;
            creatingReference = true;
            const releaseSource = trackCreatingSource(sourceId, uploadResult.isNew);
            upload.onFinish((abandoned) => {
              if (!releaseSource() || !abandoned || !isOwnerAlive()) return;
              if (!ownerStore && (attachmentsRef.current.some(a => a.id !== attachmentId && a.sourceId === sourceId)
                || isSourceInDroppedFolder(pendingContextRefs ?? [], sourceId))) return;
              const shared = sessionManager.getAllSessionIds().some(id => {
                const state = sessionManager.peek(id)?.getState();
                return state && (state.attachments.some(a => a.id !== attachmentId && a.sourceId === sourceId)
                  || isSourceInPendingReferences(state, sourceId));
              });
              if (!shared && !closedDraftUsesSource(sourceId, id => !!sessionManager.peek(id))) {
                cancelUnlinkedAttachmentProcessing(attachmentId, sourceId);
              }
            });
          }
          if (!upload.isActive()) return;

          logAttachment('ui', 'vfs_upload_done', {
            sourceId: uploadResult.sourceId,
            resourceHash: uploadResult.resourceHash,
            isNew: uploadResult.isNew,
          }, 'success');

          onUpdateAttachment(attachmentId, {
            uploadProgress: 40,
            uploadStage: 'creating',
            // Other composers must see the shared source even while both
            // createOrReuse calls are pending. The chip still cannot be sent.
            ...(mediaType ? { sourceId: uploadResult.sourceId } : {}),
          });

          const refData = JSON.stringify({
            refs: [{
              sourceId: uploadResult.sourceId,
              resourceHash: uploadResult.resourceHash,
              type: isImage ? 'image' : 'file',
              name: fileName,
            }],
            totalCount: 1,
            truncated: false,
          });

          logAttachment('ui', 'resource_create_start', {
            refData,
            sourceId: uploadResult.sourceId,
          });

          const result = await resourceStoreApi.createOrReuse({
            type: isImage ? 'image' : 'file',
            data: refData,
            sourceId: uploadResult.sourceId,
            metadata: {
              name: fileName,
              mimeType: fileMime || 'application/octet-stream',
              size: fileSize,
            },
          });

          if (!upload.isActive()) return;
          logAttachment('ui', 'resource_created', {
            resourceId: result.resourceId,
            hash: result.hash,
            isNew: result.isNew,
          }, 'success');

          if (discardDuplicateUpload(attachmentId, uploadResult.sourceId, result.resourceId, fileName)) return;
          const liveAttachment = upload.getAttachment() ?? attachmentsRef.current.find((a) => a.id === attachmentId);
          const liveInjectModes = liveAttachment?.injectModes;
          const pendingAutoModes = buildDefaultInjectModes(mediaType, { multimodal: multimodalRef.current });
          const contentKind = uploadResult.contentKind;
          const classifiedAutoModes = buildDefaultInjectModes(mediaType, {
            multimodal: multimodalRef.current,
            contentKind,
          });
          const pendingModesAreStillAutomatic = JSON.stringify(liveInjectModes) === JSON.stringify(pendingAutoModes);
          const explicitInjectModes = pendingModesAreStillAutomatic
            ? classifiedAutoModes
            : (liveInjectModes ?? pendingAutoModes);
          const contextRef: ContextRef = {
            resourceId: result.resourceId,
            hash: result.hash,
            typeId,
            displayName: fileName,
            ...(explicitInjectModes ? { injectModes: explicitInjectModes } : {}),
          };

          logAttachment('store', 'add_context_ref_event', {
            resourceId: result.resourceId,
            hash: result.hash,
            typeId,
            injectModes: explicitInjectModes,
          });

          onContextRefCreated?.({ contextRef, attachmentId });
          creatingReference = false;

          if (mediaType) {
            const stage = (uploadResult.processingStatus
              || (mediaType === 'pdf' ? 'page_compression' : 'image_compression')) as PdfProcessingStatusResponse['stage'];
            const percent = uploadResult.processingPercent ?? (mediaType === 'pdf' ? 25 : 10);
            const patch = resolveLibraryAttachmentProcessing(mediaType, {
              stage, percent, readyModes: uploadResult.readyModes ?? [],
            });
            const readyModes = patch.processingStatus?.readyModes ?? [];

            onUpdateAttachment(attachmentId, {
              ...patch,
              previewUrl: blobPreviewUrl,
              resourceId: result.resourceId,
              sourceId: uploadResult.sourceId,
              uploadProgress: undefined,
              uploadStage: undefined,
              ...(explicitInjectModes ? { injectModes: explicitInjectModes } : {}),
            });

            usePdfProcessingStore.getState().update(uploadResult.sourceId, { stage, percent, readyModes, mediaType });
            logAttachment('store', 'processing_store_init', {
              sourceId: uploadResult.sourceId,
              attachmentId,
              mediaType,
              stage,
              percent,
              readyModes,
              fileName,
            });
          } else {
            onUpdateAttachment(attachmentId, {
              status: 'ready',
              previewUrl: blobPreviewUrl,
              resourceId: result.resourceId,
              sourceId: uploadResult.sourceId,
              uploadProgress: undefined,
              uploadStage: undefined,
            });
          }

          const isNarrowMobileViewport = isMobile
            || (typeof window !== 'undefined' && window.innerWidth <= 640);
          if (!isNarrowMobileViewport && sessionId && isUploadScopeCurrent()) {
            dispatchTypedEvent('CHAT_V2_OPEN_ATTACHMENT_PANEL', { sessionId });
          }
        } catch (error) {
          if (!upload.isActive()) return;
          const errorDetail = getErrorMessage(error);

          if (isUnsupportedFileTypeError(errorDetail)) {
            logAttachment('ui', 'vfs_upload_unsupported_type', {
              fileName,
              mimeType: fileMime,
            }, 'warning');
            console.warn(`[InputBarUI] VFS rejected unsupported file type: ${fileName}`);
            onRemoveAttachment(attachmentId);
            if (!ownerStore) liveAttachmentCountRef.current = Math.max(0, liveAttachmentCountRef.current - 1);
            if (!isUploadScopeCurrent()) return;
            showGlobalNotification(
              'warning',
              formatUnsupportedChatAttachmentMessage({ fileName, fileMime }, t),
            );
            return;
          }

          logAttachment('ui', 'vfs_upload_error', {
            fileName,
            error: errorDetail,
          }, 'error');

          onUpdateAttachment(attachmentId, {
            status: 'error',
            previewUrl: blobPreviewUrl,
            sourceId: undefined,
            error: errorDetail
              ? t('chatV2:input.attachmentUploadFailedDetail', { detail: errorDetail })
              : t('chatV2:input.attachmentUploadFailed'),
            uploadProgress: undefined,
            uploadStage: undefined,
          });
          console.error('[InputBarUI] VFS upload failed:', errorDetail);
        } finally {
          upload.finish(creatingReference);
        }
      };

      if (source.kind === 'path') {
        void runVfsUpload(async () => {
          const staged = await stagePathUpload(source.path);
          if (!upload.isActive()) {
            void abortStagedUpload(staged.uploadId);
            throw new Error('Upload aborted');
          }
          onUpdateAttachment(attachmentId, { uploadProgress: 40, uploadStage: 'uploading' });
          return vfsRefApi.uploadAttachment({
            name: fileName,
            mimeType: fileMime || 'application/octet-stream',
            stagedUploadId: staged.uploadId,
            type: isImage ? 'image' : 'file',
          });
        });
        return;
      }

      const file = source.file;

      if (shouldUseStagedUpload(file.size)) {
        let lastStagedPercent = 20;
        void runVfsUpload(async () => {
          const stagedUploadId = await stageBlobUpload(file, {
            name: file.name,
            signal: upload.signal,
            onProgress: (loaded, total) => {
              if (!upload.isActive() || total <= 0) return;
              const percent = 20 + Math.round((loaded / total) * 20);
              if (percent - lastStagedPercent >= 3 || percent >= 40) {
                lastStagedPercent = percent;
                onUpdateAttachment(attachmentId, { uploadProgress: percent, uploadStage: 'uploading' });
              }
            },
          });
          if (!upload.isActive()) {
            void abortStagedUpload(stagedUploadId);
            throw new Error('Upload aborted');
          }
          return vfsRefApi.uploadAttachment({
            name: file.name,
            mimeType: fileMime || 'application/octet-stream',
            stagedUploadId,
            type: isImage ? 'image' : 'file',
          });
        });
        return;
      }

      reader.onload = () => {
        if (!upload.isActive()) return;
        const base64Result = reader.result as string;

        logAttachment('ui', 'file_read_complete', {
          fileName: file.name,
          attachmentId,
          isImage,
          size: file.size,
        });

        void runVfsUpload(() => vfsRefApi.uploadAttachment({
          name: file.name,
          mimeType: fileMime || 'application/octet-stream',
          base64Content: base64Result,
          type: isImage ? 'image' : 'file',
        }));
      };
      const handleReadError = () => {
        if (!upload.isActive()) return;
        upload.cancel();
        console.error('[InputBarUI] Failed to read file:', file.name);
        logAttachment('ui', 'file_read_error', {
          fileName: file.name,
          attachmentId,
        }, 'error');
        onUpdateAttachment(attachmentId, {
          status: 'error',
          error: t('analysis:input_bar.attachments.load_failed'),
          uploadProgress: undefined,
          uploadStage: undefined,
        });
      };
      reader.onerror = handleReadError;
      try {
        reader.readAsDataURL(file);
      } catch {
        handleReadError();
      }
    });
  }, [attachmentsRef, pendingContextRefs, availableAttachmentSlots, onAddAttachment, onUpdateAttachment, onRemoveAttachment, discardDuplicateUpload, onContextRefCreated, t, beginUpload, isUploadScopeCurrent, isOwnerAlive, ownerStore, isMobile, sessionId]);

  const processPreparedFilesToAttachments = useCallback((files: File[]) => {
    if (!files.length || !isOwnerAlive()) return;
    if (useSystemStatusStore.getState().maintenanceMode) {
      if (isUploadScopeCurrent()) showGlobalNotification('warning', t('common:maintenance.blocked_file_upload'));
      return;
    }
    if (onFilesUpload) {
      if (isUploadScopeCurrent()) onFilesUpload(files);
      return;
    }
    processPreparedSourcesToAttachments(
      files.map((file) => ({
        kind: 'file',
        file,
        name: file.name,
        mimeType: file.type,
        size: file.size,
      })),
    );
  }, [onFilesUpload, processPreparedSourcesToAttachments, isOwnerAlive, isUploadScopeCurrent, t]);

  const processFilesToAttachments = useCallback((files: File[]) => {
    if (!files.length || !isOwnerAlive()) return;
    if (!files.some(isHeicFile)) {
      processPreparedFilesToAttachments(files);
      return;
    }
    void prepareHeicFiles(files).then(({ files: prepared, failures }) => {
      if (!isOwnerAlive()) return;
      for (const failure of failures) {
        if (!isUploadScopeCurrent()) break;
        showGlobalNotification(
          'error',
          describeHeicConversionError(failure, t),
          t('common:utils.notifications.heic_compat_title'),
        );
      }
      if (prepared.length) processPreparedFilesToAttachments(prepared);
    });
  }, [processPreparedFilesToAttachments, isOwnerAlive, isUploadScopeCurrent, t]);

  const handleCameraChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const file = files[0];
    e.target.value = '';
    if (!file || !isCameraImageFile(file)) return;
    processFilesToAttachments([file]);
  }, [processFilesToAttachments]);

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    processFilesToAttachments(Array.from(files));
    e.target.value = '';
  }, [processFilesToAttachments]);

  const canReuseDroppedPath = useCallback(
    (dropped: DroppedPathFile) =>
      isWebUiShell()
      && !onFilesUpload
      && !isHeicFile({ name: dropped.name, type: dropped.mimeType }),
    [onFilesUpload],
  );

  const handleDropPaths = useCallback(
    (dropped: DroppedPathFile[]) => {
      if (!dropped.length || !isOwnerAlive()) return;
      processPreparedSourcesToAttachments(
        dropped.map((item) => ({
          kind: 'path',
          path: item.path,
          name: item.name,
          mimeType: item.mimeType,
          size: item.size,
        })),
      );
    },
    [processPreparedSourcesToAttachments, isOwnerAlive],
  );

  const resolveComposerLibraryImportTarget = useCallback(async (): Promise<{
    spaceId: string | null;
    targetFolderId: string | null;
  }> => {
    const sessionGroupId = sessionId
      ? (sessionManager.peek(sessionId)?.getState().groupId ?? null)
      : null;
    const candidateSpaceId = (sessionGroupId ?? useStudySpaceStore.getState().activeSpaceId ?? '').trim();
    if (
      candidateSpaceId !== ''
      && candidateSpaceId !== INBOX_FOLDER_ID
      && candidateSpaceId !== INBOX_SPACE_FILTER_KEY
      && candidateSpaceId !== 'ungrouped'
    ) {
      const cachedGroup = groupCache.get(candidateSpaceId);
      const spaceState = useStudySpaceStore.getState();
      const rootFolderId = (
        spaceState.getStudySpace(candidateSpaceId, cachedGroup)?.rootFolderId?.trim()
        || spaceState.profilesBySpaceId[candidateSpaceId]?.rootFolderId?.trim()
        || (cachedGroup ? inferLegacyRootFolderId(cachedGroup) : null)
        || ''
      ).trim();
      if (rootFolderId !== '') {
        return { spaceId: candidateSpaceId, targetFolderId: rootFolderId };
      }
    }
    const inbox = await invoke<{ id: string }>('vfs_ensure_inbox_folder', {});
    if (!inbox?.id) throw new Error(t('drag_drop:errors.folder_destination_unavailable'));
    return { spaceId: null, targetFolderId: inbox.id };
  }, [sessionId, t]);

  const handleDropLibraryImports = useCallback(
    async (items: DroppedLibraryImportItem[]) => {
      if (!items.length || !isOwnerAlive()) return;
      if (useSystemStatusStore.getState().maintenanceMode) {
        if (isUploadScopeCurrent()) showGlobalNotification('warning', t('common:maintenance.blocked_file_upload'));
        return;
      }

      // Reserve every chip before the first await. Clearing the draft while
      // the inbox or an earlier item is pending must cancel queued work too.
      const pendingPaths = new Set(directoryPaths.values());
      const incoming = items.filter(item => item.source !== 'native-directory' || !pendingPaths.has(item.path));
      if (!incoming.length) return;
      const slots = Math.max(0, availableAttachmentSlots());
      if (slots < incoming.length && isUploadScopeCurrent()) {
        showGlobalNotification('warning', t('analysis:input_bar.attachments.limit_reached', { count: ATTACHMENT_MAX_COUNT }));
      }
      if (!slots) return;
      const jobs = incoming.slice(0, slots).map(item => {
        const directory = item.source === 'native-directory' || item.source === 'web-directory';
        const name = item.source === 'web-directory' ? item.dirName : item.name;
        const attachmentId = `${directory ? 'dir' : 'media'}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
        const audio = !directory && (item.mimeType.startsWith('audio/') || ATTACHMENT_AUDIO_EXTENSIONS.includes(getFileExtension(name)));
        onAddAttachment({
          id: attachmentId,
          name,
          type: directory ? 'other' : audio ? 'audio' : 'video',
          resourceType: directory ? undefined : 'file',
          mimeType: directory ? 'inode/directory' : item.mimeType,
          size: directory ? 0 : item.size,
          status: 'uploading',
          uploadStage: 'uploading',
        });
        if (!ownerStore) liveAttachmentCountRef.current += 1;
        if (item.source === 'native-directory') directoryPaths.set(attachmentId, item.path);
        return { item, attachmentId, upload: beginUpload(attachmentId, null) };
      });

      let target: Awaited<ReturnType<typeof resolveComposerLibraryImportTarget>>;
      try {
        target = await resolveComposerLibraryImportTarget();
      } catch {
        const error = t('drag_drop:errors.folder_destination_unavailable');
        if (isUploadScopeCurrent() && jobs.some(job => job.upload.isActive())) showGlobalNotification('error', error);
        for (const { attachmentId, upload } of jobs) {
          if (upload.isActive()) onUpdateAttachment(attachmentId, { status: 'error', error, uploadStage: undefined });
          upload.finish();
        }
        return;
      }
      const { spaceId, targetFolderId } = target;

      for (const { item, attachmentId, upload } of jobs) {
        if (!upload.isActive()) {
          upload.finish();
          continue;
        }
        if (item.source === 'native-directory' || item.source === 'web-directory') {
          try {
            const outcome = await importComposerDirectory({
              item,
              target: { ...target, sessionId: sessionId ?? null },
              upload,
              update: changes => onUpdateAttachment(attachmentId, changes),
              isLinked: sourceId => {
                const state = ownerStore?.getState();
                if (!state) return false;
                return isSourceInDroppedFolder(state.pendingContextRefs, sourceId)
                  || state.attachments.some(file => file.sourceId === sourceId && file.status !== 'error'
                    && state.pendingContextRefs.some(ref => ref.resourceId === file.resourceId));
              },
              link: contextRef => {
                onContextRefCreated?.({ contextRef, attachmentId });
                if (!onContextRefCreated || (ownerStore && !ownerStore.getState().pendingContextRefs.some(
                  ref => ref.resourceId === contextRef.resourceId,
                ))) throw new Error(t('chatV2:context.folderAddFailed'));
              },
              t,
            });
            if (!outcome || !upload.isActive()) continue;
            onRemoveAttachment(attachmentId);
            if (!ownerStore) liveAttachmentCountRef.current = Math.max(0, liveAttachmentCountRef.current - 1);
            if (isUploadScopeCurrent()) {
              showGlobalNotification(outcome.partial ? 'warning' : 'success', outcome.message);
            }
          } catch (error) {
            if (!upload.isActive()) continue;
            const errMsg = getErrorMessage(error);
            onUpdateAttachment(attachmentId, {
              status: 'error',
              error: errMsg,
              uploadProgress: undefined,
              uploadStage: undefined,
            });
            if (isUploadScopeCurrent()) showGlobalNotification('error', errMsg);
          } finally {
            upload.finish();
          }
          continue;
        }

        if (isUploadScopeCurrent()) showGlobalNotification(
          'info',
          t('drag_drop:messages.large_media_importing', { name: item.name }),
        );

        let stagedUploadId: string | null = null;
        try {
          if (item.source === 'native-media') {
            const staged = await stagePathUpload(item.path);
            stagedUploadId = staged.uploadId;
          } else {
            stagedUploadId = await stageBlobUpload(item.file, { name: item.name, signal: upload.signal });
          }

          if (!upload.isActive()) continue;

          onUpdateAttachment(attachmentId, {
            uploadProgress: 50,
            uploadStage: 'uploading',
          });

          const uploadRes = await invoke<{
            sourceId: string;
            resourceHash: string;
            isNew: boolean;
            file: { id: string; resourceId?: string; fileName: string; size: number; mimeType?: string };
          }>('vfs_upload_file', {
            params: {
              name: item.name,
              mimeType: item.mimeType,
              stagedUploadId,
              folderId: targetFolderId,
              spaceId,
            },
          });
          stagedUploadId = null;
          dispatchTypedEvent('vfs:tree-refresh', undefined as never);
          if (!upload.isActive()) continue;

          const refData = JSON.stringify({
            refs: [{
              sourceId: uploadRes.sourceId,
              resourceHash: uploadRes.resourceHash,
              type: 'file',
              name: item.name,
            }],
            totalCount: 1,
            truncated: false,
          });

          const resourceResult = await resourceStoreApi.createOrReuse({
            type: 'file',
            data: refData,
            sourceId: uploadRes.sourceId,
            metadata: {
              name: item.name,
              mimeType: item.mimeType,
              size: item.size,
            },
          });

          if (!upload.isActive()) continue;

          if (discardDuplicateUpload(attachmentId, uploadRes.sourceId, resourceResult.resourceId, item.name)) continue;
          const mediaContextRef: ContextRef = {
            resourceId: resourceResult.resourceId,
            hash: resourceResult.hash,
            typeId: FILE_TYPE_ID,
            displayName: item.name,
          };
          onContextRefCreated?.({ contextRef: mediaContextRef, attachmentId });
          onUpdateAttachment(attachmentId, {
            status: 'ready',
            resourceId: resourceResult.resourceId,
            sourceId: uploadRes.sourceId,
            uploadProgress: undefined,
            uploadStage: undefined,
          });
          if (isUploadScopeCurrent()) showGlobalNotification(
            'success',
            t('drag_drop:messages.large_media_imported', { name: item.name }),
          );
        } catch (error) {
          if (!upload.isActive()) continue;
          const errMsg = getErrorMessage(error);
          onUpdateAttachment(attachmentId, {
            status: 'error',
            error: errMsg,
            uploadProgress: undefined,
            uploadStage: undefined,
          });
          if (isUploadScopeCurrent()) showGlobalNotification(
            'error',
            t('drag_drop:errors.large_media_import_failed', { name: item.name, error: errMsg }),
          );
        } finally {
          upload.finish();
          if (stagedUploadId !== null) void abortStagedUpload(stagedUploadId);
        }
      }
    },
    [
      availableAttachmentSlots,
      discardDuplicateUpload,
      directoryPaths,
      beginUpload,
      isOwnerAlive,
      ownerStore,
      isUploadScopeCurrent,
      onAddAttachment,
      onContextRefCreated,
      onRemoveAttachment,
      onUpdateAttachment,
      resolveComposerLibraryImportTarget,
      sessionId,
      t,
    ],
  );

  const { isDragging, dropZoneProps } = useTauriDragAndDrop({
    dropZoneRef: dropZoneRef as React.RefObject<HTMLElement>,
    sessionId,
    onDropFiles: processFilesToAttachments,
    canReuseDroppedPath,
    onDropPaths: handleDropPaths,
    onDropLibraryImports: onFilesUpload ? undefined : handleDropLibraryImports,
    isEnabled: isReady,
    debugZoneId: 'input-bar-v2',
    maxFiles: ATTACHMENT_MAX_COUNT,
    maxFileSize: ATTACHMENT_MAX_SIZE,
  });

  const canConvertPastedText = useCallback((otherFiles: File[]) => {
    if (useSystemStatusStore.getState().maintenanceMode) {
      showGlobalNotification('warning', t('common:maintenance.blocked_file_upload'));
      return false;
    }
    const slots = availableAttachmentSlots();
    if (!onFilesUpload && slots <= otherFiles.length) {
      showGlobalNotification('warning', t('analysis:input_bar.attachments.limit_reached', { count: ATTACHMENT_MAX_COUNT }));
      if (slots > 0) processFilesToAttachments(otherFiles.slice(0, slots));
      return false;
    }
    return true;
  }, [availableAttachmentSlots, onFilesUpload, processFilesToAttachments, t]);

  const handlePasteAsAttachment = useCallback((event: React.ClipboardEvent<Element>) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return false;

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const pastedFiles: File[] = [];

    const clipboardFiles = clipboard.files ? Array.from(clipboard.files).filter((file) => file && file.size > 0) : [];
    clipboardFiles.forEach((file, index) => {
      if (!file) return;
      if (file.name && file.name.trim().length > 0) {
        pastedFiles.push(file);
        return;
      }
      const mime = file.type || 'application/octet-stream';
      const ext = (() => {
        if (!mime) return 'bin';
        const parts = mime.split('/');
        if (parts.length === 2 && parts[1]) return parts[1];
        if (mime.includes('json')) return 'json';
        if (mime.includes('text')) return 'txt';
        return 'bin';
      })();
      const prefix = mime.startsWith('image/') ? 'pasted_image' : 'pasted_file';
      const suffix = clipboardFiles.length > 1 ? `_${index + 1}` : '';
      const fallbackName = `${prefix}_${timestamp}${suffix}.${ext}`;
      pastedFiles.push(new File([file], fallbackName, { type: mime }));
    });

    const text = clipboard.getData('text/plain') ?? '';
    let textConverted = false;
    if (text && text.length > INPUT_BAR_CONFIG.paste.longTextAutoAttachChars) {
      // Leave the browser's text paste intact when the .txt file won't fit.
      if (!canConvertPastedText(pastedFiles)) return false;
      const filename = `pasted_${timestamp}.txt`;
      pastedFiles.push(new File([text], filename, { type: 'text/plain' }));
      textConverted = true;
    }

    if (pastedFiles.length === 0) {
      if (text && text.length > INPUT_BAR_CONFIG.paste.longTextSuggestChars) {
        longPasteArmedRef.current = false;
        setLongPasteCandidate({ text });
      }
      return false;
    }

    event.preventDefault();
    event.stopPropagation();

    processFilesToAttachments(pastedFiles);

    if (textConverted) {
      showGlobalNotification(
        'info',
        t('chatV2:inputBar.longPaste.autoConverted', { chars: text.length })
      );
    }

    return true;
  }, [canConvertPastedText, processFilesToAttachments, t]);

  const handleTextareaPaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData;
    const clipboardFiles = cd?.files
      ? Array.from(cd.files).filter((file) => file && file.size > 0)
      : [];
    const pastedText = cd?.getData('text/plain') ?? '';

    if (
      clipboardFiles.length === 0 &&
      shouldCollapsePasteAsPill(pastedText) &&
      pastedPillsRef.current.length < MAX_PASTED_PILLS
    ) {
      e.preventDefault();
      e.stopPropagation();
      const pill = createPastedTextPill(pastedText);
      const nextPills = [...pastedPillsRef.current, pill];
      pastedPillsRef.current = nextPills;
      setPastedPills(nextPills);
      return;
    }

    // Idle initialization only gates the drag UI. Register the paste with the
    // current store before a send, remount or session switch can overtake it.
    handlePasteAsAttachment(e);
  }, [handlePasteAsAttachment, pastedPillsRef, setPastedPills]);

  const handleExpandPastedPill = useCallback((pillId: string) => {
    // Pills precede the editable text on send. Expand the suffix as a unit
    // so that opening any material never reorders it relative to the others.
    const pills = pastedPillsRef.current;
    const index = pills.findIndex((pill) => pill.id === pillId);
    if (index < 0) return;
    pastedPillsRef.current = pills.slice(0, index);
    setPastedPills(pastedPillsRef.current);
    onInputChange(expandInputWithPills(inputValue, pills.slice(index)));
  }, [inputValue, onInputChange, pastedPillsRef, setPastedPills]);

  const handleRemovePastedPill = useCallback((pillId: string) => {
    const nextPills = pastedPillsRef.current.filter((pill) => pill.id !== pillId);
    pastedPillsRef.current = nextPills;
    setPastedPills(nextPills);
  }, [pastedPillsRef, setPastedPills]);

  const convertLongPasteToAttachment = useCallback(() => {
    if (!longPasteCandidate || !canConvertPastedText([])) return;
    const { text } = longPasteCandidate;
    setLongPasteCandidate(null);

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    processFilesToAttachments([
      new File([text], `pasted_${timestamp}.txt`, { type: 'text/plain' }),
    ]);

    const index = inputValue.indexOf(text);
    if (index >= 0) {
      const nextValue = inputValue.slice(0, index) + inputValue.slice(index + text.length);
      onInputChange(nextValue);
      const textarea = textareaRef.current;
      if (textarea) {
        requestAnimationFrame(() => {
          textarea.setSelectionRange(index, index);
          setComposerCaretPos(index);
        });
      }
    }
  }, [longPasteCandidate, canConvertPastedText, processFilesToAttachments, inputValue, onInputChange, textareaRef, setComposerCaretPos]);

  useEffect(() => {
    if (!longPasteCandidate) return;
    const included = inputValue.includes(longPasteCandidate.text);
    if (included) {
      longPasteArmedRef.current = true;
    } else if (longPasteArmedRef.current) {
      setLongPasteCandidate(null);
    }
  }, [inputValue, longPasteCandidate]);

  useEffect(() => {
    setLongPasteCandidate(null);
  }, [sessionSwitchKey]);

  useEffect(() => {
    attachments.forEach((att) => {
      if (!needsProcessingStatusHydration(att)) return;
      onUpdateAttachment(att.id, {
        status: 'processing',
        processingStatus: { stage: 'pending', percent: 0, readyModes: [], mediaType: 'pdf' },
      });
    });
  }, [attachments, onUpdateAttachment]);

  const syncedStatusRef = useRef<Map<string, { stage: string; percent: number; readyModes: string }>>(new Map());
  const processingAttachmentKey = JSON.stringify(attachments
    .filter((att) => att.status === 'processing' && att.sourceId && getMediaTypeForAttachment(att))
    .map((att) => [att.id, att.sourceId]));
  const pollingCountRef = useRef<Map<string, number>>(new Map());
  const MAX_POLL_COUNT = 150;

  useEffect(() => {
    let timerId: number | null = null;
    let stopped = false;
    let pollingInFlight = false;
    const currentSourceIds = new Set(attachmentsRef.current
      .filter((att) => att.status === 'processing')
      .map((att) => att.sourceId));
    for (const sourceId of pollingCountRef.current.keys()) {
      if (!currentSourceIds.has(sourceId)) pollingCountRef.current.delete(sourceId);
    }

    const scheduleNext = (delayMs: number) => {
      if (stopped) return;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      timerId = window.setTimeout(pollStatuses, delayMs);
    };

    const pollStatuses = async () => {
      if (stopped || pollingInFlight) return;
      const currentAttachments = attachmentsRef.current;
      const processingAttachments = currentAttachments
        .filter((att) => att.status === 'processing' && !!att.sourceId)
        .filter((att) => getMediaTypeForAttachment(att) !== null);
      if (!processingAttachments.length) {
        return;
      }

      const timedOutAttachments: typeof processingAttachments = [];
      const activeFileIds = new Set<string>();

      for (const att of processingAttachments) {
        const sourceId = att.sourceId as string;
        // Before retry is acknowledged the host still reports the previous
        // terminal status. Don't let that stop the new poll cycle.
        if (startingRetries.has(sourceId) || activeFileIds.has(sourceId)) continue;
        const count = (pollingCountRef.current.get(sourceId) || 0) + 1;
        pollingCountRef.current.set(sourceId, count);

        if (count > MAX_POLL_COUNT) {
          timedOutAttachments.push(att);
        } else {
          activeFileIds.add(sourceId);
        }
      }

      for (const att of timedOutAttachments) {
        const sourceId = att.sourceId as string;
        pollingCountRef.current.delete(sourceId);
        logAttachment('poll', 'polling_timeout', {
          attachmentId: att.id,
          sourceId,
          maxPollCount: MAX_POLL_COUNT,
        }, 'warning');
        onUpdateAttachment(att.id, {
          status: 'error',
          error: t('chatV2:inputBar.processingTimeout'),
          processingStatus: {
            stage: 'error',
            percent: 0,
            readyModes: [],
            error: t('chatV2:inputBar.processingTimeout'),
            mediaType: getMediaTypeForAttachment(att) ?? 'image',
          },
        });
      }

      if (activeFileIds.size === 0) {
        if (startingRetries.size) scheduleNext(2000);
        return;
      }

      pollingInFlight = true;
      try {
        const before = usePdfProcessingStore.getState().statusMap;
        const result = await getBatchPdfProcessingStatus([...activeFileIds]);
        if (stopped) return;
        const statuses = result.statuses || {};
        Object.entries(statuses).forEach(([fileId, status]) => {
          if (!activeFileIds.has(fileId) || before.get(fileId) !== usePdfProcessingStore.getState().get(fileId)) return;
          usePdfProcessingStore.getState().update(fileId, {
            stage: status.stage,
            currentPage: status.currentPage,
            totalPages: status.totalPages,
            percent: status.percent ?? 0,
            readyModes: (status.readyModes || []) as Array<'text' | 'ocr' | 'image'>,
            mediaType: status.mediaType === 'pdf' || status.mediaType === 'image' ? status.mediaType : undefined,
            error: status.error,
          });
          if (isTerminalProcessingStage(status.stage)) {
            pollingCountRef.current.delete(fileId);
          }
        });
      } catch {
        // 轮询失败不打断主流程
      } finally {
        pollingInFlight = false;
        scheduleNext(2000);
      }
    };

    void pollStatuses();
    const unlistenVisibility = addTypedEventListener(
      'visibilitychange',
      () => {
        if (!document.hidden) {
          void pollStatuses();
        }
      },
      undefined,
      'document',
    );

    return () => {
      stopped = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      unlistenVisibility();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processingAttachmentKey, sessionId]);

  useEffect(() => {
    const currentAttachments = attachmentsRef.current;
    const syncedStatus = syncedStatusRef.current;

    const currentAttachmentIds = new Set(currentAttachments.map((a) => a.id));
    for (const [attachmentId] of syncedStatus) {
      if (!currentAttachmentIds.has(attachmentId)) {
        syncedStatus.delete(attachmentId);
      }
    }

    currentAttachments.forEach((att) => {
      if (!att.sourceId) return;
      const attMediaType = getMediaTypeForAttachment(att);
      if (!attMediaType) return;
      const isPdf = attMediaType === 'pdf';

      const status = pdfStatusMap.get(att.sourceId);
      if (!status) return;
      // Another composer or the viewer can restart a source after this chip
      // stopped polling. Resume the existing poller if this is now its owner.
      const previousStage = att.processingStatus?.stage;
      const resumed = isTerminalProcessingStage(previousStage) && !isTerminalProcessingStage(status.stage);
      const refreshedPdf = isPdf
        && (previousStage === 'completed_with_issues' || previousStage === 'error' || previousStage === 'cancelled')
        && isTerminalProcessingStage(status.stage)
        && (status.stage !== previousStage || status.error !== att.processingStatus?.error
          || status.readyModes.join(',') !== att.processingStatus?.readyModes?.join(','));
      if (att.status !== 'processing' && !((att.status === 'ready' || att.status === 'error')
        && (resumed || refreshedPdf))) return;

      const lastSynced = syncedStatus.get(att.id);
      const currentStage = status.stage;
      const autoModes = att.autoSelectPdfMode && isPdf && status.readyModes?.length
        ? buildDefaultInjectModes('pdf', { multimodal: multimodalRef.current, readyModes: status.readyModes })
        : undefined;
      const currentPercent = Math.round(status.percent || 0);
      const currentReadyModes = [...(status.readyModes ?? [])].sort().join(',');

      if (!resumed && lastSynced &&
        lastSynced.stage === currentStage &&
        Math.abs(lastSynced.percent - currentPercent) < 5 &&
        lastSynced.readyModes === currentReadyModes &&
        !isTerminalProcessingStage(currentStage)) {
        return;
      }

      syncedStatus.set(att.id, { stage: currentStage, percent: currentPercent, readyModes: currentReadyModes });

      const mediaTypeLabel = isPdf
        ? t('chatV2:inputBar.mediaType.pdf')
        : t('chatV2:inputBar.mediaType.image');

      if (status.stage === 'completed' || status.stage === 'completed_with_issues') {
        syncedStatus.delete(att.id);
        logAttachment('store', 'status_sync_completed', {
          attachmentId: att.id,
          sourceId: att.sourceId,
          mediaType: isPdf ? 'pdf' : 'image',
          readyModes: status.readyModes,
        });
        const unusable = isPdf && status.readyModes.length === 0;
        onUpdateAttachment(att.id, {
          ...(autoModes ? { injectModes: autoModes, autoSelectPdfMode: false } : {}),
          status: unusable ? 'error' : 'ready',
          error: unusable ? status.error || t('chatV2:inputBar.mediaProcessingFailed', { type: mediaTypeLabel }) : undefined,
          processingStatus: {
            stage: status.stage,
            percent: 100,
            readyModes: status.readyModes,
            totalPages: status.totalPages,
            error: status.error,
            mediaType: isPdf ? 'pdf' : 'image',
          },
        });
      } else if (status.stage === 'error' || status.stage === 'cancelled') {
        syncedStatus.delete(att.id);
        const patch = resolveLibraryAttachmentProcessing(attMediaType, status);
        onUpdateAttachment(att.id, {
          ...patch,
          error: patch.error,
          ...(autoModes ? { injectModes: autoModes, autoSelectPdfMode: false } : {}),
        });
      } else {
        logAttachment('store', 'status_sync_progress', {
          attachmentId: att.id,
          sourceId: att.sourceId,
          mediaType: isPdf ? 'pdf' : 'image',
          stage: status.stage,
          percent: Math.round(status.percent || 0),
          readyModes: status.readyModes || [],
        });
        onUpdateAttachment(att.id, {
          ...(resumed ? { status: 'processing' as const, error: undefined } : {}),
          ...(autoModes ? { injectModes: autoModes } : {}),
          processingStatus: {
            stage: status.stage,
            percent: status.percent || 0,
            readyModes: status.readyModes || [],
            mediaType: isPdf ? 'pdf' : 'image',
            currentPage: status.currentPage,
            totalPages: status.totalPages,
          },
        });
      }
    });
  }, [attachmentsRef, pdfStatusMap, onUpdateAttachment, processingAttachmentKey, t]);

  const handleRetryAttachment = useCallback(async (attachment: AttachmentMeta) => {
    const getAttachment = () => (ownerStore?.getState().attachments ?? attachmentsRef.current).find(
      (item) => item.id === attachment.id && item.sourceId === attachment.sourceId,
    );
    const originalAttachment = getAttachment();
    const fileId = attachment.sourceId;
    if (!fileId || !isUploadScopeCurrent() || !originalAttachment || startingRetries.has(fileId)) return;
    const previous = usePdfProcessingStore.getState().get(fileId);
    const currentStage = (previous ?? originalAttachment.processingStatus)?.stage;
    const partial = originalAttachment.status === 'ready'
      && (getMediaTypeForAttachment(originalAttachment) === 'pdf'
        ? currentStage === 'completed_with_issues' || currentStage === 'error' || currentStage === 'cancelled'
        : getMissingInjectModesForAttachment(originalAttachment, previous).length > 0);
    if (!partial && originalAttachment.status !== 'error') return;
    const isCurrentRetry = () => isOwnerAlive() && !!getAttachment();
    const pending = {
      stage: 'pending' as const,
      percent: 0,
      readyModes: previous?.readyModes ?? originalAttachment.processingStatus?.readyModes ?? [],
      mediaType: getMediaTypeForAttachment(originalAttachment) ?? 'image',
    };
    try {
      startingRetries.add(fileId);
      logAttachment('ui', 'retry_processing_start', {
        attachmentId: attachment.id,
        sourceId: fileId,
        mediaType: pending.mediaType,
        previousError: attachment.error,
      });
      // A previous error otherwise outranks all new progress in the shared store.
      usePdfProcessingStore.getState().setFullStatus(fileId, pending);
      onUpdateAttachment(attachment.id, {
        status: 'processing',
        error: undefined,
        processingStatus: pending,
      });
      await retryPdfProcessing(fileId);
      if (!isCurrentRetry() || !isUploadScopeCurrent()) return;
      logAttachment('ui', 'retry_processing_triggered', {
        attachmentId: attachment.id,
        sourceId: fileId,
      }, 'success');
      showGlobalNotification('success', t('chatV2:inputBar.retryStarted'));
    } catch (error) {
      const progress = usePdfProcessingStore.getState();
      // The source outlives the initiating chip. Roll back only our own
      // pending state, even if that chip was removed or its session closed.
      if (progress.get(fileId) !== pending) return;
      if (previous) progress.setFullStatus(fileId, previous);
      else progress.remove(fileId);
      const currentAttachment = getAttachment();
      if (!isCurrentRetry() || (currentAttachment?.status !== 'processing'
        && currentAttachment !== originalAttachment)) return;
      logAttachment('ui', 'retry_processing_failed', {
        attachmentId: attachment.id,
        error: getErrorMessage(error),
      }, 'error');
      const retryErrorMsg = t('chatV2:inputBar.retryFailed', { error: getErrorMessage(error) });
      onUpdateAttachment(attachment.id, {
        status: partial ? 'ready' : 'error',
        error: partial ? originalAttachment.error : retryErrorMsg,
        processingStatus: originalAttachment.processingStatus,
      });
      if (isUploadScopeCurrent()) showGlobalNotification('error', retryErrorMsg);
    } finally {
      startingRetries.delete(fileId);
    }
  }, [attachmentsRef, onUpdateAttachment, t, isUploadScopeCurrent, isOwnerAlive, ownerStore]);

  const handleRetryAttachmentChip = useCallback((attachment: AttachmentMeta) => {
    void handleRetryAttachment(attachment);
  }, [handleRetryAttachment]);

  const handleInjectModesChange = useCallback((attachmentId: string, modes: AttachmentInjectModes) => {
    const attachment = attachmentsRef.current.find((item) => item.id === attachmentId);
    onUpdateAttachment(attachmentId, {
      injectModes: modes,
      ...(attachment?.autoSelectPdfMode ? { autoSelectPdfMode: false } : {}),
    });
  }, [attachmentsRef, onUpdateAttachment]);

  const pendingContextRefIds = useMemo(
    () => (Array.isArray(pendingContextRefs) ? new Set(pendingContextRefs.map((ref) => ref.resourceId)) : null),
    [pendingContextRefs]
  );

  const hasUploadingAttachments = attachments.some((a) => {
    if (a.status === 'uploading' || a.status === 'pending') return true;
    if (pendingContextRefIds !== null && (a.status === 'ready' || a.status === 'processing')) {
      return !a.resourceId || !pendingContextRefIds.has(a.resourceId);
    }
    return false;
  });

  const hasSendableAttachments = useMemo(() => {
    return attachments.some((att) => {
      const mediaType = getMediaTypeForAttachment(att);
      if (!mediaType) return att.status === 'ready';

      const isPdf = mediaType === 'pdf';
      const isImage = mediaType === 'image';
      const selectedModes = getSelectedModes(att, isPdf, isImage);

      if (att.status !== 'ready' && att.status !== 'processing') return false;
      const status = att.sourceId ? (pdfStatusMap.get(att.sourceId) || att.processingStatus) : att.processingStatus;
      if (isCompletedProcessingStage(status?.stage)) {
        return true;
      }
      const readyModes = getEffectiveReadyModes(status, mediaType, att);
      return hasAnyReadyMode(selectedModes, readyModes);
    });
  }, [attachments, pdfStatusMap]);

  const hasProcessingMedia = useMemo(() => {
    return attachments.some((att) => {
      const mediaType = getMediaTypeForAttachment(att);
      if (!mediaType) return false;
      if (att.status === 'uploading' || att.status === 'pending' || att.status === 'error') return false;
      const selectedModes = getSelectedModes(att, mediaType === 'pdf', mediaType === 'image');
      const status = att.sourceId ? (pdfStatusMap.get(att.sourceId) || att.processingStatus) : att.processingStatus;
      if (isCompletedProcessingStage(status?.stage)) return false;
      const readyModes = getEffectiveReadyModes(status, mediaType, att);
      return !hasAnyReadyMode(selectedModes, readyModes);
    });
  }, [attachments, pdfStatusMap]);

  const firstBlockingAttachment = useMemo(() => {
    for (const att of attachments) {
      const mediaType = getMediaTypeForAttachment(att);
      if (!mediaType) continue;
      if (att.status === 'uploading' || att.status === 'pending' || att.status === 'error') continue;
      const selectedModes = getSelectedModes(att, mediaType === 'pdf', mediaType === 'image');
      const status = att.sourceId ? (pdfStatusMap.get(att.sourceId) || att.processingStatus) : att.processingStatus;
      if (isCompletedProcessingStage(status?.stage)) continue;
      const readyModes = getEffectiveReadyModes(status, mediaType, att);
      if (!hasAnyReadyMode(selectedModes, readyModes)) {
        const missingModes = getMissingModes(selectedModes, readyModes);
        return {
          name: att.name,
          missingModes,
          stage: status?.stage,
        };
      }
    }
    return null;
  }, [attachments, pdfStatusMap]);

  const processingIndicatorLabel = useMemo(() => {
    if (!firstBlockingAttachment) return undefined;
    const missingLabel = formatModeList(firstBlockingAttachment.missingModes);
    return missingLabel
      ? t('chatV2:inputBar.processingIndicatorPartial')
      : t('chatV2:inputBar.processingIndicator');
  }, [firstBlockingAttachment, formatModeList, t]);

  return {
    pdfStatusMap,
    formatModeList,
    fileAccept,
    processFilesToAttachments,
    handleCameraChange,
    handleFileSelect,
    isDragging,
    dropZoneProps,
    longPasteCandidate,
    setLongPasteCandidate,
    handleTextareaPaste,
    handleExpandPastedPill,
    handleRemovePastedPill,
    convertLongPasteToAttachment,
    handleRetryAttachmentChip,
    handleInjectModesChange,
    hasUploadingAttachments,
    hasSendableAttachments,
    hasProcessingMedia,
    firstBlockingAttachment,
    processingIndicatorLabel,
    flashcardHintKind,
    flashcardHintDismissed,
    setFlashcardHintDismissed,
    mediaHintKind,
    mediaHintDismissed,
    setMediaHintDismissed,
    hasMindmapAttachment,
    mindmapHintDismissed,
    setMindmapHintDismissed,
  };
}
