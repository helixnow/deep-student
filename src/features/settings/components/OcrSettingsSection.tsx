/**
 * OCR 策略设置区块
 * 简洁风格：简洁、无边框、hover 效果
 */

import React, { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise, CircleNotch } from '@phosphor-icons/react';
import { SettingRow, SwitchRow, SettingsSlider, GroupTitle } from './settingsTabPrimitives';
import { AppSelect } from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { saveSetting } from '@/utils/settingsApi';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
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
  const parsed = Number.parseInt(trimmed, 10);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(parsed, 65535);
  return DEFAULT_CONFIG.pdfPreviewMaxPages;
}

export const OcrSettingsSection: React.FC = () => {
  const { t } = useTranslation(['settings', 'common']);
  const [config, setConfig] = useState<OcrStrategyConfig>(DEFAULT_CONFIG);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // 加载配置（并行读取所有 key）
  const loadConfig = useCallback(async () => {
    try {
      setLoading(true);
      const getSetting = (key: string) => invoke<string | null>('get_setting', { key }).catch(() => null);
      const getIndexingConfig = (key: string) =>
        invoke<string | null>('vfs_get_indexing_config', { key }).catch(() => null);

      const [enabled, threshold, ocrImages, ocrScannedPdf, previewMaxPages] = await Promise.all([
        getSetting('ocr.enabled'),
        getSetting('ocr.pdf_text_threshold'),
        getSetting('ocr.images'),
        getSetting('ocr.scanned_pdf'),
        getIndexingConfig('indexing.pdf_preview_max_pages'),
      ]);

      const parseBool = (v: string | null, fallback: boolean) =>
        v !== null ? v.toLowerCase() === 'true' : fallback;

      const parsedThreshold = threshold !== null ? parseInt(threshold, 10) : NaN;

      setConfig({
        enabled: parseBool(enabled, DEFAULT_CONFIG.enabled),
        pdfTextThreshold: !isNaN(parsedThreshold) && parsedThreshold > 0 ? parsedThreshold : DEFAULT_CONFIG.pdfTextThreshold,
        pdfPreviewMaxPages: parsePdfPreviewMaxPages(previewMaxPages),
        ocrImages: parseBool(ocrImages, DEFAULT_CONFIG.ocrImages),
        ocrScannedPdf: parseBool(ocrScannedPdf, DEFAULT_CONFIG.ocrScannedPdf),
      });
    } catch (error: unknown) {
      console.error('加载 OCR 配置失败:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  // 保存单个设置并提示结果（抛出异常以便调用方回滚）。
  // 注意：必须与模块级导入的 saveSetting(@/utils/settingsApi) 区分命名，
  // 否则同名局部函数会遮蔽导入，内部调用自己形成死递归，写入永不落库。
  const persistSetting = useCallback(async (key: string, value: string) => {
    try {
      setSaving(true);
      await saveSetting(key, value);
      showGlobalNotification('success', t('common:config_saved'));
    } finally {
      setSaving(false);
    }
  }, [t]);

  // 处理开关变更（乐观更新 + 失败回滚）
  const handleToggle = useCallback(async (key: keyof OcrStrategyConfig, settingKey: string, value: boolean) => {
    // 🔧 R2-8: 主开关关闭时不允许修改子开关
    if (key !== 'enabled' && !config.enabled) return;
    const oldValue = config[key];
    setConfig(prev => ({ ...prev, [key]: value }));
    try {
      await persistSetting(settingKey, String(value));
    } catch (err: unknown) {
      // Rollback on failure
      setConfig(prev => ({ ...prev, [key]: oldValue }));
      debugLog.error('[OcrSettings] Failed to save setting:', err);
      showGlobalNotification('error', t('settings:ocr.saveFailed', 'Failed to save setting'));
    }
  }, [persistSetting, config, t]);

  // 处理阈值变更（乐观更新 + 失败回滚）
  const handleThresholdChange = useCallback(async (value: number) => {
    if (!config.enabled) return;
    // 🔧 R1-9: clamp 上限与滑块 max(5000) 保持一致
    const clamped = Math.max(0, Math.min(5000, Math.floor(value)));
    const oldValue = config.pdfTextThreshold;
    setConfig(prev => ({ ...prev, pdfTextThreshold: clamped }));
    try {
      await persistSetting('ocr.pdf_text_threshold', String(clamped));
    } catch (err: unknown) {
      // Rollback on failure
      setConfig(prev => ({ ...prev, pdfTextThreshold: oldValue }));
      debugLog.error('[OcrSettings] Failed to save threshold:', err);
      showGlobalNotification('error', t('settings:ocr.saveFailed', 'Failed to save setting'));
    }
  }, [persistSetting, config.enabled, config.pdfTextThreshold, t]);

  // 处理 PDF 预览与索引页数上限变更（乐观更新 + 失败回滚）
  const handlePreviewMaxPagesChange = useCallback(async (rawValue: string) => {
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
      showGlobalNotification('success', t('common:config_saved'));
    } catch (err: unknown) {
      setConfig(prev => ({ ...prev, pdfPreviewMaxPages: oldValue }));
      debugLog.error('[OcrSettings] Failed to save PDF preview max pages:', err);
      showGlobalNotification('error', getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }, [config.pdfPreviewMaxPages, t]);

  // 重置为默认值（并行写入所有 key）
  const handleReset = useCallback(async () => {
    try {
      setSaving(true);
      const save = (key: string, value: string) => saveSetting(key, value);
      await Promise.all([
        save('ocr.enabled', 'true'),
        save('ocr.pdf_text_threshold', '100'),
        save('ocr.images', 'true'),
        save('ocr.scanned_pdf', 'true'),
        invoke('vfs_set_indexing_config', {
          key: 'indexing.pdf_preview_max_pages',
          value: String(DEFAULT_CONFIG.pdfPreviewMaxPages),
        }),
      ]);
      setConfig(DEFAULT_CONFIG);
      showGlobalNotification('success', t('settings:ocr.reset_success'));
    } catch (error: unknown) {
      console.error('重置设置失败:', error);
      showGlobalNotification('error', t('common:messages.error.update_failed', { error: getErrorMessage(error) }));
    } finally {
      setSaving(false);
    }
  }, [t]);

  if (loading) {
    return (
      <div>
        <GroupTitle title={t('settings:ocr.title')} />
        <div className="flex items-center justify-center py-6">
          <CircleNotch size={20} className="animate-spin text-muted-foreground" />
        </div>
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
            disabled={saving}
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
          disabled={saving}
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
          disabled={saving || !config.enabled}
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
          disabled={saving || !config.enabled}
        />

        <SettingRow controlClassName="md:w-[200px]"
          title={t('settings:ocr.pdf.threshold')}
          description={t('settings:ocr.pdf.threshold_desc')}
        >
          <SettingsSlider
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
            value={String(config.pdfPreviewMaxPages)}
            onValueChange={handlePreviewMaxPagesChange}
            disabled={saving}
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
