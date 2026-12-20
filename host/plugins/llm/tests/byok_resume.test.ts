import { expect, it } from 'vitest';
import { createTestHost } from './host.ts';
import plugin from '../index.ts';

it('checks a BYOK retry against the current credential before saving any profiles', async () => {
  const values = new Map<string, string>();
  const secrets = new Map<string, string>();
  let pauseLookup: (() => Promise<void>) | undefined;
  const host = await createTestHost({ plugins: [plugin], provide: {
    settings: {
      get: (key: string) => values.get(key) ?? null,
      save: (key: string, value: string) => { values.set(key, value); },
      getSecret: async (key: string) => {
        const value = secrets.get(key) ?? null;
        if (key === 'builtin-deepseek.api_key' && pauseLookup) await pauseLookup();
        return value;
      },
      saveSecret: async (key: string, value: string) => { secrets.set(key, value); },
      deleteSecret: async (key: string) => secrets.delete(key),
    },
    secrets: { isEncryptedFormat: () => false },
  } });
  try {
    const id = 'builtin-deepseek';
    const baseUrl = 'https://fixture.invalid/v1';
    const update = (apiKey: string) => host.invoke('save_vendor_configs', {
      configs: [{ id, baseUrl, apiKey, providerType: 'deepseek', isBuiltin: true, name: 'DeepSeek' }],
    });
    const profiles = [{ id: 'profile-1', label: 'Chat', model: 'chat', vendorId: id }];
    const resumeVendor = { id, baseUrl, apiKey: 'fixture-original' };
    await update(resumeVendor.apiKey);
    await host.invoke('save_model_profiles', { profiles: [] });
    await update('fixture-new');
    const before = values.get('model_profiles');
    await expect(host.invoke('save_model_profiles', { profiles, resumeVendor })).rejects.toEqual({
      error_type: 'Conflict', message: 'Provider changed during setup', details: null,
    });
    expect(values.get('model_profiles')).toBe(before);
    expect(secrets.get(id + '.api_key')).toBe('fixture-new');
    const assignments = { model2_config_id: 'profile-1' };
    await expect(host.invoke('save_model_assignments', { assignments, resumeVendor })).rejects.toMatchObject({
      error_type: 'Conflict',
    });
    expect(values.has('model_assignments')).toBe(false);

    await update(resumeVendor.apiKey);
    await host.invoke('save_model_profiles', { profiles, resumeVendor });
    expect(values.get('model_profiles')).toContain('profile-1');
    expect(values.get('model_profiles')).not.toContain(resumeVendor.apiKey);
    await host.invoke('save_model_assignments', { assignments, resumeVendor });
    expect(values.get('model_assignments')).toContain('profile-1');

    // A second editor must not change the credential between comparison and persistence.
    let resume!: () => void;
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    pauseLookup = () => new Promise<void>(resolve => { resume = resolve; started(); });
    const saving = host.invoke('save_model_profiles', { profiles, resumeVendor });
    await reading;
    const editing = update('fixture-concurrent');
    await new Promise<void>(resolve => setImmediate(resolve));
    const keyDuringSave = secrets.get(id + '.api_key');
    pauseLookup = undefined;
    resume();
    await Promise.all([saving, editing]);
    expect(keyDuringSave).toBe(resumeVendor.apiKey);
    expect(secrets.get(id + '.api_key')).toBe('fixture-concurrent');
    await expect(host.invoke('save_model_assignments', { assignments, resumeVendor })).rejects.toMatchObject({
      error_type: 'Conflict',
    });
  } finally {
    await host.dispose();
  }
});
