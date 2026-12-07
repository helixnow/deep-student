/**
 * Chat V2 - 工具输出展示组件
 *
 * 用于展示 MCP 工具调用的输出结果
 * 支持多种输出格式（JSON、文本、图片、表格等），遵循单外框原则（去内层套娃框与 CustomScrollArea）
 */

import React, { useMemo, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import { CheckCircle, FileJs, FileText, Globe, Table, Image as ImageIcon, Copy, Check, MagnifyingGlassPlus } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog } from '@/components/ui/DsDialog';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { getErrorMessage } from '@/utils/errorUtils';
import { getReadableToolName } from '@/features/chat/utils/toolDisplayName';
import { builtinToolSkills } from '@/features/chat/skills/builtin-tools';
import { BrowserHandoffCard, extractBrowserHandoffData } from './BrowserHandoffCard';

// ============================================================================
// 类型定义
// ============================================================================

export interface ToolOutputViewProps {
  /** 工具输出结果 */
  output: unknown;
  /** 自定义类名 */
  className?: string;
}

type OutputType = 'json' | 'text' | 'table' | 'image' | 'unknown';

interface LoadSkillsSummaryData {
  loadedSkillIds: string[];
  loadedToolNames: string[];
  loadedTools: Array<{
    name: string;
    skillId: string;
  }>;
  message?: string;
}

const BUILTIN_TOOL_SKILL_IDS = new Set(builtinToolSkills.map((skill) => skill.id));

function unwrapLoadSkillsPayload(output: unknown): Record<string, unknown> | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    return null;
  }

  const data = output as Record<string, unknown>;
  if (data.result && typeof data.result === 'object' && !Array.isArray(data.result)) {
    return data.result as Record<string, unknown>;
  }

  return data;
}

function resolveTranslationLabel(translated: string, fallbackKey: string, fallbackValue: string): string {
  if (!translated || translated === fallbackKey || translated === `skills:${fallbackKey}`) {
    return fallbackValue;
  }

  return translated;
}

// ============================================================================
// 输出类型检测
// ============================================================================

function detectOutputType(output: unknown): OutputType {
  if (output === null || output === undefined) {
    return 'unknown';
  }

  if (typeof output === 'string') {
    if (
      output.startsWith('data:image/') ||
      /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(output)
    ) {
      return 'image';
    }
    return 'text';
  }

  if (Array.isArray(output)) {
    if (output.length > 0 && typeof output[0] === 'object' && output[0] !== null) {
      return 'table';
    }
    return 'json';
  }

  if (typeof output === 'object') {
    const obj = output as Record<string, unknown>;
    if (obj.image || obj.imageUrl || obj.url) {
      const imageValue = obj.image || obj.imageUrl || obj.url;
      if (
        typeof imageValue === 'string' &&
        (imageValue.startsWith('data:image/') ||
          /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(imageValue))
      ) {
        return 'image';
      }
    }
    return 'json';
  }

  return 'text';
}

function extractLoadSkillsSummary(output: unknown): LoadSkillsSummaryData | null {
  const data = unwrapLoadSkillsPayload(output);
  if (!data) return null;

  const loadedSkillIds = Array.isArray(data.loaded_skill_ids)
    ? data.loaded_skill_ids.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const loadedToolNames = Array.isArray(data.loaded_tool_names)
    ? data.loaded_tool_names.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const loadedTools = Array.isArray(data.loaded_tools)
    ? data.loaded_tools.flatMap((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const record = item as Record<string, unknown>;
        const name = typeof record.name === 'string' ? record.name.trim() : '';
        const skillIdValue = record.skill_id ?? record.skillId;
        const skillId = typeof skillIdValue === 'string' ? skillIdValue.trim() : '';
        return name && skillId ? [{ name, skillId }] : [];
      })
    : [];
  const message = typeof data.message === 'string' ? data.message : undefined;

  if (
    loadedSkillIds.length === 0
    && loadedToolNames.length === 0
    && loadedTools.length === 0
    && !message
  ) {
    return null;
  }

  return {
    loadedSkillIds,
    loadedToolNames,
    loadedTools,
    message,
  };
}

// ============================================================================
// 子组件
// ============================================================================

const JSON_OUTPUT_MAX_CHARS = 50_000;
const JSON_COLLAPSE_LINES = 10;

const JsonOutput: React.FC<{ data: unknown }> = ({ data }) => {
  const { t } = useTranslation('chatV2');
  const [expanded, setExpanded] = useState(false);

  const formattedJson = useMemo(() => {
    try {
      const text = JSON.stringify(data, null, 2) ?? String(data);
      return text.length > JSON_OUTPUT_MAX_CHARS
        ? text.slice(0, JSON_OUTPUT_MAX_CHARS) + '\n…'
        : text;
    } catch {
      return String(data);
    }
  }, [data]);

  const lines = useMemo(() => formattedJson.split('\n'), [formattedJson]);
  const hiddenLineCount = Math.max(0, lines.length - JSON_COLLAPSE_LINES);
  const visibleJson = !expanded && hiddenLineCount > 0
    ? lines.slice(0, JSON_COLLAPSE_LINES).join('\n')
    : formattedJson;

  return (
    <div>
      <pre className="m-0 overflow-x-auto rounded-lg bg-muted/25 px-2.5 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
        {visibleJson}
      </pre>
      {hiddenLineCount > 0 && (
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={cn(
            'mt-1 !h-6 !min-h-0 !px-1.5 !py-0.5 text-xs text-muted-foreground hover:text-foreground',
            coarseHitClassFor24,
          )}
        >
          {expanded
            ? t('blocks.mcpTool.collapseLongOutput')
            : t('shellOutput.expandLines', { count: hiddenLineCount })}
        </DsButton>
      )}
    </div>
  );
};

const TEXT_OUTPUT_COLLAPSE_CHARS = 1500;

const TextOutput: React.FC<{ text: string }> = ({ text }) => {
  const { t } = useTranslation('chatV2');
  const [expanded, setExpanded] = useState(false);
  const isLong = text.length > TEXT_OUTPUT_COLLAPSE_CHARS;
  const displayText = !isLong || expanded ? text : text.slice(0, TEXT_OUTPUT_COLLAPSE_CHARS) + '…';

  return (
    <div>
      <div className="text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">
        {displayText}
      </div>
      {isLong && (
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={cn(
            'mt-1 !h-6 !min-h-0 !px-1.5 !py-0.5 text-xs text-muted-foreground hover:text-foreground',
            coarseHitClassFor24,
          )}
        >
          {expanded
            ? t('blocks.mcpTool.collapseLongOutput')
            : t('blocks.mcpTool.expandLongOutput', { count: text.length })}
        </DsButton>
      )}
    </div>
  );
};

const TableOutput: React.FC<{ data: Record<string, unknown>[] }> = ({ data }) => {
  const { t } = useTranslation('chatV2');
  if (data.length === 0) return null;

  const columns = Object.keys(data[0]);
  const maxRows = 10;
  const displayData = data.slice(0, maxRows);
  const hasMore = data.length > maxRows;

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-xs">
        <thead>
          <tr className="bg-muted/40">
            {columns.map((col) => (
              <th
                key={col}
                className="border-b border-border/30 p-1.5 text-left font-medium text-muted-foreground"
              >
                {col}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {displayData.map((row, idx) => (
            <tr
              key={idx}
              className={cn(
                'transition-colors hover:bg-[var(--interactive-hover)]',
                idx % 2 === 0 ? 'bg-transparent' : 'bg-muted/10'
              )}
            >
              {columns.map((col) => (
                <td key={col} className="border-b border-border/20 p-1.5 text-foreground">
                  {String(row[col] ?? '')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {hasMore && (
        <div className="py-2 text-center text-xs text-muted-foreground">
          {t('blocks.mcpTool.moreRows', { count: data.length - maxRows })}
        </div>
      )}
    </div>
  );
};

const ImageOutput: React.FC<{ output: unknown }> = ({ output }) => {
  const { t } = useTranslation('chatV2');
  const imageUrl = useMemo(() => {
    if (typeof output === 'string') {
      return output;
    }
    if (typeof output === 'object' && output !== null) {
      const obj = output as Record<string, unknown>;
      return (obj.image || obj.imageUrl || obj.url) as string;
    }
    return null;
  }, [output]);

  if (!imageUrl) return null;

  return (
    <div className="flex justify-center">
      <img
        src={imageUrl}
        alt={t('blocks.mcpTool.toolOutputImage')}
        className="max-h-60 max-w-full rounded-lg object-contain"
        loading="lazy"
      />
    </div>
  );
};

const LoadSkillsSummary: React.FC<{ data: LoadSkillsSummaryData }> = ({ data }) => {
  const { t } = useTranslation(['chatV2', 'skills', 'mcp']);
  const structuredToolNames = new Set(data.loadedTools.map((tool) => tool.name));
  const legacyToolNames = data.loadedToolNames.filter((name) => !structuredToolNames.has(name));
  const hasLoadedTools = data.loadedTools.length > 0 || legacyToolNames.length > 0;

  if (data.loadedSkillIds.length === 0 && !hasLoadedTools && !data.message) {
    return null;
  }

  return (
    <div className="mb-2 space-y-2">
      {data.loadedSkillIds.length > 0 && (
        <div>
          <div className="mb-1.5 text-xs font-medium text-foreground/80">
            {t('blocks.mcpTool.loadedSkills', { ns: 'chatV2' })}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {data.loadedSkillIds.map((skillId) => {
              const key = `builtinNames.${skillId}`;
              const translated = t(key, { ns: 'skills', defaultValue: '' });
              const displayName = resolveTranslationLabel(translated, key, skillId);
              return (
                <span
                  key={skillId}
                  className="inline-flex items-center rounded-full border border-border/50 bg-background/70 px-2 py-0.5 text-xs text-foreground"
                  title={skillId}
                >
                  {displayName}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {hasLoadedTools && (
        <div>
          <div className="mb-1.5 text-xs font-medium text-foreground/80">
            {t('blocks.mcpTool.loadedTools', { ns: 'chatV2' })}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {data.loadedTools.map(({ name, skillId }) => (
              <span
                key={`${skillId}:${name}`}
                title={`${skillId}: ${name}`}
                className="inline-flex items-center rounded-full border border-border/50 bg-background/70 px-2 py-0.5 text-xs text-foreground"
              >
                {getReadableToolName(name, t, BUILTIN_TOOL_SKILL_IDS.has(skillId)
                  ? { source: 'builtin' }
                  : { source: 'external', providerName: skillId })}
              </span>
            ))}
            {legacyToolNames.map((toolName) => (
              <span
                key={`legacy:${toolName}`}
                title={toolName}
                className="inline-flex items-center rounded-full border border-border/50 bg-background/70 px-2 py-0.5 text-xs text-foreground"
              >
                {getReadableToolName(toolName, t, {
                  source: 'external',
                  providerName: t('labels.skill', { ns: 'mcp' }),
                })}
              </span>
            ))}
          </div>
        </div>
      )}

      {data.message && (
        <div className="text-xs text-muted-foreground">
          {data.message}
        </div>
      )}
    </div>
  );
};

export interface BrowserScreenshotSummaryData {
  available: boolean;
  width?: number;
  height?: number;
  annotated: boolean;
  url?: string;
  urlHost?: string;
  locator?: string;
  artifactPath?: string;
  imageSrc?: string;
  reason?: string;
}

function resolveBrowserScreenshotImageSrc(data: Record<string, unknown>): string | undefined {
  const candidates = [
    data.image_data_url,
    data.imageDataUrl,
    data.data_url,
    data.dataUrl,
    data.image_url,
    data.imageUrl,
    data.preview_url,
    data.image,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const trimmed = candidate.trim();
      if (
        trimmed.startsWith('data:image/')
        || trimmed.startsWith('blob:')
        || trimmed.startsWith('http://')
        || trimmed.startsWith('https://')
        || trimmed.startsWith('asset://')
      ) {
        return trimmed;
      }
    }
  }
  const base64 = typeof data.base64 === 'string' && data.base64.trim()
    ? data.base64.trim()
    : typeof data.data_base64 === 'string' && data.data_base64.trim()
      ? data.data_base64.trim()
      : undefined;
  if (base64) {
    const mime = typeof data.mime_type === 'string' && data.mime_type.startsWith('image/')
      ? data.mime_type
      : 'image/png';
    return `data:${mime};base64,${base64}`;
  }
  return undefined;
}

function extractUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function sanitizeScreenshotArtifactDisplayName(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const withoutScheme = trimmed.replace(/^file:\/\/(?:localhost)?/i, '');
  const withoutQuery = withoutScheme.split(/[?#]/)[0] ?? '';
  const segments = withoutQuery
    .split(/[\\/]+/)
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  if (segments.length === 0) return undefined;
  const basename = Array.from(segments[segments.length - 1]!)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .trim();
  if (!basename || /^[a-zA-Z]:$/.test(basename)) return undefined;
  return basename;
}

export function extractBrowserScreenshotSummary(
  output: unknown,
  options?: { forceScreenshotTool?: boolean },
): BrowserScreenshotSummaryData | null {
  const data = unwrapLoadSkillsPayload(output);
  if (!data) return null;

  if (
    data.waiting_user === true
    || data.status === 'waiting_user'
    || data.handback_resumed === true
    || data.status === 'resumed_after_user_takeover'
  ) {
    return null;
  }

  const action = typeof data.action === 'string' ? data.action : '';
  if (
    !options?.forceScreenshotTool
    && action !== 'screenshot'
    && action !== 'screenshot_capability'
  ) {
    return null;
  }

  const available = data.available !== false;
  const width = typeof data.width === 'number' && Number.isFinite(data.width) && data.width > 0
    ? data.width
    : undefined;
  const height = typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0
    ? data.height
    : undefined;
  const annotated = data.annotated === true;
  const url = typeof data.url === 'string' && data.url.trim() ? data.url.trim() : undefined;
  const urlHost = url ? extractUrlHost(url) : undefined;
  const rawLocator = typeof data.locator === 'string' && data.locator.trim() ? data.locator.trim() : undefined;
  const rawArtifactPath = typeof data.artifact_path === 'string' && data.artifact_path.trim()
    ? data.artifact_path.trim()
    : typeof data.artifactPath === 'string' && data.artifactPath.trim()
      ? data.artifactPath.trim()
      : undefined;
  const locator = sanitizeScreenshotArtifactDisplayName(rawLocator);
  const artifactPath = sanitizeScreenshotArtifactDisplayName(rawArtifactPath);
  const imageSrc = resolveBrowserScreenshotImageSrc(data);
  const reason = typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim() : undefined;

  if (available && width === undefined && height === undefined && !urlHost && !locator && !artifactPath && !imageSrc) {
    return null;
  }

  return {
    available,
    width,
    height,
    annotated,
    url,
    urlHost,
    locator,
    artifactPath,
    imageSrc,
    reason,
  };
}

export const BrowserScreenshotSummary: React.FC<{ data: BrowserScreenshotSummaryData }> = ({ data }) => {
  const { t } = useTranslation('chatV2');
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const artifactRef = sanitizeScreenshotArtifactDisplayName(data.locator ?? data.artifactPath);
  const hasResolution = data.width !== undefined && data.height !== undefined;

  return (
    <div
      data-testid="browser-screenshot-summary"
      className="space-y-2 border-l-2 border-border/50 pl-2.5 py-0.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {hasResolution && (
          <span className="inline-flex items-center gap-1 font-medium tabular-nums text-foreground">
            <ImageIcon size={12} className="shrink-0 text-muted-foreground" />
            <span>{`${data.width} × ${data.height}`}</span>
          </span>
        )}
        {data.annotated && (
          <span className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 text-2xs leading-none text-foreground/80">
            {t('blocks.mcpTool.browserScreenshot.annotated')}
          </span>
        )}
        {data.urlHost && (
          <span
            className="inline-flex min-w-0 max-w-[220px] items-center gap-1 text-muted-foreground"
            title={data.url ?? data.urlHost}
          >
            <Globe size={12} className="shrink-0" />
            <span className="min-w-0 truncate font-mono">{data.urlHost}</span>
          </span>
        )}
        {!data.available && (
          <span className="text-warning">
            {data.reason
              ? `${t('blocks.mcpTool.browserScreenshot.unavailable')} (${data.reason})`
              : t('blocks.mcpTool.browserScreenshot.unavailable')}
          </span>
        )}
      </div>

      {data.available && data.imageSrc && (
        <div className="space-y-1">
          <DsButton
            variant="nav"
            onClick={() => setLightboxOpen(true)}
            aria-label={t('blocks.mcpTool.browserScreenshot.openLightbox')}
            title={t('blocks.mcpTool.browserScreenshot.zoomHint')}
            data-testid="browser-screenshot-thumbnail-btn"
            className="group relative inline-flex w-auto max-w-full overflow-hidden rounded-lg border border-border/45 bg-muted/20 p-0 hover:border-border hover:bg-muted/30"
          >
            <img
              src={data.imageSrc}
              alt={t('blocks.mcpTool.browserScreenshot.previewAlt')}
              className="max-h-48 max-w-full object-contain"
              loading="lazy"
            />
            <span className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md bg-background/85 px-1.5 py-0.5 text-2xs text-foreground shadow-sm opacity-90 transition-opacity group-hover:opacity-100">
              <MagnifyingGlassPlus size={12} className="shrink-0" />
              <span>{t('blocks.mcpTool.browserScreenshot.openLightbox')}</span>
            </span>
          </DsButton>

          <DsDialog
            open={lightboxOpen}
            onOpenChange={setLightboxOpen}
            maxWidth="max-w-4xl"
            aria-label={t('blocks.mcpTool.browserScreenshot.lightboxTitle')}
          >
            <div data-testid="browser-screenshot-lightbox" className="space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-2 pr-8 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">
                  {t('blocks.mcpTool.browserScreenshot.lightboxTitle')}
                </span>
                {hasResolution && (
                  <span className="font-mono tabular-nums">{`${data.width} × ${data.height}`}</span>
                )}
                {data.urlHost && (
                  <span className="min-w-0 truncate font-mono" title={data.url ?? data.urlHost}>
                    {data.urlHost}
                  </span>
                )}
              </div>
              <div className="flex max-h-[75vh] items-center justify-center overflow-auto rounded-lg bg-muted/25 p-2">
                <img
                  src={data.imageSrc}
                  alt={t('blocks.mcpTool.browserScreenshot.previewAlt')}
                  className="max-h-[70vh] max-w-full rounded object-contain"
                />
              </div>
            </div>
          </DsDialog>
        </div>
      )}

      {artifactRef && (
        <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="shrink-0">{t('blocks.mcpTool.browserScreenshot.artifact')}</span>
          <span
            className="min-w-0 truncate font-mono text-foreground/80"
            title={artifactRef}
          >
            {artifactRef}
          </span>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// 主组件
// ============================================================================

export const ToolOutputView: React.FC<ToolOutputViewProps> = ({
  output,
  className,
}) => {
  const { t } = useTranslation('chatV2');
  const outputType = useMemo(() => detectOutputType(output), [output]);
  const loadSkillsSummary = useMemo(() => extractLoadSkillsSummary(output), [output]);
  const browserScreenshotSummary = useMemo(() => extractBrowserScreenshotSummary(output), [output]);
  const browserHandoff = useMemo(() => extractBrowserHandoffData(output), [output]);
  const suppressRawJson = Boolean(browserScreenshotSummary || browserHandoff);
  const [copied, setCopied] = useState(false);

  const copyableText = useMemo(() => {
    if (output === null || output === undefined) return null;
    if (typeof output === 'string') return output;
    if (outputType === 'image') return null;
    try {
      return JSON.stringify(output, null, 2) ?? String(output);
    } catch {
      return String(output);
    }
  }, [output, outputType]);

  const handleCopy = useCallback(async () => {
    if (!copyableText) return;
    try {
      await copyTextToClipboard(copyableText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (error: unknown) {
      console.error('[ToolOutputView] Copy failed:', error);
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [copyableText]);

  const TypeIcon = useMemo(() => {
    switch (outputType) {
      case 'json':
        return FileJs;
      case 'text':
        return FileText;
      case 'table':
        return Table;
      case 'image':
        return ImageIcon;
      default:
        return CheckCircle;
    }
  }, [outputType]);

  if (output === null || output === undefined) {
    return (
      <div className={cn('text-xs italic text-muted-foreground', className)}>
        {t('blocks.mcpTool.noOutput')}
      </div>
    );
  }

  return (
    <div className={cn('tool-output-view', className)}>
      <div className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        <TypeIcon size={12} />
        <span>{t('blocks.mcpTool.output')}</span>
        {copyableText && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            onClick={handleCopy}
            className={cn(
              '!h-5 !w-5 ml-auto text-muted-foreground hover:text-foreground',
              coarseHitClassFor24,
            )}
            aria-label={t('blocks.mcpTool.copyOutput')}
            title={t('blocks.mcpTool.copyOutput')}
          >
            {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
          </DsButton>
        )}
      </div>

      <div>
        {loadSkillsSummary && <LoadSkillsSummary data={loadSkillsSummary} />}
        {browserScreenshotSummary && <BrowserScreenshotSummary data={browserScreenshotSummary} />}
        {browserHandoff && <BrowserHandoffCard data={browserHandoff} />}
        {!suppressRawJson && outputType === 'json' && <JsonOutput data={output} />}
        {!suppressRawJson && outputType === 'text' && <TextOutput text={String(output)} />}
        {!suppressRawJson && outputType === 'table' && (
          <TableOutput data={output as Record<string, unknown>[]} />
        )}
        {!suppressRawJson && outputType === 'image' && <ImageOutput output={output} />}
        {!suppressRawJson && outputType === 'unknown' && (
          <div className="text-xs text-muted-foreground">
            {String(output)}
          </div>
        )}
      </div>
    </div>
  );
};

export default ToolOutputView;
