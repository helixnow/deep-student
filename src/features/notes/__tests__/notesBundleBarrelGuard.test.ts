import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const WORKBENCH_NOTES_DIR = resolve(REPO_ROOT, 'src/features/workbench/apps/notes');
const WORKSPACE_PANE_PATH = resolve(
  WORKBENCH_NOTES_DIR,
  'components/WorkspacePane.tsx',
);

function collectTypeScriptFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTypeScriptFiles(fullPath));
      continue;
    }
    if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('Notes workspace bundle barrel & lazy-boundary guard', () => {
  it('forbids importing the @/features/notes barrel inside src/features/workbench/apps/notes', () => {
    const files = collectTypeScriptFiles(WORKBENCH_NOTES_DIR);
    expect(files.length).toBeGreaterThan(0);

    const barrelPattern =
      /(?:from\s*|import\s*\(\s*)['"]@\/features\/notes(?:\/index(?:\.tsx?)?)?['"]/;
    const offenders: string[] = [];

    for (const filePath of files) {
      const cleanSource = stripComments(readFileSync(filePath, 'utf-8'));
      if (barrelPattern.test(cleanSource)) {
        offenders.push(relative(REPO_ROOT, filePath));
      }
    }

    expect(
      offenders,
      'Workbench notes modules must import leaf files (e.g. @/features/notes/noteInputLimits) instead of @/features/notes barrel to avoid pulling Milkdown/CodeMirror/KaTeX into the shell chunk',
    ).toEqual([]);
  });

  it('keeps heavy editor hosts lazy-loaded via React.lazy in WorkspacePane.tsx', () => {
    const raw = readFileSync(WORKSPACE_PANE_PATH, 'utf-8');
    const cleanSource = stripComments(raw);

    const staticUnifiedImport =
      /^\s*import\s+(?!type\b)[\s\S]*?from\s+['"]@\/features\/learning-hub\/apps\/UnifiedAppPanel['"]/m;
    const staticMindMapImport =
      /^\s*import\s+(?!type\b)[\s\S]*?from\s+['"]@\/features\/mindmap\/MindMapContentView['"]/m;

    expect(staticUnifiedImport.test(cleanSource)).toBe(false);
    expect(staticMindMapImport.test(cleanSource)).toBe(false);

    expect(cleanSource).toMatch(
      /React\.lazy\(\s*\(\)\s*=>\s*import\(\s*['"]@\/features\/learning-hub\/apps\/UnifiedAppPanel['"]\s*\)/,
    );
    expect(cleanSource).toMatch(
      /React\.lazy\(\s*\(\)\s*=>\s*import\(\s*['"]@\/features\/mindmap\/MindMapContentView['"]\s*\)/,
    );
    expect(cleanSource).not.toContain('variant="outline"');
  });
});
