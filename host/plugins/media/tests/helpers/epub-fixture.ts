import { zipPackage } from './zip-fixture.ts';

export function epubFixture(options: {
  chapter?: string | Uint8Array | null;
  protectedUri?: string;
  spine?: string;
  deflate?: boolean;
} = {}): Buffer {
  const { chapter = '<p>Second chapter</p>', protectedUri, spine = '<itemref idref="b"/>' } = options;
  const parts: [string, string | Uint8Array][] = [
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<container><rootfile full-path="OPS/package.opf"/></container>'],
    ['OPS/package.opf', `<package>
      <metadata><title>Study guide</title></metadata>
      <manifest><item id="a" href="a.xhtml"/><item id="b" href="./text/Ch%202.xhtml#part"/></manifest>
      <spine>${spine}</spine>
    </package>`],
    ['OPS/a.xhtml', '<p>First chapter</p>'],
    ['OPS/font.otf', Uint8Array.of(0, 255, 17)],
  ];
  if (chapter !== null) parts.push(['OPS/text/Ch 2.xhtml', chapter]);
  if (protectedUri !== undefined) {
    parts.push(['META-INF/encryption.xml', `<encryption xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
      <enc:EncryptedData><enc:CipherData><enc:CipherReference URI="${protectedUri}"/></enc:CipherData></enc:EncryptedData>
    </encryption>`]);
  }
  return zipPackage(parts, { deflate: options.deflate });
}
