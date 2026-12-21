import { afterEach, beforeEach, expect, it } from 'vitest';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import type { SecureStore } from '../../../platform/secrets/api.ts';
import { SqliteDatabase } from '../../../platform/storage/database.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';
import type { ApiConfig, ModelAssignments, ModelProfile, VendorConfig } from '../api.ts';
import plugin from '../index.ts';
import { createTestHost } from './host.ts';

const vendor = (id: string) => ({
  id, name: id, providerType: 'openai', baseUrl: 'https://fixture.invalid/v1', apiKey: '',
});
const profile = (id: string, vendorId: string) => ({ id, vendorId, model: id, label: id });

let host: Awaited<ReturnType<typeof createTestHost>>;
let db: SqliteDatabase;
let settings: ReturnType<typeof createSettingsStore>;
let secure: Map<string, string>;
let tokens: Map<string, string>;

function editor(window: string) {
  const send = <T>(name: string, args?: unknown) => host.invoke<T>(name, args, { window, webview: window });
  return {
    send,
    vendors: () => send<VendorConfig[]>('get_vendor_configs'),
    profiles: () => send<ModelProfile[]>('get_model_profiles'),
    assignments: () => send<ModelAssignments>('get_model_assignments'),
    saveVendors: (base: VendorConfig[], configs: unknown[]) => send('save_vendor_configs', { configs, base }),
    saveProfiles: (base: ModelProfile[], profiles: unknown[]) => send('save_model_profiles', { profiles, base }),
    saveAssignments: (base: ModelAssignments, assignments: ModelAssignments) => send('save_model_assignments', { assignments, base }),
  };
}
const left = editor('settings-left');
const right = editor('settings-right');

beforeEach(async () => {
  db = new SqliteDatabase({ name: 'config-windows', path: ':memory:', profile: PROFILES.plain });
  db.rawConnection().exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  secure = new Map();
  tokens = new Map();
  // Only synthetic credentials in memory. Neither secret port ever opens a file or keychain.
  const secrets = {
    getSecret: async (key: string) => secure.get(key) ?? null,
    saveSecret: async (key: string, value: string) => { secure.set(key, value); },
    deleteSecret: async (key: string) => { secure.delete(key); },
  } as SecureStore;
  settings = createSettingsStore({ db: () => db, isSensitiveKey: () => true, secureStore: () => secrets });
  host = await createTestHost({ plugins: [plugin], provide: {
    settings, storage: { database: () => db },
    secrets: {
      isEncryptedFormat: (value: string) => value.startsWith('{"ciphertext":'),
      openCrypto: async () => ({
        migratePlaintextKey(value: string) {
          if (!value) return '';
          const ciphertext = String(tokens.size + 1);
          tokens.set(ciphertext, value);
          return JSON.stringify({ ciphertext, nonce: '', version: 2 });
        },
        decryptApiKey: ({ ciphertext }: { ciphertext: string }) => tokens.get(ciphertext),
      }),
    },
  } });
  await left.send('save_vendor_configs', { configs: [vendor('a'), vendor('b')] });
  await left.send('save_model_profiles', { profiles: [profile('one', 'a'), profile('two', 'b')] });
});

afterEach(async () => {
  await host?.dispose();
  db.close();
});

it('keeps new primary, backup and header credentials when an already open window edits another vendor', async () => {
  const [a, b] = await Promise.all([left.vendors(), right.vendors()]);
  await left.saveVendors(a, a.map(v => v.id === 'a'
    ? { ...v, name: 'A1', apiKey: 'fixture-primary', apiKeys: ['fixture-backup'], headers: { Authorization: 'fixture-header' } }
    : v.id === 'builtin-deepseek' ? { ...v, apiKey: 'fixture-builtin' } : v));
  await right.saveVendors(b, b.map(v => v.id === 'b' ? { ...v, name: 'B1' } : v));
  const rows = await editor('reopened').vendors();
  expect(rows.filter(v => !v.isBuiltin).map(v => v.name).sort()).toEqual(['A1', 'B1']);
  expect(rows.find(v => v.id === 'a')).toMatchObject({
    apiKey: '***', apiKeys: ['***'], headers: { Authorization: '***' },
  });
  expect(secure.get('builtin-deepseek.api_key') === 'fixture-builtin').toBe(true);
  expect(settings.get('vendor_configs')?.includes('fixture-')).toBe(false);
});

it('keeps disjoint additions, deletes and edits in two submissions based on the same list', async () => {
  const [a, b] = await Promise.all([left.vendors(), right.vendors()]);
  await Promise.all([
    left.saveVendors(a, [...a.filter(v => v.id !== 'a'), vendor('c')]),
    right.saveVendors(b, [...b.map(v => v.id === 'b' ? { ...v, name: 'B1' } : v), vendor('d')]),
  ]);
  expect((await right.vendors()).filter(v => !v.isBuiltin).map(v => v.name).sort()).toEqual(['B1', 'c', 'd']);
});

it('keeps both model edits and hides only the requested built-in model', async () => {
  const [a, b] = await Promise.all([left.profiles(), right.profiles()]);
  const builtin = a.find(p => p.id.startsWith('builtin-'))!;
  await Promise.all([
    left.saveProfiles(a, [...a.filter(p => p.id !== 'one' && p.id !== builtin.id), profile('three', 'a')]),
    right.saveProfiles(b, b.map(p => p.id === 'two' ? { ...p, label: 'Two!', temperature: 0.13 } : p)),
  ]);
  const rows = await right.profiles();
  expect(rows.filter(p => !p.id.startsWith('builtin-')).map(p => p.label).sort()).toEqual(['Two!', 'three']);
  expect(rows.some(p => p.id === builtin.id)).toBe(false);
  expect(rows.find(p => p.id === 'two')?.temperature).toBe(0.13);
});

it('does not clear a concurrent assignment to another slot', async () => {
  const [a, b] = await Promise.all([left.assignments(), right.assignments()]);
  await Promise.all([
    left.saveAssignments(a, { ...a, model2_config_id: 'one' }),
    right.saveAssignments(b, { ...b, translation_model_config_id: 'two' }),
  ]);
  expect(await left.assignments()).toMatchObject({ model2_config_id: 'one', translation_model_config_id: 'two' });
});

it('rolls back hiding a built-in if profile storage rejects the edit, then retries on the current list', async () => {
  const [a, b] = await Promise.all([left.profiles(), right.profiles()]);
  const hidden = a.find(p => p.id.startsWith('builtin-'))!.id;
  const save = () => left.saveProfiles(a, a.filter(p => p.id !== hidden));
  db.rawConnection().exec(`CREATE TEMP TRIGGER fail_profiles BEFORE INSERT ON settings
    WHEN NEW.key = 'model_profiles' BEGIN SELECT RAISE(ABORT, 'offline'); END`);
  await expect(save()).rejects.toMatchObject({ error_type: 'Database' });
  expect((await right.profiles()).some(p => p.id === hidden)).toBe(true);
  db.rawConnection().exec('DROP TRIGGER fail_profiles');
  await right.saveProfiles(b, [...b, profile('retry-peer', 'b')]);
  await save();
  expect((await left.profiles()).filter(p => p.id === hidden || p.id === 'retry-peer').map(p => p.id)).toEqual(['retry-peer']);
});

it('keeps the legacy explicit whole-list replacement and reset semantics', async () => {
  await left.send('save_vendor_configs', { configs: [vendor('c')] });
  await left.send('save_model_profiles', { profiles: [profile('three', 'c')] });
  await left.send('save_model_assignments', { assignments: { model2_config_id: 'three' } });
  await right.send('save_model_assignments', { assignments: {} });
  expect((await left.vendors()).filter(v => !v.isBuiltin).map(v => v.id)).toEqual(['c']);
  expect((await left.profiles()).filter(p => !p.id.startsWith('builtin-')).map(p => p.id)).toEqual(['three']);
  expect((await right.assignments()).model2_config_id).toBeNull();
});

it('identifies built-ins before the first edit and protects a concurrent change when hiding one', async () => {
  const [a, b] = await Promise.all([left.profiles(), right.profiles()]);
  const builtin = a.find(p => p.id.startsWith('builtin-'))!;
  expect(builtin.isBuiltin).toBe(true);
  await right.saveProfiles(b, b.map(p => p.id === builtin.id ? { ...p, label: 'Updated' } : p));
  await expect(left.saveProfiles(a, a.filter(p => p.id !== builtin.id)))
    .rejects.toMatchObject({ error_type: 'Conflict' });
  expect((await left.profiles()).find(p => p.id === builtin.id)).toMatchObject({ isBuiltin: true, label: 'Updated' });
});

it('keeps rotated masks on a stale rename, and honors a later explicit clear', async () => {
  const seed = await left.vendors();
  const credentials = (suffix: string) => ({
    apiKey: 'primary-' + suffix, apiKeys: ['spare-' + suffix], headers: { 'X-Test': 'header-' + suffix },
  });
  await left.saveVendors(seed, seed.map(v => v.id === 'a' ? { ...v, ...credentials('first') } : v));
  const [a, b] = await Promise.all([left.vendors(), right.vendors()]);
  await left.saveVendors(a, a.map(v => v.id === 'a' ? { ...v, ...credentials('second') } : v));
  await right.saveVendors(b, b.map(v => v.id === 'a' ? { ...v, name: 'Renamed' } : v));
  const stored: VendorConfig[] = JSON.parse(settings.get('vendor_configs')!);
  const row = stored.find(v => v.id === 'a')!;
  const isCurrent = (opaque: string, expected: string) => tokens.get(JSON.parse(opaque).ciphertext) === expected;
  expect(isCurrent(row.apiKey, 'primary-second')).toBe(true);
  expect(isCurrent(row.apiKeys[0]!, 'spare-second')).toBe(true);
  expect(isCurrent(row.headers['X-Test']!, 'header-second')).toBe(true);
  const fresh = await left.vendors();
  await left.saveVendors(fresh, fresh.map(v => v.id === 'a' ? { ...v, apiKey: '', apiKeys: [], headers: {} } : v));
  expect((await right.vendors()).find(v => v.id === 'a')).toMatchObject({ apiKey: '', apiKeys: [], headers: {} });
});

it('rejects a stale credential after the origin changes without moving it to the new host', async () => {
  const [a, b] = await Promise.all([left.vendors(), right.vendors()]);
  await left.saveVendors(a, a.map(v => v.id === 'a' ? { ...v, baseUrl: 'https://changed.invalid/v1' } : v));
  await expect(right.saveVendors(b, b.map(v => v.id === 'a' ? { ...v, apiKey: 'fixture-private' } : v)))
    .rejects.toEqual({ error_type: 'Conflict', message: expect.not.stringContaining('fixture-'), details: null });
  expect((await right.vendors()).find(v => v.id === 'a')?.apiKey).toBe('');
});

it('merges a profile toggle with a rename and rejects a later edit to a deleted row', async () => {
  const [a, b] = await Promise.all([left.profiles(), right.profiles()]);
  await left.saveProfiles(a, a.map(p => p.id === 'one' ? { ...p, label: 'Renamed' } : p));
  await right.saveProfiles(b, b.map(p => p.id === 'one' ? { ...p, isFavorite: true } : p));
  const current = await left.profiles();
  expect(current.find(p => p.id === 'one')).toMatchObject({ label: 'Renamed', isFavorite: true });
  await left.saveProfiles(current, current.filter(p => p.id !== 'one'));
  await expect(right.saveProfiles(b, b.map(p => p.id === 'one' ? { ...p, label: 'Too late' } : p)))
    .rejects.toMatchObject({ error_type: 'Conflict' });
  expect((await right.profiles()).some(p => p.id === 'one')).toBe(false);
});

it('keeps a pending vendor deletion retryable if removing its models fails', async () => {
  await left.send('save_model_assignments', { assignments: { model2_config_id: 'one', translation_model_config_id: 'two' } });
  const [a, b] = await Promise.all([left.vendors(), right.profiles()]);
  const remove = () => left.saveVendors(a, a.filter(v => v.id !== 'a'));
  db.rawConnection().exec(`CREATE TEMP TRIGGER fail_cascade BEFORE INSERT ON settings
    WHEN NEW.key = 'model_profiles' BEGIN SELECT RAISE(ABORT, 'offline'); END`);
  await expect(remove()).rejects.toMatchObject({ error_type: 'Database' });
  expect((await right.vendors()).some(v => v.id === 'a')).toBe(true);
  expect((await left.assignments()).model2_config_id).toBe('one');
  db.rawConnection().exec('DROP TRIGGER fail_cascade');
  await right.saveProfiles(b, [...b, profile('late', 'a'), profile('unrelated', 'b')]);
  await remove();
  expect((await right.profiles()).filter(p => !p.id.startsWith('builtin-')).map(p => p.id).sort()).toEqual(['two', 'unrelated']);
  expect(await right.assignments()).toMatchObject({ model2_config_id: null, translation_model_config_id: 'two' });
  await expect(right.saveProfiles(b, [...b, profile('orphan', 'a')])).rejects.toMatchObject({ error_type: 'Conflict' });
});

it('does not change either built-in credential when the vendor row fails to commit', async () => {
  const id = 'builtin-siliconflow';
  const change = (rows: VendorConfig[], apiKey: string) =>
    left.saveVendors(rows, rows.map(v => v.id === id ? { ...v, apiKey } : v));
  await change(await left.vendors(), 'fixture-before');
  const base = await right.vendors();
  db.rawConnection().exec(`CREATE TEMP TRIGGER fail_accounts BEFORE INSERT ON settings
    WHEN NEW.key = 'vendor_configs' BEGIN SELECT RAISE(ABORT, 'offline'); END`);
  await expect(change(base, 'fixture-after')).rejects.toMatchObject({ error_type: 'Database' });
  const bothMatch = (value: string) => [id, 'siliconflow'].every(key => secure.get(key + '.api_key') === value);
  expect(bothMatch('fixture-before')).toBe(true);
  db.rawConnection().exec('DROP TRIGGER fail_accounts');
  await change(base, 'fixture-after');
  expect(bothMatch('fixture-after')).toBe(true);
});

it('initializes only the missing part of a partially saved catalog', async () => {
  settings.delete('model_profiles');
  const [accounts, models] = await Promise.all([left.vendors(), right.profiles()]);
  expect(accounts.some(v => v.id === 'a')).toBe(true);
  expect(models.some(p => p.id.startsWith('builtin-'))).toBe(true);
  await right.saveProfiles(models, [...models, profile('new', 'a')]);
  settings.delete('vendor_configs');
  expect((await left.profiles()).some(p => p.id === 'new')).toBe(true);
});

it('rejects a stale deletion after a concurrent rename, including a vendor cascade', async () => {
  const [accounts, models] = await Promise.all([right.vendors(), right.profiles()]);
  await left.saveVendors(accounts, accounts.map(v => v.id === 'a' ? { ...v, name: 'Current account' } : v));
  await left.saveProfiles(models, models.map(p => p.id === 'two' ? { ...p, label: 'Current label' } : p));
  await expect(right.saveVendors(accounts, accounts.filter(v => v.id !== 'a')))
    .rejects.toMatchObject({ error_type: 'Conflict' });
  await expect(right.saveProfiles(models, models.filter(p => p.id !== 'two')))
    .rejects.toMatchObject({ error_type: 'Conflict' });
  expect((await right.vendors()).find(v => v.id === 'a')?.name).toBe('Current account');
  expect((await right.profiles()).filter(p => p.id === 'one' || p.id === 'two').map(p => p.label))
    .toEqual(['one', 'Current label']);
});

it('allows the same edit twice but prevents a stale conflicting change to the same field', async () => {
  const [a, b] = await Promise.all([left.profiles(), right.profiles()]);
  const rename = (label: string) => b.map(p => p.id === 'one' ? { ...p, label } : p);
  await left.saveProfiles(a, rename('Same'));
  await right.saveProfiles(b, rename('Same'));
  await expect(right.saveProfiles(b, rename('Different'))).rejects.toMatchObject({ error_type: 'Conflict' });
  const fresh = await right.profiles();
  expect(fresh.find(p => p.id === 'one')?.label).toBe('Same');
  await right.saveProfiles(fresh, rename('Different'));
  expect((await left.profiles()).find(p => p.id === 'one')?.label).toBe('Different');
});

it.each(['deleted', 'disabled'])('rejects a new assignment to a model %s after the picker was opened', async state => {
  const [slots, models] = await Promise.all([right.assignments(), left.profiles()]);
  await left.saveProfiles(models, state === 'deleted' ? models.filter(p => p.id !== 'one')
    : models.map(p => p.id === 'one' ? { ...p, enabled: false, status: 'disabled' } : p));
  await expect(right.saveAssignments(slots, { ...slots, model2_config_id: 'one' }))
    .rejects.toMatchObject({ error_type: 'Conflict' });
  expect((await left.assignments()).model2_config_id).toBeNull();
  await right.saveAssignments(slots, { ...slots, model2_config_id: 'two' });
  expect((await left.assignments()).model2_config_id).toBe('two');
});

it('allows changing an unrelated slot and clearing a legacy dangling reference', async () => {
  await left.send('save_model_assignments', { assignments: { model2_config_id: 'legacy' } });
  const base = await right.assignments();
  await right.saveAssignments(base, { ...base, translation_model_config_id: 'one', translation_display_mode: 'aligned' });
  await left.saveAssignments(base, { ...base, model2_config_id: null });
  expect(await right.assignments()).toMatchObject({
    model2_config_id: null, translation_model_config_id: 'one', translation_display_mode: 'aligned',
  });
});

it('clears a slot assigned while the other window was disabling the model', async () => {
  const [models, slots] = await Promise.all([left.profiles(), right.assignments()]);
  await right.saveAssignments(slots, { ...slots, model2_config_id: 'one', translation_model_config_id: 'two' });
  await left.saveProfiles(models, models.map(p => p.id === 'one' ? { ...p, status: 'Disabled' } : p));
  expect(await right.assignments()).toMatchObject({ model2_config_id: null, translation_model_config_id: 'two' });
});

it('migrates both flat API formats together and masks credentials in the model list', async () => {
  settings.delete('vendor_configs');
  settings.delete('model_profiles');
  const old = { id: 'old', name: 'Legacy', model: 'legacy', enabled: true,
    base_url: 'https://legacy.invalid', api_key: 'legacy-key', is_reasoning: true };
  const flat = { id: 'flat', name: 'Flat', model: 'plain', enabled: true, baseUrl: 'https://flat.invalid',
    apiKey: 'flat-key', headers: { Authorization: 'flat-header' }, maxOutputTokens: 0, temperature: 0.13 };
  settings.save('api_configs', JSON.stringify([old, flat]));
  db.rawConnection().exec(`CREATE TEMP TRIGGER interrupt_migration BEFORE INSERT ON settings
    WHEN NEW.key = 'model_profiles' BEGIN SELECT RAISE(ABORT, 'offline'); END`);
  await expect(left.vendors()).rejects.toMatchObject({ error_type: 'Database' });
  expect(settings.get('vendor_configs')).toBeNull();
  db.rawConnection().exec('DROP TRIGGER interrupt_migration');

  const listed = await right.send<ApiConfig[]>('get_api_configurations');
  expect(listed.find(p => p.id === 'old')).toMatchObject({ enabled: true, isReasoning: true, apiKey: '***' });
  expect(listed.find(p => p.id === 'flat')).toMatchObject({
    enabled: true, apiKey: '***', headers: { Authorization: '***' }, maxOutputTokens: 0, temperature: 0.13,
  });
  const vendors = await left.vendors();
  for (const id of ['old', 'flat']) {
    const model = listed.find(p => p.id === id)!;
    expect(vendors.some(v => v.id === model.vendorId)).toBe(true);
  }
});

it('distinguishes a competing slot assignment from a BYOK credential change', async () => {
  const accounts = await left.vendors();
  const resumeVendor = { id: 'a', baseUrl: vendor('a').baseUrl, apiKey: 'fixture-only' };
  await left.saveVendors(accounts, accounts.map(v => v.id === 'a' ? { ...v, ...resumeVendor } : v));
  const base = await left.assignments();
  await right.saveAssignments(base, { ...base, model2_config_id: 'two' });
  await expect(left.send('save_model_assignments', {
    base, assignments: { ...base, model2_config_id: 'one' }, resumeVendor,
  })).rejects.toMatchObject({ error_type: 'Conflict', details: { code: 'byok_catalog_changed' } });
  expect((await right.assignments()).model2_config_id).toBe('two');
});

it('recovers a partial migration only after the legacy row can be decoded and matched', async () => {
  const old = { id: 'old', name: 'Old', model: 'legacy', enabled: true,
    baseUrl: vendor('a').baseUrl, apiKey: 'fixture-old' };
  await left.send('save_vendor_configs', { configs: [{ ...vendor('a'), apiKey: old.apiKey }, vendor('b')] });
  settings.delete('model_profiles');
  settings.save('api_configs', JSON.stringify([{ ...old, isReasoning: 'false' }]));
  await expect(right.profiles()).rejects.toMatchObject({ error_type: 'Configuration' });
  expect(settings.get('model_profiles')).toBeNull();
  settings.save('api_configs', JSON.stringify([old]));
  expect((await right.profiles()).find(p => p.id === old.id)?.vendorId).toBe('a');
});

it('keeps credentials available only to the runtime when saving a masked flat model list', async () => {
  const base = await left.vendors();
  await left.saveVendors(base, base.map(v => v.id === 'a' ? {
    ...v, apiKey: 'fixture-primary', apiKeys: ['fixture-spare'], headers: { Authorization: 'fixture-header' },
  } : v));
  const configs = await right.send<ApiConfig[]>('get_api_configurations');
  expect(configs.find(p => p.id === 'one')).toMatchObject({ apiKey: '***', headers: { Authorization: '***' } });
  await right.send('save_api_configurations', { configs });
  expect((await left.vendors()).find(v => v.id === 'a')?.apiKeys).toEqual(['***']);
  const runtime = (await host.ctx.llm.getApiConfigs()).find(p => p.id === 'one');
  expect(runtime?.apiKey === 'fixture-primary' && runtime.headers?.Authorization === 'fixture-header').toBe(true);
});
