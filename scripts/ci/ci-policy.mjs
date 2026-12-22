import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { assertReleaseVersions } from './release-contracts.mjs';

const MANIFEST = '.release-please-manifest.json';
const LOG = 'CHANGELOG.md';
const PACKAGE = 'package.json';
const LOCK = 'package-lock.json';
const TAURI = 'resources/app/tauri.conf.json';
export const releaseFiles = [MANIFEST, LOG, PACKAGE, LOCK, TAURI];

export function releaseContext({ event, ref, repository, pr, subject }) {
  const isBranch = (name) => /^release-please--branches--main(?:--.+)?$/u.test(name);
  if (event === 'pull_request') {
    return Boolean(repository && pr?.head?.repo?.full_name === repository && isBranch(pr.head.ref));
  }
  if (event === 'workflow_dispatch') return isBranch(ref?.replace(/^refs\/heads\//u, ''));
  return event === 'push' && ref === 'refs/heads/main' && /^chore\(main\): release \d+\.\d+\.\d+\b/u.test(subject);
}

// Stable X.Y.Z is also required by release.yml and the Android version generator.
function versionParts(version) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u, 'invalid manifest version');
  return version.split('.').map(BigInt);
}

function headings(log) {
  return [...log.matchAll(/^ {0,3}##[ \t]+\[?v?(\d+\.\d+\.\d+)(?=\]|\s|$)/gmu)].map((m) => m[1]);
}

function validateMetadata({ base, head }) {
  const version = head[MANIFEST]['.'];
  const from = versionParts(base[MANIFEST]['.']);
  const to = versionParts(version);
  const first = to.findIndex((part, i) => part !== from[i]);
  assert.ok(first >= 0 && to[first] > from[first], 'manifest version must increase');
  assertReleaseVersions(version, head[PACKAGE], head[TAURI], head[LOCK]);
  const previous = headings(base[LOG]);
  const current = headings(head[LOG]);
  assert.ok(!previous.includes(version) && current.filter((v) => v === version).length === 1 &&
    current.filter((v) => !previous.includes(v)).length === 1, 'expected one new changelog heading for ' + version);
  assert.doesNotMatch(head[LOG], /\bv(\d+\.\d+\.\d+)\.\.\.v\1\b/u, 'changelog compares a version to itself');
  return version;
}

export function validateRelease(metadata, tags) {
  const version = validateMetadata(metadata);
  assert.ok(!tags.has('refs/tags/v' + version), 'target tag v' + version + ' already exists');
}

function versionOnly({ base, head }) {
  // Compare complete JSON objects except the release fields, including nested lock entries.
  const expected = structuredClone(base);
  const version = head[MANIFEST]['.'];
  expected[MANIFEST]['.'] = version;
  expected[LOG] = head[LOG];
  for (const path of [PACKAGE, TAURI, LOCK]) expected[path].version = version;
  expected[LOCK].packages[''].version = version;
  return isDeepStrictEqual(expected, head);
}

const providerPaths = [
  'host/plugins/sync-providers/', 'host/plugins/sync/', 'host/plugins/backup/',
  'host/platform/storage/', 'host/platform/secrets/', 'scripts/ci/', '.github/actions/',
  '.github/workflows/',
];

function providerInput(path) {
  return providerPaths.some((prefix) => path.startsWith(prefix)) ||
    ['package.json', 'package-lock.json', '.npmrc', 'vitest.host.config.ts', 'tsconfig.host.json'].includes(path);
}

export const fullCI = { mode: 'full', providerContract: true };

export function classifyChanges({ files, complete, release, metadata }) {
  if (complete !== true || !Array.isArray(files) || !files.length ||
      !files.every((path) => typeof path === 'string' && path.length > 0)) return fullCI;
  if (release) {
    if (!metadata || !files.includes(MANIFEST) || !files.includes(LOG) ||
        !files.every((path) => releaseFiles.includes(path))) return fullCI;
    try {
      // Tag availability is enforced separately on PRs. A main push may already be tagged.
      validateMetadata(metadata);
      if (versionOnly(metadata)) return { mode: 'release-only', providerContract: false };
    } catch {
      // Invalid release PRs also fail the required build-config check.
    }
    return fullCI;
  }
  if (files.every((path) => /^[^/]+\.md$/u.test(path) || path.startsWith('docs/') ||
      path === 'tests/visual/REGRESSION.md')) return { mode: 'docs-only', providerContract: false };
  return { mode: 'full', providerContract: files.some(providerInput) };
}
