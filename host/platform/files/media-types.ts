/** Containers recognized by name alone. A .ts suffix can also denote source code. */
const audio = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  m4b: 'audio/mp4',
  flac: 'audio/flac',
  aac: 'audio/aac',
  opus: 'audio/opus',
  wma: 'audio/x-ms-wma',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
  caf: 'audio/x-caf',
  weba: 'audio/webm',
  mka: 'audio/x-matroska',
};
const video = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  ogv: 'video/ogg',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  '3gp': 'video/3gpp',
  mts: 'video/mp2t',
  m2ts: 'video/mp2t',
};

export const AUDIO_EXTENSIONS: readonly string[] = Object.keys(audio);
export const VIDEO_EXTENSIONS: readonly string[] = Object.keys(video);
export const MEDIA_MIME: Readonly<Record<string, string>> = Object.freeze({ ...audio, ...video });
