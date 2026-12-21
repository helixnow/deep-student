import main from 'katex/dist/fonts/KaTeX_Main-Regular.woff2?inline';
import italic from 'katex/dist/fonts/KaTeX_Math-Italic.woff2?inline';
import size1 from 'katex/dist/fonts/KaTeX_Size1-Regular.woff2?inline';
import size2 from 'katex/dist/fonts/KaTeX_Size2-Regular.woff2?inline';
import size3 from 'katex/dist/fonts/KaTeX_Size3-Regular.woff2?inline';
import size4 from 'katex/dist/fonts/KaTeX_Size4-Regular.woff2?inline';
import license from 'katex/LICENSE?raw';

const sources = {
  MMMain: main, MMMath: italic, MMSize1: size1, MMSize2: size2, MMSize3: size3, MMSize4: size4,
  MMMainBold: () => import('katex/dist/fonts/KaTeX_Main-Bold.woff2?inline'),
};
export type NativeMathFont = keyof typeof sources;
const notice = `<!--${license.replaceAll('--', '- -')}-->`;
const checks = new Map<NativeMathFont, Promise<string | undefined>>();

/**
 * 部分 WebView 可以在文档中加载字体，解码独立 SVG 图片时却静默替换为系统字体。
 * 用与 PNG 导出相同的 Blob → Image → Canvas 路径逐个检查实际字形。
 */
async function checkFont(name: NativeMathFont): Promise<string | undefined> {
  const asset = sources[name];
  const source = typeof asset === 'string' ? asset : (await asset()).default;
  if (!source.startsWith('data:')) return;
  const variant = name === 'MMMath' ? 'italic' : 'normal';
  const bold = name === 'MMMainBold';
  const weight = bold ? '700' : '400';
  const sample = name === 'MMMath' || bold ? 'xy' : name === 'MMMain' ? '=2' : '()';
  const font = `${variant} ${weight} 48px KaTeX_${bold ? 'Main' : name.slice(2)}`;
  if (!(await document.fonts.load(font, sample)).length) return;
  const style = `<style>@font-face{font-family:${name};font-style:${variant};font-weight:${weight};src:url("${source}") format("woff2")}</style>`;
  const canvas = document.createElement('canvas');
  canvas.width = 116;
  canvas.height = 200;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  const pixels = () => ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  ctx.font = font;
  ctx.fillText(sample, 4, 104);
  const expected = pixels();
  const probe = `<svg xmlns="http://www.w3.org/2000/svg" width="116" height="200">${style}
    <text x="4" y="104" font-size="48" font-family="${name}" font-style="${variant}" font-weight="${weight}">${sample}</text></svg>`;
  const url = URL.createObjectURL(new Blob([probe], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
    const actual = pixels();
    if (expected.some(Boolean) && expected.every((v, i) => actual[i] === v)) return style;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 只携带节点用到的字体。分支拆图时，其他分支的矩阵或运算符不会增加本页体积。 */
export async function nativeMathFonts(names: ReadonlySet<NativeMathFont>) {
  const styles = await Promise.all(Array.from(names, name => {
    if (!checks.has(name)) checks.set(name, checkFont(name).catch(() => undefined));
    return checks.get(name)!;
  }));
  if (styles.every((style): style is string => !!style)) return Object.freeze([notice, ...styles]);
}
