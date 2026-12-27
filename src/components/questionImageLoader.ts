import { invoke } from '@tauri-apps/api/core';
import { questionImageKey } from '@/api/questionBankApi';

/** 加载失败哨兵：渲染为错误占位；题目切换回来时会重试（不当作已缓存） */
export const QUESTION_IMAGE_LOAD_ERROR = 'error';

interface QuestionImageRef {
  id: string;
  mime: string;
  hash?: string;
}

interface AttachmentContentResult {
  content: string | null;
  found: boolean;
}

type FetchAttachmentContent = (attachmentId: string, hash?: string) => Promise<AttachmentContentResult>;

const contentHash = /^[0-9a-f]{64}$/i;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;

export const fetchQuestionImageContent: FetchAttachmentContent = async (attachmentId, hash) => {
  // 裁剪图的局部 ID 可跨题重复，单独使用 ID 可能读到另一题的配图。
  const verifiedHash = hash && contentHash.test(hash) ? hash : undefined;
  if (attachmentId.startsWith('img_') && !verifiedHash) return { found: false, content: null };
  const read = (expectedImageHash?: string) => invoke<AttachmentContentResult>('vfs_get_attachment_content', {
    attachmentId,
    ...(expectedImageHash ? { expectedImageHash } : { maxBytes: MAX_IMAGE_BYTES }),
  });
  const result = await read(verifiedHash);
  if (result.found || hash || !/^(att|file)_/.test(attachmentId)) return result;

  // 旧附件可能只保留内容指纹，文件路径已失效。仅用同一附件的指纹恢复无版本引用。
  const attachment = await invoke<{ id: string; contentHash?: string } | null>(
    'vfs_get_attachment', { attachmentId },
  );
  return attachment?.id === attachmentId && attachment.contentHash && contentHash.test(attachment.contentHash)
    ? read(attachment.contentHash)
    : result;
};

/**
 * 按题目 images_json 批量取图，默认以 ID 索引。需要区分同一 ID 的多个版本时以完整引用索引。
 *
 * 每张图都会得到结果：取不到（found=false）或调用被拒绝（如 ID 无法解析）
 * 一律记为 QUESTION_IMAGE_LOAD_ERROR，避免占位永远停在加载动画（#465）。
 */
export async function loadQuestionImageUrls(
  images: readonly QuestionImageRef[],
  fetchContent: FetchAttachmentContent = fetchQuestionImageContent,
  keyBy: 'id' | 'version' = 'id',
): Promise<Record<string, string>> {
  const results = await Promise.allSettled(
    images.map(async (img) => {
      const result = await fetchContent(img.id, img.hash);
      return result.found && result.content
        ? `data:${img.mime};base64,${result.content}`
        : QUESTION_IMAGE_LOAD_ERROR;
    }),
  );
  const urls: Record<string, string> = {};
  results.forEach((result, index) => {
    const image = images[index];
    const key = keyBy === 'version' ? questionImageKey(image) : image.id;
    urls[key] = result.status === 'fulfilled' ? result.value : QUESTION_IMAGE_LOAD_ERROR;
  });
  return urls;
}
