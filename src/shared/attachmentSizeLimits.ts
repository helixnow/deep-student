/** File and image caps shared by attachment uploads and library import. */
export const ATTACHMENT_MAX_SIZE = 200 * 1024 * 1024;
export const ATTACHMENT_IMAGE_MAX_SIZE = 50 * 1024 * 1024;
export const ATTACHMENT_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif'];

export function getAttachmentSizeLimit(isImage: boolean): number {
  return isImage ? ATTACHMENT_IMAGE_MAX_SIZE : ATTACHMENT_MAX_SIZE;
}

export function isAttachmentImageName(fileName: string): boolean {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  return ATTACHMENT_IMAGE_EXTENSIONS.includes(ext);
}

export function getAttachmentSizeLimitForFile(
  fileName: string,
  maxFileSize: number = ATTACHMENT_MAX_SIZE,
): number {
  return isAttachmentImageName(fileName)
    ? Math.min(maxFileSize, ATTACHMENT_IMAGE_MAX_SIZE)
    : maxFileSize;
}
