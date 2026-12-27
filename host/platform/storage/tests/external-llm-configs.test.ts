import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setStorageLogger } from '../logging.ts';
import { createExternalLlmConfigsService } from '../external-llm-configs.ts';

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-cfg-test-'));
  tempDirs.push(dir);
  return dir;
}

function reader(root: string, env: Record<string, string> = {}) {
  return createExternalLlmConfigsService({
    home: root, config: root, data: root, dataLocal: root, temp: path.join(root, 'tmp'), env,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  setStorageLogger(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('externalLlmConfigs platform reader', () => {
  it.each(['read', 'close'])('does not decode unknown files as text after a header %s failure', async stage => {
    const root = makeTempRoot();
    const file = path.join(root, 'input.backup');
    fs.writeFileSync(file, 'sample');
    const close = fs.closeSync;
    const closed = vi.spyOn(fs, 'closeSync').mockImplementationOnce(fd => {
      close(fd);
      if (stage === 'close') throw new Error('private close details');
    });
    if (stage === 'read') vi.spyOn(fs, 'readSync').mockImplementationOnce(() => { throw new Error('private read details'); });
    const read = vi.spyOn(fs, 'readFileSync');
    await expect(reader(root).readExternalFile(file)).rejects.toThrow('无法检查所选配置文件的格式');
    expect(closed).toHaveBeenCalledTimes(1);
    if (stage === 'read') expect(read).not.toHaveBeenCalled();
    else expect(read).toHaveBeenCalledWith(expect.any(Number));
  });

  it.each([0, 3])('rejects an unexpected end of the format probe after %i bytes', async prefixLength => {
    const root = makeTempRoot();
    const file = path.join(root, 'input.backup');
    fs.writeFileSync(file, 'SQLite format 3\0');
    const probe = vi.spyOn(fs, 'readSync');
    if (prefixLength) probe.mockReturnValueOnce(prefixLength);
    probe.mockReturnValueOnce(0);
    const text = vi.spyOn(fs, 'readFileSync');
    const close = vi.spyOn(fs, 'closeSync');
    await expect(reader(root).readExternalFile(file)).rejects.toThrow(/^无法检查所选配置文件的格式$/);
    expect(text).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['', '{}', '{"note":"示例"}'])('reads all bytes of short text from the probed descriptor', async content => {
    const root = makeTempRoot();
    const file = path.join(root, 'input.backup');
    fs.writeFileSync(file, content);
    const read = vi.spyOn(fs, 'readFileSync');
    await expect(reader(root).readExternalFile(file)).resolves.toMatchObject({ kind: 'json', text: content });
    expect(read).toHaveBeenCalledWith(expect.any(Number));
  });

  it.each(['stat', 'read', 'change'])('rejects a selected file on %s failure without returning OS details', async stage => {
    const root = makeTempRoot();
    const file = path.join(root, 'input.backup');
    fs.writeFileSync(file, '{"sample":true}');
    const fail = () => { throw new Error('private input details'); };
    if (stage === 'stat') vi.spyOn(fs, 'statSync').mockImplementationOnce(fail);
    if (stage === 'read') vi.spyOn(fs, 'readFileSync').mockImplementationOnce(fail);
    if (stage === 'change') vi.spyOn(fs, 'readFileSync').mockReturnValueOnce(Buffer.from('{}'));
    const expected = stage === 'stat' ? /^无法检查配置文件属性$/ :
      stage === 'change' ? /^配置文件已变化，请重新选择$/ : /^无法检查所选配置文件的格式$/;
    await expect(reader(root).readExternalFile(file)).rejects.toThrow(expected);
  });

  it('does not read stale settings when the primary database is inaccessible', async () => {
    const root = makeTempRoot();
    const stat = fs.statSync;
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'config.json'), '{"sample":true}');
    let fallback = '';
    const paths: string[] = [];
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      const candidate = String(file);
      if (candidate.startsWith(root + path.sep)) {
        paths.push(candidate);
        if (path.extname(candidate) === '.db' && path.dirname(candidate) !== other) {
          fallback = path.join(path.dirname(candidate), 'config.json');
          throw new Error('private database path');
        }
      }
      return stat(file, options);
    });
    const result = await reader(root, { CC_SWITCH_CONFIG_DIR: other }).scanDefaultSources();
    expect(result.sources).toEqual([
      expect.objectContaining({ kind: 'json', text: '{"sample":true}', error: null }),
      expect.objectContaining({ kind: 'sqlite-rows', text: null, error: '无法检查配置文件属性' }),
    ]);
    expect(paths).not.toContain(fallback);
  });

  it('continues discovery after unreadable optional inputs without exposing their contents', async () => {
    const root = makeTempRoot();
    const stat = fs.statSync;
    let settings = 0;
    let companion = 0;
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      if (String(file).startsWith(root + path.sep)) {
        const name = path.basename(String(file));
        if ((name === 'settings.json' && ++settings === 1) || (name === 'auth.json' && ++companion === 1)) {
          throw new Error('private file details');
        }
      }
      return stat(file, options);
    });
    const warn = vi.fn();
    setStorageLogger(target => ({ target, warn, info() {}, error() {}, debug() {}, trace() {} }));
    const result = await reader(root).scanDefaultSources();
    expect(result.sources).toEqual([]);
    expect(companion).toBeGreaterThan(1);
    expect(warn.mock.calls).toEqual([
      ['External configuration: failed directory settings'],
      ['External configuration: failed companion file'],
    ]);
  });

  it.each(['providers', 'universal_providers'])('keeps a single WAL snapshot when a writer commits before reading %s', async table => {
    const root = makeTempRoot();
    const file = path.join(root, 'input.backup');
    const writer = new BetterSqlite3(file);
    try {
      writer.pragma('journal_mode = WAL');
      writer.pragma('wal_autocheckpoint = 0');
      writer.exec('CREATE TABLE providers (revision INTEGER); CREATE TABLE universal_providers (revision INTEGER)');
      writer.pragma('wal_checkpoint(TRUNCATE)');
      writer.exec('BEGIN; INSERT INTO providers VALUES (1); INSERT INTO universal_providers VALUES (1); COMMIT');
      const prepare = BetterSqlite3.prototype.prepare;
      let committed = false;
      vi.spyOn(BetterSqlite3.prototype, 'prepare').mockImplementation(function (this: BetterSqlite3.Database, sql) {
        if (!committed && this.readonly && this.name === file && sql.endsWith('FROM ' + table)) {
          writer.exec('BEGIN; UPDATE providers SET revision = 2; UPDATE universal_providers SET revision = 2; COMMIT');
          committed = true;
        }
        return prepare.call(this, sql);
      });

      const service = reader(root);
      const first = await service.readExternalFile(file);
      expect(committed).toBe(true);
      expect(first.sqliteTables).toEqual({ providers: [{ revision: 1 }], universalProviders: [{ revision: 1 }] });
      const next = await service.readExternalFile(file);
      expect(next.sqliteTables).toEqual({ providers: [{ revision: 2 }], universalProviders: [{ revision: 2 }] });
    } finally {
      writer.close();
    }
  });

  it('rolls back both failed reads before closing the database and removing the snapshot', async () => {
    const root = makeTempRoot();
    const file = path.join(root, 'input.db');
    const writer = new BetterSqlite3(file);
    try { writer.exec('CREATE TABLE providers (revision INTEGER)'); } finally { writer.close(); }
    const prepare = BetterSqlite3.prototype.prepare;
    const close = BetterSqlite3.prototype.close;
    const states: boolean[] = [];
    vi.spyOn(BetterSqlite3.prototype, 'prepare').mockImplementation(function (this: BetterSqlite3.Database, sql) {
      if (this.readonly && sql.endsWith('FROM providers')) {
        states.push(this.inTransaction);
        return prepare.call(this, 'SELECT * FROM absent_table');
      }
      return prepare.call(this, sql);
    });
    vi.spyOn(BetterSqlite3.prototype, 'close').mockImplementation(function (this: BetterSqlite3.Database) {
      states.push(this.inTransaction);
      return close.call(this);
    });

    await expect(reader(root).readExternalFile(file)).rejects.toThrow(/^无法读取配置数据库$/);
    expect(states).toEqual([true, false, true, false]);
    expect(fs.readdirSync(path.join(root, 'tmp'))).toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
  });

  it.each(['query', 'copy', 'journal'])('rejects a database that changes during %s', async stage => {
    const root = makeTempRoot();
    const file = path.join(root, 'input.db');
    const db = new BetterSqlite3(file);
    try { db.exec('CREATE TABLE providers (name TEXT)'); } finally { db.close(); }

    if (stage === 'query') {
      const close = BetterSqlite3.prototype.close;
      vi.spyOn(BetterSqlite3.prototype, 'close').mockImplementationOnce(function (this: BetterSqlite3.Database) {
        const result = close.call(this);
        fs.appendFileSync(file, 'changed');
        return result;
      });
    } else {
      vi.spyOn(BetterSqlite3.prototype, 'prepare').mockImplementationOnce(() => { throw new Error('busy'); });
      const copy = fs.copyFileSync;
      vi.spyOn(fs, 'copyFileSync').mockImplementationOnce((from, to, mode) => {
        copy(from, to, mode);
        if (stage === 'journal') fs.writeFileSync(file + '-wal', 'new journal');
        else fs.appendFileSync(file, 'changed');
      });
    }
    await expect(reader(root).readExternalFile(file)).rejects.toThrow(
      stage === 'query' ? /^配置文件已变化，请重新选择$/ : /^无法读取配置数据库$/,
    );
  });

  it.each([false, true])('keeps the database result when temporary cleanup fails (copy failure %s)', async failCopy => {
    const root = makeTempRoot();
    const file = path.join(root, 'input.db');
    const db = new BetterSqlite3(file);
    try { db.exec('CREATE TABLE providers (name TEXT)'); } finally { db.close(); }
    vi.spyOn(BetterSqlite3.prototype, 'prepare').mockImplementationOnce(() => { throw new Error('private query details'); });
    if (failCopy) vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(() => { throw new Error('copy failed'); });
    const remove = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw new Error('private cleanup details'); });
    const warn = vi.fn(() => { throw new Error('export failed'); });
    setStorageLogger(target => ({ target, warn, info() {}, error() {}, debug() {}, trace() {} }));
    const result = reader(root).readExternalFile(file);
    if (failCopy) await expect(result).rejects.toThrow(/^无法读取配置数据库$/);
    else await expect(result).resolves.toMatchObject({ kind: 'sqlite-rows', sqliteTables: { providers: [] } });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(path.dirname(String(remove.mock.calls[0]?.[0]))).toBe(path.join(root, 'tmp'));
    expect(remove.mock.calls[0]?.[1]).toEqual({ recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
    expect(warn.mock.calls).toEqual([['External configuration: failed snapshot cleanup']]);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('discovers Magpie, CC Switch SQLite (custom dir), OpenCode, Claude Code, and Codex in read-only mode', async () => {
    const root = makeTempRoot();
    const home = path.join(root, 'home');
    const configDir = path.join(home, '.config');
    const dataDir = path.join(home, '.local', 'share');
    const tempDir = path.join(root, 'tmp');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // 1. Magpie providers.json + plugin-providers.json
    const magpieDir = path.join(configDir, 'magpie');
    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(
      path.join(magpieDir, 'providers.json'),
      JSON.stringify([
        {
          id: 'deepseek',
          name: 'DeepSeek Official',
          baseAPI: 'openai',
          chat: 'https://api.deepseek.com/v1',
          key: 'sk-magpie-ds-1234567890',
        },
      ]),
    );
    fs.writeFileSync(
      path.join(magpieDir, 'plugin-providers.json'),
      JSON.stringify({ deepseek: ['deepseek-v4-pro'] }),
    );

    // 2. CC Switch settings.json pointing to custom directory with cc-switch.db
    const defaultCcDir = path.join(home, '.cc-switch');
    const customCcDir = path.join(root, 'icloud-cc-switch');
    fs.mkdirSync(defaultCcDir, { recursive: true });
    fs.mkdirSync(customCcDir, { recursive: true });
    fs.writeFileSync(
      path.join(defaultCcDir, 'settings.json'),
      JSON.stringify({ currentConfigDir: customCcDir }),
    );

    const dbPath = path.join(customCcDir, 'cc-switch.db');
    const db = new BetterSqlite3(dbPath);
    db.exec(`
      CREATE TABLE providers (
        id TEXT NOT NULL,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        website_url TEXT,
        meta TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (id, app_type)
      );
      CREATE TABLE universal_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key TEXT NOT NULL,
        models TEXT
      );
    `);
    db.prepare(
      'INSERT INTO providers (id, app_type, name, settings_config, website_url, meta) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'relay-1',
      'claude',
      'Packy Relay',
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://api.packycode.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-packy-secret-9999',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-5',
        },
      }),
      'https://packycode.com',
      '{}',
    );
    db.prepare(
      'INSERT INTO universal_providers (id, name, base_url, api_key, models) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'uni-1',
      'Uni Hub',
      'https://api.unihub.example/v1',
      'sk-unihub-8888',
      JSON.stringify(['gpt-5.4']),
    );
    db.close();

    // 3. OpenCode jsonc + auth.json
    const opencodeCfgDir = path.join(configDir, 'opencode');
    const opencodeDataDir = path.join(dataDir, 'opencode');
    fs.mkdirSync(opencodeCfgDir, { recursive: true });
    fs.mkdirSync(opencodeDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(opencodeCfgDir, 'opencode.jsonc'),
      `{
        // OpenCode comment
        "provider": {
          "siliconflow": {
            "options": { "baseURL": "https://api.siliconflow.cn/v1" },
            "models": { "Qwen/Qwen3-32B": { "limit": { "context": 131072 } } },
          }
        }
      }`,
    );
    fs.writeFileSync(
      path.join(opencodeDataDir, 'auth.json'),
      JSON.stringify({ siliconflow: { type: 'api', key: 'sk-sf-opencode-7777' } }),
    );

    // 4. Claude Code & Codex
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'magpie' } }),
    );
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      'model = "gpt-5.4"\nmodel_provider = "openai"\n',
    );
    fs.writeFileSync(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-codex-direct-6666' }),
    );

    const service = createExternalLlmConfigsService({
      home,
      config: configDir,
      data: dataDir,
      dataLocal: dataDir,
      temp: tempDir,
      env: {},
    });

    const scanned = await service.scanDefaultSources();
    expect(scanned.supported).toBe(true);
    const bySource = new Map(scanned.sources.map((s) => [s.source, s]));

    expect(bySource.get('magpie')?.pathLabel).toBe('~/.config/magpie/providers.json');
    expect(bySource.get('magpie')?.companionText).toContain('deepseek-v4-pro');

    const ccSource = bySource.get('cc-switch');
    expect(ccSource?.kind).toBe('sqlite-rows');
    expect(ccSource?.sqliteTables?.providers).toHaveLength(1);
    expect(ccSource?.sqliteTables?.universalProviders).toHaveLength(1);

    expect(bySource.get('opencode')?.companionText).toContain('sk-sf-opencode-7777');
    expect(bySource.get('claude-code')?.pathLabel).toBe('~/.claude/settings.json');
    expect(bySource.get('codex')?.companionText).toContain('sk-codex-direct-6666');

    // Explicit file reading detects SQLite magic even on arbitrary extension
    const backupCopy = path.join(root, 'cc-switch.backup');
    fs.copyFileSync(dbPath, backupCopy);
    const singleFile = await service.readExternalFile(backupCopy);
    expect(singleFile.kind).toBe('sqlite-rows');
    expect(singleFile.sqliteTables?.providers).toHaveLength(1);
  });

  it('does not let an empty opencode.jsonc stub shadow a populated opencode.json in the same directory', async () => {
    const root = makeTempRoot();
    const home = path.join(root, 'home-shadow');
    const opencodeDir = path.join(home, '.config', 'opencode');
    fs.mkdirSync(opencodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(opencodeDir, 'opencode.jsonc'),
      '{\n  "$schema": "https://opencode.ai/config.json"\n}\n',
    );
    fs.writeFileSync(
      path.join(opencodeDir, 'opencode.json'),
      JSON.stringify({
        provider: {
          deepseek: {
            options: { baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk-test-shadow-8888' },
          },
        },
      }),
    );

    const service = createExternalLlmConfigsService({
      home,
      config: path.join(home, 'Library', 'Application Support'),
      data: path.join(home, '.local', 'share'),
      dataLocal: path.join(home, '.local', 'share'),
      temp: path.join(root, 'tmp-shadow'),
      env: {},
    });

    const scanned = await service.scanDefaultSources();
    const opencodeSources = scanned.sources.filter((s) => s.source === 'opencode');
    expect(opencodeSources.length).toBeGreaterThanOrEqual(2);
    expect(opencodeSources.some((s) => s.text?.includes('sk-test-shadow-8888'))).toBe(true);
  });
});
