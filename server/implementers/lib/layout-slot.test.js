import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { frontMatterLayout, layoutCandidatePaths, layoutOutputsContent, layoutSlotsContent } from './layout-slot.js';
import { detectInsertionPoint } from './structural-detect.js';

const EMPTY_PAGE = '---\nlayout: v2-page.njk\ntitle: x\nhero:\n  title: T\n---\n';

describe('layout-slot', () => {
  test('reads the layout name', () => {
    assert.equal(frontMatterLayout(EMPTY_PAGE), 'v2-page.njk');
    assert.equal(frontMatterLayout('---\nlayout: false\n---\n'), null);
    assert.equal(frontMatterLayout('<p>no front matter</p>'), null);
  });
  test('finds {{ content }} in its common spellings, not in a comment', () => {
    for (const ok of ['{{ content | safe }}', '{{content}}', '{{{ content }}}', '{{ layoutContent }}']) assert.equal(layoutOutputsContent(`<main>${ok}</main>`), true, ok);
    assert.equal(layoutOutputsContent('{# {{ content }} #}<main></main>'), false);
    assert.equal(layoutOutputsContent('<main>{{ page.title }}</main>'), false);
  });
  test('candidate paths run nearest-first and refuse traversal', () => {
    const c = layoutCandidatePaths('src/areas/x.njk', 'v2-page.njk');
    assert.equal(c[0], 'src/areas/_includes/v2-page.njk');
    assert.ok(c.includes('src/_includes/v2-page.njk'));
    assert.deepEqual(layoutCandidatePaths('a/b.njk', '../x.njk'), []);
  });
  test('true when the found layout slots the body, false when it does not, null when it cannot be read', async () => {
    const mk = (map) => async (_s, p) => (map[p] === undefined ? null : { content: map[p] });
    assert.equal(await layoutSlotsContent({}, EMPTY_PAGE, 'src/areas/x.njk', { ref: 'main', fetchFile: mk({ 'src/_includes/v2-page.njk': '<div>{{ content | safe }}</div>' }) }), true);
    assert.equal(await layoutSlotsContent({}, EMPTY_PAGE, 'src/areas/x.njk', { ref: 'main', fetchFile: mk({ 'src/_includes/v2-page.njk': '<div>{{ hero.title }}</div>' }) }), false);
    assert.equal(await layoutSlotsContent({}, EMPTY_PAGE, 'src/areas/x.njk', { ref: 'main', fetchFile: mk({}) }), null);
    assert.equal(await layoutSlotsContent({}, EMPTY_PAGE, 'src/areas/x.njk', { ref: 'main', fetchFile: async () => { throw new Error('boom'); } }), null);
  });
  test('the detector refuses an empty body by default and accepts it only when the slot is proven', () => {
    assert.equal(detectInsertionPoint(EMPTY_PAGE, 'src/areas/x.njk').ok, false);
    const r = detectInsertionPoint(EMPTY_PAGE, 'src/areas/x.njk', { layoutSlotsContent: true });
    assert.equal(r.ok, true);
    assert.equal(r.insertBeforeOffset, EMPTY_PAGE.length);
  });
  test('a file ending at its closing --- with no newline still resolves once the slot is proven', () => {
    const src = EMPTY_PAGE.replace(/\n$/, '');
    assert.equal(detectInsertionPoint(src, 'src/areas/x.njk', { layoutSlotsContent: true }).ok, true);
  });
  test('a fragment that carries its own footer is still refused', () => {
    const src = `${EMPTY_PAGE}{% include "footer.njk" %}`;
    assert.equal(detectInsertionPoint(src, 'src/areas/x.njk', { layoutSlotsContent: true }).ok, false);
  });
});
