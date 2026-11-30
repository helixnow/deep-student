/**
 * Ephemeral `PATH` CLI Shim Generator (`dstu-mesh`).
 *
 * Writes a zero-dependency executable `dstu-mesh` command (plus `dstu-mesh.cmd`
 * and `dstu-mesh-cli.ps1` on Windows) into an ephemeral `bin` directory so ANY
 * external coding CLI with shell execution (including CLIs without dynamic HTTP
 * MCP config flags) can read/post to the Mesh board, consult peers, hand off
 * tasks, claim/release file leases, park at 0 tokens, and retrieve DeepStudent
 * study context.
 *
 * Packaged Electron builds lock the `RunAsNode: false` Fuse, so the generated
 * shims NEVER rely on `ELECTRON_RUN_AS_NODE=1 <electron-binary>`. Instead they:
 * 1. Probe a real standalone `node` binary on `PATH` (running `dstu-mesh-cli.mjs`);
 * 2. Fall back cleanly to `python3` (POSIX) or `powershell.exe` (Windows) posting
 *    JSON `{ argv }` to `POST /api/cli-argv`;
 * 3. Fall back cleanly on POSIX to `curl` posting NUL-delimited raw argv
 *    (`application/x-dstu-argv0`) to `POST /api/cli-argv?format=cli` with zero
 *    shell JSON quoting.
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import { MESH_CLI_USAGE_TEXT, normalizeMeshBridgeUrls } from './mesh-mcp-server.ts';

export interface CreateCliShimOptions {
  /** Optional explicit directory; creates a fresh mkdtemp directory if omitted. */
  binDir?: string;
  /**
   * Optional override for a standalone Node.js runtime binary.
   * Non-Node binaries (such as a packaged Electron executable) are ignored so
   * generated shims never attempt `ELECTRON_RUN_AS_NODE=1`.
   */
  nodeExecPath?: string;
}

export interface CreatedCliShim {
  binDir: string;
  posixScriptPath: string;
  windowsCmdPath: string;
  windowsPs1Path?: string;
  entryModulePath: string;
  executablePath: string;
}

export interface BuildCliShimEnvInput {
  shimBinDir: string;
  endpointUrl: string;
  token: string;
  baseEnv?: NodeJS.ProcessEnv;
}

function escapePosixDoubleQuoted(value: string): string {
  return value.replace(/(["\\$`])/g, '\\$1');
}

function escapeCmdPath(value: string): string {
  return value.replace(/%/g, '%%');
}

/**
 * Returns true only when `execPath` points to a real standalone Node.js binary
 * (`node`, `node.exe`, `node24`, etc.) and never for an Electron executable.
 */
export function isStandaloneNodeExecPath(execPath: string | undefined): execPath is string {
  if (!execPath || execPath.trim().length === 0) return false;
  const normalized = execPath.trim().replace(/\\/g, '/');
  const base = path.posix.basename(normalized).toLowerCase();
  return /^node(?:\d+)?(?:\.exe)?$/.test(base);
}

function resolveExplicitNodeBinary(options?: CreateCliShimOptions): string | null {
  if (options?.nodeExecPath !== undefined) {
    return isStandaloneNodeExecPath(options.nodeExecPath) ? options.nodeExecPath.trim() : null;
  }
  if (typeof (process.versions as Record<string, unknown>).electron === 'string') {
    return null;
  }
  return isStandaloneNodeExecPath(process.execPath) ? process.execPath : null;
}

function renderCliEntryModuleSource(): string {
  const usageJson = JSON.stringify(MESH_CLI_USAGE_TEXT);
  return `// Auto-generated DeepStudent Agent Mesh CLI shim (zero external dependencies).
import http from 'node:http';
import https from 'node:https';

const USAGE = ${usageJson};

function writeOut(text) {
  process.stdout.write(text.endsWith('\\n') ? text : text + '\\n');
}

function writeErr(text) {
  process.stderr.write(text.endsWith('\\n') ? text : text + '\\n');
}

function resolveCliArgvUrl(rawUrl) {
  let base = rawUrl.trim().replace(/\\/+$/, '');
  if (base.endsWith('/api/cli-argv')) base = base.slice(0, -'/api/cli-argv'.length);
  else if (base.endsWith('/api/call')) base = base.slice(0, -'/api/call'.length);
  else if (base.endsWith('/mcp')) base = base.slice(0, -'/mcp'.length);
  return base + '/api/cli-argv';
}

function postJson(endpointUrl, token, bodyText) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(endpointUrl);
    const client = parsedUrl.protocol === 'https:' ? https : http;
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    const req = client.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(bodyBuf.length),
          'Authorization': 'Bearer ' + token,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(bodyBuf);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    writeOut(USAGE);
    process.exit(argv.length === 0 ? 1 : 0);
  }

  const rawUrl = process.env.DSTU_MESH_CLI_ARGV_URL || process.env.DSTU_MESH_API_URL || process.env.DSTU_MESH_URL || '';
  const token = process.env.DSTU_MESH_TOKEN || '';
  if (!rawUrl || !token) {
    writeErr('dstu-mesh error: DSTU_MESH_URL and DSTU_MESH_TOKEN environment variables are required.');
    process.exit(2);
  }

  const endpoint = resolveCliArgvUrl(rawUrl);
  let response;
  try {
    response = await postJson(endpoint, token, JSON.stringify({ argv }));
  } catch (err) {
    writeErr('dstu-mesh transport error: ' + (err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }

  let parsed = null;
  try {
    parsed = response.text ? JSON.parse(response.text) : null;
  } catch (parseErr) {
    if (parseErr instanceof Error) parsed = null;
  }

  if (response.status < 200 || response.status >= 300 || (parsed && parsed.ok === false)) {
    const errMsg = (parsed && typeof parsed.error === 'string' && parsed.error) || response.text || ('HTTP ' + response.status);
    writeErr('dstu-mesh error (' + response.status + '): ' + errMsg);
    process.exit(response.status === 401 ? 2 : 1);
  }

  if (parsed && parsed.help === true && typeof parsed.result === 'string') {
    writeOut(parsed.result);
    process.exit(typeof parsed.exitCode === 'number' ? parsed.exitCode : 0);
  }

  const outputValue = parsed && Object.prototype.hasOwnProperty.call(parsed, 'result') ? parsed.result : parsed;
  writeOut(JSON.stringify(outputValue, null, 2));
}

main();
`;
}

function renderPythonFallbackCode(): string {
  // Single-quote-free Python script embedded verbatim in POSIX single quotes.
  return [
    'import json, os, sys, urllib.error, urllib.request',
    'argv = sys.argv[1:]',
    'raw_url = (os.environ.get("DSTU_MESH_CLI_ARGV_URL") or os.environ.get("DSTU_MESH_API_URL") or os.environ.get("DSTU_MESH_URL") or "").strip().rstrip("/")',
    'token = os.environ.get("DSTU_MESH_TOKEN") or ""',
    'if not raw_url or not token:',
    '    sys.stderr.write("dstu-mesh error: DSTU_MESH_URL and DSTU_MESH_TOKEN environment variables are required.\\n")',
    '    sys.exit(2)',
    'for suffix in ("/api/cli-argv", "/api/call", "/mcp"):',
    '    if raw_url.endswith(suffix):',
    '        raw_url = raw_url[:-len(suffix)]',
    '        break',
    'endpoint = raw_url + "/api/cli-argv"',
    'body = json.dumps({"argv": argv}, ensure_ascii=False).encode("utf-8")',
    'req = urllib.request.Request(endpoint, data=body, headers={"Content-Type": "application/json; charset=utf-8", "Authorization": "Bearer " + token}, method="POST")',
    'opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))',
    'try:',
    '    with opener.open(req) as resp:',
    '        raw = resp.read().decode("utf-8", "replace")',
    '        status = resp.status',
    'except urllib.error.HTTPError as err:',
    '    raw = err.read().decode("utf-8", "replace")',
    '    status = err.code',
    'except Exception as err:',
    '    sys.stderr.write("dstu-mesh transport error: " + str(err) + "\\n")',
    '    sys.exit(1)',
    'parsed = None',
    'try:',
    '    parsed = json.loads(raw) if raw else None',
    'except Exception:',
    '    parsed = None',
    'if status < 200 or status >= 300 or (isinstance(parsed, dict) and parsed.get("ok") is False):',
    '    err_msg = (parsed.get("error") if isinstance(parsed, dict) and isinstance(parsed.get("error"), str) and parsed.get("error") else raw) or ("HTTP " + str(status))',
    '    sys.stderr.write("dstu-mesh error (" + str(status) + "): " + err_msg + "\\n")',
    '    sys.exit(2 if status == 401 else 1)',
    'if isinstance(parsed, dict) and parsed.get("help") is True and isinstance(parsed.get("result"), str):',
    '    out = parsed["result"]',
    '    sys.stdout.write(out if out.endswith("\\n") else out + "\\n")',
    '    sys.exit(parsed["exitCode"] if isinstance(parsed.get("exitCode"), int) else 0)',
    'val = parsed["result"] if isinstance(parsed, dict) and "result" in parsed else parsed',
    'sys.stdout.write(json.dumps(val, indent=2, ensure_ascii=False) + "\\n")',
  ].join('\n');
}

function renderPosixWrapper(entryModulePath: string, explicitNodePath: string | null): string {
  const escapedEntry = escapePosixDoubleQuoted(entryModulePath);
  const explicitNodeBlock = explicitNodePath
    ? `if [ -x "${escapePosixDoubleQuoted(explicitNodePath)}" ]; then\n` +
      `  exec "${escapePosixDoubleQuoted(explicitNodePath)}" "${escapedEntry}" "$@"\n` +
      `fi\n`
    : '';
  const pythonScript = renderPythonFallbackCode();

  return (
    `#!/bin/sh\n` +
    `if command -v node >/dev/null 2>&1; then\n` +
    `  exec node "${escapedEntry}" "$@"\n` +
    `fi\n` +
    explicitNodeBlock +
    `if command -v python3 >/dev/null 2>&1; then\n` +
    `  exec python3 -c '${pythonScript}' "$@"\n` +
    `fi\n` +
    `if command -v curl >/dev/null 2>&1; then\n` +
    `  RAW_URL="\${DSTU_MESH_CLI_ARGV_URL:-\${DSTU_MESH_API_URL:-\${DSTU_MESH_URL:-}}}"\n` +
    `  TOKEN="\${DSTU_MESH_TOKEN:-}"\n` +
    `  if [ -z "$RAW_URL" ] || [ -z "$TOKEN" ]; then\n` +
    `    printf '%s\\n' 'dstu-mesh error: DSTU_MESH_URL and DSTU_MESH_TOKEN environment variables are required.' >&2\n` +
    `    exit 2\n` +
    `  fi\n` +
    `  BASE_URL="$RAW_URL"\n` +
    `  while [ "\${BASE_URL%/}" != "$BASE_URL" ]; do\n` +
    `    BASE_URL="\${BASE_URL%/}"\n` +
    `  done\n` +
    `  case "$BASE_URL" in\n` +
    `    */api/cli-argv) BASE_URL="\${BASE_URL%/api/cli-argv}" ;;\n` +
    `    */api/call) BASE_URL="\${BASE_URL%/api/call}" ;;\n` +
    `    */mcp) BASE_URL="\${BASE_URL%/mcp}" ;;\n` +
    `  esac\n` +
    `  ENDPOINT="\${BASE_URL}/api/cli-argv?format=cli"\n` +
    `  TMP_OUT="$(mktemp "\${TMPDIR:-/tmp}/dstu-mesh-out.XXXXXX")" || exit 1\n` +
    `  trap 'rm -f "$TMP_OUT"' EXIT HUP INT TERM\n` +
    `  if [ "$#" -gt 0 ]; then\n` +
    `    HTTP_CODE="$(printf '%s\\0' "$@" | curl -sS --noproxy '*' -o "$TMP_OUT" -w '%{http_code}' -X POST -H 'Content-Type: application/x-dstu-argv0' -H "Authorization: Bearer \${TOKEN}" --data-binary @- "$ENDPOINT")"\n` +
    `  else\n` +
    `    HTTP_CODE="$(curl -sS --noproxy '*' -o "$TMP_OUT" -w '%{http_code}' -X POST -H 'Content-Type: application/x-dstu-argv0' -H "Authorization: Bearer \${TOKEN}" --data-binary '' "$ENDPOINT")"\n` +
    `  fi\n` +
    `  CURL_EXIT=$?\n` +
    `  if [ "$CURL_EXIT" -ne 0 ]; then\n` +
    `    printf '%s\\n' "dstu-mesh transport error: curl exited with status \${CURL_EXIT}" >&2\n` +
    `    exit 1\n` +
    `  fi\n` +
    `  case "$HTTP_CODE" in\n` +
    `    2*)\n` +
    `      cat "$TMP_OUT"\n` +
    `      exit 0\n` +
    `      ;;\n` +
    `    401)\n` +
    `      cat "$TMP_OUT" >&2\n` +
    `      exit 2\n` +
    `      ;;\n` +
    `    *)\n` +
    `      cat "$TMP_OUT" >&2\n` +
    `      exit 1\n` +
    `      ;;\n` +
    `  esac\n` +
    `fi\n` +
    `printf '%s\\n' 'dstu-mesh error: requires node, python3, or curl on PATH.' >&2\n` +
    `exit 127\n`
  );
}

function renderCliPowerShellSource(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$rawUrl = $env:DSTU_MESH_CLI_ARGV_URL',
    'if ([string]::IsNullOrWhiteSpace($rawUrl)) { $rawUrl = $env:DSTU_MESH_API_URL }',
    'if ([string]::IsNullOrWhiteSpace($rawUrl)) { $rawUrl = $env:DSTU_MESH_URL }',
    '$token = $env:DSTU_MESH_TOKEN',
    'if ([string]::IsNullOrWhiteSpace($rawUrl) -or [string]::IsNullOrWhiteSpace($token)) {',
    '  [Console]::Error.WriteLine("dstu-mesh error: DSTU_MESH_URL and DSTU_MESH_TOKEN environment variables are required.")',
    '  exit 2',
    '}',
    '$base = $rawUrl.Trim().TrimEnd("/")',
    'foreach ($suffix in @("/api/cli-argv", "/api/call", "/mcp")) {',
    '  if ($base.EndsWith($suffix)) {',
    '    $base = $base.Substring(0, $base.Length - $suffix.Length)',
    '    break',
    '  }',
    '}',
    '$endpoint = "$base/api/cli-argv?format=cli"',
    '$argvList = @($args | ForEach-Object { [string]$_ })',
    '$jsonBody = ConvertTo-Json -InputObject @{ argv = $argvList } -Depth 4 -Compress',
    '$bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($jsonBody)',
    '$req = [System.Net.HttpWebRequest]::Create($endpoint)',
    '$req.Method = "POST"',
    '$req.Proxy = $null',
    '$req.ContentType = "application/json; charset=utf-8"',
    '$req.Headers.Add("Authorization", "Bearer $token")',
    '$req.ContentLength = $bodyBytes.Length',
    'try {',
    '  $stream = $req.GetRequestStream()',
    '  try { $stream.Write($bodyBytes, 0, $bodyBytes.Length) } finally { $stream.Dispose() }',
    '  $resp = [System.Net.HttpWebResponse]$req.GetResponse()',
    '  try {',
    '    $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)',
    '    try { [Console]::Out.Write($reader.ReadToEnd()) } finally { $reader.Dispose() }',
    '  } finally { $resp.Dispose() }',
    '  exit 0',
    '} catch [System.Net.WebException] {',
    '  $errResp = $_.Exception.Response',
    '  if ($null -ne $errResp) {',
    '    $httpResp = [System.Net.HttpWebResponse]$errResp',
    '    $statusCode = [int]$httpResp.StatusCode',
    '    $reader = New-Object System.IO.StreamReader($httpResp.GetResponseStream(), [System.Text.Encoding]::UTF8)',
    '    $errBody = ""',
    '    try { $errBody = $reader.ReadToEnd() } finally { $reader.Dispose(); $httpResp.Dispose() }',
    '    if ([string]::IsNullOrEmpty($errBody)) { $errBody = "dstu-mesh error ($statusCode): HTTP $statusCode" }',
    '    [Console]::Error.Write($errBody)',
    '    if (-not $errBody.EndsWith("`n")) { [Console]::Error.WriteLine("") }',
    '    if ($statusCode -eq 401) { exit 2 } else { exit 1 }',
    '  }',
    '  [Console]::Error.WriteLine("dstu-mesh transport error: $($_.Exception.Message)")',
    '  exit 1',
    '}',
  ].join('\r\n') + '\r\n';
}

function renderWindowsCmdWrapper(
  entryModulePath: string,
  windowsPs1Path: string,
  explicitNodePath: string | null,
): string {
  const cmdEntry = escapeCmdPath(entryModulePath);
  const cmdPs1 = escapeCmdPath(windowsPs1Path);
  const explicitNodeBlock = explicitNodePath
    ? `if exist "${escapeCmdPath(explicitNodePath)}" (\r\n` +
      `  "${escapeCmdPath(explicitNodePath)}" "${cmdEntry}" %*\r\n` +
      `  exit /b %errorlevel%\r\n` +
      `)\r\n`
    : '';

  return (
    `@echo off\r\n` +
    `setlocal\r\n` +
    `where node >nul 2>nul\r\n` +
    `if %errorlevel%==0 (\r\n` +
    `  node "${cmdEntry}" %*\r\n` +
    `  exit /b %errorlevel%\r\n` +
    `)\r\n` +
    explicitNodeBlock +
    `where powershell.exe >nul 2>nul\r\n` +
    `if %errorlevel%==0 (\r\n` +
    `  powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${cmdPs1}" %*\r\n` +
    `  exit /b %errorlevel%\r\n` +
    `)\r\n` +
    `where pwsh.exe >nul 2>nul\r\n` +
    `if %errorlevel%==0 (\r\n` +
    `  pwsh.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${cmdPs1}" %*\r\n` +
    `  exit /b %errorlevel%\r\n` +
    `)\r\n` +
    `echo dstu-mesh error: requires node or powershell.exe on PATH. 1>&2\r\n` +
    `exit /b 127\r\n`
  );
}

/**
 * Writes `dstu-mesh` (POSIX `+x`), `dstu-mesh.cmd` + `dstu-mesh-cli.ps1` (Windows),
 * and `dstu-mesh-cli.mjs` into an ephemeral `bin` directory.
 */
export async function createCliShim(options?: CreateCliShimOptions): Promise<CreatedCliShim> {
  const binDir = options?.binDir
    ? path.resolve(options.binDir)
    : await fsp.mkdtemp(path.join(os.tmpdir(), 'dstu-mesh-bin-'));
  await fsp.mkdir(binDir, { recursive: true });

  const explicitNodePath = resolveExplicitNodeBinary(options);
  const entryModulePath = path.join(binDir, 'dstu-mesh-cli.mjs');
  const posixScriptPath = path.join(binDir, 'dstu-mesh');
  const windowsCmdPath = path.join(binDir, 'dstu-mesh.cmd');
  const windowsPs1Path = path.join(binDir, 'dstu-mesh-cli.ps1');

  await fsp.writeFile(entryModulePath, renderCliEntryModuleSource(), {
    encoding: 'utf8',
    mode: 0o644,
  });

  await fsp.writeFile(windowsPs1Path, renderCliPowerShellSource(), {
    encoding: 'utf8',
    mode: 0o644,
  });

  const posixWrapper = renderPosixWrapper(entryModulePath, explicitNodePath);
  await fsp.writeFile(posixScriptPath, posixWrapper, {
    encoding: 'utf8',
    mode: 0o755,
  });
  await fsp.chmod(posixScriptPath, 0o755);

  const windowsWrapper = renderWindowsCmdWrapper(entryModulePath, windowsPs1Path, explicitNodePath);
  await fsp.writeFile(windowsCmdPath, windowsWrapper, {
    encoding: 'utf8',
    mode: 0o755,
  });

  return {
    binDir,
    posixScriptPath,
    windowsCmdPath,
    windowsPs1Path,
    entryModulePath,
    executablePath: process.platform === 'win32' ? windowsCmdPath : posixScriptPath,
  };
}

/**
 * Synchronous variant of `createCliShim` for adapter startup paths that build spawn plans synchronously.
 */
export function createCliShimSync(options?: CreateCliShimOptions): CreatedCliShim {
  const binDir = options?.binDir
    ? path.resolve(options.binDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'dstu-mesh-bin-'));
  fs.mkdirSync(binDir, { recursive: true });

  const explicitNodePath = resolveExplicitNodeBinary(options);
  const entryModulePath = path.join(binDir, 'dstu-mesh-cli.mjs');
  const posixScriptPath = path.join(binDir, 'dstu-mesh');
  const windowsCmdPath = path.join(binDir, 'dstu-mesh.cmd');
  const windowsPs1Path = path.join(binDir, 'dstu-mesh-cli.ps1');

  fs.writeFileSync(entryModulePath, renderCliEntryModuleSource(), {
    encoding: 'utf8',
    mode: 0o644,
  });

  fs.writeFileSync(windowsPs1Path, renderCliPowerShellSource(), {
    encoding: 'utf8',
    mode: 0o644,
  });

  const posixWrapper = renderPosixWrapper(entryModulePath, explicitNodePath);
  fs.writeFileSync(posixScriptPath, posixWrapper, {
    encoding: 'utf8',
    mode: 0o755,
  });
  fs.chmodSync(posixScriptPath, 0o755);

  const windowsWrapper = renderWindowsCmdWrapper(entryModulePath, windowsPs1Path, explicitNodePath);
  fs.writeFileSync(windowsCmdPath, windowsWrapper, {
    encoding: 'utf8',
    mode: 0o755,
  });

  return {
    binDir,
    posixScriptPath,
    windowsCmdPath,
    windowsPs1Path,
    entryModulePath,
    executablePath: process.platform === 'win32' ? windowsCmdPath : posixScriptPath,
  };
}

/**
 * Builds child-process environment variables with `shimBinDir` prepended to `PATH`
 * (preserving Windows `Path` key casing if present) plus `DSTU_MESH_URL` and `DSTU_MESH_TOKEN`.
 */
export function buildCliShimEnv(input: BuildCliShimEnvInput): NodeJS.ProcessEnv {
  const base = input.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = { ...base };
  const { baseUrl, mcpEndpointUrl, apiEndpointUrl, cliArgvEndpointUrl } = normalizeMeshBridgeUrls(input.endpointUrl);

  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const existingPath = env[pathKey] ?? '';
  const combinedPath = existingPath
    ? `${input.shimBinDir}${path.delimiter}${existingPath}`
    : input.shimBinDir;

  env[pathKey] = combinedPath;
  if (pathKey !== 'PATH') {
    env.PATH = combinedPath;
  }
  env.DSTU_MESH_URL = baseUrl;
  env.DSTU_MESH_MCP_URL = mcpEndpointUrl;
  env.DSTU_MESH_API_URL = apiEndpointUrl;
  env.DSTU_MESH_CLI_ARGV_URL = cliArgvEndpointUrl;
  env.DSTU_MESH_TOKEN = input.token;
  return env;
}

export async function removeCliShim(shimOrDir: string | CreatedCliShim): Promise<void> {
  const dir = typeof shimOrDir === 'string' ? shimOrDir : shimOrDir.binDir;
  await fsp.rm(dir, { recursive: true, force: true });
}
