import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { detectSoft404 } from './soft-404-detect.js';

const LONG = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
const page = ({ title = 'Pricing', h1 = 'Pricing', head = '', body = LONG } = {}) =>
  `<html><head><title>${title}</title>${head}</head><body><nav>menu</nav><h1>${h1}</h1><p>${body}</p></body></html>`;
const run = (html, extra = {}) => detectSoft404({ html, url: 'https://x.com/pricing', ...extra });

describe('detectSoft404', () => {
  test('a normal page is not a soft-404', () => {
    assert.deepEqual(run(page()), { soft404: false, signals: [] });
  });
  test('a "not found" title is a soft-404', () => {
    assert.equal(run(page({ title: 'Page not found | X' })).soft404, true);
    assert.ok(run(page({ title: '404' })).signals.includes('not-found-title'));
  });
  test('a "not found" H1 is a soft-404', () => {
    const r = run(page({ h1: "Sorry, this page doesn't exist" }));
    assert.equal(r.soft404, true); assert.ok(r.signals.includes('not-found-heading'));
  });
  test('a canonical pointing at the homepage (for a non-home URL) is a soft-404', () => {
    const r = run(page({ head: '<link rel="canonical" href="https://x.com/">' }));
    assert.equal(r.soft404, true); assert.ok(r.signals.includes('homepage-canonical'));
  });
  test('the same body as the homepage is a soft-404', () => {
    const home = page({ title: 'Home', h1: 'Home' });
    assert.equal(run(page({ title: 'Home', h1: 'Home' }), { homepageHtml: home }).soft404, true);
    assert.equal(run(page({ body: `${LONG} extra` }), { homepageHtml: home }).soft404, false);
  });
  test('noindex alone and a thin body alone are NOT enough (thank-you and gallery pages are legitimate)', () => {
    assert.equal(run(page({ head: '<meta name="robots" content="noindex">' })).soft404, false);
    assert.equal(run(page({ body: 'short text here' })).soft404, false);
  });
  test('noindex AND a thin body together are a soft-404', () => {
    const r = run(page({ head: '<meta name="robots" content="noindex,follow">', body: 'nothing' }));
    assert.equal(r.soft404, true); assert.deepEqual(r.signals.sort(), ['noindex', 'thin-body']);
  });
  test('the homepage itself is never flagged by the homepage rules', () => {
    const r = detectSoft404({ html: page({ head: '<link rel="canonical" href="https://x.com/">' }), url: 'https://x.com/', homepageHtml: page() });
    assert.equal(r.soft404, false);
  });
  test('cannot tell (null) for missing HTML, a non-2xx status, or a client-rendered shell', () => {
    assert.equal(detectSoft404({ html: '', url: 'https://x.com/a' }).soft404, null);
    assert.equal(detectSoft404({ html: page(), url: 'https://x.com/a', status: 404 }).soft404, null);
    assert.deepEqual(detectSoft404({ html: '<html><head><title>App</title></head><body><div id="root"></div></body></html>', url: 'https://x.com/a' }), { soft404: null, signals: ['spa-shell'] });
  });
  test('an unrelated word containing "404" or "found" does not trigger it', () => {
    assert.equal(run(page({ title: 'Founders and fund managers', h1: 'Our founders' })).soft404, false);
  });
});
