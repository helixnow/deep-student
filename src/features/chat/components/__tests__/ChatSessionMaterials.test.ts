import { describe, expect, it, vi } from 'vitest';
import type { Message } from '../../core/types/message';
import type { ArtifactEntry } from '../../core/store/artifactRegistry';
import { listSessionMaterials } from '../ChatSessionMaterials';

vi.mock('../../core/session/sessionManager', () => ({ sessionManager: {} }));
vi.mock('../../utils/contextRefPreview', () => ({}));
vi.mock('@/components/UnifiedNotification', () => ({}));

const file = (resourceId: string) => ({ typeId: 'file', resourceId, displayName: 'report.pdf' });
const artifact = (id: string, sourceMessageId = 'm2'): ArtifactEntry => ({
  artifactId: id, kind: 'file', targetId: id, title: 'report.pdf', sourceMessageId, createdAt: 12,
});

describe('session materials', () => {
  it('keeps namesakes, coalesces linked attachments and uses the latest visible message', () => {
    const messages = new Map<string, Message>([
      ['m1', { _meta: { contextSnapshot: { userRefs: [file('a'), file('b')] } } } as Message],
      ['m2', {
        _meta: { contextSnapshot: { userRefs: [file('a'), { ...file('auto'), autoLoaded: true }] } },
        attachments: [
          { resourceId: 'a', sourceId: 'file_a', name: 'report.pdf' },
          { id: 'att_res_a', name: 'report.pdf' },
          { sourceId: 'file_failed', status: 'error' },
        ],
      } as Message],
      ['m3', { _meta: { contextSnapshot: { userRefs: [file('other')] } } } as Message],
    ]);
    const materials = listSessionMaterials(['m1', 'm2'], messages, [artifact('file_a'), artifact('c', 'm3')]);
    expect(materials.map(m => [m.key, m.messageId])).toEqual([['a', 'm2'], ['b', 'm1']]);
  });

  it('honours hidden, pinned and renamed outputs and does not infer a VFS target from attachment UI ids', () => {
    const messages = new Map<string, Message>([['m2', { attachments: [
      { id: 'file_real', name: 'report.pdf' }, { id: 'att_res_ui', name: 'report.pdf' },
    ] } as Message]]);
    const materials = listSessionMaterials(['m2'], messages, [artifact('a'), artifact('b'), artifact('c')], {
      artifactMeta: { b: { hidden: true }, c: { pinned: true, alias: 'Appendix' } },
    });
    expect(materials.map(m => m.key)).toEqual(['c', 'file_real', 'a']);
    expect(materials[0].title).toBe('Appendix');
  });
});
