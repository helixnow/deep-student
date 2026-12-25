import { describe, expect, it } from 'vitest';
import {
  MAX_ACADEMIC_FIELD_CHARS,
  clampAcademicField,
  decodeHtmlEntities,
  extractStandardAcademicMetadata,
  extractYear,
  formatBibtex,
  normalizeDoi,
  resolveAssociatedAcademicPdfUrl,
} from '../src/academic-metadata.ts';

describe('academic-metadata primitives', () => {
  it('decodes named, decimal, and hex HTML entities while ignoring invalid codepoints', () => {
    expect(decodeHtmlEntities('A&nbsp;&amp;&nbsp;&lt;B&gt;&nbsp;&quot;C&quot;&nbsp;&#39;D&#39;&nbsp;&apos;E&apos;'))
      .toBe('A & <B> "C" \'D\' \'E\'');
    expect(decodeHtmlEntities('&#65;&#x42;&#x1F680;&#0;&#x110000;')).toBe('AB🚀');
  });

  it('clamps fields by Unicode codepoints and strips control characters', () => {
    const raw = `  Title\u0000with\tcontrols\n${'α'.repeat(250)}  `;
    const clamped = clampAcademicField(raw);
    expect(clamped).not.toBeNull();
    expect(clamped).not.toMatch(/[\x00-\x1f\x7f]/);
    expect([...clamped!].length).toBeLessThanOrEqual(MAX_ACADEMIC_FIELD_CHARS);
    expect(clampAcademicField('   \n\t  ')).toBeNull();
    expect(clampAcademicField(null)).toBeNull();
  });

  it('normalizes DOIs from URLs, prefixes, and trailing punctuation', () => {
    expect(normalizeDoi('https://dx.doi.org/10.1145/3292500.3330701.')).toBe('10.1145/3292500.3330701');
    expect(normalizeDoi('info:doi/10.48550/arXiv.2401.00001;')).toBe('10.48550/arXiv.2401.00001');
    expect(normalizeDoi('doi: 10.1038/s41586-021-03819-2)')).toBe('10.1038/s41586-021-03819-2');
    expect(normalizeDoi('not-a-doi')).toBeNull();
  });

  it('extracts valid 4-digit publication years', () => {
    expect(extractYear('2024-05-12T00:00:00Z')).toBe('2024');
    expect(extractYear('Published in 1998')).toBe('1998');
    expect(extractYear('no year here')).toBeNull();
  });
});

describe('extractStandardAcademicMetadata', () => {
  it('parses Highwire Press metadata with conference precedence and deduplicated capped authors', () => {
    const authorsMeta = Array.from({ length: 25 }, (_, i) => (
      `<meta name="citation_author" content="Author ${i + 1}">`
    )).join('\n');
    const html = `<html><head>
      <meta name="citation_title" content="Scalable Retrieval &amp; Reasoning">
      <meta name="citation_author" content="Ada Lovelace">
      <meta name="citation_author" content="ada lovelace">
      ${authorsMeta}
      <meta name="citation_journal_title" content="Journal Draft">
      <meta name="citation_conference_title" content="ICML 2025">
      <meta name="citation_publication_date" content="2025/07/14">
      <meta name="citation_publisher" content="PMLR">
      <meta name="citation_volume" content="235">
      <meta name="citation_issue" content="4">
      <meta name="citation_firstpage" content="101">
      <meta name="citation_lastpage" content="118">
      <meta name="citation_doi" content="10.5555/icml.2025.101">
      <meta name="citation_pdf_url" content="https://proceedings.mlr.press/v235/paper.pdf">
      <meta name="citation_abstract_html_url" content="https://proceedings.mlr.press/v235/paper.html">
    </head></html>`;

    const meta = extractStandardAcademicMetadata(html);
    expect(meta.sources).toEqual(expect.arrayContaining(['highwire', 'doi']));
    expect(meta.title).toBe('Scalable Retrieval & Reasoning');
    expect(meta.authors).toHaveLength(20);
    expect(meta.authors[0]).toBe('Ada Lovelace');
    expect(meta.entryType).toBe('inproceedings');
    expect(meta.venue).toBe('Journal Draft');
    expect(meta.publisher).toBe('PMLR');
    expect(meta.volume).toBe('235');
    expect(meta.issue).toBe('4');
    expect(meta.pages).toBe('101--118');
    expect(meta.pdfUrl).toBe('https://proceedings.mlr.press/v235/paper.pdf');
    expect(meta.url).toBe('https://proceedings.mlr.press/v235/paper.html');
    expect(meta.bibtex).toContain('@inproceedings{lovelace2025scalable,');
    expect(meta.bibtex).toContain('booktitle = {Journal Draft}');
    expect(meta.bibtex).toContain('Scalable Retrieval \\& Reasoning');
  });

  it('parses Dublin Core (DC.* and dcterms.*), Schema.org JSON-LD @graph, COinS, and fallback doi.org links', () => {
    const html = `<html><head>
      <meta name="dcterms.title" content="Foundations of Formal Verification">
      <meta name="DC.creator" content="Turing, Alan">
      <meta name="dcterms.issued" content="2023-09-01">
      <meta name="DC.type" content="Book">
      <script type="application/ld+json">{invalid json}</script>
      <script type="application/ld+json">
        {"@graph":[
          {"@type":"WebSite","name":"Ignored Site"},
          {"@type":["ScholarlyArticle"],"headline":"Ignored Headline","author":[{"givenName":"Grace","familyName":"Hopper"}],"identifier":{"value":"doi:10.1000/test-doi"},"publisher":{"name":"MIT Press"},"isPartOf":{"name":"Formal Methods Series"},"volumeNumber":7,"issueNumber":2,"pageStart":12,"pageEnd":44}
        ]}
      </script>
    </head><body>
      <span class="Z3988" title="ctx_ver=Z39.88-2004&amp;rft.aufirst=Donald&amp;rft.aulast=Knuth&amp;rft.genre=conference"></span>
    </body></html>`;

    const meta = extractStandardAcademicMetadata(html);
    expect(meta.sources).toEqual(expect.arrayContaining(['dublin_core', 'json_ld', 'coins', 'doi']));
    expect(meta.title).toBe('Foundations of Formal Verification');
    expect(meta.authors).toEqual(['Turing, Alan', 'Grace Hopper', 'Donald Knuth']);
    expect(meta.year).toBe('2023');
    expect(meta.entryType).toBe('inproceedings');
    expect(meta.doi).toBe('10.1000/test-doi');
    expect(meta.publisher).toBe('MIT Press');
    expect(meta.venue).toBe('Formal Methods Series');
    expect(meta.volume).toBe('7');
    expect(meta.issue).toBe('2');
    expect(meta.pages).toBe('12--44');
    expect(meta.bibtex).toContain('@inproceedings{turing2023foundations,');
  });

  it('scans fallback doi.org links and applies fallbackTitle when sources are present', () => {
    const meta = extractStandardAcademicMetadata({
      html: '<p>See <a href="https://doi.org/10.1007/s00145-020-09356-x">reference</a>.</p>',
      fallbackTitle: 'Cryptographic Protocol Note',
      url: 'https://example.edu/note',
    });
    expect(meta.sources).toEqual(['doi']);
    expect(meta.doi).toBe('10.1007/s00145-020-09356-x');
    expect(meta.title).toBe('Cryptographic Protocol Note');
    expect(meta.bibtex).toContain('doi = {10.1007/s00145-020-09356-x}');
  });

  it('returns null BibTeX and empty sources when page carries no academic signals', () => {
    const meta = extractStandardAcademicMetadata({
      html: '<html><body><p>Plain blog post</p></body></html>',
      url: 'https://blog.example.com/hello',
      fallbackTitle: 'Hello Blog',
    });
    expect(meta.sources).toEqual([]);
    expect(meta.title).toBeNull();
    expect(meta.bibtex).toBeNull();
  });
});

describe('resolveAssociatedAcademicPdfUrl', () => {
  it('resolves Tier-1 meta tags, alternate PDF links, and JSON-LD media including relative URLs', () => {
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://repo.example.edu/items/42',
      metaTags: [{ name: 'eprints.document_url', content: '/files/paper.pdf' }],
    })).toEqual({
      pdfUrl: 'https://repo.example.edu/files/paper.pdf',
      source: 'tier1',
      inferredDoi: null,
    });

    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://repo.example.edu/items/42',
      metaTags: [{ name: 'bepress_citation_pdf_url', content: 'https://repo.example.edu/cgi/viewcontent.cgi?article=1' }],
    }).source).toBe('tier1');

    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://journal.example.org/p/9',
      html: '<link rel="alternate" type="application/pdf" href="9/download.pdf">',
    })).toEqual({
      pdfUrl: 'https://journal.example.org/p/9/download.pdf',
      source: 'tier1',
      inferredDoi: null,
    });

    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://journal.example.org/p/9',
      jsonLd: [{
        '@graph': [{
          associatedMedia: [{ encodingFormat: 'application/pdf', contentUrl: '/pdfs/9.pdf' }],
        }],
      }],
    })).toEqual({
      pdfUrl: 'https://journal.example.org/pdfs/9.pdf',
      source: 'tier1',
      inferredDoi: null,
    });
  });

  it('resolves Tier-2 canonical repository PDF URLs and inferred DOIs', () => {
    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://export.arxiv.org/abs/2305.14314v1',
    })).toEqual({
      pdfUrl: 'https://arxiv.org/pdf/2305.14314v1.pdf',
      source: 'tier2',
      inferredDoi: '10.48550/arXiv.2305.14314',
    });

    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://www.medrxiv.org/content/10.1101/2024.02.11.24302611v1.full',
    })).toEqual({
      pdfUrl: 'https://www.medrxiv.org/content/10.1101/2024.02.11.24302611v1.full.pdf',
      source: 'tier2',
      inferredDoi: '10.1101/2024.02.11.24302611',
    });

    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567/',
    }).pdfUrl).toBe('https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/pdf/');

    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://aclanthology.org/P19-1285/',
    }).pdfUrl).toBe('https://aclanthology.org/P19-1285.pdf');

    expect(resolveAssociatedAcademicPdfUrl({
      pageUrl: 'https://openreview.net/forum?id=abc_123-XYZ',
    }).pdfUrl).toBe('https://openreview.net/pdf?id=abc_123-XYZ');
  });

  it('blocks loopback, private-network, non-HTTP, credentialed, and oversized PDF URLs', () => {
    const maliciousCandidates = [
      'http://127.0.0.1:8080/internal.pdf',
      'http://localhost/secret.pdf',
      'http://10.0.0.5/private.pdf',
      'http://192.168.1.2/lan.pdf',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@example.org/paper.pdf',
      `https://example.org/${'a'.repeat(520)}.pdf`,
    ];
    for (const candidate of maliciousCandidates) {
      expect(resolveAssociatedAcademicPdfUrl({
        pageUrl: 'https://example.org/paper',
        metaTags: [{ name: 'citation_pdf_url', content: candidate }],
      }).pdfUrl, candidate).toBeNull();
    }
  });
});

describe('formatBibtex', () => {
  it('escapes BibTeX special characters and skips short stop-words when building citation keys', () => {
    const bib = formatBibtex({
      title: 'The 100% {Safe} & #1_Guide ^to ~Paths\\Tests',
      authors: ['von Neumann, John'],
      year: '1945',
      doi: '10.1000/182',
      venue: 'Annals_of_Math',
      publisher: null,
      volume: null,
      issue: null,
      pages: null,
      pdfUrl: null,
      url: 'https://example.org/paper?a=1&b=2',
      entryType: 'article',
      sources: ['highwire'],
    });
    expect(bib).not.toBeNull();
    expect(bib).toContain('@article{vonneumann1945100,');
    expect(bib).toContain('100\\% \\{Safe\\} \\& \\#1\\_Guide \\^to \\~Paths\\textbackslash{}Tests');
    expect(bib).toContain('journal = {Annals\\_of\\_Math}');
    expect(bib).toContain('url = {https://example.org/paper?a=1\\&b=2}');
  });
});
