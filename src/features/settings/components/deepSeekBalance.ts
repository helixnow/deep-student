/**
 * deepSeekBalance - DeepSeek 官方账户余额查询（纯逻辑，无 React 依赖）
 *
 * 官方余额接口：GET https://api.deepseek.com/user/balance，Bearer 认证。
 * 返回 balance_infos[0].total_balance / currency。
 */

import { invoke } from '@tauri-apps/api/core';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import type { VendorConfig } from '@/types';
import { getErrorMessage } from '@/utils/errorUtils';
import { resolveApiKey } from './vendorModelService';

export const DEEPSEEK_OFFICIAL_HOST = 'api.deepseek.com';
export const DEEPSEEK_BALANCE_URL = `https://${DEEPSEEK_OFFICIAL_HOST}/user/balance`;

export interface DeepSeekBalanceInfo {
  currency: string;
  total_balance: string;
  granted_balance?: string;
  topped_up_balance?: string;
}

interface DeepSeekBalanceResponse {
  is_available: boolean;
  balance_infos: DeepSeekBalanceInfo[];
}

export interface DeepSeekBalanceResult {
  balance: string;
  currency: string;
  fetchedAt: number;
}

/**
 * 仅 DeepSeek 官方供应商启用余额查询：
 * providerType=deepseek，且 baseUrl 指向官方域名（内置供应商放行）。
 */
export function isOfficialDeepSeekVendor(vendor: VendorConfig): boolean {
  if ((vendor.providerType ?? '').toLowerCase() !== 'deepseek') return false;
  if (vendor.isBuiltin || vendor.id.startsWith('builtin-')) return true;
  try {
    const host = new URL(vendor.baseUrl.trim()).hostname.toLowerCase();
    return host === DEEPSEEK_OFFICIAL_HOST || host.endsWith(`.${DEEPSEEK_OFFICIAL_HOST}`);
  } catch {
    return false;
  }
}

/** 官方余额接口不使用供应商的 OpenAI-compatible `/v1` 基础地址。 */
export function buildDeepSeekBalanceUrl(): string {
  return DEEPSEEK_BALANCE_URL;
}

function normalizeDeepSeekBalanceError(error: unknown): Error {
  const message = getErrorMessage(error).toLowerCase();
  if (message.includes('no_api_key')) return new Error('no_api_key');
  if (message.includes('unauthorized')) return new Error('unauthorized');
  if (message.includes('no_balance_info')) return new Error('no_balance_info');
  return new Error('fetch_failed');
}

/**
 * 查询余额。fetcher 可注入以便测试；Tauri 运行时默认走后端 `deepseek_get_balance`（安全读取内置凭据），
 * 非 Tauri 环境或注入自定义 fetcher 时走直接 HTTP 查询。
 */
export async function queryDeepSeekBalance(
  vendor: VendorConfig,
  fetcher?: typeof fetch,
): Promise<DeepSeekBalanceResult> {
  const hasTauriRuntime =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

  if (!fetcher && hasTauriRuntime) {
    try {
      return await invoke<DeepSeekBalanceResult>('deepseek_get_balance', {
        vendorId: vendor.id,
      });
    } catch (error: unknown) {
      throw normalizeDeepSeekBalanceError(error);
    }
  }

  const key = await resolveApiKey(vendor);
  if (!key) {
    throw new Error('no_api_key');
  }

  const effectiveFetcher = fetcher ?? (tauriFetch as unknown as typeof fetch);
  const response = await effectiveFetcher(buildDeepSeekBalanceUrl(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}` },
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error('unauthorized');
  }
  if (!response.ok) {
    throw new Error('fetch_failed');
  }

  const data = (await response.json()) as DeepSeekBalanceResponse;
  const info = data.balance_infos?.[0];
  if (!info) {
    throw new Error('no_balance_info');
  }

  return {
    balance: info.total_balance,
    currency: info.currency,
    fetchedAt: Date.now(),
  };
}

export type BalanceAgeKey = 'just_now' | 'minutes_ago' | 'hours_ago' | 'days_ago';

/** 将最近一次查询时间格式化为 i18n 相对时间键（组件层负责翻译）。 */
export function formatBalanceFetchedAt(
  fetchedAt: number,
  now: number = Date.now(),
): { key: BalanceAgeKey; count: number } {
  const elapsedMs = Math.max(0, now - fetchedAt);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return { key: 'just_now', count: 0 };
  if (minutes < 60) return { key: 'minutes_ago', count: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { key: 'hours_ago', count: hours };
  return { key: 'days_ago', count: Math.floor(hours / 24) };
}
