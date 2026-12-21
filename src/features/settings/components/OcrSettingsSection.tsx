/**
 * OCR 策略设置区块
 * 简洁风格：简洁、无边框、hover 效果
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise } from '@phosphor-icons/react';
import { SettingRow, SwitchRow, SettingsSlider, GroupTitle } from './settingsTabPrimitives';
import { AppSelect } from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ModelSettingsLoadState } from './ModelSettingsLoadState';
import { getErrorMessage } from '@/utils/errorUtils';
import { invoke } from '@tauri-apps/api/core';

// 分组标题

// 子分组标题
const SubGroupTitle = ({ title }: { title: string }) => (
  <div className="px-1 mb-2 mt-6 first:mt-0">
    <h4 className="text-sm font-medium text-foreground/80">{title}</h4>
  </div>
);

// 分组卡片容器：与设置本体一致的圆角灰卡
const GroupCard = ({ children }: { children: React.ReactNode }) => (
  <div className="rounded-2xl bg-muted px-3 py-3 sm:px-4">
    <div className="space-y-px">{children}</div>
  </div>
);

// 设置行

/** OCR 策略配置接口 */
interface OcrStrategyConfig {
  enabled: boolean;
  pdfTextThreshold: number;
  pdfPreviewMaxPages: number;
  ocrImages: boolean;
  ocrScannedPdf: boolean;
}

const PDF_PREVIEW_MAX_PAGES_PRESETS = [0, 50, 100, 200, 500] as const;

/**
 * 默认配置
 * ★ 2026-09-07 P3：移除 skipForMultimodal 开关——是否跳过 OCR 改由后端在
 * 处理时读取「当前默认对话模型」的多模态能力自动决定（运行时判定），
 * 不再是用户可配置的静态偏好。旧键 ocr.skip_for_multimodal 不再读取。
 */
const DEFAULT_CONFIG: OcrStrategyConfig = {
  enabled: true,
  pdfTextThreshold: 100,
  pdfPreviewMaxPages: 0,
  ocrImages: true,
  ocrScannedPdf: true,
};

function parsePdfPreviewMaxPages(raw: string | null): number {
  if (raw === null) return DEFAULT_CONFIG.pdfPreviewMaxPages;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'all' || trimmed === '0') return 0;
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (Number.isSafeInteger(parsed) && parsed > 0) return Math.min(parsed, 65535);
  return DEFAULT_CONFIG.pdfPreviewMaxPages;
}

// 读取和保存都走导入服务使用的设置库，避免只写入浏览器本地缓存。
async function saveOcrSetting(key: string, value: string) {
  if (await invoke<boolean>('save_setting', { key, value }) === false) {
    throw new Error('OCR setting rejected');
  }
}

export const OcrSettingsSection: React.FC = () => {
  const { t } = useTranslation(['settings', 'common']);
  const [config, setConfig] = useState<OcrStrategyConfig>(DEFAULT_CONFIG);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [saving, setSaving] = useState(false);
  const [savingThreshold, setSavingThreshold] = useState(false);
  const busy = saving || savingThreshold;
  const pendingThreshold = useRef<number | null>(null);
  const lifecycle = useRef({ generation: 0 });

  const loadConfig = useCallback(async () => {
    const request = ++lifecycle.current.generation;
    setLoadState('loading');
    try {
      const getSetting = (key: string) => invoke<string | null>('get_setting', { key });
      const [enabled, threshold, ocrImages, ocrScannedPdf, previewMaxPages] = await Promise.all([
        getSetting('ocr.enabled'),
        getSetting('ocr.pdf_text_threshold'),
        getSetting('ocr.images'),
        getSetting('ocr.scanned_pdf'),
        invoke<string | null>('vfs_get_indexing_config', { key: 'indexing.pdf_preview_max_pages' }),
      ]);
      if (request !== lifecycle.current.generation) return;

      const parseBool = (v: string | null, fallback: boolean) =>
        v !== null ? v.toLowerCase() === 'true' : fallback;
      // 与上传侧的无符号整数解析一致，0 是有效阈值。
      const parsedThreshold = threshold && /^\+?\d+$/.test(threshold) ? Number(threshold) : NaN;
      setConfig({
        enabled: parseBool(enabled, DEFAULT_CONFIG.enabled),
        pdfTextThreshold: Number.isSafeInteger(parsedThreshold) ? parsedThreshold : DEFAULT_CONFIG.pdfTextThreshold,
        pdfPreviewMaxPages: parsePdfPreviewMaxPages(previewMaxPages),
        ocrImages: parseBool(ocrImages, DEFAULT_CONFIG.ocrImages),
        ocrScannedPdf: parseBool(ocrScannedPdf, DEFAULT_CONFIG.ocrScannedPdf),
      });
      setLoadState('ready');
    } catch {
      if (request === lifecycle.current.generation) setLoadState('failed');
    }
  }, []);

  useEffect(() => {
    const current = lifecycle.current;
    void loadConfig();
    return () => { current.generation++; };
  }, [loadConfig]);

  const handleToggle = async (key: 'enabled' | 'ocrImages' | 'ocrScannedPdf', settingKey: string, value: boolean) => {
    if (busy || (key !== 'enabled' && !config.enabled)) return;
    const previous = config[key];
    const request = lifecycle.current.generation;
    setSaving(true);
    setConfig(prev => ({ ...prev, [key]: value }));
    try {
      await saveOcrSetting(settingKey, String(value));
      if (request === lifecycle.current.generation) showGlobalNotification('success', t('common:config_saved'));
    } catch {
      if (request !== lifecycle.current.generation) return;
      setConfig(prev => ({ ...prev, [key]: previous }));
      showGlobalNotification('error', t('settings:ocr.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  // 拖动或连续按方向键时保留焦点。写入期间只排队最后一次输入，失败回到最后已保存值。
  const handleThresholdChange = async (value: number) => {
    if (saving || !config.enabled || !config.ocrScannedPdf || !Number.isFinite(value)) return;
    const next = Math.max(0, Math.min(5000, Math.floor(value)));
    setConfig(prev => ({ ...prev, pdfTextThreshold: next }));
    pendingThreshold.current = next;
    if (savingThreshold) return;
    setSavingThreshold(true);
    const request = lifecycle.current.generation;
    let saved = config.pdfTextThreshold;
    try {
      while (pendingThreshold.current !== null) {
        const current = pendingThreshold.current;
        pendingThreshold.current = null;
        try {
          await saveOcrSetting('ocr.pdf_text_threshold', String(current));
          saved = current;
        } catch {
          if (pendingThreshold.current !== null) continue;
          if (request !== lifecycle.current.generation) return;
          setConfig(prev => ({ ...prev, pdfTextThreshold: saved }));
          showGlobalNotification('error', t('settings:ocr.saveFailed'));
          return;
        }
      }
      if (request === lifecycle.current.generation) showGlobalNotification('success', t('common:config_saved'));
    } finally {
      setSavingThreshold(false);
    }
  };

  // 处理 PDF 预览与索引页数上限变更（乐观更新 + 失败回滚）
  const handlePreviewMaxPagesChange = async (rawValue: string) => {
    if (busy) return;
    const request = lifecycle.current.generation;
    const nextValue = parsePdfPreviewMaxPages(rawValue);
    const oldValue = config.pdfPreviewMaxPages;
    if (nextValue === oldValue) return;
    setConfig(prev => ({ ...prev, pdfPreviewMaxPages: nextValue }));
    try {
      setSaving(true);
      await invoke('vfs_set_indexing_config', {
        key: 'indexing.pdf_preview_max_pages',
        value: String(nextValue),
      });
      if (request === lifecycle.current.generation) showGlobalNotification('success', t('common:config_saved'));
    } catch (err: unknown) {
      if (request !== lifecycle.current.generation) return;
      setConfig(prev => ({ ...prev, pdfPreviewMaxPages: oldValue }));
      showGlobalNotification('error', getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (busy) return;
    const request = lifecycle.current.generation;
    setSaving(true);
    try {
      const results = await Promise.allSettled([
        saveOcrSetting('ocr.enabled', String(DEFAULT_CONFIG.enabled)),
        saveOcrSetting('ocr.pdf_text_threshold', String(DEFAULT_CONFIG.pdfTextThreshold)),
        saveOcrSetting('ocr.images', String(DEFAULT_CONFIG.ocrImages)),
        saveOcrSetting('ocr.scanned_pdf', String(DEFAULT_CONFIG.ocrScannedPdf)),
        invoke('vfs_set_indexing_config', {
          key: 'indexing.pdf_preview_max_pages',
          value: String(DEFAULT_CONFIG.pdfPreviewMaxPages),
        }),
      ]);
      if (request !== lifecycle.current.generation) return;
      // 两个存储没有跨库事务。等慢写入结束再回读，避免显示已经失效的整组旧值。
      if (results.some(result => result.status === 'rejected')) {
        showGlobalNotification('error', t('settings:ocr.saveFailed'));
        await loadConfig();
        return;
      }
      setConfig(DEFAULT_CONFIG);
      showGlobalNotification('success', t('settings:ocr.reset_success'));
    } finally {
      setSaving(false);
    }
  };

  if (loadState !== 'ready') {
    return (
      <div>
        <GroupTitle title={t('settings:ocr.title')} />
        <ModelSettingsLoadState state={loadState} retry={loadConfig} />
      </div>
    );
  }

  return (
    <div>
      <GroupTitle 
        title={t('settings:ocr.title')}
        actions={
          <DsButton
            variant="outline"
            size="sm"
            onClick={handleReset}
            disabled={busy}
            className="gap-1 [@media(pointer:coarse)]:!min-h-11"
          >
            <ArrowCounterClockwise size={12} />
            {t('common:actions.reset')}
          </DsButton>
        }
      />

      {/* 基本设置 */}
      <SubGroupTitle title={t('settings:ocr.general.title')} />
      <GroupCard>
        <SwitchRow
          title={t('settings:ocr.general.enabled')}
          description={t('settings:ocr.general.enabled_desc')}
          checked={config.enabled}
          onCheckedChange={(v) => handleToggle('enabled', 'ocr.enabled', v)}
          disabled={busy}
        />

        {/* ★ 2026-09-07 P3：移除「多模态模型跳过 OCR」开关。
            是否跳过 OCR 由后端按当前默认对话模型的多模态能力运行时决定，
            不再是用户偏好；原 ocr.skip_for_multimodal 键已废弃。 */}
      </GroupCard>

      {/* 图片识别 */}
      <SubGroupTitle title={t('settings:ocr.images.title')} />
      <GroupCard>
        <SwitchRow
          title={t('settings:ocr.images.enabled')}
          description={t('settings:ocr.images.enabled_desc')}
          checked={config.ocrImages}
          onCheckedChange={(v) => handleToggle('ocrImages', 'ocr.images', v)}
          disabled={busy || !config.enabled}
        />
      </GroupCard>

      {/* PDF 识别 */}
      <SubGroupTitle title={t('settings:ocr.pdf.title')} />
      <GroupCard>
        <SwitchRow
          title={t('settings:ocr.pdf.enabled')}
          description={t('settings:ocr.pdf.enabled_desc')}
          checked={config.ocrScannedPdf}
          onCheckedChange={(v) => handleToggle('ocrScannedPdf', 'ocr.scanned_pdf', v)}
          disabled={busy || !config.enabled}
        />

        <SettingRow controlClassName="md:w-[200px]"
          title={t('settings:ocr.pdf.threshold')}
          description={t('settings:ocr.pdf.threshold_desc')}
        >
          <SettingsSlider
            ariaLabel={t('settings:ocr.pdf.threshold')}
            value={config.pdfTextThreshold}
            min={0}
            max={5000}
            step={50}
            onChange={handleThresholdChange}
            disabled={saving || !config.enabled || !config.ocrScannedPdf}
            suffix={` ${t('common:unit.chars', 'chars')}`}
          />
        </SettingRow>

        <SettingRow controlClassName="md:w-[200px]"
          title={t('settings:ocr.pdf.preview_max_pages')}
          description={t('settings:ocr.pdf.preview_max_pages_desc')}
        >
          <AppSelect
            ariaLabel={t('settings:ocr.pdf.preview_max_pages')}
            value={String(config.pdfPreviewMaxPages)}
            onValueChange={handlePreviewMaxPagesChange}
            disabled={busy}
            variant="outline"
            width={160}
            options={[
              ...PDF_PREVIEW_MAX_PAGES_PRESETS.map((pages) => ({
                value: String(pages),
                label: pages === 0
                  ? t('settings:ocr.pdf.preview_max_pages_unlimited')
                  : t('settings:ocr.pdf.preview_max_pages_limit', { count: pages }),
              })),
              ...(PDF_PREVIEW_MAX_PAGES_PRESETS.includes(config.pdfPreviewMaxPages as typeof PDF_PREVIEW_MAX_PAGES_PRESETS[number])
                ? []
                : [{
                  value: String(config.pdfPreviewMaxPages),
                  label: t('settings:ocr.pdf.preview_max_pages_limit', { count: config.pdfPreviewMaxPages }),
                }]),
            ]}
          />
        </SettingRow>

        {(config.pdfPreviewMaxPages === 0 || config.pdfPreviewMaxPages >= 200) && (
          <p className="px-2 pb-2 text-xs leading-relaxed text-muted-foreground">
            {t('settings:ocr.pdf.preview_max_pages_large_hint')}
          </p>
        )}
      </GroupCard>

      {/* 说明提示 */}
      <div className="mt-6 py-3 px-1">
        <p className="text-xs text-muted-foreground/60 leading-relaxed">
          {t('settings:ocr.tip')}
        </p>
      </div>
    </div>
  );
};

export default OcrSettingsSection;
