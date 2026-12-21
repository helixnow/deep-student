/**
 * 附件 Blob URL 释放工具
 *
 * store 中所有「直接把 attachments 置空」的路径（发送、会话重置、会话恢复）
 * 必须先释放 blob: 预览 URL，否则每次带附件发送都会永久泄漏
 * 一个持有完整文件字节的 Blob（P1 内存泄漏修复）。
 *
 * clearAttachments() action 已自带释放逻辑；本工具供绕过该 action 的
 * set({ attachments: [] }) 调用点复用。
 */

import type { ContextRef } from '../../context/types';
import type { AttachmentMeta } from '../types/common';
import type { ChatStore } from '../types/store';

interface AttachmentWithPreview {
  previewUrl?: string;
}

export function revokeAttachmentBlobUrls(attachments: readonly AttachmentWithPreview[]): void {
  for (const attachment of attachments) {
    if (attachment.previewUrl?.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(attachment.previewUrl);
      } catch {
        // 非浏览器环境（测试）或重复释放：忽略
      }
    }
  }
}

// A processing failure can leave a VFS ref on the composer for retry. It must
// not travel with a submission that explicitly excluded that file.
export function submittedRefs(current: AttachmentMeta[], submitted: AttachmentMeta[], refs: ContextRef[]): ContextRef[] {
  const excluded = new Set(current.filter(file => file.status === 'error').map(file => file.resourceId));
  if (!excluded.size) return refs;
  for (const file of submitted) excluded.delete(file.resourceId);
  return refs.filter(ref => ref.isSticky || !excluded.has(ref.resourceId));
}

type DraftContext = Pick<ChatStore, 'attachments' | 'pendingContextRefs' | 'pendingContextRefsDirty'>;

/** Keep edits made during a send, even when the new file or reference has the same name or ID. */
export function consumeSubmittedContext(current: DraftContext, submitted: Pick<DraftContext, 'attachments' | 'pendingContextRefs'>) {
  revokeAttachmentBlobUrls(current.attachments.filter(item => submitted.attachments.includes(item)));
  return {
    attachments: current.attachments.filter(item => !submitted.attachments.includes(item)),
    pendingContextRefs: current.pendingContextRefs.filter(ref => ref.isSticky || !submitted.pendingContextRefs.includes(ref)),
    pendingContextRefsDirty: current.pendingContextRefs !== submitted.pendingContextRefs && current.pendingContextRefsDirty,
  };
}
