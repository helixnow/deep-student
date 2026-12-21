import { DataGovernanceApi } from '@/api/dataGovernance';

export function isSyncCancellation(message: string | null | undefined): boolean {
  return /同步已取消|\bcancel(?:led|ed)\b/i.test(message ?? '');
}

/** An unreadable quarantine cannot establish that every change was applied. */
export async function readQuarantineCount(): Promise<number | null> {
  try {
    const rows = await DataGovernanceApi.listQuarantine(500, 0);
    return Array.isArray(rows) ? rows.length : null;
  } catch {
    return null;
  }
}
