import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { classifyChanges, fullCI, releaseContext, releaseFiles, validateRelease } from '../ci/ci-policy.mjs';

const manifest = '.release-please-manifest.json';
const log = 'CHANGELOG.md';
const lock = 'package-lock.json';
const tauri = 'resources/app/tauri.conf.json';
const docs = { mode: 'docs-only', providerContract: false };
const bump = { mode: 'release-only', providerContract: false };
const classify = (files, options = {}) => classifyChanges({ complete: true, files, release: false, ...options });

// The build-config job runs these tests before installing npm dependencies.
const workflow = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8');

test('the lint matrix checks licenses first and passes one ESLint report to the ratchet', () => {
  const checks = workflow('ci').split('\n  frontend-checks:\n')[1].split('\n  frontend:\n')[0];
  const steps = checks.split('\n      - ').filter((step) => step.includes("if: matrix.task == 'lint'"));
  const license = steps.findIndex((step) => step.trimEnd().endsWith('run: npm run licenses:check'));
  const lint = steps.findIndex((step) => step.includes('npm run lint --'));
  assert.ok(license >= 0 && license < lint);
  assert.ok(steps.some((step) => step.trimEnd().endsWith('run: npm run check:frontend-layers')));
  assert.equal(checks.match(/npm run lint\b/g)?.length, 1);
  assert.ok(steps[lint].includes('report="$RUNNER_TEMP/eslint-report.json"'));
  assert.ok(steps[lint].includes('npm run lint -- --format json --output-file "$report"'));
  assert.ok(steps[lint].includes('npm run check:lint-ratchet -- "$report"'));
});

function snapshot(version) {
  return {
    [manifest]: { '.': version },
    [log]: `## [${version}]\n`,
    'package.json': { version, dependencies: { lib: '1' } },
    [lock]: { version, packages: { '': { version }, 'node_modules/lib': { version: '1.0.0' } } },
    [tauri]: { version },
  };
}

function release() {
  const base = snapshot('0.9.9');
  const head = snapshot('0.10.0');
  head[log] = '## [0.10.0](https://example.org/compare/v0.9.9...v0.10.0)\n' + base[log];
  return { release: true, metadata: { base, head } };
}

test('only explicit documentation paths qualify, including visual instructions and guide images', () => {
  for (const path of ['README.md', 'docs/user-guide/images/ui.webp', 'tests/visual/REGRESSION.md', log]) {
    assert.deepEqual(classify([path]), docs);
  }
  assert.deepEqual(classify(['README.md', 'src/file.ts']), { mode: 'full', providerContract: false });
  assert.deepEqual(classify(['tests/visual/other.md']), { mode: 'full', providerContract: false });
});

test('provider paths cover storage, sync, backup, dependencies, tooling and workflows', () => {
  for (const path of ['host/plugins/sync/a.ts', 'host/plugins/sync-providers/b.ts', 'host/plugins/backup/c.ts',
    'host/platform/storage/d.ts', 'host/platform/secrets/e.ts', lock, 'package.json', 'scripts/ci/a.mjs',
    '.github/workflows/ci.yml', '.github/actions/setup/action.yml']) {
    assert.deepEqual(classify(['README.md', path]), fullCI, path);
  }
});

test('each direct platform dependency of sync providers triggers the provider contract', () => {
  for (const path of ['http/api.ts', 'net-policy/ip.ts', 'time/index.ts', 'crypto/encoding.ts',
    'files/cloud-transfer.ts', 'errors/api.ts', 'paths/device-id-core.ts', 'util/path.ts',
    'zip/node/file.ts', 'secrets/dsbk-stream.ts']) {
    assert.equal(classify(['host/platform/' + path]).providerContract, true, path);
  }
});

test('unknown, empty, malformed or incomplete lists always run all jobs', () => {
  for (const files of [undefined, [], [''], [null], ['README.md', undefined]]) {
    assert.deepEqual(classify(files), fullCI);
  }
  assert.deepEqual(classifyChanges({ files: ['README.md'] }), fullCI);
  assert.deepEqual(classify(['README.md'], { complete: false }), fullCI);
  assert.deepEqual(classify(releaseFiles, { ...release(), complete: false }), fullCI);
  assert.deepEqual(classify(releaseFiles, { release: true }), fullCI);
});

test('only same-repo release PRs, release branch dispatches and release merges get release treatment', () => {
  const branch = 'release-please--branches--main';
  const head = { repo: { full_name: 'org/app' }, ref: branch };
  const pr = { event: 'pull_request', repository: 'org/app', pr: { head } };
  assert.ok(releaseContext(pr));
  assert.ok(!releaseContext({ ...pr, repository: 'other/app' }));
  assert.ok(!releaseContext({ ...pr, pr: { head: { ...head, ref: branch + 'line' } } }));
  assert.ok(releaseContext({ event: 'workflow_dispatch', ref: 'refs/heads/' + branch + '--app' }));
  assert.ok(!releaseContext({ event: 'workflow_dispatch', ref: 'refs/heads/main' }));
  const push = { event: 'push', ref: 'refs/heads/main' };
  assert.ok(releaseContext({ ...push, subject: 'chore(main): release 0.20.28 (#645)' }));
  assert.ok(!releaseContext({ ...push, subject: 'docs: fix changelog' }));
});

test('changelog-only release PR fails validation and cannot use either shortcut', () => {
  const input = release();
  input.metadata.head = { ...input.metadata.base, [log]: input.metadata.head[log] };
  assert.deepEqual(classify([log], input), fullCI);
  assert.throws(() => validateRelease(input.metadata, new Set()), /must increase/);
});

test('numeric version bump or recovery after an early package bump can use release-only', () => {
  const input = release();
  const { base, head } = input.metadata;
  assert.deepEqual(classify(releaseFiles, input), bump);
  validateRelease(input.metadata, new Set(['refs/tags/v0.10.01']));
  for (const path of ['package.json', tauri, lock]) base[path] = structuredClone(head[path]);
  assert.deepEqual(classify([manifest, log], input), bump);
  validateRelease(input.metadata, new Set());
});

test('existing target tag blocks the PR even with a valid bump', () => {
  assert.throws(() => validateRelease(release().metadata, new Set(['refs/tags/v0.10.0'])), /already exists/);
});

test('equal, decreasing and malformed manifest versions are rejected', () => {
  for (const version of ['0.9.9', '0.9.8', '0.8.99', '0.010.0', '1.2', null]) {
    const input = release();
    input.metadata.head[manifest]['.'] = version;
    assert.throws(() => validateRelease(input.metadata, new Set()), /manifest version/);
    assert.deepEqual(classify(releaseFiles, input), fullCI);
  }
});

test('package, tauri and both npm lock root versions must match', () => {
  for (const path of ['package.json', tauri, lock, 'lock package']) {
    const input = release();
    const { head } = input.metadata;
    const target = path === 'lock package' ? head[lock].packages[''] : head[path];
    target.version = '0.9.9';
    assert.throws(() => validateRelease(input.metadata, new Set()), /version mismatch/);
    assert.deepEqual(classify(releaseFiles, input), fullCI);
  }
});

test('missing, duplicate, previously published, extra and self-comparing changelog entries fail', () => {
  for (const entry of ['', '## [0.10.0]\n## 0.10.0', '## [0.10.0]\n## [0.11.0]',
    '## [0.10.0](https://example.org/compare/v0.10.0...v0.10.0)']) {
    const { metadata } = release();
    metadata.head[log] = entry + '\n' + metadata.base[log];
    assert.throws(() => validateRelease(metadata, new Set()), /changelog/);
  }
  const { metadata } = release();
  metadata.base[log] = '## [0.10.0]\n';
  metadata.head[log] = '## [0.10.0]\n' + metadata.base[log];
  assert.throws(() => validateRelease(metadata, new Set()), /changelog/);
});

test('release-please can insert one release above intact changelog history', () => {
  const base = snapshot('0.20.28');
  const head = snapshot('0.20.29');
  const input = { release: true, metadata: { base, head } };
  const intro = '# Changelog | 更新日志\n\nAll notable changes.\n\n';
  const entry = '## [0.20.29](https://example.org/compare/v0.20.28...v0.20.29) (2026-12-22)\n\n### Bug Fixes\n\n* Fix sync\n\n';
  const latest = '## [0.20.28]\n\n* Latest fix\n\n';
  const middle = '## [0.20.27]\n\n* Earlier fix\n\n';
  const oldest = '## [0.20.26]\n\n* First fix\n';
  base[log] = intro + latest + middle + oldest;
  head[log] = intro + entry + latest + middle + oldest;
  validateRelease(input.metadata, new Set());
  assert.deepEqual(classify(releaseFiles, input), bump);

  for (const invalid of [
    '## [0.20.29]\n',
    intro + entry + latest + oldest,
    intro + entry + latest + middle.replace('Earlier fix', 'Changed') + oldest,
    intro + entry + middle + latest + oldest,
    intro + latest + entry + middle + oldest,
    entry + latest + middle + oldest,
  ]) {
    head[log] = invalid;
    assert.throws(() => validateRelease(input.metadata, new Set()), /changelog/);
    assert.deepEqual(classify(releaseFiles, input), fullCI);
  }
});

test('the first release accepts an empty changelog or a title without version history', () => {
  for (const original of ['', '# Changelog\n']) {
    const input = release();
    input.metadata.base[log] = original;
    input.metadata.head[log] = '# Changelog\n\n## [0.10.0]\n\n* First release\n';
    validateRelease(input.metadata, new Set());
    assert.deepEqual(classify(releaseFiles, input), bump);
  }
});

test('code, scripts, dependency and nested lock version changes cannot use release-only', () => {
  for (const path of ['src/version.ts', 'host/index.ts', 'android/app/build.gradle']) {
    assert.deepEqual(classify([...releaseFiles, path], release()), fullCI);
  }
  for (const mutate of [
    (head) => { head[lock].packages['node_modules/lib'].version = '2.0.0'; },
    (head) => { head['package.json'].dependencies.lib = '2'; },
    (head) => { head['package.json'].scripts = { test: 'exit 0' }; },
    (head) => { head[tauri].build = {}; },
  ]) {
    const input = release();
    mutate(input.metadata.head);
    assert.deepEqual(classify(releaseFiles, input), fullCI);
  }
});

test('all five platforms build on dispatch and skip only verified docs or release pushes', () => {
  const builds = workflow('build-all-platforms');
  assert.match(builds, /workflow_dispatch:\s+push:\s+branches: \[main\]/);
  assert.match(builds, /group: build-all-platforms-\$\{\{ github\.sha \}\}/);
  assert.doesNotMatch(builds, /group: build-all-platforms-\$\{\{ github\.ref \}\}/);
  assert.match(builds, /cancel-in-progress: false/);
  const [changes, ...platforms] = builds.split('\n  build-');
  assert.ok(changes.includes("changes:\n    if: github.event_name == 'push'"));
  assert.match(changes, /fetch-depth: 0[\s\S]*id: classify\s+run: node scripts\/ci\/ci-changes\.mjs/);
  assert.ok(changes.includes("skip: ${{ steps.classify.outputs.mode == 'docs-only' || steps.classify.outputs.mode == 'release-only' }}"));
  assert.deepEqual(platforms.map((job) => job.split(':')[0]).sort(), ['android', 'ios', 'linux', 'macos', 'windows']);
  for (const job of platforms) {
    assert.ok(job.includes("needs: changes\n    if: ${{ !cancelled() && needs.changes.outputs.skip != 'true' }}"));
    assert.match(job, /uses: actions\/upload-artifact@/);
  }
});
