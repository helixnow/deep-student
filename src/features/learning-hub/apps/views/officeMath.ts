/**
 * pptx-preview 忽略 a14:m，docx-preview 忽略 m:sSubSup 等组合。
 * 从 OOXML 补这些表达式时只创建静态 MathML 和文本，不导入来源节点、属性或样式。
 */
export const MATHML = 'http://www.w3.org/1998/Math/MathML';
export const OFFICE_MATH = 'http://schemas.openxmlformats.org/officeDocument/2006/math';

function math(tag: string, ...content: (string | Element)[]): Element {
  const node = document.createElementNS(MATHML, tag);
  node.append(...content);
  return node;
}

// eqArr 的各个 e 是独立的方程行。普通数学运行中的 & 是对齐点，
// 普通文本模式（nor）与字面量模式（lit）中的 & 才是可见字符。
function equationRow(equation: Element): Element {
  const cells = [math('mtd')];
  for (const node of Array.from(equation.children)) {
    if (node.namespaceURI !== OFFICE_MATH || node.localName.endsWith('Pr')) continue;
    if (node.localName !== 'r' || !node.textContent?.includes('&') ||
        ['nor', 'lit'].some(tag => node.getElementsByTagNameNS(OFFICE_MATH, tag).length)) {
      cells[cells.length - 1].append(renderOfficeMath(node));
      continue;
    }
    const text = Array.from(node.getElementsByTagNameNS(OFFICE_MATH, 't'), t => t.textContent).join('');
    text.split('&').forEach((value, index) => {
      if (index) cells.push(math('mtd'));
      if (value) cells[cells.length - 1].append(math('mtext', value));
    });
  }
  return math('mtr', ...cells);
}

// Word 独立公式中一个运行可能同时含有变量与运算符。让 mo 和操作数
// 成为同级节点，数学字体才能按运算符前后位置自动分配间距。
function displayRun(run: Element): Element[] {
  const literal = ['nor', 'lit'].some(tag => run.getElementsByTagNameNS(OFFICE_MATH, tag).length);
  return Array.from(run.getElementsByTagNameNS(OFFICE_MATH, 't')).flatMap(node => {
    const text = node.textContent ?? '';
    if (literal) return [math('mtext', text)];
    return text.split(/([=±∓+−×÷≠≈<>≤≥])/u).flatMap((token, index) =>
      token ? [math(index % 2 ? 'mo' : 'mtext', token)] : []);
  });
}

export function renderOfficeMath(source: Element, display = false): Element {
  const children = Array.from(source.children).filter(node => node.namespaceURI === OFFICE_MATH);
  const child = (name: string) => children.find(node => node.localName === name);
  const part = (name: string) => {
    const node = child(name);
    return node ? renderOfficeMath(node, display) : math('mrow');
  };
  const properties = child(source.localName + 'Pr');
  const property = (key: string) => properties?.getElementsByTagNameNS(OFFICE_MATH, key)[0]
    ?.getAttributeNS(OFFICE_MATH, 'val');
  const enabled = (key: string) => {
    const value = property(key);
    return value === null || value === 'on' || value === 'true' || value === '1';
  };
  const body = () => children.filter(node => !node.localName.endsWith('Pr')).flatMap(node =>
    display && node.localName === 'r' ? displayRun(node) : [renderOfficeMath(node, display)]);
  switch (source.localName) {
    case 'oMath': return math('math', ...body());
    case 't': return math('mtext', source.textContent ?? '');
    case 'sSup': return math('msup', part('e'), part('sup'));
    case 'sSub': return math('msub', part('e'), part('sub'));
    case 'sSubSup': return math('msubsup', part('e'), part('sub'), part('sup'));
    case 'sPre': return math('mmultiscripts', part('e'), math('mprescripts'), part('sub'), part('sup'));
    case 'f': {
      const type = property('type');
      if (type === 'lin') {
        const row = math('mrow', part('num'), math('mo', '/'), part('den'));
        row.setAttribute('data-office-fraction', 'linear');
        return row;
      }
      const fraction = math('mfrac', part('num'), part('den'));
      if (type === 'noBar') fraction.setAttribute('linethickness', '0');
      return fraction;
    }
    case 'rad': return child('deg')?.textContent?.trim() && !enabled('degHide')
      ? math('mroot', part('e'), part('deg'))
      : math('msqrt', part('e'));
    case 'd': {
      const row = math('mrow');
      const left = property('begChr') ?? '(';
      const separator = property('sepChr') ?? '|';
      const right = property('endChr') ?? ')';
      if (left) row.append(math('mo', left));
      children.filter(node => node.localName === 'e').forEach((operand, index) => {
        if (index && separator) row.append(math('mo', separator));
        row.append(renderOfficeMath(operand, display));
      });
      if (right) row.append(math('mo', right));
      return row;
    }
    case 'eqArr': return math('mtable', ...children.filter(node => node.localName === 'e').map(equationRow));
    case 'm': return math('mtable', ...body());
    case 'mr': return math('mtr', ...body().map(value => math('mtd', value)));
    case 'limLow': return math('munder', part('e'), part('lim'));
    case 'limUpp': return math('mover', part('e'), part('lim'));
    case 'bar': return math(property('pos') === 'bot' ? 'munder' : 'mover', part('e'), math('mo', '¯'));
    case 'acc': return math('mover', part('e'), math('mo', property('chr') ?? '^'));
    case 'groupChr': {
      const top = property('pos') === 'top';
      return math(top ? 'mover' : 'munder', part('e'), math('mo', property('chr') ?? (top ? '⏞' : '⏟')));
    }
    case 'nary': {
      const symbol = property('chr') ?? '∫';
      const location = property('limLoc');
      const scripts = location ? location === 'subSup' : /^[∫-∳]$/u.test(symbol);
      const lower = !enabled('subHide') && child('sub')?.textContent?.trim();
      const upper = !enabled('supHide') && child('sup')?.textContent?.trim();
      let operator = math('mo', symbol);
      if (display) operator.setAttribute('largeop', 'true');
      if (lower && upper) {
        operator = math(scripts ? 'msubsup' : 'munderover', operator, part('sub'), part('sup'));
      } else if (lower) {
        operator = math(scripts ? 'msub' : 'munder', operator, part('sub'));
      } else if (upper) {
        operator = math(scripts ? 'msup' : 'mover', operator, part('sup'));
      }
      return math('mrow', operator, part('e'));
    }
    case 'r': case 'e': case 'num': case 'den': case 'sub': case 'sup': case 'deg': case 'lim':
      return math('mrow', ...body());
    default: {
      // The preview can still show the contents of an unfamiliar OMML structure.
      // A text excerpt must not imply that its mathematical meaning survived.
      const row = math('mrow', ...body());
      row.setAttribute('data-office-unsupported', '');
      return row;
    }
  }
}
