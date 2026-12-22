import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { OFFICE_MATH } from '../../officeMath';
import { parseSlideXml, readSlidePaths, selectAlternateContent } from '../slideReadXml';

const presentation = `<p:presentation xmlns:p="urn:ppt" xmlns:r="urn:rel" xmlns:p14="urn:section">
  <p:sldIdLst><p:sldId r:id="second"/><p:sldId r:id="first"/></p:sldIdLst>
  <p14:sldIdLst><p14:sldId id="99"/></p14:sldIdLst>
</p:presentation>`;
const relationships = `<Relationships>
  <Relationship Id="first" Target="slides/slide1.xml"/>
  <Relationship Id="second" Target="/ppt/slides/slide2.xml"/>
</Relationships>`;

function deck(rels = relationships) {
  const zip = new JSZip();
  zip.file('ppt/presentation.xml', presentation);
  zip.file('ppt/_rels/presentation.xml.rels', rels);
  zip.file('ppt/slides/slide1.xml', '<sld/>');
  zip.file('ppt/slides/slide2.xml', '<sld/>');
  return zip;
}

describe('PPTX slide reader', () => {
  it('uses the main slide list in presentation order, ignoring section extensions', async () => {
    expect(await readSlidePaths(deck())).toEqual(['ppt/slides/slide2.xml', 'ppt/slides/slide1.xml']);
  });

  it('selects the equation branch once and uses the fallback for unrelated choices', () => {
    const slide = parseSlideXml(`<sld xmlns:mc="urn:mc" xmlns:m="${OFFICE_MATH}">
      <mc:AlternateContent>
        <mc:Choice><m:oMath><m:t>x</m:t></m:oMath></mc:Choice>
        <mc:Fallback>stale</mc:Fallback>
      </mc:AlternateContent>
      <mc:AlternateContent>
        <mc:Choice><p>hidden</p></mc:Choice>
        <mc:Fallback><p>fallback</p></mc:Fallback>
      </mc:AlternateContent>
    </sld>`, 'sld');
    selectAlternateContent(slide);
    expect(slide.documentElement.textContent?.replace(/\s/g, '')).toBe('xfallback');
    expect(slide.getElementsByTagNameNS(OFFICE_MATH, 'oMath')).toHaveLength(1);
  });

  it('rejects DTDs and external or duplicate slide references', async () => {
    expect(() => parseSlideXml('<!DOCTYPE sld><sld/>', 'sld')).toThrow();
    await expect(readSlidePaths(deck(relationships.replace('Id="second"', 'Id="second" TargetMode="External"')))).rejects.toThrow();
    await expect(readSlidePaths(deck(relationships.replace('slide2.xml', 'slide1.xml')))).rejects.toThrow();
  });
});
