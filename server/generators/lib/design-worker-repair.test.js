import { test } from 'node:test';
import assert from 'node:assert/strict';
import { numberElements, applyChanges, repairDesignWithWorker } from './design-worker-repair.js';

const HTML = '<!-- SEOAI:X --><div class="a"><h2 style="color:#111;margin:0">Q <b>1</b></h2><p>x</p></div><script type="application/ld+json">{"t":"<p>no</p>"}</script>';

test('numbering skips comments and scripts, and an empty answer gives back the very same html', () => {
  const n = numberElements(HTML);
  assert.equal((n.match(/data-fix-el/g) || []).length, 4);
  assert.match(n, /"<p>no<\/p>"/);
  assert.equal(applyChanges(n, []).html, HTML);
});

test('css lands on the named element only, replaces its old value and keeps the rest and every word', () => {
  const r = applyChanges(numberElements(HTML), [{ el: 2, css: { color: '#fff' } }, { el: 4, css: { 'font-family': '"Inter", sans-serif' } }]);
  assert.equal(r.html, HTML.replace('style="color:#111;margin:0"', 'style="margin:0;color:#fff"').replace('<p>x', '<p style="font-family:\'Inter\', sans-serif">x'));
});

test('anything outside the allowed css is dropped', () => {
  for (const css of [{ position: 'fixed' }, { color: 'red;background:url(x)' }, { 'background-color': 'url(http://x)' }, { color: '"><script>' }]) assert.deepEqual(applyChanges(numberElements(HTML), [{ el: 2, css }]).applied, []);
});

const base = { html: HTML, issues: [{ type: 'font-mismatch', detail: 'd' }], siteId: 1, inspect: async () => ({ page: {}, elements: [{ el: 2 }] }), log: () => {} };
const ask = async () => ({ changes: [{ el: 2, css: { color: '#fff' } }] });

test('only a block that then passes the same check is used; a second round gets the problems still left', async () => {
  let n = 0; const asked = [];
  const r = await repairDesignWithWorker({ ...base, ask: async (u) => { asked.push(u); return ask(); }, check: async () => ({ ok: true, passed: ++n === 2, issues: [{ detail: 'still too wide' }] }) });
  assert.match(r.html, /color:#fff/); assert.match(asked[1], /still too wide/);
  assert.equal(await repairDesignWithWorker({ ...base, ask, check: async () => ({ ok: true, passed: false, issues: [] }) }), null);
});

test('worker away, or a check that could not run, is no repair and never a pass', async () => {
  assert.equal(await repairDesignWithWorker({ ...base, ask: async () => { throw new Error('not connected'); }, check: async () => ({ ok: true, passed: true }) }), null);
  assert.equal(await repairDesignWithWorker({ ...base, ask, check: async () => ({ ok: false }) }), null);
});
