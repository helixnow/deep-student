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

export function renderOfficeMath(source: Element): Element {
  const children = Array.from(source.children).filter(node => node.namespaceURI === OFFICE_MATH);
  const child = (name: string) => children.find(node => node.localName === name);
  const part = (name: string) => {
    const node = child(name);
    return node ? renderOfficeMath(node) : math('mrow');
  };
  const property = (key: string) => child(source.localName + 'Pr')
    ?.getElementsByTagNameNS(OFFICE_MATH, key)[0]?.getAttributeNS(OFFICE_MATH, 'val');
  const body = () => children.filter(node => !node.localName.endsWith('Pr')).map(renderOfficeMath);
  switch (source.localName) {
    case 'oMath': return math('math', ...body());
    case 't': return math('mtext', source.textContent ?? '');
    case 'sSup': return math('msup', part('e'), part('sup'));
    case 'sSub': return math('msub', part('e'), part('sub'));
    case 'sSubSup': return math('msubsup', part('e'), part('sub'), part('sup'));
    case 'f': return math('mfrac', part('num'), part('den'));
    case 'rad': return child('deg')?.textContent?.trim() && property('degHide') !== '1'
      ? math('mroot', part('e'), part('deg'))
      : math('msqrt', part('e'));
    case 'd': return math('mrow', math('mo', property('begChr') ?? '('), ...body(), math('mo', property('endChr') ?? ')'));
    case 'm': return math('mtable', ...body());
    case 'mr': return math('mtr', ...body().map(value => math('mtd', value)));
    case 'limLow': return math('munder', part('e'), part('lim'));
    case 'limUpp': return math('mover', part('e'), part('lim'));
    case 'bar': return math(property('pos') === 'bot' ? 'munder' : 'mover', part('e'), math('mo', '¯'));
    case 'acc': return math('mover', part('e'), math('mo', property('chr') ?? '^'));
    case 'nary': return math('mrow',
      math('munderover', math('mo', property('chr') ?? '∫'), part('sub'), part('sup')), part('e'));
    default: return math('mrow', ...body());
  }
}
