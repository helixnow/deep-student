export const BASELINE_FILE: string;
export function run(options?: { root?: string }): {
  findings: {
    rule: 'host-cordis-augmentation' | 'stale-cordis-baseline';
    file: string;
    line: number;
    chain?: string[];
    declarationLine?: number;
  }[];
  entries: number;
  baselined: number;
};
