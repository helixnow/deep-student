import { expect, it, onTestFinished, vi } from 'vitest';
import { commandErrorOutcome, createTestHost, unsettledCommandErrors } from '../../../kernel/testing.ts';
import web from '../../web/index.ts';
import browser from '../index.ts';
import mobileSearch from '../mobile-search.ts';

// The mobile entry declares exactly the commands shared with the desktop browser via installWebTools.
const commands = [
  'test_search_engine', 'test_all_search_engines', 'test_web_search_connectivity',
  'get_cn_whitelist_config', 'get_provider_strategies_config', 'save_provider_strategies_config',
];
const args = (name: string) => {
  if (name === 'save_provider_strategies_config') return { strategies: { default: {} } };
  if (name === 'test_search_engine' || name === 'test_web_search_connectivity') return { engine: 'searxng' };
  return undefined;
};

it('all shared web commands settle with classified errors or valid results when a working host loses access', async () => {
  let faults = false;
  expect(mobileSearch.meta.commands).toEqual(commands);
  expect(browser.meta.commands).toEqual(expect.arrayContaining(commands));
  const values = new Map<string, string>();
  const settings = {
    get(key: string) {
      if (faults) throw new Error('settings unavailable');
      return values.get(key) ?? null;
    },
    save: vi.fn((key: string, value: string) => {
      if (faults) throw new Error('settings read-only');
      values.set(key, value);
    }),
    getSecret: async (key: string) => key === 'web_search.searxng.endpoint' ? 'https://search.example.org' : null,
  };
  const fetch = vi.fn(async (url: string | URL) => {
    if (faults) return new Response('unavailable', { status: 403 });
    if (new URL(url).hostname === 'search.example.org') {
      return Response.json({ results: [{ title: 'Result', url: 'https://example.org/', content: 'Text' }] });
    }
    return new Response('<rss><channel><item><title>Search</title><link>https://example.org/</link></item></channel></rss>');
  });
  const plugins = [web, mobileSearch];
  const host = await createTestHost({ plugins, provide: { settings, http: { fetch } } });
  onTestFinished(() => host.dispose());
  for (faults of [false, true]) {
    settings.save.mockClear();
    fetch.mockClear();
    expect(await unsettledCommandErrors(host, plugins, { args })).toEqual([]);
    expect(settings.save).toHaveBeenCalledWith('web_search.provider_strategies', expect.any(String));
    expect(fetch.mock.calls.filter(([url]) => new URL(url).hostname === 'search.example.org')).toHaveLength(3);
    for (const command of ['get_cn_whitelist_config', 'get_provider_strategies_config', 'save_provider_strategies_config']) {
      expect(await commandErrorOutcome(host.invoke(command, args(command)))).toBe(faults ? 'classified' : 'ok');
    }
    expect(await host.invoke('test_search_engine', args('test_search_engine'))).toMatchObject({ ok: !faults });
  }
});
