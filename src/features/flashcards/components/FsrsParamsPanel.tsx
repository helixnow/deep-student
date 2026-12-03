/**
 * FSRS 记忆参数面板（只读，Wave2-E R5-07）
 *
 * 展示到期队列的 Stability / Difficulty 聚合：
 * - 数据源：`fsrs_get_due`（已返回 flatten 的 FsrsCardState，含 stability/difficulty），
 *   不新增后端命令、不写任何数据、不上传（纯本地 invoke 读取）。
 * - 未复习过的新卡两参数为 null：按「暂无参数」诚实计数，不编造默认值。
 * - 后端 fsrs_get_due 上限 500：打满时明确标注「仅统计前 500 张」。
 * - 文案全部走 defaultValue，不改 flashcards.json（本轮 locale 文件非独占）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Brain, CaretDown, CaretUp } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { addTypedEventListener } from '@/events';
import { FSRS_STATS_REFRESH_EVENT, subscribeFlashcardsDueRefresh } from '../events';
import { parseSchedulerConfig } from '../schedulerConfig';

/** FSRS-6 标准 21 维默认权重向量（w[0]..w[20]） */
export const DEFAULT_FSRS6_WEIGHTS: readonly number[] = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194,
  0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
  1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

/** fsrs_get_due 后端硬上限（get_due_inner: limit.min(500)） */
const DUE_SAMPLE_LIMIT = 500;

interface DueParamsRow {
  stability: number | null;
  difficulty: number | null;
}

function readFinite(row: Record<string, unknown>, key: string): number | null {
  const raw = row[key];
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return null;
}

/** 只取本面板需要的两个调度参数；缺失/非法一律归 null（= 暂无参数） */
export function parseDueParamsRows(result: unknown): DueParamsRow[] | null {
  if (!Array.isArray(result)) return null;
  const rows: DueParamsRow[] = [];
  for (const item of result) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    rows.push({
      stability: readFinite(row, 'stability'),
      difficulty: readFinite(row, 'difficulty'),
    });
  }
  return rows;
}

interface NumericSummary {
  count: number;
  mean: number;
  median: number;
  min: number;
  max: number;
}

export function summarize(values: number[]): NumericSummary | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    count: sorted.length,
    mean: sum / sorted.length,
    median,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
  };
}

/** Stability（天）短格式：<1d 展示小时，其余保留一位小数天 */
function formatStabilityDays(days: number): string {
  if (days < 1) return `${Math.max(0.1, Math.round(days * 24 * 10) / 10)}h`;
  if (days < 100) return `${Math.round(days * 10) / 10}d`;
  return `${Math.round(days)}d`;
}

function formatDifficulty(value: number): string {
  return (Math.round(value * 10) / 10).toFixed(1);
}

interface Bucket {
  key: string;
  label: string;
  count: number;
}

type Status = 'loading' | 'ready' | 'unavailable';

export const FsrsParamsPanel: React.FC = () => {
  const { t } = useTranslation('flashcards');
  const [status, setStatus] = useState<Status>('loading');
  const [rows, setRows] = useState<DueParamsRow[]>([]);
  const [customWeights, setCustomWeights] = useState<number[]>([]);
  const [v7, setV7] = useState(false);
  const [weightsExpanded, setWeightsExpanded] = useState(false);
  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    void Promise.resolve(invoke<unknown>('fsrs_get_scheduler_config'))
      .then((rawConfig) => {
        if (!mountedRef.current || requestId !== requestIdRef.current) return;
        const parsedConfig = parseSchedulerConfig(rawConfig);
        setV7(parsedConfig?.model === 'fsrs-7');
        if (parsedConfig && parsedConfig.fsrsParams.length > 0) {
          setCustomWeights(parsedConfig.fsrsParams);
        } else {
          setCustomWeights([]);
        }
      })
      .catch(() => {});
    try {
      const result = await invoke<unknown>('fsrs_get_due', { limit: DUE_SAMPLE_LIMIT, readOnly: true });
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      const parsed = parseDueParamsRows(result);
      if (!parsed) {
        setStatus('unavailable');
        return;
      }
      setRows(parsed);
      setStatus('ready');
    } catch {
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      setStatus('unavailable');
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    const onRefresh = () => void load();
    const unsubscribeStats = addTypedEventListener(FSRS_STATS_REFRESH_EVENT, onRefresh);
    const unsubscribeDue = subscribeFlashcardsDueRefresh(onRefresh);
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      unsubscribeStats();
      unsubscribeDue();
    };
  }, [load]);

  const stabilityValues = useMemo(
    () => rows.map((row) => row.stability).filter((v): v is number => v != null),
    [rows],
  );
  const difficultyValues = useMemo(
    () => rows.map((row) => row.difficulty).filter((v): v is number => v != null),
    [rows],
  );
  const stability = useMemo(() => summarize(stabilityValues), [stabilityValues]);
  const difficulty = useMemo(() => summarize(difficultyValues), [difficultyValues]);

  const stabilityBuckets = useMemo<Bucket[]>(() => {
    const buckets: Array<{ key: string; label: string; test: (v: number) => boolean }> = [
      { key: 'lt1d', label: t('stats.fsrsParams.bucketLt1d', { defaultValue: '<1d' }), test: (v) => v < 1 },
      { key: '1to7d', label: t('stats.fsrsParams.bucket1to7d', { defaultValue: '1–7d' }), test: (v) => v >= 1 && v < 7 },
      { key: '7to30d', label: t('stats.fsrsParams.bucket7to30d', { defaultValue: '7–30d' }), test: (v) => v >= 7 && v < 30 },
      { key: 'gte30d', label: t('stats.fsrsParams.bucketGte30d', { defaultValue: '≥30d' }), test: (v) => v >= 30 },
    ];
    return buckets.map((bucket) => ({
      key: bucket.key,
      label: bucket.label,
      count: stabilityValues.filter(bucket.test).length,
    }));
  }, [stabilityValues, t]);

  const difficultyBuckets = useMemo<Bucket[]>(() => {
    // 题目难度定义域 [1,10]；按低/中/高三段聚合
    const buckets: Array<{ key: string; label: string; test: (v: number) => boolean }> = [
      { key: 'low', label: t('stats.fsrsParams.difficultyLow', { defaultValue: 'Easier (<4)' }), test: (v) => v < 4 },
      { key: 'mid', label: t('stats.fsrsParams.difficultyMid', { defaultValue: 'Moderate (4–7)' }), test: (v) => v >= 4 && v < 7 },
      { key: 'high', label: t('stats.fsrsParams.difficultyHigh', { defaultValue: 'Harder (≥7)' }), test: (v) => v >= 7 },
    ];
    return buckets.map((bucket) => ({
      key: bucket.key,
      label: bucket.label,
      count: difficultyValues.filter(bucket.test).length,
    }));
  }, [difficultyValues, t]);

  const sampled = rows.length;
  const withParams = Math.min(stabilityValues.length, difficultyValues.length);
  const withoutParams = sampled - Math.max(stabilityValues.length, difficultyValues.length);
  const stabilityMax = Math.max(1, ...stabilityBuckets.map((bucket) => bucket.count));

  const localNote = t('stats.fsrsParams.localNote', {
    defaultValue: 'Summarized locally from your due queue; nothing is uploaded',
  });

  const formatDurationLocalized = useCallback((days: number): string => {
    if (days < 1) {
      const hours = Math.max(0.1, Math.round(days * 24 * 10) / 10);
      return t('stats.memory.span.hours', { value: hours, defaultValue: `${hours} h` });
    }
    const rounded = days < 100 ? Math.round(days * 10) / 10 : Math.round(days);
    return t('stats.memory.span.days', { value: rounded, defaultValue: `${rounded} d` });
  }, [t]);

  let summaryLine: React.ReactNode;
  let advancedBody: React.ReactNode = null;
  if (status === 'loading') {
    summaryLine = (
      <p className="wb-fcx-note">
        {t('stats.fsrsParams.loading', { defaultValue: 'Reading the due queue…' })}
      </p>
    );
  } else if (status === 'unavailable') {
    summaryLine = (
      <p className="wb-fcx-note">
        {t('stats.fsrsParams.unavailable', {
          defaultValue: 'Memory profile unavailable on this backend',
        })}
      </p>
    );
  } else if (sampled === 0) {
    summaryLine = (
      <p className="wb-fcx-note">
        {t('stats.fsrsParams.emptyQueue', {
          defaultValue: 'No cards are due right now, so there is no memory profile to summarize',
        })}
      </p>
    );
  } else if (!stability || !difficulty) {
    summaryLine = (
      <p className="wb-fcx-note">
        {t('stats.fsrsParams.allNew', {
          defaultValue: sampled === 1
            ? 'The due queue has {{count}} new card with no reviews yet; intervals will calibrate automatically after your first review'
            : 'The due queue has {{count}} new cards with no reviews yet; intervals will calibrate automatically after your first review',
          count: sampled,
        })}
      </p>
    );
  } else {
    summaryLine = (
      <p className="wb-fcx-note">
        {t('stats.fsrsParams.overviewLine', {
          defaultValue: 'Memory stability average: {{stability}} · {{withParams}} / {{sampled}} profiled cards',
          stability: formatDurationLocalized(stability.mean),
          withParams,
          sampled,
        })}
      </p>
    );

    const metrics = [
      {
        key: 'stabilityMedian',
        label: t('stats.fsrsParams.stabilityMedian', { defaultValue: 'Memory stability median' }),
        value: formatStabilityDays(stability.median),
      },
      {
        key: 'stabilityMean',
        label: t('stats.fsrsParams.stabilityMean', { defaultValue: 'Memory stability mean' }),
        value: formatStabilityDays(stability.mean),
      },
      {
        key: 'stabilityRange',
        label: t('stats.fsrsParams.stabilityRange', { defaultValue: 'Stability range (days retained)' }),
        value: `${formatStabilityDays(stability.min)} ~ ${formatStabilityDays(stability.max)}`,
      },
      {
        key: 'difficultyMedian',
        label: t('stats.fsrsParams.difficultyMedian', { defaultValue: 'Item difficulty median' }),
        value: formatDifficulty(difficulty.median),
      },
      {
        key: 'difficultyMean',
        label: t('stats.fsrsParams.difficultyMean', { defaultValue: 'Item difficulty mean' }),
        value: formatDifficulty(difficulty.mean),
      },
      {
        key: 'withParams',
        label: t('stats.fsrsParams.withParams', { defaultValue: 'Cards with memory profile' }),
        value: `${withParams} / ${sampled}`,
      },
    ];

    advancedBody = (
      <>
        <dl className="wb-fcx-metrics">
          {metrics.map((metric) => (
            <div key={metric.key} className="wb-fcx-metric">
              <dt>{metric.label}</dt>
              <dd>{metric.value}</dd>
            </div>
          ))}
        </dl>

        <div className="wb-fcx-bars" aria-label={t('stats.fsrsParams.stabilityHistogram', { defaultValue: 'Memory stability distribution' })}>
          {stabilityBuckets.map((bucket) => (
            <div
              key={bucket.key}
              className="wb-fcx-bar"
              title={`${bucket.label} · ${bucket.count}`}
            >
              <span className="wb-fcx-bar-count">{bucket.count > 0 ? bucket.count : ''}</span>
              <div className="wb-fcx-bar-track">
                <div
                  className="wb-fcx-bar-fill"
                  style={{
                    height: `${Math.max(bucket.count > 0 ? 4 : 2, (bucket.count / stabilityMax) * 100)}%`,
                  }}
                />
              </div>
              <span className="wb-fcx-bar-label">{bucket.label}</span>
            </div>
          ))}
        </div>

        <div className="wb-fcx-rating-legend">
          {difficultyBuckets.map((bucket) => (
            <span key={bucket.key} className="wb-fcx-legend-item">
              <span className="wb-fcx-legend-dot" />
              {bucket.label}
              <span className="wb-fcx-legend-strong">{bucket.count}</span>
            </span>
          ))}
        </div>

        {withoutParams > 0 ? (
          <p className="wb-fcx-footnote">
            {t('stats.fsrsParams.newExcluded', {
              defaultValue: withoutParams === 1
                ? '{{count}} more unseen new card has no memory profile yet and is excluded'
                : '{{count}} more unseen new cards have no memory profile yet and are excluded',
              count: withoutParams,
            })}
          </p>
        ) : null}
        {sampled >= DUE_SAMPLE_LIMIT ? (
          <p className="wb-fcx-footnote">
            {t('stats.fsrsParams.sampleCapped', {
              defaultValue: 'The due queue has over {{limit}} cards; summarizing the first {{limit}}',
              limit: DUE_SAMPLE_LIMIT,
            })}
          </p>
        ) : null}
      </>
    );
  }

  const activeWeights = customWeights.length === 21 ? customWeights : DEFAULT_FSRS6_WEIGHTS;
  // This panel describes the V6 single-stability and 21-weight model.
  if (v7) return null;
  const vectorPreview = `[${activeWeights.slice(0, 4).map((w) => w.toFixed(4)).join(', ')}, …, ${activeWeights[activeWeights.length - 1]!.toFixed(4)}]`;

  return (
    <section className="wb-fcx-panel wb-fcx-span-2" data-testid="fsrs-params-panel">
      <div className="wb-fcx-panel-head">
        <h3 className="wb-fcx-panel-title">
          <Brain size={14} weight="duotone" />
          {t('stats.fsrsParams.title', { defaultValue: 'Memory stability & review pacing' })}
        </h3>
        <p className="wb-fcx-panel-sub">
          {t('stats.fsrsParams.subtitle', {
            defaultValue: 'Automatically calibrates review intervals from your review history',
          })}
          {' · '}
          {localNote}
        </p>
      </div>
      <div className="wb-fcx-panel-body">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">{summaryLine}</div>
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={weightsExpanded}
            onClick={() => setWeightsExpanded((prev) => !prev)}
            className="gap-1 text-xs font-normal text-muted-foreground"
          >
            <span>
              {weightsExpanded
                ? t('stats.fsrsParams.collapseWeights', { defaultValue: 'Hide advanced algorithm parameters' })
                : t('stats.fsrsParams.expandWeights', { defaultValue: 'Show advanced algorithm parameters' })}
            </span>
            {weightsExpanded ? <CaretUp size={12} /> : <CaretDown size={12} />}
          </DsButton>
        </div>

        {weightsExpanded ? (
          <div className="mt-3 space-y-3 border-t border-border/40 pt-3">
            {advancedBody}
            <div className="border-t border-border/40 pt-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="shrink-0 text-muted-foreground">
                  {customWeights.length === 21
                    ? t('stats.fsrsParams.weightsCustom', { defaultValue: 'Adaptive Memory Scheduler personalized parameters' })
                    : t('stats.fsrsParams.weightsDefault', { defaultValue: 'Adaptive Memory Scheduler default parameters' })}
                </span>
                <code className="truncate font-mono text-2xs tabular-nums text-foreground/80">
                  w = {vectorPreview}
                </code>
              </div>
              <div
                className="mt-2 grid grid-cols-3 gap-x-3 gap-y-1 rounded-lg bg-foreground/[0.025] px-3 py-2 font-mono text-xs tabular-nums sm:grid-cols-7"
                data-testid="fsrs-weights-detail"
              >
                {activeWeights.map((weight, index) => (
                  <div key={index} className="flex items-baseline justify-between gap-1">
                    <span className="text-muted-foreground">w[{index}]</span>
                    <span className="text-foreground/90">{weight.toFixed(4)}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
};

export default FsrsParamsPanel;
