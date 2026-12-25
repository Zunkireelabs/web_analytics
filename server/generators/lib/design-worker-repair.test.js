import { test } from 'node:test';
import assert from 'node:assert/strict';
import { numberElements, applyChanges, repairDesignWithWorker, lookAtBlock } from './design-worker-repair.js';

const HTML = '<!-- SEOAI:X --><div class="a"><h2 style="color:#111;margin:0">Q <b>1</b></h2><p>x</p></div><script type="application/ld+json">{"t":"<p>no</p>"}</script>';

const PAGE = { allFonts: ['inter'], sizesPx: [16, 28], textColours: ['rgb(255,255,255)', 'rgb(160,183,191)'], backgrounds: ['rgb(10,20,30)'] };

test('numbering skips comments and scripts, and an empty answer gives back the very same html', () => {
  const n = numberElements(HTML);
  assert.equal((n.match(/data-fix-el/g) || []).length, 4);
  assert.match(n, /"<p>no<\/p>"/);
  assert.equal(applyChanges(n, []).html, HTML);
});

test('css lands on the named element only, replaces its old value and keeps the rest and every word', () => {
  const r = applyChanges(numberElements(HTML), [{ el: 2, css: { color: '#fff' } }, { el: 4, css: { 'font-family': '"Inter", sans-serif' } }], PAGE);
  assert.equal(r.html, HTML.replace('style="color:#111;margin:0"', 'style="margin:0;color:#fff"').replace('<p>x', '<p style="font-family:\'Inter\', sans-serif">x'));
});

test('anything outside the allowed css is dropped', () => {
  for (const css of [{ position: 'fixed' }, { color: 'red;background:url(x)' }, { 'background-color': 'url(http://x)' }, { color: '"><script>' }]) assert.deepEqual(applyChanges(numberElements(HTML), [{ el: 2, css }], PAGE).applied, []);
});

test('no new design: a font, size or colour this website does not use is thrown away, one it uses is kept', () => {
  const put = (css, uses = PAGE) => applyChanges(numberElements(HTML), [{ el: 2, css }], uses).applied.length;
  for (const css of [{ color: '#ff0000' }, { color: 'red' }, { 'font-size': '19px' }, { 'font-size': '2em' }, { 'font-family': 'Roboto' }, { 'background-color': '#fff' }, { 'font-weight': '900' }]) assert.equal(put(css), 0, JSON.stringify(css));
  for (const css of [{ color: 'white' }, { color: 'rgb(160, 183, 191)' }, { 'font-size': '28px' }, { 'font-family': 'Inter' }, { 'background-color': '#0a141e' }]) assert.equal(put(css), 1, JSON.stringify(css));
  assert.equal(put({ color: '#fff' }, {}), 0);
});

const base = { html: HTML, issues: [{ type: 'font-mismatch', detail: 'd' }], siteId: 1, inspect: async () => ({ page: PAGE, elements: [{ el: 2 }] }), log: () => {} };
const ask = async () => ({ changes: [{ el: 2, css: { color: '#fff' } }] });

test('only a block that then passes the same check is used; a second round gets the problems still left', async () => {
  let n = 0; const asked = [];
  const r = await repairDesignWithWorker({ ...base, ask: async (u) => { asked.push(u); return ask(); }, check: async () => ({ ok: true, passed: ++n === 2, issues: [{ detail: 'still too wide' }] }) });
  assert.match(r.html, /color:#fff/); assert.match(asked[1], /still too wide/);
  assert.equal(await repairDesignWithWorker({ ...base, ask, check: async () => ({ ok: true, passed: false, issues: [] }) }), null);
});

test('a value the page does not have is sent back with the element and the values it may use, and the next answer is used', async () => {
  const asked = []; let checks = 0;
  const r = await repairDesignWithWorker({ ...base, ask: async (u) => { asked.push(u); return { changes: [{ el: 2, css: { color: asked.length === 1 ? '#ff0000' : '#fff' } }] }; }, check: async () => { checks++; return { ok: true, passed: true }; } });
  assert.match(r.html, /color:#fff/); assert.equal(checks, 1);
  assert.doesNotMatch(asked[0], /THROWN AWAY/);
  assert.match(asked[1], /Element 2: color "#ff0000" was not used, because this page does not have it\. Choose one of: rgb\(255,255,255\)/);
});

test('an answer that is wrong every time ends as a refusal after three rounds', async () => {
  let n = 0;
  assert.equal(await repairDesignWithWorker({ ...base, ask: async () => { n++; return { changes: [{ el: 2, css: { color: 'red' } }] }; }, check: async () => ({ ok: true, passed: true }) }), null);
  assert.equal(n, 3);
});

test('worker away, or a check that could not run, is no repair and never a pass', async () => {
  assert.equal(await repairDesignWithWorker({ ...base, ask: async () => { throw new Error('not connected'); }, check: async () => ({ ok: true, passed: true }) }), null);
  assert.equal(await repairDesignWithWorker({ ...base, ask, check: async () => ({ ok: false }) }), null);
});

test('what the worker sees becomes an issue naming the element; the same block is looked at once; nobody able to look is null, never a finding', async () => {
  let shots = 0;
  const at = { html: HTML, siteId: 1, pageUrl: 'https://a.test/', enabled: true, shoot: async () => { shots++; return ['x']; } };
  const eyes = async (user) => { assert.match(user, /2 h2 Q/); return '{"problems":[{"el":2,"what":"heading overlaps the text"}]}'; };
  assert.deepEqual(await lookAtBlock({ ...at, ask: eyes }), [{ type: 'looks-wrong', detail: 'Element 2: heading overlaps the text' }]);
  await lookAtBlock({ ...at, ask: eyes }); assert.equal(shots, 1);
  assert.deepEqual(await lookAtBlock({ ...at, pageUrl: 'https://b.test/', ask: async () => '{"problems":[]}' }), []);
  assert.equal(await lookAtBlock({ ...at, pageUrl: 'https://c.test/', ask: async () => { throw new Error('not connected'); } }), null);
  assert.equal(await lookAtBlock({ ...at, pageUrl: 'https://d.test/', ask: async () => 'sorry' }), null);
  assert.equal(await lookAtBlock({ ...at, pageUrl: 'https://e.test/', enabled: false, ask: eyes }), null);
});
