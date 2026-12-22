/** JSON scalars are display text in Word and PowerPoint, including numeric zero. */
export function tableCellText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return String(value);
  return '';
}

/** Excel column widths are measured in digit units. Stop once the cell needs wrapping. */
export const XLSX_WRAP_WIDTH = 40;
export function sheetTextUnits(text: string, limit = XLSX_WRAP_WIDTH): number {
  let units = 0;
  for (const char of text) {
    units += char.charCodeAt(0) > 255 ? 2 : 1;
    if (units > limit) break;
  }
  return units;
}

export function sheetColumnWidth(units: number): number {
  return Math.min(XLSX_WRAP_WIDTH, Math.max(6, units)) + 3;
}
