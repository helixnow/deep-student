import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSecrets } from '../ci/release-contracts.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const BASE_REQUIRED = {
  TAURI_SIGNING_PRIVATE_KEY: 'minisign-key',
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'minisign-password',
  CLOUDFLARE_ACCOUNT_ID: 'cf-account',
  CLOUDFLARE_API_TOKEN: 'cf-token',
};

const APPLE_FULL = {
  APPLE_CERTIFICATE_BASE64: 'cDEy',
  APPLE_CERTIFICATE_PASSWORD: 'p12-password',
  APPLE_SIGNING_IDENTITY: 'Developer ID Application: Deep Student (TEAM123)',
  APPLE_ID: 'release@example.com',
  APPLE_APP_SPECIFIC_PASSWORD: 'app-password',
  APPLE_TEAM_ID: 'TEAM123',
};

const WINDOWS_FULL = {
  WINDOWS_CERTIFICATE_BASE64: 'cGZ4',
  WINDOWS_CERTIFICATE_PASSWORD: 'pfx-password',
};

test('checkSecrets automatically allows unsigned desktop builds when no OS certs are configured', () => {
  const policy = checkSecrets({ ...BASE_REQUIRED });
  assert.deepEqual(policy, {
    allowUnsignedMacos: true,
    allowUnsignedWindows: true,
    allowUnsignedDesktop: true,
  });
});

test('checkSecrets always fails closed when updater or Cloudflare secrets are missing', () => {
  assert.throws(
    () => checkSecrets({ ALLOW_UNSIGNED_DESKTOP: 'true', CLOUDFLARE_ACCOUNT_ID: 'cf-account' }),
    /TAURI_SIGNING_PRIVATE_KEY.*CLOUDFLARE_API_TOKEN/,
  );
});

test('checkSecrets fails closed on partial Apple signing configuration', () => {
  assert.throws(
    () => checkSecrets({ ...BASE_REQUIRED, APPLE_CERTIFICATE_BASE64: 'cDEy' }),
    /APPLE_CERTIFICATE_PASSWORD.*APPLE_TEAM_ID/,
  );
});

test('checkSecrets fails closed on partial Windows signing configuration', () => {
  assert.throws(
    () => checkSecrets({ ...BASE_REQUIRED, WINDOWS_CERTIFICATE_BASE64: 'cGZ4' }),
    /WINDOWS_CERTIFICATE_PASSWORD/,
  );
});

test('checkSecrets enables per-platform signing when only Apple certs are configured', () => {
  const policy = checkSecrets({ ...BASE_REQUIRED, ...APPLE_FULL });
  assert.deepEqual(policy, {
    allowUnsignedMacos: false,
    allowUnsignedWindows: true,
    allowUnsignedDesktop: true,
  });
});

test('checkSecrets enforces REQUIRE_SIGNED_DESKTOP=true unless ALLOW_UNSIGNED_DESKTOP=true overrides', () => {
  assert.throws(
    () => checkSecrets({ ...BASE_REQUIRED, REQUIRE_SIGNED_DESKTOP: 'true' }),
    /APPLE_CERTIFICATE_BASE64.*WINDOWS_CERTIFICATE_BASE64/,
  );

  const signed = checkSecrets({
    ...BASE_REQUIRED,
    ...APPLE_FULL,
    ...WINDOWS_FULL,
    REQUIRE_SIGNED_DESKTOP: 'true',
  });
  assert.deepEqual(signed, {
    allowUnsignedMacos: false,
    allowUnsignedWindows: false,
    allowUnsignedDesktop: false,
  });

  const forcedUnsigned = checkSecrets({
    ...BASE_REQUIRED,
    ...APPLE_FULL,
    ...WINDOWS_FULL,
    REQUIRE_SIGNED_DESKTOP: 'true',
    ALLOW_UNSIGNED_DESKTOP: 'true',
  });
  assert.deepEqual(forcedUnsigned, {
    allowUnsignedMacos: true,
    allowUnsignedWindows: true,
    allowUnsignedDesktop: true,
  });
});

test('GitHub Actions workflows never reference secrets context directly inside if expressions', () => {
  const workflowsDir = join(projectRoot, '.github', 'workflows');
  const files = readdirSync(workflowsDir).filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'));
  assert.ok(files.length > 0, 'expected workflow files under .github/workflows');

  for (const file of files) {
    const lines = readFileSync(join(workflowsDir, file), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*if:\s/.test(line) && /\bsecrets\.[A-Za-z0-9_]+/.test(line)) {
        assert.fail(`.github/workflows/${file}:${i + 1} references secrets in an if expression: ${line.trim()}`);
      }
    }
  }
});

test('release-please workflow hoists BOT_TOKEN_CONFIGURED to job-level env before step if checks', () => {
  const workflow = readFileSync(join(projectRoot, '.github', 'workflows', 'release-please.yml'), 'utf8');
  const jobEnvIdx = workflow.indexOf('BOT_TOKEN_CONFIGURED:');
  const stepsIdx = workflow.indexOf('    steps:');
  assert.ok(jobEnvIdx > 0 && stepsIdx > jobEnvIdx, 'BOT_TOKEN_CONFIGURED must be declared in job-level env before steps:');

  assert.match(workflow, /if: steps\.baseline\.outputs\.ready == 'true' && env\.BOT_TOKEN_CONFIGURED != 'true'/);
});

test('release PRs require maintainer merge and support recovery on main', () => {
  const workflow = readFileSync(join(projectRoot, '.github', 'workflows', 'release-please.yml'), 'utf8');
  assert.doesNotMatch(workflow, /gh pr merge|--auto\b/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /ref: main/);
  assert.match(workflow, /release-please-action@\w+\s+if: steps\.baseline\.outputs\.ready == 'true'/);
  assert.match(workflow, /skip-github-release: true/);
});

const workflow = (name) => readFileSync(join(projectRoot, '.github', 'workflows', name + '.yml'), 'utf8');

test('only a manual rebuild can select the alternate macOS ARM64 runner', () => {
  const rebuild = workflow('rebuild-release');
  const pipeline = workflow('reusable-release-pipeline');
  const stage = workflow('reusable-release-stage');
  const macos = workflow('reusable-build-macos');
  assert.doesNotMatch(workflow('release'), /macos_arm_runner/);
  assert.match(rebuild, /macos_arm_runner:\s+description: .*\s+type: choice\s+options: \[macos-26, macos-15\]\s+default: macos-26/);
  for (const caller of [rebuild, pipeline, stage]) {
    assert.ok(caller.includes('macos_arm_runner: ${{ inputs.macos_arm_runner }}'));
  }
  for (const callee of [pipeline, stage, macos]) {
    assert.match(callee, /macos_arm_runner:\s+type: string\s+default: macos-26/);
  }
  assert.match(pipeline, /stage: macos-arm\s+macos_arm_runner:/);
  assert.doesNotMatch(pipeline.split('\n  macos-intel:\n')[1], /macos_arm_runner/);
  assert.match(stage, /"target":"x86_64-apple-darwin","arch":"x64"/);
  assert.ok(macos.includes("runs-on: ${{ matrix.arch == 'x64' && 'macos-15-intel' || inputs.macos_arm_runner == 'macos-15' && 'macos-15' || 'macos-26' }}"));
  assert.match(workflow('build-all-platforms').split('\n  build-ios:\n')[1], /runs-on: macos-26/);
});

test('force_rebuild reaches the recovery plan and the macOS build', () => {
  const pipeline = workflow('reusable-release-pipeline');
  assert.ok(pipeline.includes('FORCE_REBUILD: ${{ inputs.force_rebuild }}\n        run: node scripts/ci/release-recovery.mjs plan'));
  const arm = pipeline.split('\n  macos-arm:\n')[1].split('\n  macos-intel:\n')[0];
  assert.ok(arm.includes('reuse_run_id: ${{ needs.plan.outputs.macos-arm }}'));
  const macos = workflow('reusable-release-stage').split('\n  macos:\n')[1].split('\n  windows:\n')[0];
  for (const caller of [workflow('rebuild-release'), arm, macos]) {
    assert.ok(caller.includes('force_rebuild: ${{ inputs.force_rebuild }}'));
  }
  assert.ok(workflow('reusable-build-macos').includes('RELEASE_FORCE_REBUILD: ${{ inputs.force_rebuild }}'));
});
