import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildMergeValues, standaloneComponent, standardRelatedLinks, storedExpandedSections } from './marker-merge.js';
import { standardComponent, resolveComponent, styleFromTokens } from '../../lib/design-protection/standard-component.js';
import { detectGroups, detectSections, detectTable } from '../../lib/design-protection/component-detect.js';

const T = { desktop: { p: { fontSize: 18, family: 'georgia', color: 'rgb(20, 20, 20)', fontWeight: '400', lineHeightRatio: 1.6 }, h2: { fontSize: 34, family: 'georgia', color: 'rgb(0, 0, 0)', fontWeight: '700', lineHeightRatio: 1.2 }, link: { color: 'rgb(180, 0, 30)' }, radii: [8], containerWidth: 720 },
  mobile: { p: { fontSize: 16 }, h2: { fontSize: 26 } } };
const TABLE = { headers: ['Plan', 'Price'], rows: [['Basic', '$10'], ['Pro', '$30']] };
const CTA = { heading: 'Ready to book', text: 'Tell us the date.', linkText: 'Get a quote', linkUrl: '/contact' };

describe('standard component: universal structure, this client\'s look', () => {
  test('no usable tokens -> no standard component (a look is never invented)', () => {
    for (const k of ['faq', 'cards', 'related-links', 'table', 'cta', 'content-section']) assert.equal(standardComponent(k, null), null);
    assert.equal(standardComponent('table', { desktop: {} }), null);
    assert.equal(standardComponent('nonsense', T), null);
  });
  test('sizes are exactly the client\'s mobile value at 390px and desktop value at 1440px', () => {
    const st = styleFromTokens(T);
    assert.match(st.p, /font-size:clamp\(16px,calc\(16px \+ 2 \* \(100vw - 390px\) \/ 1050\),18px\)/);
    assert.match(st.h2, /font-size:clamp\(26px/);
    assert.match(st.p, /font-family:georgia/); assert.match(st.link, /rgb\(180, 0, 30\)/);
  });
  test('the client\'s own component always wins over the standard one', () => {
    const own = { wrapper: '<div class="mine">{{ROWS}}</div>', row: '<p>{{TITLE}}</p>' };
    assert.deepEqual(resolveComponent('cards', own, T), { rec: own, via: 'native' });
    assert.equal(resolveComponent('cards', null, T).via, 'standard');
    assert.equal(resolveComponent('cards', null, null), null);
  });
});

describe('standalone paths: a table and a CTA need no prose section or other component', () => {
  test('table alone: standard when the site has none, native when it has one', () => {
    const std = standaloneComponent('table', TABLE, {}, T);
    assert.ok(std.ok); assert.equal(std.via, 'standard'); assert.match(std.html, /<table/); assert.match(std.html, /overflow-x:auto/); assert.match(std.html, /Basic/);
    const own = { wrapper: '<table class="mine"><thead><tr>{{HEAD}}</tr></thead><tbody>{{ROWS}}</tbody></table>', row: '<tr>{{CELLS}}</tr>', cells: { head: ['<th>{{CELL}}</th>', '<th>{{CELL}}</th>'], body: ['<td>{{CELL}}</td>', '<td>{{CELL}}</td>'] } };
    const nat = standaloneComponent('table', TABLE, { table: own }, T);
    assert.equal(nat.via, 'native'); assert.match(nat.html, /class="mine"/); assert.doesNotMatch(nat.html, /clamp/);
  });
  test('CTA alone, and a draft the component cannot carry says why instead of inventing', () => {
    const r = standaloneComponent('cta', CTA, {}, T); assert.ok(r.ok); assert.match(r.html, /href="\/contact"/);
    const bad = standaloneComponent('cta', { ...CTA, linkUrl: 'javascript:alert(1)' }, {}, T); assert.equal(bad.ok, false); assert.equal(bad.reason, 'component-unfillable');
  });
  test('no stored component and no reliable tokens: it stops and says so (a look is never invented)', () => {
    assert.equal(standaloneComponent('cta', CTA, {}, null).reason, 'no-reliable-tokens');
    assert.equal(standaloneComponent('cta', CTA, {}, { desktop: {} }).reason, 'no-reliable-tokens');
  });
  test('strict mode does NOT block a missing component; it blocks only a generic look beside an existing one', () => {
    const prev = process.env.DESIGN_NATIVE_STRICT; process.env.DESIGN_NATIVE_STRICT = 'on';
    try {
      assert.ok(buildMergeValues('cta', CTA, 'visible', {}, null, { designTokens: T }).ok, 'no CTA of its own -> standard');
      assert.equal(buildMergeValues('cta', CTA, 'visible', {}, null, {}).reason, 'no-reliable-tokens');
      const bare = [{ targetUrl: '/moving-checklist', anchorText: 'Moving checklist' }];
      assert.ok(buildMergeValues('internal-links', { suggestions: bare }, 'visible', {}, null, { designTokens: T }).ok, 'no related-links of its own -> standard');
      const broken = { 'related-links': { wrapper: '<ul>{{ROWS}}</ul>', row: '<li><a href="{{URL}}">{{TITLE}}</a><span>{{TEXT}}</span></li>' } }; // needs a description the draft lacks
      const r = buildMergeValues('internal-links', { suggestions: bare }, 'visible', {}, null, { storedComponents: broken, designTokens: T });
      assert.equal(r.ok, false); assert.equal(r.reason, 'native-component-unfillable', 'the site\'s own exists but cannot carry it: stop, never a generic one in its place');
      const sec = buildMergeValues('expand-content', { sections: [{ heading: 'H', body: 'Plain words.' }] }, 'visible', {}, null, { designTokens: T });
      assert.ok(sec.ok, sec.error); assert.match(sec.values.expandedContent, /clamp\(/);
      assert.equal(buildMergeValues('expand-content', { sections: [{ heading: 'H', body: 'Plain words.' }] }, 'visible', {}, null, {}).reason, 'no-reliable-tokens');
    } finally { if (prev === undefined) delete process.env.DESIGN_NATIVE_STRICT; else process.env.DESIGN_NATIVE_STRICT = prev; }
  });
  test('buildMergeValues has a path for each, with the guard and a note a person sees', () => {
    for (const [type, content] of [['table', TABLE], ['cta', CTA]]) {
      const r = buildMergeValues(type, content, 'visible', {}, null, { designTokens: T });
      assert.ok(r.ok, r.error); assert.ok(r.values[type]); assert.match(r.notes[0], /standard/);
    }
    assert.equal(buildMergeValues('table', TABLE, 'schema-only', {}, null, { designTokens: T }).ok, false);
  });
  test('expand-content: a table is built even though the site shows no table of its own (standard), next to the site\'s own prose section', () => {
    const sec = { wrapper: '<section class="mine"><h2>{{HEADING}}</h2>{{BODY}}</section>', row: '<p>{{TEXT}}</p>' };
    const r = storedExpandedSections([{ heading: 'Costs', body: 'Plain words only.', table: [{ plan: 'Basic', price: '$10' }] }], { 'content-section': sec }, T);
    assert.ok(r.ok, r.reason); assert.match(r.html, /class="mine"/); assert.match(r.html, /<table/);
    assert.equal(storedExpandedSections([{ heading: 'Costs', body: 'Words.', table: [{ plan: 'a', price: 'b' }] }], { 'content-section': sec }, null).ok, false);
  });
  test('internal links: cards with descriptions, plain related links without', () => {
    const withText = standardRelatedLinks([{ targetUrl: '/a', anchorText: 'A', meta: { title: 'Guide A', description: 'About A' } }], T);
    assert.equal(withText.kind, 'cards');
    assert.equal(standardRelatedLinks([{ targetUrl: '/a', anchorText: 'A' }], T).kind, 'related-links');
    assert.equal(standardRelatedLinks([{ targetUrl: '/a', anchorText: 'A' }], null), null);
  });
});

describe('selection: the right existing example is chosen, not the first', () => {
  const para = '<p>' + 'Words of real copy that make a paragraph. '.repeat(10) + '</p>';
  test('table: the real data table inside main beats an earlier layout table outside it', () => {
    const html = `<body><div><table class="junk"><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr><tr><td>e</td><td>f</td></tr></table></div>
      <main><table class="real"><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>A</td><td>1</td></tr><tr><td>B</td><td>2</td></tr><tr><td>C</td><td>3</td></tr></tbody></table></main></body>`;
    assert.match(detectTable(html).wrapper, /class="real"/);
  });
  test('CTA: the one that says so and closes the page beats an earlier short section', () => {
    const sec = (cls, h, linkText) => `<section class="${cls}"><h2>${h}</h2><p>Short text here.</p><a href="/c">${linkText}</a></section>`;
    const html = `<body><main>${sec('teaser', 'A teaser', 'Read more about the long and winding story of it')}${para}${sec('final-cta', 'Book now', 'Book')}</main></body>`;
    assert.match(detectSections(html).found.cta.wrapper, /final-cta/);
  });
  test('related links: a wrapper div carrying the heading is the component, and it beats a heading-less strip', () => {
    const html = `<body><main>${para}<div class="related"><h2>Related guides</h2><ul class="rg"><li><a href="/1">Guide one</a></li><li><a href="/2">Guide two</a></li></ul></div></main></body>`;
    const w = detectGroups(html).found['related-links'];
    assert.ok(w, 'found'); assert.match(w.wrapper, /class="related"/); assert.match(w.wrapper, /\{\{HEADING\}\}/); assert.match(w.wrapper, /\{\{ROWS\}\}/);
  });
});

describe('own markers: each stands alone and nothing else on the page changes', () => {
  test('deriveMergeValueKey and the default marker map know table and cta', async () => {
    const { deriveMergeValueKey } = await import('./marker-merge.js'); const { MARKER_FIELD_BY_ACTION_TYPE } = await import('./url-file-map.js');
    assert.equal(deriveMergeValueKey('table'), 'table'); assert.equal(deriveMergeValueKey('cta'), 'cta');
    assert.equal(MARKER_FIELD_BY_ACTION_TYPE.table, 'table'); assert.equal(MARKER_FIELD_BY_ACTION_TYPE.cta, 'cta');
  });
  test('splicing a table into <!-- SEOAI:TABLE --> leaves the CTA marker and every other byte untouched, and vice versa', async () => {
    const { spliceMarkers } = await import('./marker-merge.js');
    const page = '<main><h1>Prices</h1><p>Intro text stays.</p>\n<!-- SEOAI:TABLE:START --><!-- SEOAI:TABLE:END -->\n<p>Middle text stays.</p>\n<!-- SEOAI:CTA:START --><!-- SEOAI:CTA:END -->\n<p>Outro stays.</p></main>';
    const t = buildMergeValues('table', TABLE, 'visible', {}, null, { designTokens: T }).values;
    const a = spliceMarkers(page, { table: 'TABLE' }, t);
    assert.ok(a.ok, JSON.stringify(a).slice(0, 200));
    const afterTable = a.newContent;
    assert.match(afterTable, /<table/); assert.match(afterTable, /SEOAI:CTA:START --><!-- SEOAI:CTA:END/);
    for (const keep of ['Intro text stays.', 'Middle text stays.', 'Outro stays.', '<h1>Prices</h1>']) assert.ok(afterTable.includes(keep), keep);
    const c = buildMergeValues('cta', CTA, 'visible', {}, null, { designTokens: T }).values;
    const b = spliceMarkers(afterTable, { cta: 'CTA' }, c); const both = b.newContent;
    assert.match(both, /Get a quote/); assert.match(both, /<table/);
  });
});
