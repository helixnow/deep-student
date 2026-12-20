/**
 * Granola / Goodnotes-style lecture audio timeline synchronization, cognitive pre-roll
 * seek math, paragraph-level timestamp mapping, and dual-stream outline synthesis prompt builder.
 */

import { buildMediaRefHref } from '@/components/crepe/plugins/mediaRef/protocol';
import i18n from '@/i18n';

const DIRECT_MEDIA_MARKER_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** Default cognitive encoding lag pre-roll in milliseconds (4 seconds). */
export const DEFAULT_LECTURE_PREROLL_MS = 4000;

export type LectureTimelineStatus = 'idle' | 'recording' | 'paused' | 'stopped';

export interface LectureParagraphAnchor {
  /** Stable block ID or normalized line key */
  blockKey: string;
  /** Elapsed recording time (ms) when the student began typing this paragraph */
  firstKeystrokeElapsedMs: number;
  /** Pre-roll compensated playback seek position in whole seconds */
  seekSeconds: number;
  /** Human-readable `mm:ss` or `hh:mm:ss` label */
  formattedTime: string;
  /** Snapshot preview of the student's outline text */
  linePreview: string;
}

export interface LectureConfusedSpot {
  id: string;
  createdElapsedMs: number;
  seekSeconds: number;
  formattedTime: string;
  label: string;
  contextSnippet?: string;
}

export interface LectureRecordingResult {
  sessionId: string;
  audioBlob: Blob | null;
  mimeType: string;
  durationMs: number;
  paragraphAnchors: LectureParagraphAnchor[];
  confusedSpots: LectureConfusedSpot[];
}

export interface BuildLectureSynthesisPromptInput {
  roughOutlineMarkdown: string;
  transcriptText?: string;
  courseTitle?: string;
  audioAssetId?: string;
  durationSeconds?: number;
  confusedSpots?: readonly LectureConfusedSpot[];
  paragraphAnchors?: readonly LectureParagraphAnchor[];
}

/**
 * Computes pre-roll compensated playback seek seconds:
 * t_seek = max(0, floor((firstKeystrokeElapsedMs - preRollMs) / 1000))
 */
export function computeLectureSeekSeconds(
  firstKeystrokeElapsedMs: number,
  preRollMs: number = DEFAULT_LECTURE_PREROLL_MS,
): number {
  if (!Number.isFinite(firstKeystrokeElapsedMs) || firstKeystrokeElapsedMs <= 0) {
    return 0;
  }
  const effectivePreRoll =
    Number.isFinite(preRollMs) && preRollMs >= 0 ? preRollMs : DEFAULT_LECTURE_PREROLL_MS;
  return Math.max(0, Math.floor((firstKeystrokeElapsedMs - effectivePreRoll) / 1000));
}

/**
 * Formats non-negative seconds as `mm:ss` (under 1 hour) or `hh:mm:ss` (1 hour+).
 */
export function formatLectureTimestamp(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

function parseLectureTimestampSeconds(formatted: string): number {
  const parts = formatted.trim().split(':').map((part) => Number.parseInt(part, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 3) {
    return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  }
  if (parts.length === 2) {
    return parts[0]! * 60 + parts[1]!;
  }
  return 0;
}

/**
 * Strips any temporary `mediaref://pending-lecture-audio` dead links so unpersisted
 * placeholders can never leak into formal note Markdown.
 */
export function stripPendingLectureMediaRefs(markdown: string): string {
  if (!markdown || !markdown.includes('pending-lecture-audio')) {
    return markdown;
  }
  return markdown
    .replace(/\[([^\]\r\n]+)\]\(mediaref:\/\/pending-lecture-audio(?:\?t=\d+)?\)/g, '[$1]')
    .replace(/mediaref:\/\/pending-lecture-audio(?:\?t=\d+)?/g, '');
}

function lectureMarkerText(timeText: string, label?: string): string {
  const text = label?.trim();
  if (!text || text.startsWith(timeText)) return text || timeText;
  return `${timeText} · ${text}`;
}

/**
 * Builds a timestamp marker or clickable `mediaref://` link for a lecture moment.
 * When `audioAssetId` is not yet persisted, emits a clean plain-text `[mm:ss · label]`
 * marker rather than a `mediaref://pending-lecture-audio` dead link; once the audio
 * asset is saved, `bindPendingLectureMediaRefs` upgrades it to a live `mediaref://` href.
 */
export function buildLectureTimestampMarkdownLink(options: {
  seconds: number;
  audioAssetId?: string;
  label?: string;
}): string {
  const safeSec = Math.max(0, Math.floor(options.seconds));
  const linkLabel = lectureMarkerText(formatLectureTimestamp(safeSec), options.label);
  const cleanAssetId = options.audioAssetId?.trim() ?? '';
  if (!cleanAssetId) {
    return `[${linkLabel}]`;
  }
  return `[${linkLabel}](${buildMediaRefHref(cleanAssetId, safeSec)})`;
}

/**
 * Upgrades live plain-text `[mm:ss · label]` confused-spot markers (and any legacy
 * `mediaref://pending-lecture-audio?t=...` placeholders) to the persisted `audioAssetId`
 * once `NotesAPI.saveAsset` confirms persistence.
 */
export function bindPendingLectureMediaRefs(
  markdown: string,
  audioAssetId: string,
  confusedSpots?: readonly LectureConfusedSpot[],
): string {
  const cleanId = audioAssetId.trim();
  if (!cleanId) {
    return stripPendingLectureMediaRefs(markdown);
  }

  let next = markdown;
  if (next.includes('mediaref://pending-lecture-audio')) {
    next = next.replace(
      /mediaref:\/\/pending-lecture-audio(\?t=\d+)/g,
      `mediaref://${encodeURIComponent(cleanId)}$1`,
    );
  }

  // A spot can carry either its short label or the complete timestamped marker.
  // Pair the displayed text with its own pre-roll seek time, even within one second.
  const seekByMarker = new Map<string, number>();
  for (const spot of confusedSpots ?? []) {
    const marker = lectureMarkerText(spot.formattedTime, spot.label);
    if (!seekByMarker.has(marker)) {
      seekByMarker.set(marker, Math.max(0, Math.floor(spot.seekSeconds)));
    }
  }

  // Milkdown escapes the opening bracket of a plain-text marker on serialization.
  // Leave pre-existing links and unrelated timestamps alone when saving another lecture.
  next = next.replace(
    /\\?\[(\d{2}:\d{2}(?::\d{2})?)\s*·\s*([^\]\r\n]+?)\\?\](?!\\?\()/g,
    (full, timeText: string, restLabel: string) => {
      const marker = `${timeText} · ${restLabel.trim()}`;
      const seekSec = seekByMarker.get(marker);
      if (confusedSpots && seekSec === undefined) return full;
      return `[${marker}](${buildMediaRefHref(cleanId, seekSec ?? parseLectureTimestampSeconds(timeText))})`;
    },
  );

  return next;
}

export interface LectureTimelineTracker {
  readonly sessionId: string;
  getStatus: () => LectureTimelineStatus;
  start: (nowMs?: number) => void;
  pause: (nowMs?: number) => void;
  resume: (nowMs?: number) => void;
  stop: (nowMs?: number) => number;
  getElapsedMs: (nowMs?: number) => number;
  recordParagraphActivity: (input: {
    blockKey: string;
    linePreview: string;
    nowMs?: number;
  }) => LectureParagraphAnchor | null;
  trackMarkdownDiff: (
    prevMarkdown: string,
    nextMarkdown: string,
    nowMs?: number,
  ) => LectureParagraphAnchor[];
  markConfusedSpot: (options?: {
    label?: string;
    contextSnippet?: string;
    nowMs?: number;
  }) => LectureConfusedSpot | null;
  getParagraphAnchors: () => LectureParagraphAnchor[];
  getConfusedSpots: () => LectureConfusedSpot[];
}

/**
 * Stateful timeline tracker for a single lecture recording session.
 * Accurately subtracts paused intervals and preserves each paragraph's initial
 * encoding timestamp when the student returns later to fix typos.
 */
export function createLectureTimelineTracker(options?: {
  sessionId?: string;
  preRollMs?: number;
}): LectureTimelineTracker {
  const sessionId = options?.sessionId ?? `lec_${Date.now().toString(36)}`;
  const preRollMs = options?.preRollMs ?? DEFAULT_LECTURE_PREROLL_MS;

  let status: LectureTimelineStatus = 'idle';
  let startedAtMs = 0;
  let accumulatedMs = 0;
  let spotSeq = 0;

  const anchorsByKey = new Map<string, LectureParagraphAnchor>();
  const confusedSpots: LectureConfusedSpot[] = [];

  const nowOrDefault = (nowMs?: number): number =>
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();

  const getElapsedMs = (nowMs?: number): number => {
    const current = nowOrDefault(nowMs);
    if (status === 'recording') {
      return Math.max(0, accumulatedMs + Math.max(0, current - startedAtMs));
    }
    return Math.max(0, accumulatedMs);
  };

  const recordParagraphActivity: LectureTimelineTracker['recordParagraphActivity'] = ({
    blockKey,
    linePreview,
    nowMs,
  }) => {
    if (status !== 'recording' && status !== 'paused') return null;
    const cleanKey = blockKey.trim();
    const cleanPreview = stripPendingLectureMediaRefs(linePreview).trim();
    if (!cleanKey || !cleanPreview) return null;

    const existing = anchorsByKey.get(cleanKey);
    if (existing) {
      // Update text preview while preserving original first-keystroke lecture timestamp
      existing.linePreview = cleanPreview.slice(0, 160);
      return existing;
    }

    const elapsedMs = getElapsedMs(nowMs);
    const seekSeconds = computeLectureSeekSeconds(elapsedMs, preRollMs);
    const anchor: LectureParagraphAnchor = {
      blockKey: cleanKey,
      firstKeystrokeElapsedMs: elapsedMs,
      seekSeconds,
      formattedTime: formatLectureTimestamp(seekSeconds),
      linePreview: cleanPreview.slice(0, 160),
    };
    anchorsByKey.set(cleanKey, anchor);
    return anchor;
  };

  const trackMarkdownDiff: LectureTimelineTracker['trackMarkdownDiff'] = (
    prevMarkdown,
    nextMarkdown,
    nowMs,
  ) => {
    if (status !== 'recording' && status !== 'paused') return [];
    const prevLines = new Set(
      prevMarkdown
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );

    const created: LectureParagraphAnchor[] = [];
    const nextLines = nextMarkdown.split(/\r?\n/);
    for (let i = 0; i < nextLines.length; i += 1) {
      const trimmed = nextLines[i]!.trim();
      if (!trimmed || trimmed.startsWith('<!--') || prevLines.has(trimmed)) continue;
      const key = `line:${i}:${trimmed.slice(0, 32)}`;
      const recorded = recordParagraphActivity({
        blockKey: key,
        linePreview: trimmed,
        nowMs,
      });
      if (recorded) created.push(recorded);
    }
    return created;
  };

  const markConfusedSpot: LectureTimelineTracker['markConfusedSpot'] = (spotOptions) => {
    if (status !== 'recording' && status !== 'paused') return null;
    const elapsedMs = getElapsedMs(spotOptions?.nowMs);
    const seekSeconds = computeLectureSeekSeconds(elapsedMs, preRollMs);
    spotSeq += 1;
    const defaultSpotLabel = i18n.t('notes:lectureRecorder.confusedSpotLabel', {
      defaultValue: '此处待复盘',
    });
    const spot: LectureConfusedSpot = {
      id: `${sessionId}_spot_${spotSeq}`,
      createdElapsedMs: elapsedMs,
      seekSeconds,
      formattedTime: formatLectureTimestamp(seekSeconds),
      label: spotOptions?.label?.trim() || defaultSpotLabel,
      ...(spotOptions?.contextSnippet?.trim()
        ? { contextSnippet: spotOptions.contextSnippet.trim().slice(0, 180) }
        : {}),
    };
    confusedSpots.push(spot);
    return spot;
  };

  return {
    sessionId,
    getStatus: () => status,
    start: (nowMs) => {
      if (status === 'recording') return;
      startedAtMs = nowOrDefault(nowMs);
      accumulatedMs = 0;
      status = 'recording';
    },
    pause: (nowMs) => {
      if (status !== 'recording') return;
      accumulatedMs = getElapsedMs(nowMs);
      status = 'paused';
    },
    resume: (nowMs) => {
      if (status !== 'paused') return;
      startedAtMs = nowOrDefault(nowMs);
      status = 'recording';
    },
    stop: (nowMs) => {
      const finalMs = getElapsedMs(nowMs);
      accumulatedMs = finalMs;
      status = 'stopped';
      return finalMs;
    },
    getElapsedMs,
    recordParagraphActivity,
    trackMarkdownDiff,
    markConfusedSpot,
    getParagraphAnchors: () => Array.from(anchorsByKey.values()),
    getConfusedSpots: () => [...confusedSpots],
  };
}

/**
 * Builds a Granola-style dual-stream lecture synthesis prompt:
 * treats the student's typed rough outline as the high-priority structural skeleton,
 * expands missing derivations/definitions from the transcript, and attaches clickable
 * source audio timestamp anchors (`[媒体@id:mm:ss]`) to every supplemented point.
 */
export function buildLectureSynthesisPrompt(input: BuildLectureSynthesisPromptInput): string {
  const outline = input.roughOutlineMarkdown.trim();
  const transcript = (input.transcriptText ?? '').trim();
  const hasTranscript = transcript.length > 0;
  const resolvedCourseTitle =
    input.courseTitle?.trim() ||
    i18n.t('notes:lectureRecorder.synthesis.defaultCourseTitle', {
      defaultValue: '课堂听讲笔记',
    });
  const courseHeader = i18n.t('notes:lectureRecorder.synthesis.courseHeader', {
    title: resolvedCourseTitle,
    defaultValue: `所属课程/主题：${resolvedCourseTitle}`,
  });

  const cleanAssetId = input.audioAssetId?.trim() ?? '';
  const archivedLine =
    cleanAssetId && (input.durationSeconds ?? 0) > 0
      ? i18n.t('notes:lectureRecorder.synthesis.archivedAudioNote', {
          assetId: cleanAssetId,
          seconds: Math.max(1, Math.round(input.durationSeconds!)),
          defaultValue: `已归档课堂录音文件：${cleanAssetId}（录制时长约 ${Math.max(1, Math.round(input.durationSeconds!))} 秒）`,
        })
      : '';

  let anchorRule: string;
  if (cleanAssetId && DIRECT_MEDIA_MARKER_ID_RE.test(cleanAssetId)) {
    anchorRule = i18n.t('notes:lectureRecorder.synthesis.anchorRuleMarker', {
      assetId: cleanAssetId,
      defaultValue: `凡从课堂原声转写中补全的关键定理、推导步骤或例题结论，必须在句末附上精确可回跳的原声锚点，严格使用格式 \`[媒体@${cleanAssetId}:mm:ss]\`（例如 \`[媒体@${cleanAssetId}:12:34]\`）。`,
    });
  } else if (cleanAssetId) {
    const hrefPrefix = buildMediaRefHref(cleanAssetId, 0).replace(/\?t=0$/, '');
    anchorRule = i18n.t('notes:lectureRecorder.synthesis.anchorRuleHref', {
      hrefPrefix,
      defaultValue: `凡结合课堂录音时间点整理的关键定理、推导步骤或困惑点解析，请在句末附上可点击回跳的原声链接，严格使用格式 \`[mm:ss](${hrefPrefix}?t=秒数)\`（例如 \`[01:24](${hrefPrefix}?t=84)\`）。`,
    });
  } else {
    anchorRule = i18n.t('notes:lectureRecorder.synthesis.anchorRulePlain', {
      defaultValue: '凡对应特定课堂时间点的关键结论或困惑点解析，请在句末保留对应时间点标记 `[mm:ss]`。',
    });
  }

  const anchorTableLines =
    input.paragraphAnchors && input.paragraphAnchors.length > 0
      ? [
          i18n.t('notes:lectureRecorder.synthesis.anchorTableHeader', {
            defaultValue: '【学生敲字时间轴对齐索引（已扣除 4 秒听课编码滞后）】',
          }),
          ...input.paragraphAnchors.map(
            (a) => `- [${a.formattedTime}] ${a.linePreview}`,
          ),
        ].join('\n')
      : '';

  const confusedLines =
    input.confusedSpots && input.confusedSpots.length > 0
      ? [
          i18n.t('notes:lectureRecorder.synthesis.confusedHeader', {
            defaultValue: '【学生课堂实时标记的困惑点】',
          }),
          ...input.confusedSpots.map((spot) =>
            spot.contextSnippet
              ? i18n.t('notes:lectureRecorder.synthesis.confusedWithContext', {
                  time: spot.formattedTime,
                  label: spot.label,
                  context: spot.contextSnippet,
                  defaultValue: `- [${spot.formattedTime}] ${spot.label}（上下文：${spot.contextSnippet}）`,
                })
              : `- [${spot.formattedTime}] ${spot.label}`,
          ),
        ].join('\n')
      : '';

  const introLine = hasTranscript
    ? i18n.t('notes:lectureRecorder.synthesis.dualStreamIntro', {
        defaultValue: '你正在协助大学生将「课堂手敲提纲」与「课堂录音转写稿」融合整理为结构严密的复习笔记。',
      })
    : i18n.t('notes:lectureRecorder.synthesis.outlineOnlyIntro', {
        defaultValue:
          '你正在协助大学生基于「课堂手敲提纲」与「课堂实时困惑打点」整理结构严密的课后复习笔记（当前未提供逐字语音转写文本）。',
      });

  const expandRule = hasTranscript
    ? i18n.t('notes:lectureRecorder.synthesis.ruleTranscriptExpand', {
        defaultValue:
          '2. 利用「课堂录音转写稿」补全学生因听课来不及敲完的公式推导跳步、前提假设、边界反例与老师反复强调的考点。',
      })
    : i18n.t('notes:lectureRecorder.synthesis.ruleOutlineHonestExpand', {
        defaultValue:
          '2. 当前没有语音逐字转写稿：严禁凭空编造老师未讲过的原话引述或虚假课堂案例；仅围绕手敲提纲中的学科概念、公式上下文与标记的困惑点补充标准定理前提与推导说明，不确定处请明确标注待回听核对。',
      });

  const outlineHeader = i18n.t('notes:lectureRecorder.synthesis.outlineHeader', {
    defaultValue: '【学生课堂手敲提纲】',
  });
  const emptyOutline = i18n.t('notes:lectureRecorder.synthesis.emptyOutline', {
    defaultValue: '（本节课未手敲提纲，请围绕课程主题与困惑点梳理复习提纲框架）',
  });
  const transcriptHeader = i18n.t('notes:lectureRecorder.synthesis.transcriptHeader', {
    defaultValue: '【课堂录音转写稿】',
  });

  return [
    introLine,
    courseHeader,
    archivedLine,
    [
      i18n.t('notes:lectureRecorder.synthesis.rulesHeader', { defaultValue: '【整理准则】' }),
      i18n.t('notes:lectureRecorder.synthesis.ruleSkeleton', {
        defaultValue:
          '1. 以学生的「课堂手敲提纲」为最高优先级的章节骨架与个人思考主线，保留学生原有的标题层级、重点排序与个人批注，严禁推翻重写成空泛摘要。',
      }),
      expandRule,
      `3. ${anchorRule}`,
      i18n.t('notes:lectureRecorder.synthesis.ruleFormatting', {
        defaultValue: '4. 过滤口头禅与寒暄闲聊；数学与物理表达式统一规范为标准 LaTeX。',
      }),
    ].join('\n'),
    anchorTableLines,
    confusedLines,
    `${outlineHeader}\n${outline || emptyOutline}`,
    ...(hasTranscript ? [`${transcriptHeader}\n${transcript}`] : []),
  ]
    .filter((block) => block.length > 0)
    .join('\n\n');
}
