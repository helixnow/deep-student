import type { DstuNode } from '@/dstu/types';

// Single graded essays have the same node type but no session draft.
export function isEssaySession(node: DstuNode): boolean {
  return node.type === 'essay' && node.id.startsWith('essay_session_');
}

export type DraftSnapshot = number | 'unknown';

// A snapshot of the shared body only. Never put the draft in a node, cover or search excerpt.
export async function readDraftSnapshot(sessionId: string): Promise<DraftSnapshot> {
  try {
    // Only initialize settings in an open session preview. Without a host, even the strict
    // read falls back to browser storage and cannot confirm a shared draft.
    const [{ isTauriRuntime }, { getSettingStrict }] = await Promise.all([
      import('@/utils/shared'), import('@/utils/settingsApi'),
    ]);
    if (!isTauriRuntime) return 'unknown';
    const raw = await getSettingStrict(`essay.draft.${sessionId}`);
    if (raw === null || !raw.trim()) return 0;

    // Legacy drafts contain plain text. A damaged or unfamiliar record is not an empty draft.
    let body = raw;
    const first = raw.trimStart()[0];
    if (first === '{' || first === '[') {
      const record: unknown = JSON.parse(raw);
      if (!record || typeof record !== 'object') return 'unknown';
      if (!('inputText' in record)) {
        return 'topicText' in record && typeof record.topicText === 'string' ? 0 : 'unknown';
      }
      if (typeof record.inputText !== 'string') return 'unknown';
      body = record.inputText;
    }
    // Count Unicode code points, including whitespace, like the writing editor.
    return body.trim() ? Array.from(body).length : 0;
  } catch {
    return 'unknown';
  }
}
