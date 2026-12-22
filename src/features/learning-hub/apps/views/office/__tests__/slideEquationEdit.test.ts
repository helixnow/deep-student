import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { OFFICE_MATH } from '../../officeMath';
import { readSlideEquationDocument, writeSlideEquationDocument } from '../slideEquationEdit';

const presentation = `<p:presentation xmlns:p="urn:ppt" xmlns:r="urn:rel" xmlns:p14="urn:section">
  <p:sldIdLst><p:sldId r:id="second"/><p:sldId r:id="first"/></p:sldIdLst>
  <p14:sldIdLst><p14:sldId id="99"/></p14:sldIdLst>
</p:presentation>`;
const relationships = `<Relationships>
  <Relationship Id="first" Target="slides/slide1.xml"/>
  <Relationship Id="second" Target="/ppt/slides/slide2.xml"/>
</Relationships>`;
const start = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="urn:ppt" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
 xmlns:m="${OFFICE_MATH}" xmlns:mc="urn:mc">
 <p:cSld><p:spTree><p:sp><p:txBody>`;
const end = '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>';
const first = start + `<mc:AlternateContent>
  <mc:Choice Requires="p15"><a:p><a:r><a:t>hidden</a:t></a:r></a:p></mc:Choice>
  <mc:Fallback><a:p><a:r><a:t>fallback</a:t></a:r></a:p></mc:Fallback>
</mc:AlternateContent>` + end;
const second = start + `<!-- <m:t>skip</m:t> -->
<a:p><a:fld><a:t>2</a:t></a:fld></a:p>
<mc:AlternateContent>
  <mc:Choice Requires="m">
    <a:p><a:fld><a:t>2</a:t></a:fld><a:r><a:rPr b="1"/><a:t xml:space="preserve">x</a:t></a:r>
      <a:br/><m:oMath><m:f>
        <m:num><m:r><m:t>x</m:t></m:r></m:num>
        <m:den><m:r><m:t>x</m:t></m:r></m:den>
      </m:f></m:oMath></a:p>
    <a:p><a:r><a:t><![CDATA[<a:t>markup</a:t>]]></a:t></a:r><a:r><a:t/></a:r></a:p>
  </mc:Choice>
  <mc:Fallback><a:p><a:r><a:t>x</a:t></a:r></a:p></mc:Fallback>
</mc:AlternateContent>` + end;

async function fixture(rels = relationships, slide = second) {
  const zip = new JSZip();
  zip.file('ppt/presentation.xml', presentation);
  zip.file('ppt/_rels/presentation.xml.rels', rels);
  zip.file('ppt/slides/slide1.xml', first);
  zip.file('ppt/slides/slide2.xml', slide);
  zip.file('ppt/notesSlides/notesSlide2.xml', '<notes/>');
  zip.file('ppt/media/image1.png', new Uint8Array([137, 80, 78, 71]));
  return zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
}

describe('PPTX equation text editing', () => {
  it('uses presentation order, visible compatibility branches and original field indices', async () => {
    const data = await fixture();
    const { slides } = await readSlideEquationDocument('data:application/zip;base64,' + data);
    expect(slides.map(slide => [slide.slideIndex, slide.paragraphCount])).toEqual([[0, 3], [1, 1]]);
    const paragraph = slides[0].paragraphs[0];
    expect(paragraph.paragraphIndex).toBe(1);
    expect(paragraph.element.getElementsByTagNameNS(OFFICE_MATH, 'f')).toHaveLength(1);
    expect(paragraph.runs.map(run => [run.kind, run.textIndex])).toEqual([
      ['text', 1], ['break', -1], ['math', 2], ['math', 3],
    ]);
    expect(slides[1].paragraphs[0].runs.map(run => run.text)).toEqual(['fallback']);
  });

  it('writes only the selected repeated text and formula tokens, preserving all other content', async () => {
    const data = await fixture();
    const { slides } = await readSlideEquationDocument(data);
    const runs = slides[0].paragraphs[0].runs;
    const updated = await writeSlideEquationDocument(data, new Map([
      [runs[0].id, '<&>'], [runs[3].id, 'β²'],
    ]));
    const expected = second.replace('preserve">x', 'preserve">&lt;&amp;&gt;')
      .replace('<m:den><m:r><m:t>x', '<m:den><m:r><m:t>β²');
    const original = await JSZip.loadAsync(data, { base64: true });
    const archive = await JSZip.loadAsync(updated, { base64: true });
    expect(Object.keys(archive.files)).toEqual(Object.keys(original.files));
    for (const [path, entry] of Object.entries(original.files)) {
      if (entry.dir) continue;
      if (path === 'ppt/slides/slide2.xml') expect(await archive.file(path)!.async('string')).toBe(expected);
      else expect(await archive.file(path)!.async('uint8array')).toEqual(await entry.async('uint8array'));
    }
    const reopened = await readSlideEquationDocument(updated);
    expect(reopened.slides[0].paragraphs[0].runs.map(run => run.text)).toEqual(['<&>', '\n', 'x', 'β²']);
  });

  it('handles the selected fallback, empty tags and CDATA without modifying the alternate branch', async () => {
    const data = await fixture();
    const { slides } = await readSlideEquationDocument(data);
    const [cdata, empty] = slides[0].paragraphs[1].runs;
    const visible = slides[1].paragraphs[0].runs[0];
    const updated = await writeSlideEquationDocument(data, new Map([
      [cdata.id, 'a'], [empty.id, 'b'], [visible.id, 'edited'],
    ]));
    const archive = await JSZip.loadAsync(updated, { base64: true });
    expect(await archive.file('ppt/slides/slide1.xml')!.async('string')).toBe(first.replace('fallback', 'edited'));
    expect(await archive.file('ppt/slides/slide2.xml')!.async('string')).toBe(
      second.replace('<![CDATA[<a:t>markup</a:t>]]>', 'a').replace('<a:t/>', '<a:t>b</a:t>'),
    );
    const reopened = await readSlideEquationDocument(updated);
    expect(reopened.slides[1].paragraphs[0].runs[0].text).toBe('edited');
    expect(reopened.slides[0].paragraphs[1].runs.map(run => run.text)).toEqual(['a', 'b']);
  });

  it('rejects unknown targets, structural breaks, invalid text, DTDs and external slide references', async () => {
    const data = await fixture();
    const { slides } = await readSlideEquationDocument(data);
    const [text, lineBreak] = slides[0].paragraphs[0].runs;
    expect(await writeSlideEquationDocument(data, new Map([[text.id, text.text]]))).toBe(data);
    await expect(writeSlideEquationDocument(data, new Map([['unknown', 'x']]))).rejects.toThrow();
    await expect(writeSlideEquationDocument(data, new Map([[lineBreak.id, 'x']]))).rejects.toThrow();
    await expect(writeSlideEquationDocument(data, new Map([[text.id, '\0']]))).rejects.toThrow();
    const external = await fixture(relationships.replace('Id="second"', 'Id="second" TargetMode="External"'));
    await expect(readSlideEquationDocument(external)).rejects.toThrow();
    const dtd = await fixture(relationships, second.replace('<p:sld ', '<!DOCTYPE sld><p:sld '));
    await expect(readSlideEquationDocument(dtd)).rejects.toThrow();
  });
});
