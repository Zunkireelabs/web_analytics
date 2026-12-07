import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareBlockToBaseline } from './compare.js';

const txt = (color) => ({ family: 'inter', fontSize: 16, lineHeightRatio: 1.5, fontWeight: 400, color });
const baseline = (own) => ({ tokens: { desktop: { p: txt('rgb(17, 24, 39)') } }, nativeOwnStyle: own ? { desktop: { text: txt('rgb(255, 255, 255)') } } : undefined });
const block = (o) => ({ found: true, text: txt('rgb(255, 255, 255)'), neighbour: { color: 'rgb(17, 24, 39)' }, ...o });
const kinds = (b, bl) => compareBlockToBaseline(b, bl, 'desktop').map((d) => d.kind);

test('a self-contained dark section is judged against its own verified colours, not the prose beside it', () => {
  assert.deepEqual(kinds(block({ ownSection: true }), baseline(true)), []);
});
test('...but a wrong colour inside it is still caught (against the verified original)', () => {
  assert.ok(kinds(block({ ownSection: true, text: txt('rgb(200, 0, 0)') }), baseline(true)).includes('text-color'));
});
test('a block with no section of its own that differs from its section text is still flagged', () => {
  assert.ok(kinds(block({ ownSection: false }), baseline(false)).includes('section-text-color'));
});

// ---- link colour, contrast and own-colour evidence: negative tests (nothing is exempted when links / readability exist) ----
const lk = (color) => ({ family: 'inter', fontSize: 16, lineHeightRatio: 1.5, fontWeight: 400, color });
const withLinks = (ownLink, bodyLink) => ({ tokens: { desktop: { p: txt('rgb(17, 24, 39)'), link: bodyLink ? { color: bodyLink } : undefined } }, nativeOwnStyle: { desktop: { text: txt('rgb(17, 24, 39)'), link: ownLink ? lk(ownLink) : null } } });
const lb = (o) => ({ found: true, text: txt('rgb(17, 24, 39)'), ...o });
test('a block whose link colour differs from its original\'s link colour is flagged; the same colour passes', () => {
  assert.ok(kinds(lb({ link: lk('rgb(41, 46, 62)') }), withLinks('rgb(49, 66, 156)')).includes('link-color'));
  assert.deepEqual(kinds(lb({ link: lk('rgb(49, 66, 156)') }), withLinks('rgb(49, 66, 156)')), []);
});
test('an original with NO link does not exempt a block that has one: it is judged against the page link colour', () => {
  assert.ok(kinds(lb({ link: lk('rgb(255, 0, 0)') }), withLinks(null, 'rgb(0, 0, 238)')).includes('link-color'));
  assert.deepEqual(kinds(lb({ link: lk('rgb(0, 0, 238)') }), withLinks(null, 'rgb(0, 0, 238)')), []);
  assert.deepEqual(kinds(lb({}), withLinks(null, 'rgb(0, 0, 238)')), [], 'no link on either side: nothing to compare');
});
const withContrast = (c) => ({ tokens: { desktop: { p: txt('rgb(17, 24, 39)') } }, nativeOwnStyle: { desktop: { text: txt('rgb(17, 24, 39)'), contrast: c } } });
test('contrast: 4.5 is held for every block; even a faithful copy of a client\'s own low-contrast original is flagged (a person decides, the gate does not excuse it)', () => {
  assert.ok(kinds(lb({ contrast: 3.3 }), withContrast(7)).includes('low-contrast'), 'original was readable: the copy must be too');
  assert.ok(kinds(lb({ contrast: 3.33 }), withContrast(3.33)).includes('low-contrast'), 'original equally low: still blocked');
  assert.ok(kinds(lb({ contrast: 3.9 }), { tokens: { desktop: { p: txt('rgb(17, 24, 39)') } } }).includes('low-contrast'), 'no evidence: threshold unchanged');
  assert.deepEqual(kinds(lb({ contrast: 4.6 }), withContrast(3)), [], 'at or above 4.5 passes');
});
test('own text colour excuses only the section-text-colour comparison, nothing else', () => {
  const bl = { tokens: { desktop: { p: txt('rgb(17, 24, 39)') } }, nativeOwnStyle: { desktop: { text: txt('rgb(114, 146, 157)') } } };
  const b = (c) => lb({ text: txt(c), neighbour: { color: 'rgb(74, 99, 110)' } });
  assert.ok(!kinds(b('rgb(114, 146, 157)'), bl).includes('section-text-color'));
  assert.ok(kinds(b('rgb(200, 0, 0)'), bl).includes('section-text-color'));
  assert.ok(kinds(b('rgb(200, 0, 0)'), bl).includes('text-color'));
});

test('a block whose text is squeezed to a sliver is flagged; a block with no squeezed text is not', () => {
  assert.ok(kinds(lb({ squeezed: ['p 98px wide, 100 characters on 12 lines'] }), withContrast(null)).includes('squeezed-text'));
  assert.ok(!kinds(lb({ squeezed: [] }), withContrast(null)).includes('squeezed-text'));
});

test('a heading renamed to another level keeps the original\'s own heading style; a heading that matches none of the original\'s is still flagged', () => {
  const h = (fontSize, color = 'rgb(26, 26, 26)') => ({ family: 'inter', fontSize, fontWeight: '500', color });
  const bl = { tokens: { desktop: { p: txt('rgb(17, 24, 39)'), h3: h(18) } }, nativeOwnStyle: { desktop: { text: txt('rgb(17, 24, 39)'), headings: { h3: h(18) }, headingList: [h(18), h(21)] } } };
  assert.deepEqual(kinds(lb({ headings: { h3: h(21) } }), bl), [], 'the original\'s section heading, now an h3');
  assert.ok(kinds(lb({ headings: { h3: h(30) } }), bl).includes('heading-scale'), 'matches no heading of the original');
  assert.ok(kinds(lb({ headings: { h3: h(21, 'rgb(200, 0, 0)') } }), bl).includes('heading-scale') || kinds(lb({ headings: { h3: h(21, 'rgb(200, 0, 0)') } }), bl).includes('text-color'), 'right size, wrong colour');
});
