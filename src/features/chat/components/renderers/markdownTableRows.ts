/** GFM permits either outer pipe to be omitted, including in the delimiter row. */
export function isTableSeparator(line: string | undefined): boolean {
  if (!line?.includes('|') || !line.includes('-')) return false;
  return /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/.test(line.trim());
}

export function isTableHeader(lines: string[], index: number): boolean {
  return lines[index].includes('|') && isTableSeparator(lines[index + 1]);
}

/** Keep bare pipes in prose intact. Only use the relaxed row rule after a table header. */
export function mapTableRows(content: string, transform: (line: string) => string): string {
  let inTable = false;
  return content.split('\n').map((line, index, lines) => {
    if (!line.includes('|')) {
      inTable = false;
      return line;
    }
    if (isTableHeader(lines, index)) inTable = true;
    const trimmed = line.trim();
    return inTable || (trimmed.startsWith('|') && trimmed.endsWith('|')) ? transform(line) : line;
  }).join('\n');
}
