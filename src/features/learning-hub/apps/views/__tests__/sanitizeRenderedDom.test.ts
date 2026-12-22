import { describe, expect, it } from 'vitest';
import { sanitizeRenderedDom } from '../sanitizeRenderedDom';

describe('sanitizeRenderedDom', () => {
  it('retains embedded pictures and local SVG paint but blocks automatic remote requests', () => {
    const container = document.createElement('div');
    container.innerHTML = `<img src="data:application/octet-stream;base64,AA==">
      <img src="https://remote.invalid/image.png" onerror="discard()">
      <a href="https://example.org/">reference</a><a href="file:///untrusted">blocked</a>
      <div style="color: red; background-image: url(https://remote.invalid/bg)"></div>
      <svg><use href="#local"></use><image href="https://remote.invalid/img"/>
        <rect fill="url(#safe)" stroke="url(https://remote.invalid/stroke)"/></svg>`;
    sanitizeRenderedDom(container);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:application/octet-stream;base64,AA==');
    expect(container.querySelector('a')?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.querySelector('div')?.style.color).toBe('red');
    expect(container.querySelector('use')?.getAttribute('href')).toBe('#local');
    expect(container.querySelector('rect')?.getAttribute('fill')).toBe('url(#safe)');
    expect(container.innerHTML).not.toMatch(/remote\.invalid|file:\/\/|onerror/);
  });

  it('preserves presentation gradients and filters while removing scripts', () => {
    const container = document.createElement('div');
    container.innerHTML = `<svg viewBox="0 0 10 10">
      <defs>
        <linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient>
        <filter id="f"><feGaussianBlur stdDeviation="2"/></filter>
      </defs>
      <rect width="10" height="10" fill="url(#g)" filter="url(#f)"/>
      <script>alert(1)</script>
    </svg>`;

    sanitizeRenderedDom(container);

    expect(container.querySelector('linearGradient, lineargradient')).not.toBeNull();
    expect(container.querySelector('stop')).not.toBeNull();
    expect(container.querySelector('filter')).not.toBeNull();
    expect(container.querySelector('script')).toBeNull();
  });
});
