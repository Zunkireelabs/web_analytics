import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftPreviewFor } from './content-preview.js';

const site = { id: 5, website_domain: 'example.test', url_file_map: {} };
const draft = { action_type: 'landing-page', input: { page: 'https://example.test/services/' }, content: { headline: 'Our <b>offer</b>', sections: [{ heading: 'One', body: 'Two' }] } };
const page = (main) => `<!doctype html><html><head><title>t</title><link rel="stylesheet" href="/s.css"><script>evil()</script></head><body onload="x()"><header><nav>REAL NAV</nav></header>${main}<footer>REAL FOOTER</footer></body></html>`;
const fetchOf = (html, ok = true) => async () => ({ ok, text: async () => html });

test('the draft sits inside the site\'s real nav, footer and stylesheet, scripts dropped, text escaped', async () => {
  const doc = await draftPreviewFor(site, draft, { fetchImpl: fetchOf(page('<main><p>OLD COPY</p></main>')), render: async () => null });
  for (const s of ['REAL NAV', 'REAL FOOTER', '/s.css', '&lt;b&gt;offer']) assert.ok(doc.includes(s), s);
  for (const s of ['OLD COPY', 'evil()', 'onload']) assert.ok(!doc.includes(s), s);
  assert.match(doc, /<base href="https:\/\/example\.test\/services\/">/);
});
test('without <main>, the region between header and footer is replaced', async () => {
  const doc = await draftPreviewFor(site, draft, { fetchImpl: fetchOf(page('<div>OLD</div>')), render: async () => null });
  assert.ok(doc.includes('REAL NAV') && doc.includes('REAL FOOTER') && !doc.includes('OLD'));
});
test('a page with no usable shell, or a failing fetch, falls back to the sketch', async () => {
  for (const f of [fetchOf('<html><body><div id="root"></div></body></html>'), fetchOf('', false), async () => { throw new Error('down'); }]) {
    const doc = await draftPreviewFor(site, draft, { fetchImpl: f, render: async () => null });
    assert.ok(doc && doc.includes('class="pv"'));
  }
});
test('a meta title is never put in the page shell', async () => {
  const doc = await draftPreviewFor(site, { action_type: 'meta-title', content: { selectedTitle: 'T' }, input: { page: 'https://example.test/' } }, { fetchImpl: fetchOf(page('<main></main>')), render: async () => null });
  assert.ok(!doc.includes('REAL NAV'));
});
test('a nav a script builds is read from the rendered page', async () => {
  const bare = '<!doctype html><html><head></head><body><div id="nav"></div><main>x</main><div id="foot"></div></body></html>';
  const rendered = page('<main>x</main>');
  const doc = await draftPreviewFor(site, draft, { fetchImpl: fetchOf(bare), render: async () => rendered.replace('<nav>REAL NAV</nav>', '<nav><a href="/">REAL NAV</a></nav>').replace('REAL FOOTER', '<a href="/c">REAL FOOTER</a>') });
  assert.ok(doc.includes('REAL NAV') && doc.includes('REAL FOOTER'));
});
test('no page and no configured reference: the home page is never used as a shell', async () => {
  const doc = await draftPreviewFor(site, { ...draft, input: {} }, { fetchImpl: fetchOf(page('<main>x</main>')), render: async () => null });
  assert.ok(!doc.includes('REAL NAV'));
  const ok = await draftPreviewFor({ ...site, url_file_map: { siteRoot: { previewReferenceUrl: '/about/' } } }, { ...draft, input: {} }, { fetchImpl: fetchOf(page('<main>x</main>')), render: async () => null });
  assert.ok(ok.includes('REAL NAV'));
});
