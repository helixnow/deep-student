const EXTENSION_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml',
  heic: 'image/heic', heif: 'image/heif',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.sheet',
  xls: 'application/vnd.ms-excel',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  json: 'application/json', xml: 'application/xml',
  html: 'text/html', htm: 'text/html',
  epub: 'application/epub+zip', rtf: 'application/rtf',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  m4a: 'audio/mp4', m4b: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
  opus: 'audio/opus', wma: 'audio/x-ms-wma', aiff: 'audio/aiff', aif: 'audio/aiff',
  caf: 'audio/x-caf', weba: 'audio/webm',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv', '3gp': 'video/3gpp',
};

/** 按文件名扩展名推断 MIME（未知扩展名返回 undefined） */
export function mimeTypeFromFileName(name: string | null | undefined): string | undefined {
  const match = /\.([a-z0-9]+)$/i.exec(name ?? '');
  return match ? EXTENSION_TO_MIME[match[1].toLowerCase()] : undefined;
}

/** Only infer the type when the browser didn't give us a specific one. */
export function resolveFileMimeType(name: string, providedType?: string): string {
  const type = providedType?.trim() ?? '';
  const normalized = type.toLowerCase();
  if (normalized && normalized !== 'application/octet-stream' && normalized !== 'binary/octet-stream') {
    return type;
  }
  return mimeTypeFromFileName(name) ?? (type || 'application/octet-stream');
}
