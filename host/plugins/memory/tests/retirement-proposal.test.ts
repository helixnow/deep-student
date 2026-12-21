import { expect, it } from 'vitest';
import { setupMemoryHost } from './support.ts';
import { emptyProfileUpdate } from '../src/learner-profile.ts';

it('only retires the weak point inspected by the proposal, including after a same-name replacement', async () => {
  const { host, dispose } = await setupMemoryHost();
  try {
    await host.invoke('memory_create_root_folder', { title: '学习记忆' });
    const provider = host.ctx.memoryProvider;
    const key = { subject: '物理', knowledge_point: '受力' };
    const dated = { ...key, evidence_count: 1, error_pattern: '旧证据', last_seen: '2020-01-01' };
    const add = (point: typeof dated) => provider.mutateFromUser({
      kind: 'update_profile', update: { ...emptyProfileUpdate(), weak_points_add: [point] },
    }).learnerProfile;
    const remove = { kind: 'update_profile' as const, update: { ...emptyProfileUpdate(), weak_points_remove: [key] } };
    const original = add(dated);
    const proposal = provider.reflect!().proposals.find(p => p.kind === 'retire_stale_weak_point');
    expect.soft(proposal?.suggestedPayload).toMatchObject({ ...key, profileVersion: original.version, last_seen: dated.last_seen });
    const oldRequest = { ...remove, expectedRetirement: { profileVersion: original.version, lastSeen: dated.last_seen } };
    provider.mutateFromUser(remove);
    const replacement = add({ ...dated, error_pattern: '新证据' });
    const stale = provider.mutateFromUser(oldRequest);
    expect(stale.learnerProfile).toEqual(replacement);
    expect(provider.inspect().learnerProfile).toEqual(replacement);
    const current = { ...oldRequest, expectedRetirement: { profileVersion: replacement.version, lastSeen: dated.last_seen } };
    expect(provider.mutateFromUser(current).learnerProfile.weak_points).toEqual([]);
  } finally {
    await dispose();
  }
});
