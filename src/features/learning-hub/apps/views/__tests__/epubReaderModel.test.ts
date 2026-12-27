import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { epubPassageAt, loadEpubBook, markEpubSearchHits, renderEpubChapter, resolveEpubNavigation, searchEpubBook } from '../epubReaderModel';

async function createMinimalEpub(): Promise<string> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', `<?xml version="1.0"?>
    <container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles>
    </container>`);
  zip.file('OPS/package.opf', `<?xml version="1.0"?>
    <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:title>Reader Test</dc:title><dc:creator>Deep Student</dc:creator>
      </metadata>
      <manifest>
        <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="c1" href="text/chapter-1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="text/chapter-2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
    </package>`);
  zip.file('OPS/nav.xhtml', `<!doctype html><html xmlns:epub="http://www.idpf.org/2007/ops"><body>
    <nav epub:type="toc"><ol><li><a href="text/chapter-1.xhtml">Opening</a></li>
    <li><a href="text/chapter-2.xhtml#part">Details</a></li></ol></nav>
  </body></html>`);
  zip.file('OPS/text/chapter-1.xhtml', '<html><head><title>One</title></head><body><h1>Chapter One</h1><p>A searchable phrase.</p><svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="../missing.png" href="../missing.png"/><text>Vector emblem</text></svg><script>window.bad = true</script></body></html>');
  zip.file('OPS/text/chapter-2.xhtml', '<html><body><h1 id="part">Chapter Two</h1><p>More searchable text.</p><p>Another searchable line.</p></body></html>');
  return zip.generateAsync({ type: 'base64' });
}

describe('epubReaderModel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('decodes Chinese anchors from navigation documents and body links exactly once', async () => {
    const zip = await JSZip.loadAsync(await createMinimalEpub(), { base64: true });
    zip.file('OPS/nav.xhtml', '<nav><a href="text/chapter-2.xhtml">Chapter Two</a><a href="text/chapter-2.xhtml#%E6%AE%B5%E8%90%BD">段落</a></nav>');
    const book = await loadEpubBook(await zip.generateAsync({ type: 'base64' }));
    expect(book.chapters[1].title).toBe('Chapter Two');
    expect(book.toc[1]).toMatchObject({ chapterIndex: 1, fragment: '段落' });
    expect(resolveEpubNavigation(book, 0, '#%E6%AE%B5%E8%90%BD')).toEqual({ chapterIndex: 0, fragment: '段落' });
    expect(resolveEpubNavigation(book, 0, '../text/chapter-2.xhtml#%2520')).toEqual({ chapterIndex: 1, fragment: '%20' });
    expect(resolveEpubNavigation(book, 1, '#100%')).toEqual({ chapterIndex: 1, fragment: '100%' });
  });

  it('uses an EPUB 2 NCX or the chapter headings when optional navigation is unavailable', async () => {
    const zip = await JSZip.loadAsync(await createMinimalEpub(), { base64: true });
    const opf = await zip.file('OPS/package.opf')!.async('string');
    zip.file('OPS/package.opf', opf.replace('nav.xhtml', 'absent.xhtml')
      .replace('</manifest>', '<item id="toc" href="toc.ncx" media-type="application/x-dtbncx+xml"/></manifest>'));
    zip.file('OPS/toc.ncx', '<ncx><navMap><navPoint><navLabel><text>书签</text></navLabel><content src="text/chapter-2.xhtml#%E8%8A%82"/></navPoint></navMap></ncx>');
    const book = await loadEpubBook(await zip.generateAsync({ type: 'base64' }));
    expect(book.toc).toMatchObject([{ chapterIndex: 1, fragment: '节', title: '书签' }]);
    zip.file('OPS/toc.ncx', '<ncx><broken>');
    const fallback = await loadEpubBook(await zip.generateAsync({ type: 'base64' }));
    expect(fallback.toc.map(entry => entry.title)).toEqual(['Chapter One', 'Chapter Two']);
    zip.file('OPS/package.opf', '<package><broken>');
    await expect(loadEpubBook(await zip.generateAsync({ type: 'base64' }))).rejects.toThrow('Invalid EPUB package');
  });

  it('resolves embedded and linked CSS relative to their owners and reuses the same offline image', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    book.zip.file('OPS/assets/图 1.png', new Uint8Array([1, 2]));
    book.zip.file('OPS/styles/book.css', '.linked { background-image: url("../assets/图 1.png"); }');
    book.zip.file(book.chapters[0].path, `<html xml:lang="zh-Hans"><head>
      <link rel="stylesheet" href="../styles/book.css">
      <style>.inline { background: url('../assets/图%201.png'); }</style></head>
      <body><p style="background-image:url(../assets/图%201.png)">插图</p>
      <img alt="图" src="../assets/图%201.png">
      <svg><image xlink:href="../assets/图%201.png"/></svg></body></html>`);
    const create = vi.fn(() => 'blob:offline');
    vi.stubGlobal('URL', class extends URL { static createObjectURL = create; });
    const rendered = await renderEpubChapter(book, 0, { theme: 'light', fontScale: 1 });
    const doc = new DOMParser().parseFromString(rendered.srcDoc, 'text/html');
    expect(doc.documentElement.lang).toBe('zh-Hans');
    expect(rendered.srcDoc).not.toContain('../assets/');
    expect(rendered.srcDoc.match(/blob:offline/g)).toHaveLength(5);
    expect(rendered.objectUrls).toEqual(['blob:offline']);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('resolves responsive picture sources without splitting the comma in a data URI', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    book.zip.file('OPS/text/icon.png', new Uint8Array([1]));
    book.zip.file(book.chapters[0].path, `<picture>
      <source srcset="icon.png 240w, missing.png 480w">
      <img src="icon.png" srcset="data:image/png;base64,AA== 1x, icon.png 2x">
      </picture><img srcset="absent.png">`);
    vi.stubGlobal('URL', class extends URL { static createObjectURL = () => 'blob:image'; });
    const { srcDoc, objectUrls } = await renderEpubChapter(book, 0, { theme: 'light', fontScale: 1 });
    const doc = new DOMParser().parseFromString(srcDoc, 'text/html');
    expect(doc.querySelector('source')?.srcset).toBe('blob:image 240w');
    expect(doc.querySelector('img')?.srcset).toBe('data:image/png;base64,AA== 1x, blob:image 2x');
    expect(doc.querySelector('body > img')?.hasAttribute('srcset')).toBe(false);
    expect(objectUrls).toEqual(['blob:image']);
  });

  it('releases URLs allocated before a later resource fails to decode', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    book.zip.file(book.chapters[0].path, '<img src="a.jpg"><img src="b.jpg">');
    book.zip.file('OPS/text/a.jpg', new Uint8Array([1]));
    book.zip.file('OPS/text/b.jpg', new Uint8Array([2]));
    vi.spyOn(book.zip.file('OPS/text/b.jpg')!, 'async').mockRejectedValueOnce(new Error('decode failed'));
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:partial';
      static revokeObjectURL = revoke;
    });
    await expect(renderEpubChapter(book, 0, { theme: 'light', fontScale: 1 })).rejects.toThrow('decode failed');
    expect(revoke).toHaveBeenCalledWith('blob:partial');
  });

  it('loads metadata, spine and EPUB 3 navigation', async () => {
    const book = await loadEpubBook(await createMinimalEpub());

    expect(book.title).toBe('Reader Test');
    expect(book.author).toBe('Deep Student');
    expect(book.chapters.map((chapter) => chapter.title)).toEqual(['Opening', 'Details']);
    expect(book.toc).toMatchObject([
      { title: 'Opening', chapterIndex: 0 },
      { title: 'Details', chapterIndex: 1, fragment: 'part' },
    ]);
  });

  it('searches all spine chapters and sanitizes active content', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    const results = await searchEpubBook(book, 'searchable');
    const rendered = await renderEpubChapter(book, 0, { theme: 'dark', fontScale: 1.2 });

    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({ chapterIndex: 0, title: 'Opening' });
    expect(rendered.srcDoc).not.toContain('<script');
    expect(rendered.srcDoc).toContain("script-src 'none'");
    expect(rendered.srcDoc).toContain('font-size: 120%');
  });

  it.each(['12 分钟', '12分钟'])('matches optional Chinese unit spacing and retains original ranges for %s', (term) => {
    const doc = new DOMParser().parseFromString('<p>12 <em>分钟</em>、12分钟、1 2分钟</p>', 'text/html');
    const matches = markEpubSearchHits(doc, term, 10);
    expect(matches.map(hit => hit.map(el => el.textContent).join(''))).toEqual(['12 分钟', '12分钟']);
  });

  it('selects a linked leaf paragraph without selecting a chapter or combining unrelated numbers', () => {
    const doc = new DOMParser().parseFromString(
      '<section><div>12 <a href="#other">分钟</a></div><p>12</p><p>分钟</p></section>', 'text/html',
    );
    expect(epubPassageAt(doc.querySelector('a'))?.textContent).toBe('12 分钟');
    expect(epubPassageAt(doc.querySelector('section'))).toBeNull();
    expect(markEpubSearchHits(doc, '12分钟', 10)).toHaveLength(1);
  });

  it('reports per-chapter match ordinals so hits can be focused in order', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    const results = await searchEpubBook(book, 'searchable');

    expect(results.map((result) => [result.chapterIndex, result.matchIndex])).toEqual([
      [0, 0],
      [1, 0],
      [1, 1],
    ]);
  });

  it('limits a single dense text node, groups wrapped hits and keeps SVG lettering intact', () => {
    const doc = new DOMParser().parseFromString(
      '<p>before</p><svg><text>1.2</text></svg><p>1.<em>2</em> ' + '1.2 '.repeat(500) + '</p><p>after</p>',
      'text/html',
    );
    const hits = markEpubSearchHits(doc, '1.2', 400);
    expect(hits).toHaveLength(400);
    expect(hits[0]).toEqual([doc.querySelector('svg text')]);
    expect(doc.querySelector('svg mark')).toBeNull();
    expect(hits[1].map(node => node.textContent)).toEqual(['1.', '2']);
    expect(doc.querySelectorAll('mark')).toHaveLength(400);
    expect(doc.body.textContent?.match(/1\.2/g)).toHaveLength(502);
  });

  it('matches whitespace across a line wrap and points to the requested occurrence in each excerpt', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    book.zip.file(book.chapters[0].path, '<p>Deep   <b>study</b> and Deep study.</p>');
    const hits = await searchEpubBook(book, 'deep study');
    expect(hits.map(hit => hit.excerpt.slice(hit.matchStart, hit.matchStart + hit.matchLength)))
      .toEqual(['Deep   study', 'Deep study']);
    expect(hits[1].matchStart).toBeGreaterThan(hits[0].matchStart);
    const controller = new AbortController();
    controller.abort();
    expect(await searchEpubBook(book, 'Deep', controller.signal)).toEqual([]);
  });

  it('keeps text inside SVG searchable', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    const results = await searchEpubBook(book, 'emblem');

    expect(results).toMatchObject([{ chapterIndex: 0, matchIndex: 0 }]);
  });

  it('strips unresolvable SVG image references including xlink:href', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    const rendered = await renderEpubChapter(book, 0, { theme: 'light', fontScale: 1 });

    expect(rendered.srcDoc).not.toContain('xlink:href');
    expect(rendered.srcDoc).not.toContain('missing.png');
  });

  it('applies typography options to the injected reader styles', async () => {
    const book = await loadEpubBook(await createMinimalEpub());
    const rendered = await renderEpubChapter(book, 0, {
      theme: 'sepia',
      fontScale: 1,
      fontFamily: 'sans',
      lineHeight: 1.9,
      pageMargin: 1,
    });

    expect(rendered.srcDoc).toContain('font-size: 100%');
    expect(rendered.srcDoc).toContain('line-height: 1.9');
    expect(rendered.srcDoc).toContain('sans-serif');
    expect(rendered.srcDoc).toContain('mark[data-epub-search]');
  });

  it('resolves internal chapter links without treating external links as book navigation', async () => {
    const book = await loadEpubBook(await createMinimalEpub());

    expect(resolveEpubNavigation(book, 0, 'chapter-2.xhtml#part')).toEqual({
      chapterIndex: 1,
      fragment: 'part',
    });
    expect(resolveEpubNavigation(book, 0, '#local')).toEqual({ chapterIndex: 0, fragment: 'local' });
    expect(resolveEpubNavigation(book, 0, 'https://example.com')).toBeNull();
  });
});

describe('EPUB spine integrity', () => {
  const chapter = 'OPS/text/chapter-2.xhtml';
  const fixture = async () => JSZip.loadAsync(await createMinimalEpub(), { base64: true });

  function protect(zip: JSZip, uri: string) {
    zip.file('META-INF/encryption.xml', `<encryption xmlns:e="http://www.w3.org/2001/04/xmlenc#">
      <e:EncryptedData><e:CipherData><e:CipherReference URI="${uri}"/></e:CipherData></e:EncryptedData>
    </encryption>`);
  }

  it('rejects protected text before opening even when the chapter bytes look readable', async () => {
    const zip = await fixture();
    protect(zip, './ops/sub/../text/chapter-%32.xhtml#part');
    await expect(loadEpubBook(await zip.generateAsync({ type: 'base64' }))).rejects.toThrow(/encrypted/);
  });

  it('allows obfuscated fonts and decodes individual UTF-16 chapters in rendering and search', async () => {
    const zip = await fixture();
    zip.file('OPS/fonts/face.otf', Uint8Array.of(0, 254, 13));
    protect(zip, 'OPS/fonts/face.otf');
    zip.file(chapter, new Uint8Array(Buffer.from('\uFEFF<html><body><p>向量空间</p></body></html>', 'utf16le').swap16()));
    const book = await loadEpubBook(await zip.generateAsync({ type: 'base64', compression: 'DEFLATE', streamFiles: true }));
    expect((await renderEpubChapter(book, 1, { theme: 'light', fontScale: 1 })).srcDoc).toContain('向量空间');
    expect(await searchEpubBook(book, '向量')).toMatchObject([{ chapterIndex: 1 }]);
  });

  it.each([true, false])('rejects missing chapters at load with navigation=%s', async withNavigation => {
    const zip = await fixture();
    zip.remove(chapter);
    if (!withNavigation) zip.remove('OPS/nav.xhtml');
    await expect(loadEpubBook(await zip.generateAsync({ type: 'base64' }))).rejects.toThrow(/entry is missing/);
  });

  it('does not drop an unresolved manifest reference between valid chapters', async () => {
    const zip = await fixture();
    const opf = await zip.file('OPS/package.opf')!.async('string');
    zip.file('OPS/package.opf', opf.replace('<spine>', '<spine><itemref idref="absent"/>'));
    await expect(loadEpubBook(await zip.generateAsync({ type: 'base64' }))).rejects.toThrow(/manifest entry is missing/);
  });

  it('rejects a single changed byte before corrupt text can be displayed or searched', async () => {
    const data = Buffer.from(await createMinimalEpub(), 'base64');
    data[data.indexOf('More searchable text.')] = 0x58;
    await expect(loadEpubBook(data.toString('base64'))).rejects.toThrow(/Corrupt EPUB/);
  });

  it.each(['STORE', 'DEFLATE'] as const)('verifies zero central CRC values for %s entries', async compression => {
    const zip = await fixture();
    const bytes = Buffer.from(await zip.generateAsync({ type: 'uint8array', compression }));
    const central = bytes.lastIndexOf(chapter) - 46;
    bytes.writeUInt32LE(0, central + 16);
    await expect(loadEpubBook(bytes.toString('base64'))).rejects.toThrow(/Corrupt EPUB/);
  });

  it('stops a compressed chapter growing beyond its declared size', async () => {
    const zip = await fixture();
    zip.file(chapter, '<p>' + 'body'.repeat(16_384) + '</p>');
    const bytes = Buffer.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }));
    const central = bytes.lastIndexOf(chapter) - 46;
    bytes.writeUInt32LE(64, central + 24);
    await expect(loadEpubBook(bytes.toString('base64'))).rejects.toThrow(/Corrupt EPUB/);
  });

  it.each(['', 'binary', '<p>\0bad text</p>'])('rejects invalid chapter content (%s)', async content => {
    const zip = await fixture();
    zip.file(chapter, content);
    await expect(loadEpubBook(await zip.generateAsync({ type: 'base64' }))).rejects.toThrow(/Invalid EPUB chapter/);
  });
});

it('checks linked resources only when needed and keeps image-only chapters readable', async () => {
  const zip = await JSZip.loadAsync(await createMinimalEpub(), { base64: true });
  zip.file('OPS/text/plate.png', Uint8Array.of(137, 80, 78, 71));
  zip.file('OPS/text/chapter-2.xhtml', '<html><body><img src="plate.png"></body></html>');
  const bytes = Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
  const central = bytes.lastIndexOf('OPS/text/plate.png') - 46;
  bytes.writeUInt32LE(0, central + 16);
  const book = await loadEpubBook(bytes.toString('base64'));
  await expect(renderEpubChapter(book, 1, { theme: 'light', fontScale: 1 })).rejects.toThrow(/Corrupt EPUB/);
});
