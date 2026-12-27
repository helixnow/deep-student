/**
 * OCR 引擎对比测试面板
 *
 * 用于对比不同 OCR 引擎的速度和质量
 */

import React, { useState, useCallback, useRef, useLayoutEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { 
  Play, 
  CircleNotch, 
  Clock, 
  Timer,
  CheckCircle, 
  XCircle, 
  Image as ImageIcon,
  FileText,
  MapPin,
  X,
  Upload,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { ScrollArea } from '@/components/ui/scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { invoke } from '@tauri-apps/api/core';
import { UnifiedDragDropZone, FILE_TYPES } from '@/components/shared/UnifiedDragDropZone';
import { convertHeicToJpeg, isHeicFile } from '@/utils/heicConversion';
import { getErrorDetails } from '@/utils/errorUtils';
import { formatOcrEngineDisplayName } from './ocrEngineDisplayName';

/** OCR 测试区域 */
interface OcrTestRegion {
  text: string;
  bbox: [number, number, number, number] | null;
  label: string | null;
}

/** OCR 测试响应 */
interface OcrTestResponse {
  engineType: string;
  engineName: string;
  text: string;
  regions: OcrTestRegion[];
  elapsedMs: number;
  success: boolean;
  error: string | null;
}

/** 已配置的 OCR 模型 */
interface AvailableOcrModel {
  configId: string;
  vendorId?: string;
  model: string;
  engineType: string;
  name: string;
  isFree: boolean;
  description?: string | null;
  supportsGrounding: boolean;
  enabled: boolean;
}

interface OcrEngineTestPanelProps {
  availableModels: AvailableOcrModel[];
  onClose?: () => void;
  thinkingEnabled?: boolean | null;
  disabled?: boolean;
}

// test_ocr_engine 限制的是整个 data URL（30 MiB），包含 Base64 膨胀与头部。
const MAX_DATA_URL_LENGTH = 30 * 1024 * 1024;
const MAX_IMAGE_BYTES = Math.floor((MAX_DATA_URL_LENGTH - 'data:image/jpeg;base64,'.length) / 4) * 3;
const MAX_IMAGE_MB = Number((MAX_IMAGE_BYTES / 1024 / 1024).toFixed(1));

type TestResult = OcrTestResponse & { configId: string; isFree: boolean };

export const OcrEngineTestPanel: React.FC<OcrEngineTestPanelProps> = ({
  availableModels,
  onClose,
  thinkingEnabled,
  disabled = false,
}) => {
  const { t } = useTranslation(['settings', 'common', 'notes', 'quickAssistant']);
  const clickInputRef = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const fileRead = useRef({ revision: 0, reader: null as FileReader | null });
  const run = useRef({ revision: 0, pending: false });
  const [image, setImage] = useState<{ src: string; revision: number } | null>(null);
  const [reading, setReading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<TestResult[]>([]);

  // 每个配置单独测试，绝不因为同属一个适配器而去重，也不把图片发送到已关闭的引擎。
  const engineModels = availableModels.filter(model =>
    model.enabled && model.configId?.trim() && model.model?.trim() && model.engineType?.trim());
  const engineKey = JSON.stringify(engineModels.map(model =>
    [model.configId, model.vendorId, model.engineType, model.model, model.name, model.isFree]));

  // 此 IPC 无中断协议，取消后结束界面等待并丢弃已发请求的结果和通知。
  const cancelTest = useCallback(() => {
    run.current.revision++;
    run.current.pending = false;
    setTesting(false);
    setResults([]);
  }, []);

  useLayoutEffect(() => {
    const state = run.current;
    cancelTest();
    return () => { state.revision++; };
  }, [engineKey, thinkingEnabled, disabled, cancelTest]);

  useLayoutEffect(() => {
    const state = fileRead.current;
    return () => {
      state.revision++;
      state.reader?.abort();
    };
  }, []);

  const handleClear = () => {
    fileRead.current.revision++;
    fileRead.current.reader?.abort();
    cancelTest();
    setReading(false);
    setImage(null);
    requestAnimationFrame(() => uploadButton.current?.focus());
  };

  const handleFilesDropped = useCallback(async (files: File[]) => {
    const file = files[0];
    if (!file) return;
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    const type = file.type.toLowerCase();
    const heic = isHeicFile(file);
    const knownMime = type && type !== 'application/octet-stream';
    if (ext === 'pdf' || type === 'image/svg+xml' || ext === 'svg'
      || (knownMime ? !FILE_TYPES.IMAGE.mimeTypes.includes(type) && !heic : !FILE_TYPES.IMAGE.extensions.includes(ext))) {
      showGlobalNotification('warning', t('settings:ocr.select_image_warning'));
      return;
    }
    if (!file.size) {
      showGlobalNotification('warning', t('common:image_answer.read_failed'));
      return;
    }
    const tooLarge = () => showGlobalNotification('warning', t('notes:upload.image_too_large', { limit: MAX_IMAGE_MB }));
    if (file.size > MAX_IMAGE_BYTES) {
      tooLarge();
      return;
    }

    const state = fileRead.current;
    const revision = ++state.revision;
    state.reader?.abort();
    cancelTest();
    setReading(true);
    const failed = () => {
      if (revision !== state.revision) return;
      setReading(false);
      showGlobalNotification('error', t('common:image_answer.read_failed'));
    };
    try {
      const source = heic ? await convertHeicToJpeg(file) : file;
      if (revision !== state.revision) return;
      if (source.size > MAX_IMAGE_BYTES) {
        setReading(false);
        tooLarge();
        return;
      }
      const reader = new FileReader();
      state.reader = reader;
      reader.onerror = failed;
      reader.onload = () => {
        if (revision !== state.revision) return;
        const src = reader.result;
        if (typeof src !== 'string' || !src) return failed();
        if (src.length > MAX_DATA_URL_LENGTH) {
          setReading(false);
          tooLarge();
          return;
        }
        setImage({ src, revision });
      };
      reader.readAsDataURL(source);
    } catch {
      failed();
    }
  }, [cancelTest, t]);

  const testError = (error: unknown) => {
    if (error && typeof error === 'object' && 'error_type' in error && error.error_type === 'Conflict') {
      return t('settings:ocr.test_target_changed');
    }
    const { code, message } = getErrorDetails(error);
    const status = code || message;
    if (status === '401' || status === '403') return t('settings:byok.errors.authFailed', { status });
    if (code === 'ETIMEDOUT') return t('settings:byok.errors.networkTimeout');
    if (code === 'ENETUNREACH' || /^(failed to fetch|fetch failed|offline)$/i.test(message ?? '')) {
      return t('common:utils.errors.network_fetch_failed');
    }
    // 供应商的原始错误可能回显请求头、图片或密钥。
    return t('settings:byok.errors.safeDetail');
  };

  const handleRunTest = async () => {
    const state = run.current;
    if (disabled || !image || reading || state.pending || !engineModels.length) return;
    const revision = ++state.revision;
    state.pending = true;
    setTesting(true);
    setResults([]);

    const completed = await Promise.all(engineModels.map(async (model): Promise<TestResult> => {
      const identity = {
        configId: model.configId, isFree: model.isFree, engineType: model.engineType,
        engineName: model.name?.trim() || model.model,
      };
      const failure = (error: string, elapsedMs = 0): TestResult => ({
        ...identity, success: false, error, text: '', regions: [], elapsedMs,
      });
      try {
        const result = await invoke<OcrTestResponse>('test_ocr_engine', {
          request: {
            imageBase64: image.src, engineType: model.engineType, configId: model.configId,
            expected: { model: model.model, ...(model.vendorId && { vendorId: model.vendorId }) },
          },
        });
        const elapsedMs = Number.isFinite(result?.elapsedMs) ? result.elapsedMs : 0;
        if (result?.success !== true) return failure(testError(result?.error), elapsedMs);
        if (typeof result.text !== 'string' || !result.text.trim()) {
          return failure(t('quickAssistant:messages.ocr_empty'), elapsedMs);
        }
        const regions = Array.isArray(result.regions) ? result.regions.filter(region =>
          typeof region?.text === 'string' && (region.bbox === null ||
            (Array.isArray(region.bbox) && region.bbox.length === 4 && region.bbox.every(Number.isFinite)))) : [];
        return { ...identity, text: result.text, regions, elapsedMs, success: true, error: null };
      } catch (error) {
        return failure(testError(error));
      }
    }));
    if (revision !== state.revision) return;
    state.pending = false;
    setResults(completed);
    setTesting(false);
    const count = completed.length;
    const succeeded = completed.filter(result => result.success).length;
    if (!succeeded) showGlobalNotification('error', t('settings:status.test_failed'));
    else if (succeeded < count) {
      showGlobalNotification('warning', `${t('settings:ocr.test_complete', { count })} (${succeeded}/${count})`);
    } else showGlobalNotification('success', t('settings:ocr.test_complete', { count }));
  };

  return (
    <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
      <input
        ref={clickInputRef}
        type="file"
        accept="image/*"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) handleFilesDropped([file]);
          e.target.value = '';
        }}
        className="hidden"
      />
      {/* 标题栏 */}
      <div className="flex items-center justify-between">
        <h3 className="text-base font-semibold text-foreground">{t('settings:ocr.test_title')}</h3>
        {onClose && (
          <DsButton variant="ghost" size="sm" iconOnly onClick={() => { handleClear(); onClose(); }} aria-label={t('settings:a11y.close')}>
            <X size={16} />
          </DsButton>
        )}
      </div>

      {/* M9 fix: 使用 UnifiedDragDropZone 替代原生 input */}
      {reading && (
        <div className="flex items-center justify-center gap-2" role="status">
          <CircleNotch size={14} className="animate-spin" />
          {t('common:loading')}
          <DsButton variant="ghost" size="sm" onClick={handleClear}>{t('common:cancel')}</DsButton>
        </div>
      )}
      {image ? (
        <div className="border-2 border-dashed border-border rounded-lg p-4 space-y-3">
          <div className="relative">
            <img
              key={image.revision}
              src={image.src}
              onLoad={() => {
                if (image.revision !== fileRead.current.revision) return;
                setReading(false);
              }}
              onError={() => {
                if (image.revision !== fileRead.current.revision) return;
                handleClear();
                showGlobalNotification('error', t('common:image_answer.read_failed'));
              }}
              alt={t('settings:ocr.test_image')}
              className="max-h-48 mx-auto rounded-lg shadow-sm"
            />
            <DsButton variant="ghost" size="icon" iconOnly onClick={handleClear} className="absolute top-2 right-2 !p-1 !rounded-full bg-foreground/60 text-background hover:bg-[var(--overlay-control-hover-strong)]" aria-label={t('common:clear', { defaultValue: 'Clear' })}>
              <X size={14} />
            </DsButton>
          </div>
          <div className="flex flex-wrap justify-center gap-2">
            <DsButton
              variant="outline"
              size="sm"
              onClick={() => clickInputRef.current?.click()}
            >
              <ImageIcon size={14} />
              {t('settings:ocr.change_image')}
            </DsButton>
            <DsButton
              ref={startButton}
              onClick={handleRunTest}
              disabled={disabled || reading || testing || engineModels.length === 0}
              size="sm"
              variant="primary"
            >
              {testing ? (
                <>
                  <CircleNotch size={14} className="animate-spin" />
                  {t('settings:ocr.testing')}
                </>
              ) : (
                <>
                  <Play size={14} />
                  {t('settings:ocr.start_test')} ({engineModels.length} {t('settings:ocr.engines_count')})
                </>
              )}
            </DsButton>
            {testing && (
              <DsButton size="sm" variant="outline" onClick={() => {
                cancelTest();
                requestAnimationFrame(() => startButton.current?.focus());
              }}>
                {t('common:cancel')}
              </DsButton>
            )}
          </div>
        </div>
      ) : (
        <UnifiedDragDropZone
          zoneId="ocr-test-upload"
          onFilesDropped={handleFilesDropped}
          acceptedFileTypes={[FILE_TYPES.IMAGE]}
          maxFiles={1}
          maxFileSize={MAX_IMAGE_BYTES}
          className="rounded-lg"
        >
          <DsButton
            ref={uploadButton}
            variant="ghost"
            className="!h-auto w-full flex-col whitespace-normal py-8 text-center"
            onClick={() => clickInputRef.current?.click()}
          >
            <Upload size={32} className="text-muted-foreground mb-2" />
            <span className="text-sm text-muted-foreground">{t('settings:ocr.upload_hint')}</span>
            <span className="text-xs text-muted-foreground">
              {t('settings:ocr.upload_formats', { limit: MAX_IMAGE_MB })}
            </span>
          </DsButton>
        </UnifiedDragDropZone>
      )}

      {/* 测试结果 */}
      {results.length > 0 && (
        <div className="space-y-3">
          <h4 role="status" className="text-sm font-medium flex items-center gap-2">
            <FileText size={14} />
            {t('settings:ocr.test_results')}
          </h4>
          
          <div className="grid min-w-0 grid-cols-1 gap-3">
            {results.map(result => (
              <div
                key={result.configId}
                className={`
                  min-w-0 border rounded-lg p-3
                  ${result.success ? 'border-border' : 'border-destructive/40 bg-destructive/5'}
                `}
              >
                {/* 引擎信息头 */}
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {result.success ? (
                      <CheckCircle size={16} className="text-success" />
                    ) : (
                      <XCircle size={16} className="text-destructive" />
                    )}
                    <span className="font-medium text-sm">
                      {formatOcrEngineDisplayName(result.engineType, result.engineName, t)}
                    </span>
                    {result.isFree && (
                      <span className="text-xs px-1.5 py-0.5 bg-success/10 text-success rounded">
                        {t('settings:ocr.free')}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <Clock size={12} />
                    <span>{result.elapsedMs} ms</span>
                  </div>
                </div>

                {result.success ? (
                  <>
                    {/* 识别统计 */}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground mb-2">
                      <span className="flex items-center gap-1">
                        <FileText size={12} />
                        {result.text.length} {t('settings:ocr.chars')}
                      </span>
                      <span className="flex items-center gap-1">
                        <MapPin size={12} />
                        {result.regions.filter(r => r.bbox).length} {t('settings:ocr.coord_regions')}
                      </span>
                    </div>
                    
                    {/* 识别文本预览 */}
                    <ScrollArea className="h-32 rounded bg-muted/50" viewportClassName="p-2">
                      <pre className="text-xs whitespace-pre-wrap font-mono [overflow-wrap:anywhere]">
                        {result.text.slice(0, 500)}
                        {result.text.length > 500 && '...'}
                      </pre>
                    </ScrollArea>

                    {/* 区域详情（可折叠） */}
                    {result.regions.length > 0 && result.regions.some(r => r.bbox) && (
                      <details className="mt-2">
                        <summary className="text-xs text-muted-foreground cursor-pointer hover:text-foreground [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:inline-flex [@media(pointer:coarse)]:items-center">
                          {t('settings:ocr.view_regions')} {result.regions.filter(r => r.bbox).length} {t('settings:ocr.regions_count')}
                        </summary>
                        <ScrollArea className="mt-2 h-40" viewportClassName="pr-1">
                          <div className="space-y-1">
                            {result.regions.filter(r => r.bbox).map((region, idx) => (
                            <div key={idx} className="text-xs bg-muted/30 rounded px-2 py-1">
                              <span className="text-muted-foreground">
                                [{region.bbox?.map(n => n.toFixed(3)).join(', ')}]
                              </span>
                              <span className="ml-2">{region.text.slice(0, 50)}{region.text.length > 50 ? '...' : ''}</span>
                            </div>
                            ))}
                          </div>
                        </ScrollArea>
                      </details>
                    )}
                  </>
                ) : (
                  <div className="text-sm text-destructive">
                    {t('settings:ocr.error')}: {result.error}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 对比总结 */}
          {results.length >= 2 && results.every(r => r.success) && (
            <div className="bg-primary/10 dark:bg-primary/15 border border-primary/30 dark:border-primary/40 rounded-lg p-3">
              <h5 className="text-sm font-medium text-primary mb-2">
                {t('settings:ocr.comparison_summary')}
              </h5>
              <div className="text-xs text-primary/85 dark:text-primary/80 space-y-1">
                <p className="flex items-center gap-1.5">
                  <Timer size={12} className="shrink-0" />
                  <span>
                    {t('settings:ocr.fastest_engine')}: {(() => {
                      const winner = results.reduce((a, b) => a.elapsedMs < b.elapsedMs ? a : b);
                      return formatOcrEngineDisplayName(winner.engineType, winner.engineName, t);
                    })()}
                    {' '}({Math.min(...results.map(r => r.elapsedMs))} ms)
                  </span>
                </p>
                <p className="flex items-center gap-1.5">
                  <FileText size={12} className="shrink-0" />
                  <span>
                    {t('settings:ocr.most_text')}: {(() => {
                      const winner = results.reduce((a, b) => a.text.length > b.text.length ? a : b);
                      return formatOcrEngineDisplayName(winner.engineType, winner.engineName, t);
                    })()}
                    {' '}({Math.max(...results.map(r => r.text.length))} {t('settings:ocr.chars')})
                  </span>
                </p>
                <p className="flex items-center gap-1.5">
                  <MapPin size={12} className="shrink-0" />
                  <span>
                    {t('settings:ocr.most_coords')}: {(() => {
                      const winner = results.reduce((a, b) =>
                        a.regions.filter(r => r.bbox).length > b.regions.filter(r => r.bbox).length ? a : b
                      );
                      return formatOcrEngineDisplayName(winner.engineType, winner.engineName, t);
                    })()}
                    {' '}({Math.max(...results.map(r => r.regions.filter(rr => rr.bbox).length))} {t('settings:ocr.regions')})
                  </span>
                </p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 无可用引擎提示 */}
      {engineModels.length === 0 && (
        <div className="text-center py-4 text-muted-foreground text-sm">
          <p>{t('settings:ocr.no_engines')}</p>
          <p className="text-xs mt-1">{t('settings:ocr.configure_hint')}</p>
        </div>
      )}
    </div>
  );
};

export default OcrEngineTestPanel;
