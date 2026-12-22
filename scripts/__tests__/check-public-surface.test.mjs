import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditPublicSurface, extractPrintableAsciiStrings } from '../ci/check-public-surface.mjs';

function withTempWorkspace(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-surface-gate-'));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeRel(rootDir, relPath, content) {
  const abs = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

test('allows the root contributor instructions while rejecting unrelated root notes', () => {
  withTempWorkspace((rootDir) => {
    const trackedFiles = ['AGENTS.md', 'working-notes.md'];
    for (const file of trackedFiles) writeRel(rootDir, file, 'example');
    const { errors } = auditPublicSurface({ rootDir, trackedFiles, ignoredButTrackedFiles: [] });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^\[root-file\] "working-notes\.md"/u);
  });
});

test('the root guide exception does not cover nested guides or exempt sensitive content', () => {
  withTempWorkspace((rootDir) => {
    const trackedFiles = ['AGENTS.md', 'src/AGENTS.md'];
    writeRel(rootDir, 'AGENTS.md', ['', 'Users', 'jdoe', 'secret'].join('/'));
    writeRel(rootDir, 'src/AGENTS.md', 'example');
    const { errors } = auditPublicSurface({ rootDir, trackedFiles, ignoredButTrackedFiles: [] });
    assert.equal(errors.length, 2);
    assert.match(errors[0], /macOS user path/u);
    assert.match(errors[1], /^\[internal-artifact\] "src\/AGENTS\.md"/u);
  });
});

test('only allows the published frontend guides', () => {
  withTempWorkspace((rootDir) => {
    const guides = ['README', 'components', 'design-tokens', 'patterns', 'ui-review-checklist']
      .map((name) => `docs/frontend/${name}.md`);
    const extras = ['docs/frontend/example.md', 'docs/frontend/assets/example.png'];
    const trackedFiles = [...guides, ...extras];
    for (const file of trackedFiles) writeRel(rootDir, file, 'example');
    const { errors } = auditPublicSurface({ rootDir, trackedFiles, ignoredButTrackedFiles: [] });
    assert.equal(errors.length, extras.length);
    for (const file of extras) {
      assert.ok(errors.some((error) => error.startsWith(`[docs-whitelist] "${file}"`)));
    }
  });
});

test('accepts standard generic test home paths across POSIX and Windows', () => {
  withTempWorkspace((rootDir) => {
    writeRel(
      rootDir,
      'src/sample.test.ts',
      [
        "const mac = '/Users/alice/Documents/notes';",
        "const win = 'C:\\\\Users\\\\bob\\\\AppData\\\\Local';",
        "const winMixed = 'c:/users\\\\ALICE/Desktop';",
        "const linux = '/home/ubuntu/workspace';",
        "const rust = '/cargo-home/registry/src/index.crates.io';",
      ].join('\n'),
    );

    const { errors } = auditPublicSurface({
      rootDir,
      trackedFiles: ['src/sample.test.ts'],
      ignoredButTrackedFiles: [],
    });
    assert.deepEqual(errors, []);
  });
});

test('blocks non-allowlisted macOS, Windows (case-insensitive & backslash), Linux home paths and Tailscale hosts', () => {
  withTempWorkspace((rootDir) => {
    const macLeak = ['', 'Users', 'jdoe', 'secret'].join('/');
    const winLeak = ['c:', 'Users\\\\jdoe\\\\AppData'].join('/');
    const linuxLeak = ['', 'home', 'prodops', '.ssh'].join('/');
    const tailnetHost = ['build-node-01', 'ts', 'net'].join('.');

    writeRel(rootDir, 'src/mac.ts', `const p = '${macLeak}';\n`);
    writeRel(rootDir, 'src/win.ts', `const p = '${winLeak}';\n`);
    writeRel(rootDir, 'src/linux.ts', `const p = '${linuxLeak}';\n`);
    writeRel(rootDir, 'src/net.ts', `const url = 'https://${tailnetHost}:8443';\n`);

    const { errors } = auditPublicSurface({
      rootDir,
      trackedFiles: ['src/mac.ts', 'src/win.ts', 'src/linux.ts', 'src/net.ts'],
      ignoredButTrackedFiles: [],
    });
    assert.equal(errors.length, 4);
    assert.match(errors[0], /macOS user path/);
    assert.match(errors[1], /Windows user path/);
    assert.match(errors[2], /Linux user path/);
    assert.match(errors[3], /Tailscale hostname/);
  });
});

test('scans files larger than 2 MiB and extracts ASCII strings from .wasm/.node binaries', () => {
  withTempWorkspace((rootDir) => {
    const padding = 'x'.repeat(2 * 1024 * 1024 + 4096);
    const macLeak = ['', 'Users', 'realperson', 'project'].join('/');
    const linuxBuilderPath = ['', 'home', 'custombuilder', 'src', 'lib.rs'].join('/');
    writeRel(rootDir, 'src/large-bundle.js', `/* ${padding} */\nconst leak = "${macLeak}";\n`);

    const wasmBytes = Buffer.concat([
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x0b, 0x18]),
      Buffer.from(linuxBuilderPath, 'ascii'),
      Buffer.from([0x00, 0xff]),
    ]);
    writeRel(rootDir, 'host/module.wasm', wasmBytes);

    assert.ok(extractPrintableAsciiStrings(wasmBytes, 4).includes(linuxBuilderPath));

    const { errors } = auditPublicSurface({
      rootDir,
      trackedFiles: ['src/large-bundle.js', 'host/module.wasm'],
      ignoredButTrackedFiles: [],
    });
    assert.equal(errors.length, 2);
    assert.match(errors[0], /large-bundle\.js.*macOS user path/);
    assert.match(errors[1], /module\.wasm.*Linux user path/);
  });
});

test('blocks silent-boundary wording, diagnostic scripts, non-root scripts sprawl, and new lane/wave test names', () => {
  withTempWorkspace((rootDir) => {
    const forbiddenPhrase = ['companion', 'private', 'repository'].join(' ');
    writeRel(rootDir, '.gitignore', `# ${forbiddenPhrase}\nnode_modules\n`);
    writeRel(rootDir, 'host/kernel/tests/probe.diagnostic.mjs', 'export default 1;\n');
    writeRel(rootDir, 'host/plugins/notes/scripts/dump.mjs', 'export default 2;\n');
    writeRel(rootDir, 'host/plugins/notes/tests/lane9-extra.test.ts', 'export {};\n');
    writeRel(rootDir, 'src/features/notes/__tests__/wave9Extra.test.tsx', 'export {};\n');

    const { errors } = auditPublicSurface({
      rootDir,
      trackedFiles: [
        '.gitignore',
        'host/kernel/tests/probe.diagnostic.mjs',
        'host/plugins/notes/scripts/dump.mjs',
        'host/plugins/notes/tests/lane9-extra.test.ts',
        'src/features/notes/__tests__/wave9Extra.test.tsx',
      ],
      ignoredButTrackedFiles: [],
    });

    assert.ok(errors.some((e) => e.includes('[silent-boundary]') && e.includes('.gitignore')));
    assert.ok(errors.some((e) => e.includes('[diagnostic-artifact]') && e.includes('probe.diagnostic.mjs')));
    assert.ok(errors.some((e) => e.includes('[scripts-sprawl]') && e.includes('host/plugins/notes/scripts/dump.mjs')));
    assert.ok(errors.some((e) => e.includes('[phase-test-name]') && e.includes('lane9-extra.test.ts')));
    assert.ok(errors.some((e) => e.includes('[phase-test-name]') && e.includes('wave9Extra.test.tsx')));
  });
});
