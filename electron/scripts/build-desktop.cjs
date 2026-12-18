const { execFileSync } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const { dirname, join } = require('node:path');

// Build from the product's own source on the target OS. No runtime download or user's toolchain.
module.exports = function buildDesktop(output, arch) {
  mkdirSync(dirname(output), { recursive: true });
  if (process.platform === 'darwin') {
    execFileSync('xcrun', ['swiftc', '-parse-as-library', '-O', '-target', `${arch}-apple-macos11.0`,
      join(__dirname, '../native/desktop.swift'), '-o', output], { stdio: 'inherit' });
    execFileSync('codesign', ['--sign', '-', '--force', '--identifier', 'com.deepstudent.desktop', output], { stdio: 'inherit' });
  } else if (process.platform === 'win32') {
    const framework = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
    const references = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase']
      .map(name => '/reference:' + join(framework, 'WPF', name + '.dll'));
    execFileSync(join(framework, 'csc.exe'), ['/nologo', '/optimize+', '/target:exe', '/platform:x64',
      '/reference:System.Web.Extensions.dll', '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', ...references,
      '/out:' + output, join(__dirname, '../native/Desktop.cs')], { stdio: 'inherit' });
  } else throw new Error('Native desktop operations require macOS or Windows');
};
