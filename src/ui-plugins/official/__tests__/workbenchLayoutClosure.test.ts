// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { moduleEdges, relative, staticClosure } from './importGraph';

const reducer = 'src/features/workbench/core/workbenchOps.ts';
const store = 'src/features/workbench/core/windowStore.ts';
const bus = 'src/features/workbench/core/workbenchBus.ts';

describe('workbench layout loading', () => {
  it('keeps window state and history out of both startup paths', () => {
    const startup = staticClosure([
      'src/main.tsx',
      'src/app/createAppUiKernel.ts',
      'src/ui-plugins/official/install.ts',
    ]);
    expect([bus, store, reducer].filter(file => startup.has(path.resolve(file)))).toEqual([]);
  });

  it('has the synchronous layout engine ready for a launch before the desktop mounts', () => {
    expect(relative(moduleEdges(path.resolve(bus)).static)).toContain(store);
    expect(relative(moduleEdges(path.resolve(store)).static)).toContain(reducer);
    expect(relative(staticClosure([reducer]))).toEqual([
      'src/features/workbench/core/metrics.ts',
      'src/features/workbench/core/tiling.ts',
      reducer,
    ]);
    // Bare package imports are leaves in the local graph.
    const imports = ts.preProcessFile(fs.readFileSync(reducer, 'utf8')).importedFiles;
    expect(imports.map(item => item.fileName).filter(name => !name.startsWith('.'))).toEqual(['zustand/vanilla/shallow']);
  });
});
