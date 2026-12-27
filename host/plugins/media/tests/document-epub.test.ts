import { describe, expect, it } from 'vitest';
import { extractEpubPagesFromBytes } from '../src/document-epub.ts';
import { epubParseOpf } from '../src/epub-structure.ts';
import { epubFixture } from './helpers/epub-fixture.ts';
import { zipPackage } from './helpers/zip-fixture.ts';

describe('extractEpubPagesFromBytes path normalization, case-insensitive lookup & UTF-8 tolerance', () => {
  it('normalizes ./ and ../ OPF href segments and strips fragment/query suffixes', () => {
    const epub = zipPackage([
      ['mimetype', 'application/epub+zip'],
      ['META-INF/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="./OPS/package/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`],
      ['OPS/package/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Linear Algebra</dc:title>
    <dc:creator>Ada</dc:creator>
  </metadata>
  <manifest>
    <item id="c1" href="./chapters/ch1.xhtml#top" media-type="application/xhtml+xml"/>
    <item id="c2" href="../Text/ch2.xhtml?ver=1" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>`],
      ['OPS/package/chapters/ch1.xhtml', '<html><body><h1>Chapter 1</h1><p>Vectors and spans.</p></body></html>'],
      ['OPS/Text/ch2.xhtml', '<html><body><h1>Chapter 2</h1><p>Eigenvalues and eigenvectors.</p></body></html>'],
    ]);

    const pages = extractEpubPagesFromBytes(epub, () => undefined);
    expect(pages).toHaveLength(3);
    expect(pages[0]).toContain('# Linear Algebra');
    expect(pages[1]).toContain('Vectors and spans.');
    expect(pages[2]).toContain('Eigenvalues and eigenvectors.');
  });

  it('falls back to case-insensitive ZIP entry lookup for container, OPF, and chapter entries', () => {
    const epub = zipPackage([
      ['mimetype', 'application/epub+zip'],
      ['meta-inf/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/Content.OPF" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`],
      ['oebps/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Case Parity</dc:title>
  </metadata>
  <manifest>
    <item id="c1" href="Text/ChapterOne.XHTML" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
  </spine>
</package>`],
      ['OEBPS/text/chapterone.xhtml', '<html><body><p>Case-insensitive lookup succeeded.</p></body></html>'],
    ]);

    const pages = extractEpubPagesFromBytes(epub, () => undefined);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toBe('# Case Parity');
    expect(pages[1]).toBe('Case-insensitive lookup succeeded.');
  });

  it.each([
    ['utf8', 'utf8', 'utf8'],
    ['utf16le', 'utf8', 'utf8'],
    ['utf8', 'utf16be', 'utf8'],
    ['utf8', 'utf8', 'utf16le'],
    ['utf16be', 'utf16le', 'utf16be'],
  ])('uses each entry BOM (container %s, OPF %s, chapter %s)', (container, opf, chapter) => {
    const encode = (xml: string, encoding: string) => {
      const bytes = Buffer.from(`\uFEFF${xml}`, encoding === 'utf8' ? 'utf8' : 'utf16le');
      return encoding === 'utf16be' ? bytes.swap16() : bytes;
    };
    const epub = zipPackage([
      ['mimetype', 'application/epub+zip'],
      ['META-INF/container.xml', encode(
        '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>', container)],
      ['OPS/book.opf', encode(`<package>
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>线性代数</dc:title></metadata>
        <manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/></manifest>
        <spine><itemref idref="a"/><itemref idref="b"/></spine>
      </package>`, opf)],
      ['OPS/a.xhtml', encode('<html><head><title>课本</title></head><body><p>向量 𝑣 &amp; 𝑤</p></body></html>', chapter)],
      ['OPS/b.xhtml', '<html><body><p>第二章</p></body></html>'],
    ]);
    expect(extractEpubPagesFromBytes(epub, () => undefined)).toEqual(['# 线性代数', '向量 𝑣 & 𝑤', '第二章']);
  });

  it('tolerates stray non-UTF-8 bytes in chapter XHTML instead of discarding the chapter', () => {
    const chapterWithInvalidUtf8 = Buffer.concat([
      Buffer.from('<html><body><p>Before invalid byte ', 'utf8'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from(' after invalid byte.</p></body></html>', 'utf8'),
    ]);
    const epub = zipPackage([
      ['mimetype', 'application/epub+zip'],
      ['META-INF/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`],
      ['OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Lenient UTF-8</dc:title>
  </metadata>
  <manifest>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
  </spine>
</package>`],
      ['OEBPS/ch1.xhtml', chapterWithInvalidUtf8],
    ]);

    const pages = extractEpubPagesFromBytes(epub, () => undefined);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('Before invalid byte');
    expect(pages[1]).toContain('after invalid byte.');
    expect(pages[1]).toBe('Before invalid byte \uFFFD\uFFFD after invalid byte.');
  });
});

describe('EPUB resource limits and spine ordering', () => {
  function book(spine: string, chapter = '<p>First</p>', deflate = false) {
    return zipPackage([
      ['mimetype', 'application/epub+zip'],
      ['META-INF/container.xml', '<container><rootfile full-path="OPS/book.opf"/></container>'],
      ['OPS/book.opf', `<package><manifest>
        <item id="a" href="One.xhtml"/>
        <item id="alias" href="./one.xhtml#second"/>
        <item id="b" href="two.xhtml"/>
        <item id="missing" href="absent.xhtml"/>
      </manifest><spine>${spine}</spine></package>`],
      ['OPS/two.xhtml', '<p>Second</p>'],
      ['OPS\\One.xhtml', chapter],
      ['OPS/cover.png', Uint8Array.of(137, 80, 78, 71)],
    ], { deflate });
  }

  it('keeps repeated references in reading order', () => {
    const src = book('<itemref idref="a"/><itemref idref="b"/><itemref idref="alias"/>',
      '<p>First &amp; last</p>', true);
    expect(extractEpubPagesFromBytes(src, () => undefined)).toEqual(['First & last', 'Second', 'First & last']);
  });

  it('rejects an unreadable resource even if the chapter does not use it', () => {
    const src = book('<itemref idref="a"/>');
    const localHeader = src.indexOf('OPS/cover.png') - 30;
    src.writeUInt32LE(0, localHeader);
    expect(() => extractEpubPagesFromBytes(src, () => undefined)).toThrow(/EPUB ZIP/);
  });

  it('charges the actual chapter size for each reference before joining pages', () => {
    const chapter = '<p>' + 'x'.repeat(128 * 1024) + '</p>';
    const src = book('<itemref idref="alias"/>'.repeat(4000), chapter);
    expect(() => extractEpubPagesFromBytes(src, () => undefined))
      .toThrow(expect.objectContaining({ kind: 'ZipBombDetected', message: expect.stringContaining('累计') }));
  });

  it('allows a manifest and spine at their limit and rejects excess manifest records', () => {
    const opf = '<package><manifest><item id="a" href="one.xhtml"/></manifest>'
      + '<spine><itemref idref="a"/></spine></package>';
    expect(epubParseOpf(opf, 1).spineHrefs).toEqual(['one.xhtml']);
    const extra = opf.replace('</manifest>', '<item id="b" href="two.xhtml"/></manifest>');
    expect(() => epubParseOpf(extra, 1)).toThrow(expect.objectContaining({ kind: 'ZipBombDetected' }));
  });

  it('bounds spine references even if they do not resolve to a chapter', () => {
    const src = book('<itemref idref="missing"/>'.repeat(10_001));
    expect(() => extractEpubPagesFromBytes(src, () => undefined))
      .toThrow(expect.objectContaining({ kind: 'ZipBombDetected' }));
  });
});

describe('EPUB chapter integrity', () => {
  const pages = (bytes: Buffer) => extractEpubPagesFromBytes(bytes, () => undefined);

  it('matches protected resources by archive entry, including aliases, before decoding', () => {
    const protectedBook = epubFixture({
      protectedUri: './ops/other/../text/Ch%202.xhtml?version=2',
      spine: '<itemref idref="a"/><itemref idref="b"/>',
    });
    expect(() => pages(protectedBook)).toThrow(expect.objectContaining({ kind: 'EncryptedDocument' }));
    expect(pages(epubFixture({ protectedUri: 'OPS/font.otf', deflate: true })))
      .toEqual(['# Study guide', 'Second chapter']);
  });

  it.each(['', '<itemref/>', '<itemref idref="a"/><itemref idref="unknown"/>'])(
    'rejects incomplete reading order %s', spine => {
      expect(() => pages(epubFixture({ spine }))).toThrow(expect.objectContaining({ kind: 'EpubParsingError' }));
    });

  it.each(['<itemref idref="b"/>', '<itemref idref="a"/><itemref idref="b"/>'])(
    'rejects a missing chapter instead of returning metadata or a partial book (%s)', spine => {
      expect(() => pages(epubFixture({ chapter: null, spine }))).toThrow(/Ch 2.xhtml/);
    });

  it.each(['', '<html><body></body></html>', 'binary', '<p>bad\0bytes</p>'])(
    'does not substitute the title for unavailable text (%s)', chapter => {
      expect(() => pages(epubFixture({ chapter }))).toThrow(expect.objectContaining({ kind: 'EpubParsingError' }));
    });

  it('detects single-byte corruption even when the result is still valid XHTML', () => {
    const bytes = epubFixture();
    bytes[bytes.indexOf('Second chapter')] = 0x58;
    expect(() => pages(bytes)).toThrow(/CRC/);
  });

  it.each([false, true])('requires the central CRC, including zero (deflate=%s)', deflate => {
    const bytes = epubFixture({ deflate });
    const central = bytes.lastIndexOf('OPS/text/Ch 2.xhtml') - 46;
    bytes.writeUInt32LE(0, central + 16);
    expect(() => pages(bytes)).toThrow(/CRC/);
  });

  it('rejects inconsistent sizes and protected ZIP entries', () => {
    const bytes = epubFixture();
    const central = bytes.lastIndexOf('OPS/text/Ch 2.xhtml') - 46;
    bytes.writeUInt32LE(1, central + 24);
    expect(() => pages(bytes)).toThrow(/大小/);
    bytes.writeUInt16LE(1, central + 8);
    expect(() => pages(bytes)).toThrow(expect.objectContaining({ kind: 'EncryptedDocument' }));
  });
});

it('never indexes a chapter made entirely of invalid text even with a matching CRC', () => {
  const chapter = Buffer.concat([Buffer.from('<p>'), Buffer.from([0xff, 0xfe]), Buffer.from('</p>')]);
  expect(() => extractEpubPagesFromBytes(epubFixture({ chapter }), () => undefined))
    .toThrow(expect.objectContaining({ kind: 'EpubParsingError' }));
});
