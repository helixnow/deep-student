/**
 * DeepSeek official account balance query (Host-side, zero Node imports).
 *
 * Official endpoint: GET https://api.deepseek.com/user/balance with Bearer auth.
 * Portable across Desktop and Mobile hosts so the renderer never reads builtin secrets.
 */
import { CommandError } from '../../../kernel/core.ts';
import { AppError } from '../../../platform/errors/api.ts';
import type { VendorConfig } from '../api.ts';

export const DEEPSEEK_VENDOR_ID = 'builtin-deepseek';
export const DEEPSEEK_OFFICIAL_HOST = 'api.deepseek.com';
export const DEEPSEEK_BALANCE_URL = `https://${DEEPSEEK_OFFICIAL_HOST}/user/balance`;
const BALANCE_TIMEOUT_MS = 15_000;

export interface DeepSeekBalanceResult {
  balance: string;
  currency: string;
  fetchedAt: number;
}

export interface DeepSeekBalanceStore {
  vendorConfigForRuntime(vendorId: string): Promise<VendorConfig>;
  decryptApiKeyIfNeeded(apiKey: string): Promise<string>;
}

export type DeepSeekBalanceFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Only official DeepSeek vendors may query the official balance endpoint.
 */
export function isOfficialDeepSeekVendor(
  vendor: Pick<VendorConfig, 'id' | 'providerType' | 'baseUrl' | 'isBuiltin'>,
): boolean {
  if ((vendor.providerType ?? '').trim().toLowerCase() !== 'deepseek') return false;
  const trimmedUrl = (vendor.baseUrl ?? '').trim();
  if ((vendor.isBuiltin || vendor.id.startsWith('builtin-')) && trimmedUrl === '') {
    return true;
  }
  try {
    const host = new URL(trimmedUrl).hostname.toLowerCase();
    return host === DEEPSEEK_OFFICIAL_HOST || host.endsWith(`.${DEEPSEEK_OFFICIAL_HOST}`);
  } catch {
    return false;
  }
}

function isPlaceholderMask(value: string): boolean {
  return value === '' || [...value].every((ch) => ch === '*');
}

function parseBalanceResponse(payload: unknown): { balance: string; currency: string } | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const record = payload as { balance_infos?: unknown };
  if (!Array.isArray(record.balance_infos) || record.balance_infos.length === 0) return null;
  const first = record.balance_infos[0];
  if (typeof first !== 'object' || first === null || Array.isArray(first)) return null;
  const info = first as { total_balance?: unknown; currency?: unknown };
  const balance =
    typeof info.total_balance === 'string'
      ? info.total_balance.trim()
      : typeof info.total_balance === 'number' && Number.isFinite(info.total_balance)
        ? String(info.total_balance)
        : '';
  const currency = typeof info.currency === 'string' ? info.currency.trim() : '';
  if (!balance || !currency) return null;
  return { balance, currency };
}

export async function getDeepSeekBalance(
  args: { vendorId?: string | null },
  deps: {
    store: DeepSeekBalanceStore;
    fetch: DeepSeekBalanceFetch;
    now?: () => number;
  },
): Promise<DeepSeekBalanceResult> {
  const id = (args.vendorId ?? '').trim() || DEEPSEEK_VENDOR_ID;
  const vendor = await deps.store.vendorConfigForRuntime(id);

  if (!isOfficialDeepSeekVendor(vendor)) {
    throw new CommandError(AppError.validation('fetch_failed'));
  }

  const primary = vendor.isBuiltin
    ? vendor.apiKey.trim()
    : (await deps.store.decryptApiKeyIfNeeded(vendor.apiKey)).trim();
  const backupKeys = Array.isArray(vendor.apiKeys) ? vendor.apiKeys.map((item) => item.trim()) : [];
  const key = [primary, ...backupKeys].find((candidate) => !isPlaceholderMask(candidate));
  if (key === undefined) {
    throw new CommandError(AppError.validation('no_api_key'));
  }

  let response: Response;
  try {
    response = await deps.fetch(DEEPSEEK_BALANCE_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    });
  } catch {
    throw new CommandError(AppError.network('fetch_failed'));
  }

  if (response.status === 401 || response.status === 403) {
    throw new CommandError(AppError.llm('unauthorized'));
  }
  if (!response.ok) {
    throw new CommandError(AppError.llm('fetch_failed'));
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new CommandError(AppError.llm('fetch_failed'));
  }

  const parsed = parseBalanceResponse(body);
  if (!parsed) {
    throw new CommandError(AppError.llm('no_balance_info'));
  }

  return {
    balance: parsed.balance,
    currency: parsed.currency,
    fetchedAt: (deps.now ?? Date.now)(),
  };
}
