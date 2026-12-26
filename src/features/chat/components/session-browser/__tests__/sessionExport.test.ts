import { beforeEach, expect, it, vi } from 'vitest';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { fileManager } from '@/utils/fileManager';
import {
  exportConversationSnapshotMeta,
  exportConversationSnapshotMessages,
  type ConversationSnapshotMeta,
} from '../../../api/sessionBrowserApi';
import { exportConversationSnapshotToFile } from '../sessionExport';

vi.mock('@/utils/fileManager', () => ({ fileManager: { saveTextFile: vi.fn() } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('../../../api/sessionBrowserApi', () => ({
  exportConversationSnapshotMeta: vi.fn(),
  exportConversationSnapshotMessages: vi.fn(),
}));

const sessionId = 'conversation';
const meta: ConversationSnapshotMeta = {
  format: 'deepstudent-conversation-snapshot', version: 1, appVersion: '1', exportedAt: 'start',
  session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: 'then', updatedAt: 'before' },
  sessionState: { sessionId, updatedAt: 'before' },
  messageCount: 1, pageSize: 100,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(fileManager.saveTextFile).mockResolvedValue({ canceled: true });
  vi.mocked(exportConversationSnapshotMeta).mockResolvedValueOnce(meta);
  vi.mocked(exportConversationSnapshotMessages).mockResolvedValue({
    messages: [{ id: 'message', sessionId, role: 'user', blockIds: ['block'], timestamp: 1 }],
    blocks: [{ id: 'block', messageId: 'message', type: 'content', status: 'success', content: 'Draft' }],
    nextOffset: null,
  });
});

it.each([
  ['session', { ...meta, session: { ...meta.session, updatedAt: 'after' } }],
  ['session state', { ...meta, sessionState: { sessionId, updatedAt: 'after' } }],
  ['removed session state', { ...meta, sessionState: null }],
] as const)('does not offer a mixed single-page snapshot when the %s changes during export', async (_, latest) => {
  vi.mocked(exportConversationSnapshotMeta).mockResolvedValueOnce(latest);
  await exportConversationSnapshotToFile({ sessionId });

  expect(fileManager.saveTextFile).not.toHaveBeenCalled();
  expect(showGlobalNotification).toHaveBeenCalledWith('error', expect.any(String));
});

it('saves a stable single-page snapshot even though the metadata reads have different export times', async () => {
  vi.mocked(exportConversationSnapshotMeta).mockResolvedValueOnce({ ...meta, exportedAt: 'end' });
  await exportConversationSnapshotToFile({ sessionId });

  expect(fileManager.saveTextFile).toHaveBeenCalledOnce();
  expect(JSON.parse(vi.mocked(fileManager.saveTextFile).mock.calls[0][0].content)).toMatchObject({
    session: meta.session, sessionState: meta.sessionState, exportedAt: 'start',
    messages: [{ id: 'message' }], blocks: [{ id: 'block' }],
  });
});
