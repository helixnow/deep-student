#!/usr/bin/env node
// Public Repository Surface & Layout Gate (`npm run check:public-surface`)
// Enforces the minimal-public-surface and lean-layout policy for `helixnow/deep-student`:
//   1. Root directory allowlist: ONLY 12 visible architectural modules + `.github`.
//   2. Root file allowlist: zero debug HTMLs, trace configs, or secondary tool clutter.
//   3. `docs/` and `scripts/` layout allowlists + non-root `<module>/scripts/` & `*.diagnostic.*` guards.
//   4. Zero internal process/migration artifacts or phase-named (`*lane[0-9]*` / `*wave[0-9]*`) test sprawl.
//   5. Zero tracked files matching `.gitignore`, zero non-allowlisted OS user-home paths, Tailscale
//      hostnames, hashed internal environment tokens, or restricted boundary wording across all
//      text files (regardless of size) and binary modules (`.wasm`, `.node`, native shared libraries).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const ALLOWED_ROOT_DIRS = new Set([
  '.github',
  'contracts',
  'docs',
  'electron',
  'examples',
  'host',
  'mobile',
  'public',
  'resources',
  'scripts',
  'src',
  'tests',
  'web',
]);

export const ALLOWED_ROOT_FILES = new Set([
  '.env.example',
  '.gitattributes',
  '.gitignore',
  '.npmrc',
  '.release-channel',
  '.release-please-manifest.json',
  '.stylelintignore',
  '.stylelintrc.json',
  'ACKNOWLEDGMENTS.md',
  'AGENTS.md',
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  'README_CN.md',
  'eslint.config.js',
  'index.html',
  'package-lock.json',
  'package.json',
  'postcss.config.js',
  'release-please-config.json',
  'tailwind.config.js',
  'tsconfig.host.json',
  'tsconfig.json',
  'tsconfig.node.json',
  'tsconfig.plugins.json',
  'vite.config.ts',
  'vitest.config.ts',
  'vitest.host.config.ts',
  'vitest.setup.ts',
  'vitest.snapshot.config.ts',
]);

export const ALLOWED_SCRIPTS_ENTRIES = new Set([
  'generate-version.mjs',
  '__tests__',
  'arch',
  'ci',
  'contracts',
  'licenses',
  'lint',
  'plugins',
  'portability',
]);

export const ALLOWED_DOCS_FILES = new Set([
  'docs/README.md',
  'docs/BUILD-CONFIG.md',
  'docs/CODE_STYLE.md',
  'docs/DEEPSEEK-API.md',
  'docs/README-BUILD.md',
  'docs/THIRD_PARTY_LICENSES.md',
  'docs/WEBUI-AND-PWA.md',
  'docs/frontend/README.md',
  'docs/frontend/components.md',
  'docs/frontend/design-tokens.md',
  'docs/frontend/patterns.md',
  'docs/frontend/ui-review-checklist.md',
]);

export const ALLOWED_DOCS_PREFIXES = [
  'docs/assets/readme/',
  'docs/community/',
  'docs/plugins/',
  'docs/user-guide/',
];

// Ratchet-only allowlist of build/SDK/lint-test entries under non-root `*/scripts/**`.
const ALLOWED_NON_ROOT_SCRIPTS = new Set([
  'electron/scripts/__tests__/packaged-smoke.mjs',
  'electron/scripts/__tests__/run-native-cache-isolation.mjs',
  'electron/scripts/__tests__/workshop-compiler.mjs',
  'electron/scripts/app-hardening.cjs',
  'electron/scripts/build-preload.d.mts',
  'electron/scripts/build-preload.mjs',
  'electron/scripts/build-system-ocr.cjs',
  'electron/scripts/cache-input-snapshot.d.mts',
  'electron/scripts/cache-input-snapshot.mjs',
  'electron/scripts/dev.mjs',
  'electron/scripts/generate-icons.d.mts',
  'electron/scripts/generate-icons.mjs',
  'electron/scripts/launch-env-audit.d.mts',
  'electron/scripts/launch-env-audit.mjs',
  'electron/scripts/mac-main-stub.cjs',
  'electron/scripts/node-modules-closure.cjs',
  'electron/scripts/package-size-report.mjs',
  'electron/scripts/package.mjs',
  'electron/scripts/packaged-app.mjs',
  'electron/scripts/verify-fuses.mjs',
  'electron/scripts/verify-migrations.mjs',
  'electron/scripts/win-asar-integrity.d.mts',
  'electron/scripts/win-asar-integrity.mjs',
  'examples/scripts/__tests__/create-plugin.test.ts',
  'examples/scripts/__tests__/walkthrough.test.tsx',
  'examples/scripts/build-ui.mjs',
  'examples/scripts/create-plugin.mjs',
  'mobile/scripts/build-apk.mjs',
  'mobile/scripts/desktop-golden.ts',
  'mobile/scripts/verify-app-bundle.mjs',
  'tests/vitest/scripts/checkFrontendLayers.test.ts',
  'tests/vitest/scripts/checkLintRatchet.test.ts',
]);

// Ratchet-only legacy allowlist for pre-existing phase-named test files (only removals permitted).
const LEGACY_PHASE_TEST_ALLOWLIST = new Set([
  'host/plugins/browser/tests/lane6-security-regressions.test.ts',
  'src/components/crepe/__tests__/wave1EditorFixes.test.ts',
  'src/components/crepe/__tests__/wave2PluginsAssembly.test.tsx',
  'src/features/learning-hub/apps/views/__tests__/NoteContentView.wave2.test.tsx',
  'src/features/mindmap/components/__tests__/mindmapUiSotaWave2.test.tsx',
  'src/features/mindmap/components/mindmap/__tests__/mindmapCanvasSotaWave2.test.tsx',
  'src/features/mindmap/store/__tests__/mindmapSotaWave1.test.ts',
  'src/features/mindmap/views/outline/__tests__/OutlineSotaWave2.test.tsx',
  'src/features/notes/__tests__/NotesCrepeEditor.wave2Integration.test.tsx',
  'src/features/notes/__tests__/lane2FixesRegression.test.tsx',
]);

// SHA-256 digests of forbidden lowercase basenames (keeps local/internal filenames out of source).
const FORBIDDEN_BASENAME_SHA256 = new Set([
  'b951327c37d8a1ed4d5ed18908681f6aca718ecdfe174aa39cf2237547f92fe7',
  'bccc86317c281a19e56f3f941077ea61b3fb37d5bd527c518b92b188c4461251',
  '16944dbd8ef9bdb5cdbbf7d115a964af49f179994bdb94565593cd69ece7bcae',
  'e354384406c9afd6be7d291905e71a893bcb2dbcdc26493a795f7204cbf9dbfd',
  'a48f308e102153d76abb53bb3a7198e3d79873d0e4b11fed2c2ed4d5271aea35',
  '7807869af028228d48c62b865dffbe17aabc68b58d84afcc638014285290ff76',
  '29c0d3182df28d7d59da1f4643f73d2c9a048433b45052b8057162c519adce40',
  '4310137f84f44e35a4fc9403750fc7c9083b0bbb0008ad704078677de816a24a',
  'daaa4577f8a13a0b37e3e96b29df8903337779433248a600ec140d4e4cf14376',
  '00ee00bc34020ef5ceed306f2a7359d1e9bc2d431faa8731e6c25b8744cb0de4',
  'f6be6174b6230d34c1c1bd30da8dc3e8c031b5c54264db0624f22627642d4e51',
  'bf3bf928bd9d7fbb6abd36541bf62beae2dd017d197fb55fb48c2a49a96264b1',
  '2e62692a270dbff8fbbfd7ce6bb43e0aa662a9c691cb8ba16b8720637f043d46',
  '13432f2375977371d353bba0f2f76fa94385d5c4e247d3083b0b6e83d995be61',
]);

// SHA-256 digests of forbidden internal host/account/workspace tokens (zero plaintext in source).
const SENSITIVE_TOKEN_SHA256 = new Set([
  '5f0c091b464372dcec6fa2e0a34ede96bb6d02a5a0e3d6a042d270e14d06a445',
  'e9c18a252cb6ec278518d7db93189febff7da4af38c1d64485124822cfb10faf',
  '4c51319498b9ed95d4d1317597e1d5627c97d865c7bed9f95a0ed14fd1af994c',
  '54a85d2ae7b0a4d8005ab5cf466d4e582c6ea9aa5060b261241ec65a0ea58506',
  'db6879e0abc0b033acc91252d6ffcdf67172553f8397ff13057eac5a90d4a828',
  'fa9c2521fa556ffcd6efa395904230ddb5b4c0b64155041d9f96a38d9989746c',
]);

const FORBIDDEN_BASENAME_RE = /^(?:(?:W|S)\d+-PROGRESS\.md|WP-\d+.*|DRAFT-.*\.md|.*\.log)$/i;
const DIAGNOSTIC_SCRIPT_RE = /\.diagnostic\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/i;
const PHASE_TEST_FILENAME_RE = /(?:lane\d+|wave\d+).*\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const TEXT_SCAN_EXT_RE = /\.(?:md|mjs|cjs|js|jsx|ts|tsx|mts|cts|yml|yaml|json|sh|bash|zsh|toml|css|html|xml|sql|py|nsh|txt|env|example)$/i;
const TEXT_SCAN_BASENAMES = new Set(['.gitignore', '.gitattributes', '.npmrc', '.env.example', 'LICENSE']);
const BINARY_STRING_SCAN_EXT_RE = /\.(?:wasm|node|dylib|so|dll|bin)$/i;

// Generic synthetic/CI home-directory names permitted in tests, fixtures, and build containers.
export const ALLOWED_HOME_NAMES = new Set([
  '.app',
  '.cache',
  '.config',
  '.local',
  'a',
  'a.b',
  'admin',
  'alice',
  'ann',
  'anna',
  'app',
  'bob',
  'cargo-home',
  'default',
  'demo',
  'dev',
  'developer',
  'example',
  'foo',
  'ftpuser',
  'guest',
  'library',
  'linuxbrew',
  'me',
  'public',
  'real',
  'root',
  'runner',
  'runneradmin',
  'shared',
  'someone',
  'student',
  'test',
  'u',
  'u2',
  'ubuntu',
  'ufffd',
  'user',
  'victim',
  'x',
  'you',
  'yourname',
]);

const WIN_USERS_PATH_RE = /(?<![\p{L}\p{N}_])[A-Za-z]:(?:\\+|\/+)Users(?:\\+|\/+)([A-Za-z0-9._-]+)/giu;
const MAC_USERS_PATH_RE = /(?<![\p{L}\p{N}_.>:/\\-])\/Users(?:\/+|\\+)([A-Za-z0-9._-]+)/giu;
const LINUX_HOME_PATH_RE = /(?<![\p{L}\p{N}_.>:/\\↑↓←→-])\/home(?:\/+|\\+)([A-Za-z0-9._-]+)/giu;
const TAILSCALE_HOST_RE = /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net\b/gi;
const IDENTIFIER_TOKEN_RE = /[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g;

// Encodes silent-boundary wording checks without embedding restricted phrases in plaintext.
const SILENT_BOUNDARY_RE = new RegExp(
  [
    '(?:^|[\\s(\'"`])\\/\\x2einternal\\/',
    '\\bcompanion\\s+(?:private\\s+)?repo(?:sitory)?\\b',
    '\\bprivate\\s+companion\\s+repo(?:sitory)?\\b',
    '\\bRust\\s+edition\\s+repository\\b',
    '\\u4f34\\u968f(?:\\u79c1\\u6709)?\\u4ed3',
    '\\u79c1\\u6709\\u4f34\\u968f\\u4ed3',
    '\\u516c\\u5f00\\u4e3b\\u4ed3\\u4e0e\\u79c1\\u6709\\u4ed3',
  ].join('|'),
  'i',
);

const SKIP_LINK_SCHEMES = /^(?:https?:|mailto:|#|data:|vscode:|app:|deepstudent:|ds-block:|tauri:|ds-plugin:)/i;

function sha256Lower(value) {
  return crypto.createHash('sha256').update(value.toLowerCase()).digest('hex');
}

function gitNullSeparated(rootDir, args) {
  const out = execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split('\0').filter(Boolean);
}

/** Extract printable ASCII runs (>= 4 chars) from binary modules such as `.wasm` / `.node`. */
export function extractPrintableAsciiStrings(buffer, minLen = 4) {
  const chunks = [];
  let runStart = -1;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    const printable = (byte >= 0x20 && byte <= 0x7e) || byte === 0x09;
    if (printable) {
      if (runStart < 0) runStart = i;
    } else if (runStart >= 0) {
      if (i - runStart >= minLen) {
        chunks.push(buffer.toString('latin1', runStart, i));
      }
      runStart = -1;
    }
  }
  if (runStart >= 0 && buffer.length - runStart >= minLen) {
    chunks.push(buffer.toString('latin1', runStart));
  }
  return chunks.join('\n');
}

function scanContentForFingerprints(file, content, errors, tokenDigestCache) {
  const checkHomeMatches = (re, osLabel) => {
    re.lastIndex = 0;
    for (const match of content.matchAll(re)) {
      const account = match[1];
      if (!account) continue;
      if (!ALLOWED_HOME_NAMES.has(account.toLowerCase())) {
        errors.push(`[fingerprint] "${file}" contains non-allowlisted ${osLabel} user path "${match[0]}"`);
        break;
      }
    }
  };

  checkHomeMatches(WIN_USERS_PATH_RE, 'Windows');
  checkHomeMatches(MAC_USERS_PATH_RE, 'macOS');
  checkHomeMatches(LINUX_HOME_PATH_RE, 'Linux');

  TAILSCALE_HOST_RE.lastIndex = 0;
  const tsMatch = TAILSCALE_HOST_RE.exec(content);
  if (tsMatch !== null) {
    errors.push(`[fingerprint] "${file}" contains internal Tailscale hostname "${tsMatch[0]}"`);
  }

  if (SILENT_BOUNDARY_RE.test(content)) {
    errors.push(`[silent-boundary] "${file}" contains restricted repository-boundary wording`);
  }

  IDENTIFIER_TOKEN_RE.lastIndex = 0;
  for (const match of content.matchAll(IDENTIFIER_TOKEN_RE)) {
    const lower = match[0].toLowerCase();
    let isSensitive = tokenDigestCache.get(lower);
    if (isSensitive === undefined) {
      isSensitive = SENSITIVE_TOKEN_SHA256.has(sha256Lower(lower));
      tokenDigestCache.set(lower, isSensitive);
    }
    if (isSensitive) {
      errors.push(`[fingerprint] "${file}" contains restricted internal environment token`);
      break;
    }
  }
}

export function auditPublicSurface({
  rootDir = DEFAULT_ROOT,
  trackedFiles,
  ignoredButTrackedFiles,
} = {}) {
  const errors = [];
  const tracked = trackedFiles ?? gitNullSeparated(rootDir, ['ls-files', '-z']);
  const ignoredButTracked =
    ignoredButTrackedFiles ?? gitNullSeparated(rootDir, ['ls-files', '-z', '-i', '-c', '--exclude-standard']);
  const tokenDigestCache = new Map();

  for (const file of tracked) {
    const parts = file.split('/');
    const top = parts[0];
    const base = parts[parts.length - 1];

    if (parts.length === 1) {
      if (!ALLOWED_ROOT_FILES.has(top)) {
        errors.push(`[root-file] "${file}" is not in ALLOWED_ROOT_FILES`);
      }
    } else if (!ALLOWED_ROOT_DIRS.has(top)) {
      errors.push(`[root-dir] "${top}/" (from "${file}") is not an allowed top-level directory`);
    }

    if (top === 'scripts' && parts.length >= 2 && !ALLOWED_SCRIPTS_ENTRIES.has(parts[1])) {
      errors.push(`[scripts-layout] "scripts/${parts[1]}" is outside the consolidated scripts directory layout`);
    }

    if (top !== 'scripts' && parts.includes('scripts') && !ALLOWED_NON_ROOT_SCRIPTS.has(file)) {
      errors.push(`[scripts-sprawl] "${file}" introduces an unapproved non-root scripts entry`);
    }

    if (DIAGNOSTIC_SCRIPT_RE.test(base)) {
      errors.push(`[diagnostic-artifact] "${file}" is an ad-hoc diagnostic script and must not be tracked`);
    }

    if (PHASE_TEST_FILENAME_RE.test(base) && !LEGACY_PHASE_TEST_ALLOWLIST.has(file)) {
      errors.push(`[phase-test-name] "${file}" uses internal lane/wave numbering in test filename`);
    }

    if (top === 'docs') {
      const ok = ALLOWED_DOCS_FILES.has(file) || ALLOWED_DOCS_PREFIXES.some((p) => file.startsWith(p));
      if (!ok) {
        errors.push(`[docs-whitelist] "${file}" is outside allowed public docs directories`);
      }
    }

    // Only the root contributor guide is public. Keep scanning its contents below.
    if (file !== 'AGENTS.md' && (FORBIDDEN_BASENAME_SHA256.has(sha256Lower(base)) || FORBIDDEN_BASENAME_RE.test(base))) {
      errors.push(`[internal-artifact] "${file}" matches forbidden internal/migration artifact pattern`);
    }

    if (file === 'CHANGELOG.md') continue;

    const abs = path.join(rootDir, file);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    if (!stat.isFile()) continue;

    if (BINARY_STRING_SCAN_EXT_RE.test(file)) {
      const rawBuf = fs.readFileSync(abs);
      const asciiText = extractPrintableAsciiStrings(rawBuf, 4);
      scanContentForFingerprints(file, asciiText, errors, tokenDigestCache);
    } else if (TEXT_SCAN_EXT_RE.test(file) || TEXT_SCAN_BASENAMES.has(base)) {
      const content = fs.readFileSync(abs, 'utf8');
      scanContentForFingerprints(file, content, errors, tokenDigestCache);
    }
  }

  for (const file of ignoredButTracked) {
    errors.push(`[gitignore-drift] "${file}" is tracked in git despite matching .gitignore`);
  }

  // Relative Markdown link integrity across all tracked documentation (excluding historical CHANGELOG.md)
  for (const file of tracked) {
    if (!file.endsWith('.md') || file === 'CHANGELOG.md') continue;
    const abs = path.join(rootDir, file);
    if (!fs.existsSync(abs)) continue;
    const rawContent = fs.readFileSync(abs, 'utf8');
    const withoutFences = rawContent.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '');
    const withoutInlineCode = withoutFences.replace(/`[^`\n]+`/g, '');
    const linkRe = /!?\[[^\]]*\]\(([^)\n]+)\)/g;
    for (const match of withoutInlineCode.matchAll(linkRe)) {
      const rawTarget = match[1].trim().split(/\s+/)[0].replace(/^<|>$/g, '');
      if (!rawTarget || SKIP_LINK_SCHEMES.test(rawTarget)) continue;
      const cleanTarget = rawTarget.split('#')[0].split('?')[0];
      if (!cleanTarget) continue;
      const resolved = cleanTarget.startsWith('/')
        ? path.join(rootDir, cleanTarget.slice(1))
        : path.resolve(path.dirname(abs), cleanTarget);
      if (!fs.existsSync(resolved)) {
        errors.push(`[broken-link] "${file}" links to missing path "${rawTarget}"`);
      }
    }
  }

  // GitHub Actions supply-chain hygiene: explicit top-level permissions & immutable 40-char Action SHAs
  for (const file of tracked) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)) continue;
    const abs = path.join(rootDir, file);
    if (!fs.existsSync(abs)) continue;
    const wf = fs.readFileSync(abs, 'utf8');
    if (!/^permissions\s*:/m.test(wf)) {
      errors.push(`[workflow-permissions] "${file}" must declare explicit top-level permissions`);
    }
    for (const match of wf.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      const ref = match[1].trim().replace(/^['"]|['"]$/g, '');
      if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
      const atIdx = ref.indexOf('@');
      const rev = atIdx === -1 ? '' : ref.slice(atIdx + 1);
      if (!/^[0-9a-f]{40}$/.test(rev)) {
        errors.push(`[workflow-sha-pin] "${file}" uses unpinned action "${ref}" (must pin to 40-char commit SHA)`);
      }
    }
  }

  return { trackedCount: tracked.length, errors };
}

const isDirectRun =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const { trackedCount, errors } = auditPublicSurface();
  if (errors.length > 0) {
    console.error(`Public surface check FAILED (${errors.length} violation(s)):`);
    for (const err of errors.slice(0, 50)) {
      console.error(`  - ${err}`);
    }
    if (errors.length > 50) {
      console.error(`  ... and ${errors.length - 50} more`);
    }
    process.exit(1);
  }
  console.log(`check-public-surface OK (${trackedCount} tracked files verified)`);
}
