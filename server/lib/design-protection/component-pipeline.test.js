// FAST, ISOLATED root-cause tests of the universal component pipeline (no browser, no network, no database). Each test pins one shared rule, not one client's output.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { styleFromTokens, standardComponent, resolveComponent } from './standard-component.js';
import { renderComponent } from './component-render.js';
import { reassertNativeStyle, reassertInlineStyle, repairsFor, applyRepairs, PROPS_FOR_DEVIATION, diagnoseDeviations } from './repair.js';
import { REPAIRABLE_KINDS } from './decide.js';
import { applyStyles } from './component-style.js';
import { detectSections, detectGroups } from './component-detect.js';
import { verificationContent } from './component-render.js';
import { componentRecord, usableComponent, COMPONENT_KINDS } from './component-reference.js';
import { resolveComponents, SITE_LIBRARY_KEY } from './store.js';
import { standaloneComponent, buildMergeValues } from '../../implementers/lib/marker-merge.js';

const tok = (over = {}) => ({ desktop: { p: { fontSize: 17, family: 'georgia', fontWeight: '400', lineHeightRatio: 1.6, color: 'rgb(26, 26, 26)' }, h2: { fontSize: 30, family: 'georgia', fontWeight: '700', color: 'rgb(26, 26, 26)' }, link: { color: 'rgb(176, 0, 32)' }, radii: [12], containerWidth: 700, card: { radius: 12, background: 'rgb(255, 255, 255)' }, button: { radius: 12, background: 'rgb(0, 0, 0)', color: 'rgb(255, 255, 255)', padY: 10, padX: 20, fontSize: 15, fontWeight: '700' }, ...over.desktop }, mobile: { p: { fontSize: 16 }, h2: { fontSize: 24 }, radii: [8], card: { radius: 8 }, button: { radius: 8, fontSize: 15 }, ...over.mobile } });

describe('standard component: the look is the destination client\'s own, at BOTH widths', () => {
  test('radii follow the client\'s value at each width (12px desktop, 8px phone), never one width\'s value at both', () => {
    const st = styleFromTokens(tok());
    assert.match(st.cardRadius, /clamp\(8px,calc\(8px \+ 4 \* \(100vw - 390px\) \/ 1050\),12px\)/);
    assert.match(st.button, /border-radius:clamp\(8px/);
    assert.match(st.radius, /clamp\(8px/);
  });
  test('a radius the client does not change between widths stays a plain value', () => {
    const t = tok(); t.mobile.card = { radius: 12 }; t.mobile.button = { radius: 12, fontSize: 15 }; t.mobile.radii = [12];
    assert.match(styleFromTokens(t).cardRadius, /^border-radius:12px;$/);
  });
  test('a client whose phone layout has NO radius still gets 0 there (a zero is a value, not "missing")', () => {
    const t = tok(); t.mobile.card = { radius: 0 }; t.mobile.radii = [];
    assert.match(styleFromTokens(t).cardRadius, /clamp\(0px,/);
  });
  test('nothing of another client leaks in: two clients, two different looks, no shared value', () => {
    const a = JSON.stringify(standardComponent('cta', tok())); const b = JSON.stringify(standardComponent('cta', tok({ desktop: { p: { fontSize: 14, family: 'verdana', fontWeight: '400', lineHeightRatio: 1.4, color: 'rgb(16, 48, 47)' }, h2: { fontSize: 28, family: 'verdana', fontWeight: '700', color: 'rgb(16, 48, 47)' }, button: { radius: 999, background: 'rgb(224, 138, 0)', color: 'rgb(16, 48, 47)', padY: 10, padX: 18, fontSize: 15, fontWeight: '700', family: 'verdana' } } })));
    assert.match(a, /georgia/i); assert.doesNotMatch(a, /verdana/i); assert.match(b, /verdana/i); assert.doesNotMatch(b, /georgia/i);
  });
  test('without measured tokens there is no standard component: a look is never invented', () => { for (const k of COMPONENT_KINDS) assert.equal(standardComponent(k, null), null); });
});

describe('every kind is generated independently of every other kind', () => {
  const CONTENT = {
    faq: { items: [{ question: 'A question?', answer: 'An answer long enough to be one.' }] }, cards: { heading: 'H', items: [{ title: 'T', text: 'Text of the card', url: '/x' }] },
    'related-links': { heading: 'H', items: [{ title: 'T', url: '/x' }] }, table: { headers: ['A', 'B'], rows: [['1', '2']] }, cta: { heading: 'H', text: 'T', linkText: 'Go', linkUrl: '/x' },
    'content-section': { heading: 'H', paragraphs: ['P one', 'P two'] },
  };
  for (const kind of COMPONENT_KINDS) {
    test(`${kind}: renders from the client's tokens alone, with no stored component of any kind`, () => {
      const c = resolveComponent(kind, null, tok());
      assert.equal(c.via, 'standard'); assert.ok(renderComponent(kind, c.rec, CONTENT[kind]).ok);
    });
  }
  test('a stored component of another kind that cannot be filled does not stop this kind', () => {
    const brokenCards = { wrapper: '<div>{{ROWS}}</div>', row: '<a href="{{URL}}"><img src="{{IMAGE}}">{{TITLE}}</a>', status: 'verified' }; // needs an image the content does not have
    assert.equal(renderComponent('cards', brokenCards, CONTENT.cards).ok, false);
    for (const kind of ['cta', 'table', 'faq', 'related-links', 'content-section']) {
      const r = standaloneComponent(kind === 'faq' ? 'cta' : kind, CONTENT[kind === 'faq' ? 'cta' : kind], { cards: brokenCards }, tok());
      assert.equal(r.ok, true, `${kind} must not depend on cards: ${JSON.stringify(r)}`);
    }
    const merged = buildMergeValues('cta', CONTENT.cta, 'visible', {}, null, { pageHtml: '<p>x</p>', storedComponents: { cards: brokenCards }, designTokens: tok() });
    assert.equal(merged.ok, true); assert.equal(merged.componentOrigin, 'standard');
  });
  test('the origin of a generated block is reported: native when the client\'s own component built it, standard otherwise', () => {
    const own = { wrapper: '<section><h2>{{HEADING}}</h2><p>{{TEXT}}</p><a href="{{LINK_URL}}">{{LINK_TEXT}}</a></section>', status: 'verified' };
    assert.equal(buildMergeValues('cta', CONTENT.cta, 'visible', {}, null, { pageHtml: '<p>x</p>', storedComponents: { cta: own }, designTokens: tok() }).componentOrigin, 'native');
  });
});

describe('repair: re-state only what the deviation is about, and never rewrite a native or standard block into the template\'s classes', () => {
  const layer = '<h3 data-seoai-c="c-1">T</h3><a data-seoai-c="c-2" href="/x">L</a><style>[data-seoai-c="c-1"][data-seoai-c]{color:rgb(1, 2, 3);font-size:18px;border-top-left-radius:6px}[data-seoai-c="c-2"][data-seoai-c]{color:rgb(9, 9, 9);background-color:rgb(5, 5, 5)}@media(max-width:767px){[data-seoai-c="c-1"][data-seoai-c]{font-size:16px}}</style>';
  test('a heading-scale deviation re-states font-size / line-height only; colour, radius and background keep their normal weight (hover rules still win)', () => {
    const out = reassertNativeStyle(layer, [{ kind: 'heading-scale' }]);
    assert.match(out, /font-size:18px !important/); assert.match(out, /font-size:16px !important/);
    assert.doesNotMatch(out, /color:rgb\(1, 2, 3\) !important/); assert.doesNotMatch(out, /background-color:rgb\(5, 5, 5\) !important/); assert.doesNotMatch(out, /radius:6px !important/);
  });
  test('a link-colour deviation re-states colour; a radius deviation re-states every radius property', () => {
    assert.match(reassertNativeStyle(layer, [{ kind: 'link-color' }]), /color:rgb\(9, 9, 9\) !important/);
    assert.match(reassertNativeStyle(layer, [{ kind: 'radius' }]), /border-top-left-radius:6px !important/);
  });
  test('a deviation kind with no CSS meaning changes nothing (a repair that changes nothing ends the loop honestly)', () => {
    assert.equal(reassertNativeStyle(layer, [{ kind: 'container-width' }]), layer);
  });
  test('no deviations given keeps the old behaviour (everything re-stated)', () => { assert.match(reassertNativeStyle(layer), /background-color:rgb\(5, 5, 5\) !important/); });
  test('a standard block\'s inline declarations are re-stated for the deviated property only', () => {
    const out = reassertInlineStyle('<p style="color:rgb(1, 1, 1);font-size:17px;margin:0">x</p>', [{ kind: 'body-size' }]);
    assert.match(out, /font-size:17px !important/); assert.doesNotMatch(out, /color:rgb\(1, 1, 1\) !important/); assert.match(out, /margin:0/);
  });
  test('origin decides the repair: native and standard blocks are never class-adopted (adoptSiteClasses strips their inline design)', () => {
    const devs = [{ kind: 'text-color' }];
    assert.deepEqual(repairsFor(devs), ['adoptSiteClasses', 'reassertNativeStyle']);
    assert.deepEqual(repairsFor(devs, { origin: 'native' }), ['reassertNativeStyle']);
    assert.deepEqual(repairsFor(devs, { origin: 'standard' }), ['reassertInlineStyle']);
    const html = '<p style="color:red;font-size:17px" class="x">x</p>';
    assert.equal(applyRepairs(html, repairsFor(devs, { origin: 'standard' }), { vocabulary: ['y'] }, devs).includes('font-size:17px'), true, 'the standard block keeps its own sizes');
  });
  test('every deviation kind that repair can act on has a property map', () => { for (const k of ['font-family', 'text-color', 'link-color', 'heading-scale', 'body-size', 'radius', 'low-contrast']) assert.ok(PROPS_FOR_DEVIATION[k]?.length, k); });
});

describe('native style layer: what a destination template can reach is stated, never left to it', () => {
  const cap = (extra = {}) => ({ 7: { tag: 'section', p: { color: 'rgb(255, 255, 255)', 'border-top-left-radius': '0px', 'border-top-right-radius': '0px', 'border-bottom-right-radius': '0px', 'border-bottom-left-radius': '0px', 'box-shadow': 'none', 'background-color': 'rgba(0, 0, 0, 0)', ...extra } } });
  const cand = { status: 'candidate', wrapper: '<section data-cs="7"><h2>{{HEADING}}</h2></section>', row: null };
  test('four equal radii are one declaration, and a "none" radius / shadow / background survives into the layer', () => {
    const { styled } = applyStyles(cand, 'cta', { desktop: cap(), mobile: cap() });
    assert.match(styled.wrapper, /border-radius:0px/); assert.match(styled.wrapper, /box-shadow:none/); assert.match(styled.wrapper, /background-color:rgba\(0, 0, 0, 0\)/);
    assert.doesNotMatch(styled.wrapper, /border-top-left-radius/);
  });
  test('unequal corners are kept as corners', () => {
    const { styled } = applyStyles(cand, 'cta', { desktop: cap({ 'border-top-left-radius': '12px' }), mobile: cap({ 'border-top-left-radius': '12px' }) });
    assert.match(styled.wrapper, /border-top-left-radius:12px/); assert.doesNotMatch(styled.wrapper, /border-radius:/);
  });
  test('a width-dependent radius travels as a mobile difference', () => {
    const { styled } = applyStyles(cand, 'cta', { desktop: cap({ 'border-top-left-radius': '12px', 'border-top-right-radius': '12px', 'border-bottom-right-radius': '12px', 'border-bottom-left-radius': '12px' }), mobile: cap() });
    assert.match(styled.wrapper, /border-radius:12px/); assert.match(styled.wrapper, /@media\(max-width:767px\)\{[^}]*border-radius:0px/);
  });
});

describe('detection: a prose section is a heading and paragraphs, nothing else', () => {
  const prose = (extra) => `<main><section class="s"><h2>A heading</h2><p>${'Real body copy that keeps going. '.repeat(6)}</p><p>${'More real body copy for the section. '.repeat(4)}</p>${extra}</section></main>`;
  test('baseline: heading + two long paragraphs is a content section', () => { assert.equal(detectSections(prose('')).found['content-section']?.status, 'candidate'); });
  test('a link or button standing on its own makes it a call to action\'s controls, not a prose section (SuperRank: a copy shipped an empty link)', () => {
    const r = detectSections(prose('<div class="btns"><a href="/demo" class="link-arrow">Book a demo</a></div>'));
    assert.equal(r.found['content-section'], undefined); assert.equal(r.reasons['content-section'], 'no-prose-section-on-page');
  });
  test('a link INSIDE a paragraph is ordinary prose and is allowed', () => {
    const html = prose('').replace('Real body copy that keeps going.', 'Real body copy with <a href="/x">a link</a> that keeps going.');
    assert.equal(detectSections(html).found['content-section']?.status, 'candidate');
  });
});

describe('a component is verified only when a copy can stand alone: honest about what it cannot carry', () => {
  const c = { status: 'candidate', wrapper: '<section>{{HEADING}}</section>', row: null };
  const ok = { ok: true }; const stub = (over) => ({ desktop: { ...ok, style: { band: over } }, mobile: { ...ok, style: { band: over } } });
  test('a page-theme backdrop is carried as the component\'s own band', () => {
    const r = componentRecord(c, stub({ bg: 'rgb(13, 13, 13)', image: null, color: 'rgb(255, 255, 255)', padTop: 0, padBottom: 0, tag: 'div', cls: '', mids: [], fromPage: true }));
    assert.equal(r.status, 'verified'); assert.equal(r.band.bg, 'rgb(13, 13, 13)');
    const html = renderComponent('cta', { ...r, wrapper: '<section><h2>{{HEADING}}</h2><p>{{TEXT}}</p><a href="{{LINK_URL}}">{{LINK_TEXT}}</a></section>' }, { heading: 'H', text: 'T', linkText: 'L', linkUrl: '/x' }).html;
    assert.match(html, /^<div[^>]*background-color:rgb\(13, 13, 13\)/);
  });
  test('stale, failed, or incomplete records are never usable, and the reason says which', () => {
    const rec = componentRecord(c, { desktop: ok, mobile: { ok: false, error: 'not portable: its light text reads only on a background image behind it, which a copy cannot carry' } });
    assert.equal(rec.status, 'failed-verification'); assert.match(rec.reason, /not portable/);
    assert.deepEqual(usableComponent(rec), { usable: false, reason: 'failed-verification', detail: rec.reason });
  });
});

describe('resolution: the template\'s own component, else the site library, else none - never another site, and the reason is kept', () => {
  const now = new Date();
  const rec = (over = {}) => ({ status: 'verified', wrapper: '<section>{{HEADING}}</section>', row: null, verifiedAt: now.toISOString(), designFingerprint: null, ...over });
  const rows = { '1|page:/blog/a': { components: { faq: rec({ tag: 'tpl' }), cards: { status: 'failed-verification', reason: 'mobile: did not behave like the original' } } }, [`1|${SITE_LIBRARY_KEY}`]: { components: { cta: rec({ tag: 'lib' }), cards: rec({ tag: 'lib' }) } }, [`2|${SITE_LIBRARY_KEY}`]: { components: { cta: rec({ tag: 'OTHER-SITE' }) } } };
  const query = async (_sql, [site, key]) => ({ rows: rows[`${site}|${key}`] ? [rows[`${site}|${key}`]] : [] });
  test('own first, then library, and a library entry is marked as such', async () => {
    const r = await resolveComponents(1, 'page:/blog/a', ['faq', 'cta', 'cards', 'table'], { query });
    assert.equal(r.components.faq.tag, 'tpl'); assert.equal(r.components.cta.tag, 'lib'); assert.equal(r.components.cta.fromLibrary, true);
    assert.equal(r.components.cards.tag, 'lib', 'a template component that failed verification does not hide a verified one from the library');
    assert.equal(r.components.table, undefined); assert.equal(r.reasons.table.reason, 'missing');
  });
  test('another site\'s library is never read', async () => {
    const r = await resolveComponents(3, 'page:/blog/a', ['cta'], { query });
    assert.equal(r.components.cta, undefined);
  });
  test('when nothing verified exists, the reason from the native record is returned for the report', async () => {
    const q = async (_s, [site, key]) => ({ rows: key === 'page:/blog/a' ? [{ components: { cards: { status: 'failed-verification', reason: 'mobile: x' } } }] : [] });
    const r = await resolveComponents(1, 'page:/blog/a', ['cards'], { query: q });
    assert.equal(r.reasons.cards.reason, 'failed-verification'); assert.equal(r.reasons.cards.detail, 'mobile: x');
  });
});

describe('detection: the title is the heading\'s text, not whatever comes first', () => {
  const card = (n, label, title, desc) => `<a class="c" href="/p/${n}">${label ? `<span>${label}</span>` : ''}<h3>${title}</h3>${desc ? `<p>${desc}</p>` : ''}</a>`;
  const page = (cards) => `<main><section class="g"><h2>Latest posts</h2><div class="grid">${cards.join('')}</div></section></main>`;
  test('title + description: unchanged, title in TITLE and description in TEXT', () => {
    const c = detectGroups(page([card(1, '', 'First post title here', 'A description long enough to be one for card one.'), card(2, '', 'Second post title here', 'A description long enough to be one for card two.')])).found.cards;
    assert.equal(c.status, 'candidate'); assert.match(c.row, /<h3[^>]*>\{\{TITLE\}\}<\/h3>/); assert.match(c.row, /<p[^>]*>\{\{TEXT\}\}<\/p>/);
  });
  test('a date above the heading is NOT the title: the card is refused with the unfillable field named (MOBILISE: the description would have gone into the big heading)', () => {
    const r = detectGroups(page([card(1, 'March 06, 2025', 'First post title here and more', ''), card(2, 'April 11, 2025', 'Second post title here and more', '')]));
    assert.equal(r.found.cards, undefined); assert.match(r.reasons.cards, /^unfillable-field: (March|April)/);
  });
  test('a heading that comes second after a LONG lead-in text is still the title', () => {
    const c = detectGroups(page([card(1, 'A longer lead-in sentence for card one', 'Title one here', ''), card(2, 'A longer lead-in sentence for card two', 'Title two here', '')])).found.cards;
    assert.equal(c.status, 'candidate'); assert.match(c.row, /<h3[^>]*>\{\{TITLE\}\}<\/h3>/);
  });
});

describe('verification content never depends on a page-relative picture', () => {
  test('a card whose original picture is a page-relative path is still verifiable (the probe picture stands in)', () => {
    const v = verificationContent('cards', { row: '<a href="{{URL}}"><img src="{{IMAGE}}">{{TITLE}}</a>', sample: { image: '../../images/blog/b1.jpg' } });
    assert.match(v.items[0].image, /^data:image\//);
  });
  test('an absolute picture of the original is kept', () => {
    assert.equal(verificationContent('cards', { row: '<a><img src="{{IMAGE}}"></a>', sample: { image: 'https://cdn.example/a.jpg' } }).items[0].image, 'https://cdn.example/a.jpg');
  });
});

describe('diagnosis: a faithful copy of a low-contrast client design is held with the reason, never excused', () => {
  test('native low-contrast is not repairable and names the missing evidence', () => {
    const [d] = diagnoseDeviations([{ kind: 'low-contrast' }], { origin: 'native', ownContrast: 2.1 });
    assert.equal(d.repairable, false); assert.match(d.cause, /2\.1:1/); assert.match(d.missingEvidence, /accessible variant/);
  });
});

describe('diagnosis: every deviation gets a cause, and what cannot be repaired names the evidence that is missing', () => {
  test('a style deviation on a native block: the cause is the destination\'s CSS, the evidence is the native component\'s own measured style', () => {
    const [d] = diagnoseDeviations([{ kind: 'heading-scale' }], { origin: 'native', hasOwnStyle: true });
    assert.equal(d.repairable, true); assert.equal(d.action, 'reassertNativeStyle'); assert.deepEqual(d.properties, ['font-size', 'line-height']); assert.match(d.evidence, /native component/);
  });
  test('squeezed text and an outside change are not repairable and say what would be needed', () => {
    const [sq, out] = diagnoseDeviations([{ kind: 'squeezed-text' }, { kind: 'outside-changed' }], { origin: 'native' });
    assert.equal(sq.repairable, false); assert.match(sq.missingEvidence, /fits a column this narrow/);
    assert.equal(out.repairable, false); assert.ok(out.missingEvidence);
    assert.equal(diagnoseDeviations([{ kind: 'something-new' }])[0].repairable, false, 'an unknown deviation is never assumed repairable');
  });
  test('the repair loop only starts for kinds it can act on: every mapped property deviation is repairable by decide.js', () => {
    for (const k of Object.keys(PROPS_FOR_DEVIATION)) assert.ok(REPAIRABLE_KINDS.has(k), `${k} has a repair but decide.js would never start one`);
  });
});
