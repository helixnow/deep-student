/**
 * VendorModelFetcher - 通用供应商模型列表获取器
 * 
 * 支持从 OpenAI 兼容 API 和 Google Gemini API 获取模型列表，
 * 让用户选择并批量添加模型到供应商配置中。
 */

import React, { useState, useCallback, useMemo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDown, CaretUp, Check, Clock, DownloadSimple, MagnifyingGlass, Plus, Spinner, Stack } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { ProviderIcon } from '@/components/ui/ProviderIcon';
import { Badge } from '@/components/ui/shad/Badge';
import { Input } from '@/components/ui/shad/Input';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { TauriAPI } from '@/utils/tauriApi';
import { cn } from '@/lib/utils';
import { groupByModelFamily } from './modelFamily';
import { fetchModelsFromVendor, formatVendorModelFetchError } from './vendorModelService';
import type { FetchedModel, VendorModelAddPayload } from './vendorModelService';
import type { VendorConfig } from '@/types';

/** Codex OAuth requires a native authenticated transport, not the generic API-key fetcher. */
export function supportsModelFetching(providerType?: string | null): boolean {
  return providerType?.trim().toLowerCase() !== 'openai_codex';
}

interface VendorModelFetcherProps {
  vendor: VendorConfig;
  existingModelIds: string[];
  onAddModels: (vendor: VendorConfig, models: VendorModelAddPayload[]) => Promise<void>;
}

function ModelIdentity({ model }: { model: FetchedModel }) {
  return (
    <span className="min-w-0 flex-1 text-left whitespace-normal [overflow-wrap:anywhere]">
      {model.label && model.label !== model.id && <span className="block">{model.label}</span>}
      <span className="block font-mono">{model.id}</span>
    </span>
  );
}

export const VendorModelFetcher: React.FC<VendorModelFetcherProps> = ({
  vendor,
  existingModelIds,
  onAddModels,
}) => {
  const { t } = useTranslation(['settings', 'common']);
  const [loading, setLoading] = useState(false);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [addingAll, setAddingAll] = useState(false);
  const [models, setModels] = useState<FetchedModel[]>([]);
  const [lastFetchTime, setLastFetchTime] = useState<number | null>(null);
  const [isFromCache, setIsFromCache] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [existingExpanded, setExistingExpanded] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const cacheKey = `vendor_models.${vendor.id}`;
  const cacheTimeKey = `vendor_models_time.${vendor.id}`;

  const usesNoApiKey = vendor.authMode === 'none' || vendor.noApiKey === true;
  const rawApiKey = vendor.apiKey?.trim() ?? '';
  const fallbackApiKey = [rawApiKey, ...(vendor.apiKeys ?? [])]
    .map(key => key.trim())
    .find(key => key && key !== '***' && !key.split('').every(character => character === '*')) ?? '';
  // Tauri 运行时只会收到掩码；真实凭据由 Rust 命令在受信边界内解析。
  const hasApiKey = usesNoApiKey
    || Boolean(rawApiKey)
    || Boolean(vendor.apiKeys?.some(key => key.trim()));
  const hasBaseUrl = !!(vendor.baseUrl && vendor.baseUrl.trim());

  // 缓存：加载
  const loadCache = useCallback(async (): Promise<boolean> => {
    try {
      const cached = await TauriAPI.getSetting(cacheKey);
      const cachedTime = await TauriAPI.getSetting(cacheTimeKey);
      if (cached && cachedTime) {
        const data = JSON.parse(cached) as FetchedModel[];
        if (Array.isArray(data) && data.length > 0) {
          const valid = data.filter(m => typeof m?.id === 'string' && m.id.trim().length > 0);
          if (valid.length > 0) {
            setModels(valid);
            setLastFetchTime(parseInt(cachedTime));
            setIsFromCache(true);
            return true;
          }
        }
      }
    } catch (e) {
      debugLog.warn(`[VendorModelFetcher] load cache failed for ${vendor.id}:`, e);
    }
    return false;
  }, [cacheKey, cacheTimeKey, vendor.id]);

  // 缓存：保存
  const saveCache = useCallback(async (data: FetchedModel[]) => {
    try {
      await TauriAPI.saveSetting(cacheKey, JSON.stringify(data));
      await TauriAPI.saveSetting(cacheTimeKey, Date.now().toString());
      setLastFetchTime(Date.now());
    } catch (e) {
      debugLog.warn(`[VendorModelFetcher] save cache failed for ${vendor.id}:`, e);
    }
  }, [cacheKey, cacheTimeKey, vendor.id]);

  // 初始加载缓存
  useEffect(() => {
    let cancelled = false;
    if (hasApiKey) {
      void (async () => {
        const loaded = await loadCache();
        if (!cancelled && !loaded) {
          setModels([]);
          setLastFetchTime(null);
          setIsFromCache(false);
        }
      })();
    } else {
      setModels([]);
      setLastFetchTime(null);
      setIsFromCache(false);
    }
    return () => { cancelled = true; };
  }, [hasApiKey, loadCache]);

  // 供应商切换时重置所有状态（防御性：配合 key prop 双重保障）
  useEffect(() => {
    setSearchQuery('');
    setModels([]);
    setLastFetchTime(null);
    setIsFromCache(false);
    setFetchError(null);
  }, [vendor.id]);

  const fetchModels = useCallback(async (forceRefresh = false) => {
    if (!hasBaseUrl) {
      showGlobalNotification('warning', t('settings:vendor_model_fetcher.need_base_url'));
      return;
    }
    if (!hasApiKey) {
      showGlobalNotification('warning', t('settings:vendor_model_fetcher.need_api_key'));
      return;
    }
    if (!forceRefresh) {
      const loaded = await loadCache();
      if (loaded) return;
    }

    setLoading(true);
    setFetchError(null);
    // 注意：刷新期间保留旧列表（如有），让 React 通过稳定的 m.id key 做增量 diff，
    // 避免出现「整列表先全部消失再重新出现」的闪烁。
    setIsFromCache(false);

    try {
      const result = (await fetchModelsFromVendor(vendor, fallbackApiKey))
        .filter(m => typeof m?.id === 'string' && m.id.trim().length > 0);

      // 原子替换：仅在拿到新数据后整体替换，保持已添加项的视觉连续性
      setModels(result);
      await saveCache(result);
      showGlobalNotification('success', t('settings:vendor_model_fetcher.fetch_success', { count: result.length }));
    } catch (err: unknown) {
      const error = formatVendorModelFetchError(err, t);
      debugLog.warn(`[VendorModelFetcher] fetch failed for ${vendor.id}: ${error}`, err);
      const message = t('settings:vendor_model_fetcher.fetch_failed', { error });
      setFetchError(message);
      showGlobalNotification('error', message);
    } finally {
      setLoading(false);
    }
  }, [fallbackApiKey, hasApiKey, hasBaseUrl, loadCache, saveCache, t, vendor]);

  // 过滤 + 分组
  const existingSet = useMemo(() => new Set(existingModelIds.map(id => id.toLowerCase())), [existingModelIds]);

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = models;
    if (q) {
      list = list.filter(m => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
    }
    return list;
  }, [models, searchQuery]);

  const newModels = useMemo(() => filteredModels.filter(m => !existingSet.has(m.id.toLowerCase())), [filteredModels, existingSet]);
  const existingModelsInList = useMemo(() => filteredModels.filter(m => existingSet.has(m.id.toLowerCase())), [filteredModels, existingSet]);

  // 可添加模型按家族分组（GPT-4 / Claude Opus / Gemini 2.5 …）
  // 单家族时也分组，因为远程 list 经常 100+ 模型，sticky 小标题帮助定位
  const newModelGroups = useMemo(
    () => groupByModelFamily(newModels, (m) => m.id),
    [newModels],
  );

  // 单条添加
  const handleAddSingle = async (model: FetchedModel) => {
    setAddingId(model.id);
    try {
      await onAddModels(vendor, [{
        modelId: model.id,
        label: model.label,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
      }]);
      showGlobalNotification('success', t('settings:vendor_model_fetcher.add_success', { count: 1 }));
    } catch (err: unknown) {
      showGlobalNotification('error', t('settings:vendor_model_fetcher.add_failed', { error: formatVendorModelFetchError(err, t) }));
    } finally {
      setAddingId(null);
    }
  };

  // 全部添加（未添加的）
  const handleAddAll = async () => {
    if (newModels.length === 0) return;
    setAddingAll(true);
    try {
      await onAddModels(vendor, newModels.map(m => ({
        modelId: m.id,
        label: m.label,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
      })));
      showGlobalNotification('success', t('settings:vendor_model_fetcher.add_success', { count: newModels.length }));
    } catch (err: unknown) {
      showGlobalNotification('error', t('settings:vendor_model_fetcher.add_failed', { error: formatVendorModelFetchError(err, t) }));
    } finally {
      setAddingAll(false);
    }
  };

  const formatTime = (ts: number | null) => {
    if (!ts) return '';
    const diff = Date.now() - ts;
    if (diff < 60000) return t('settings:vendor_model_fetcher.just_now');
    if (diff < 3600000) return t('settings:vendor_model_fetcher.minutes_ago', { minutes: Math.floor(diff / 60000) });
    if (diff < 86400000) return t('settings:vendor_model_fetcher.hours_ago', { hours: Math.floor(diff / 3600000) });
    return new Date(ts).toLocaleString();
  };

  const setupHint = !hasBaseUrl
    ? t('settings:vendor_model_fetcher.need_base_url')
    : !hasApiKey ? t('settings:vendor_model_fetcher.need_api_key') : null;

  return (
    <div className="overflow-hidden rounded-lg border border-border/50 bg-muted/10">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
        {models.length > 0 && (
          <div className="relative min-w-0 flex-[1_1_10rem]">
            <MagnifyingGlass className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              type="search"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder={t('settings:vendor_model_fetcher.search_placeholder')}
              aria-label={t('settings:vendor_model_fetcher.search_placeholder')}
              className="pl-8 h-7 text-xs border-0 bg-transparent [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:text-lg"
            />
          </div>
        )}
        {setupHint ? (
          <p className="text-xs text-muted-foreground">{setupHint}</p>
        ) : (
          <>
            {models.length === 0 && !fetchError && (
              <p className="min-w-0 flex-[1_1_10rem] text-xs text-muted-foreground">
                {lastFetchTime
                  ? t('settings:vendor_model_fetcher.empty_result')
                  : t('settings:vendor_model_fetcher.click_fetch')}
              </p>
            )}
            <DsButton
              variant="outline"
              size="sm"
              onClick={() => fetchModels(true)}
              disabled={loading}
              className="shrink-0"
            >
              {loading ? <Spinner className="h-3.5 w-3.5 animate-spin" /> : <DownloadSimple className="h-3.5 w-3.5" />}
              {loading
                ? t('settings:vendor_model_fetcher.fetching')
                : t(models.length ? 'settings:vendor_model_fetcher.refresh' : 'settings:vendor_model_fetcher.fetch_button')}
            </DsButton>
          </>
        )}
      </div>

      {fetchError && (
        <div
          role="alert"
          data-testid="vendor-model-fetcher-error"
          className="px-3 py-2 text-xs text-destructive bg-destructive/5 border-b border-destructive/20 break-words"
        >
          {fetchError}
        </div>
      )}

      {/* 模型列表 */}
      {models.length > 0 && (
        <>
          {/* 工具栏：计数 + 全部添加 */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-y border-border/20 bg-muted/20">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Stack className="h-3 w-3" aria-hidden="true" />
                {t('settings:vendor_model_fetcher.model_count', { count: models.length })}
              </span>
              {lastFetchTime && (
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <Clock className="h-3 w-3" />
                  {formatTime(lastFetchTime)}
                  {isFromCache && (
                    <Badge variant="outline" className="text-2xs px-1 py-0 leading-tight">
                      {t('settings:vendor_model_fetcher.cached')}
                    </Badge>
                  )}
                </span>
              )}
            </div>
            {newModels.length > 0 && (
              <DsButton
                variant="outline"
                size="sm"
                onClick={handleAddAll}
                disabled={addingAll}
              >
                {addingAll ? <Spinner className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
                {t('settings:vendor_model_fetcher.add_all_new', { count: newModels.length })}
              </DsButton>
            )}
          </div>

          {/* 内联卡片给明确高度 */}
          <CustomScrollArea
            className="h-60"
            viewportClassName="overscroll-contain"
            trackOffsetTop={4}
            trackOffsetBottom={4}
          >
            <div className="py-1">
              {/* 可添加的模型 - 按家族分组 */}
              {newModelGroups.map((group) => (
                <div key={group.family.id}>
                  <div
                    className={cn(
                      'sticky top-0 z-10 flex items-baseline gap-1.5',
                      'px-3 py-1 text-2xs font-medium uppercase tracking-wider text-muted-foreground/70',
                      'bg-background',
                      'border-b border-border/30'
                    )}
                  >
                    <span>{group.family.label}</span>
                    <span className="text-muted-foreground/40" aria-hidden="true">·</span>
                    <span className="tabular-nums normal-case tracking-normal text-muted-foreground/60">{group.items.length}</span>
                  </div>
                  {group.items.map(m => (
                    <DsButton
                      key={m.id}
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => handleAddSingle(m)}
                      disabled={addingId === m.id}
                      className={cn(
                        "!h-auto justify-start gap-2 w-full rounded-none !border-0 px-3 py-1.5 text-xs font-normal text-left transition-colors",
                        "hover:bg-[var(--interactive-hover)] text-foreground",
                        addingId === m.id && "opacity-50 pointer-events-none"
                      )}
                    >
                      <ProviderIcon modelId={m.id} size={16} showTooltip={false} variant="color" style={{ opacity: 0.7 }} />
                      <ModelIdentity model={m} />
                      <span className="shrink-0 text-muted-foreground/50 group-hover:text-primary">
                        {addingId === m.id
                          ? <Spinner className="h-3.5 w-3.5 animate-spin" />
                          : <Plus className="h-3.5 w-3.5" />
                        }
                      </span>
                    </DsButton>
                  ))}
                </div>
              ))}

              {/* 已添加的模型 - 可折叠 */}
              {existingModelsInList.length > 0 && (
                <>
                  {newModels.length > 0 && <div className="my-1 border-t border-border/20" />}
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setExistingExpanded(v => !v)}
                    aria-expanded={existingExpanded}
                    aria-controls="vendor-model-fetcher-existing-list"
                    className={cn(
                      '!h-auto justify-between w-full gap-2 rounded-none !border-0 px-3 py-1.5 font-normal',
                      'text-2xs uppercase tracking-wider text-muted-foreground/60',
                      'hover:text-muted-foreground hover:bg-[var(--interactive-hover)]',
                      'transition-colors'
                    )}
                  >
                    <span className="flex items-baseline gap-1.5">
                      <span>{t('settings:vendor_model_fetcher.already_added')}</span>
                      <span className="tabular-nums normal-case tracking-normal text-muted-foreground/40">
                        {existingModelsInList.length}
                      </span>
                    </span>
                    <span className="shrink-0 text-muted-foreground/50" aria-hidden="true">
                      {existingExpanded ? <CaretUp className="h-3 w-3" /> : <CaretDown className="h-3 w-3" />}
                    </span>
                  </DsButton>
                  <div
                    id="vendor-model-fetcher-existing-list"
                    className={cn(
                      'grid transition-all duration-300 ease-in-out',
                      existingExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                    )}
                  >
                    <div className="overflow-hidden">
                      {existingModelsInList.map(m => (
                        <div
                          key={m.id}
                          className="flex items-center gap-2 w-full px-3 py-1.5 text-xs text-muted-foreground"
                        >
                          <ProviderIcon
                            modelId={m.id}
                            size={16}
                            showTooltip={false}
                            variant="color"
                            style={{ filter: 'grayscale(1)', opacity: 0.3 }}
                          />
                          <ModelIdentity model={m} />
                          <Check className="h-3.5 w-3.5 text-success shrink-0" />
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {/* 无匹配 */}
              {filteredModels.length === 0 && (
                <div className="text-center text-xs text-muted-foreground py-6">
                  {t('settings:vendor_model_fetcher.no_match')}
                </div>
              )}
            </div>
          </CustomScrollArea>
        </>
      )}
    </div>
  );
};
