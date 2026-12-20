/** 同一次 Android 分享重试时复用笔记和图片目录。UUID 格式仍由宿主校验。 */
export function incomingShareNoteId(shareId: string): string {
  return 'note_' + shareId.toLowerCase().replaceAll('-', '');
}
