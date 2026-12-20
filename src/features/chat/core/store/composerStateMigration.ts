import {
  COMPOSER_PANEL_KEYS,
  createDefaultPanelStates,
  type AttachmentMeta,
  type PanelStates,
} from '../types/common';
import type { ContextRef } from '../../context/types';
import type { Resource } from '../../resources/types';

export interface RestoredComposerState {
  inputValue: string;
  panelStates: PanelStates;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The persisted draft owns refs, not upload or blob state. Show its files even while VFS loads. */
export function restoreDraftFiles(refs: ContextRef[], liveAttachments: AttachmentMeta[]) {
  const attachments = [...liveAttachments];
  const represented = new Set(attachments.map((item) => item.resourceId));
  const loading = new Map<ContextRef, AttachmentMeta>();
  for (const ref of refs) {
    if (ref.autoLoaded || ref.isSticky || represented.has(ref.resourceId)) continue;
    if (ref.typeId !== 'file' && ref.typeId !== 'image' && ref.typeId !== 'textbook') continue;
    // Legacy refs with no filename keep a removable, localized context chip.
    if (typeof ref.displayName !== 'string' || !ref.displayName.trim()) continue;
    const attachment: AttachmentMeta = {
      id: `draft-${ref.resourceId}`,
      name: ref.displayName,
      type: ref.typeId === 'image' ? 'image' : 'document',
      mimeType: ref.typeId === 'textbook' ? 'application/pdf' : 'application/octet-stream',
      size: 0,
      status: 'pending',
      resourceId: ref.resourceId,
      injectModes: ref.injectModes,
    };
    attachments.push(attachment);
    represented.add(ref.resourceId);
    loading.set(ref, attachment);
  }
  return { attachments, loading };
}

export async function resolveDraftFile(
  attachment: AttachmentMeta,
  resource: Resource,
): Promise<AttachmentMeta> {
  const { metadata, sourceId } = resource;
  const file: AttachmentMeta = {
    ...attachment,
    sourceId,
    mimeType: metadata?.mimeType || attachment.mimeType,
    size: metadata?.size ?? 0,
    status: 'ready',
  };
  const { fetchLibraryAttachmentProcessing } = await import('../../components/input-bar/libraryAttachmentProcessing');
  return { ...file, ...await fetchLibraryAttachmentProcessing(file) };
}

/**
 * Normalize the persisted InputBar state before split Composer components see
 * it. v0.9.44 payloads may omit current keys and still contain retired
 * rag/search/learn keys; malformed imports can also violate the TS-only shape.
 */
export function normalizeRestoredComposerState(state: unknown): RestoredComposerState {
  const record = isRecord(state) ? state : {};
  const persistedPanels = isRecord(record.panelStates) ? record.panelStates : {};
  const panelStates = createDefaultPanelStates();

  COMPOSER_PANEL_KEYS.forEach((panel) => {
    // 附件面板是随「添加附件」临时弹出的浮层：附件随消息发出后待发送区为空，
    // 恢复成打开只会得到一个压在对话上的空「附件 (0)」
    if (panel === 'attachment') return;
    if (typeof persistedPanels[panel] === 'boolean') {
      panelStates[panel] = persistedPanels[panel];
    }
  });

  return {
    inputValue: typeof record.inputValue === 'string' ? record.inputValue : '',
    panelStates,
  };
}
