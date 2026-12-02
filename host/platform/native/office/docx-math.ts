import { Math as DocxMath, MathRun, TextRun, type IRunOptions } from 'docx';
import { latexToMath } from 'docx/math';

// TeX normally uses Latin lookalikes for these uppercase letters.
const greekAliases = new Map(Object.entries({
  Alpha: 'Α', Beta: 'Β', Epsilon: 'Ε', Zeta: 'Ζ', Eta: 'Η', Iota: 'Ι',
  Kappa: 'Κ', Mu: 'Μ', Nu: 'Ν', Omicron: 'Ο', Rho: 'Ρ', Tau: 'Τ', Chi: 'Χ',
}));

export function latexToDocxMath(latex: string): DocxMath {
  try {
    const normalized = latex.replace(/\\(?:([A-Za-z]+)|[^])/gu, (command, name: string | undefined) => {
      if (name === 'boxed') return '\\mathord';
      if (name === 'operatorname') return '\\text';
      return name === undefined ? command : greekAliases.get(name) ?? command;
    });
    return new DocxMath({ children: latexToMath(normalized) });
  } catch {
    return new DocxMath({ children: [new MathRun(latex)] });
  }
}

export function buildRichParagraphChildren(value: string, runOptions: IRunOptions): Array<TextRun | DocxMath> {
  const children: Array<TextRun | DocxMath> = [];
  let textStart = 0;
  let openerStart = 0;
  let openerWidth = 0;
  // A backslash consumes the next character, including a dollar or another backslash.
  for (const token of value.matchAll(/\\[\s\S]|\$+|\r?\n/gu)) {
    const delimiter = token[0];
    if (delimiter.startsWith('\\')) continue;
    if (delimiter.endsWith('\n')) {
      if (openerWidth === 1) openerWidth = 0;
      continue;
    }
    const width = delimiter.length;
    if (width > 2) continue;
    const start = token.index;
    const end = start + width;
    const after = value.charAt(end);
    const closesInline = /\S/u.test(value.charAt(start - 1)) && !/\d/u.test(after);
    if (openerWidth === width && (width === 2 || closesInline)) {
      const latex = value.slice(openerStart + openerWidth, start);
      if (latex.trim() !== '') {
        if (openerStart > textStart) children.push(new TextRun({ text: value.slice(textStart, openerStart), ...runOptions }));
        children.push(latexToDocxMath(latex));
        textStart = end;
        openerWidth = 0;
        continue;
      }
    }
    if (openerWidth === 2) continue;
    openerStart = start;
    openerWidth = width === 2 || /\S/u.test(after) ? width : 0;
  }
  if (textStart < value.length || children.length === 0) {
    children.push(new TextRun({ text: value.slice(textStart), ...runOptions }));
  }
  return children;
}
