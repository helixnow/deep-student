import type { TranscriptExportFormat, TranscriptSegment } from './mediaTranscriptApi';
import { formatSrtTime } from './subtitleUploadParser';
import { formatVttTimestamp, sanitizeCueText } from './transcriptVtt';

export function formatTranscriptForWebExport(
  segments: readonly TranscriptSegment[],
  format: TranscriptExportFormat,
): string {
  const done = segments.filter((seg) => seg.status === 'done' && seg.text.trim().length > 0);
  if (format === 'txt') {
    return done.map((seg) => seg.text.trim()).join('\n');
  }
  if (format === 'vtt') {
    const body = done
      .map((seg) => `${formatVttTimestamp(seg.startMs)} --> ${formatVttTimestamp(Math.max(seg.endMs, seg.startMs + 1))}\n${sanitizeCueText(seg.text)}`)
      .join('\n\n');
    return `WEBVTT\n\n${body}\n`;
  }
  return done
    .map((seg, idx) => `${idx + 1}\n${formatSrtTime(seg.startMs)} --> ${formatSrtTime(Math.max(seg.endMs, seg.startMs + 1))}\n${seg.text.trim()}`)
    .join('\n\n');
}
