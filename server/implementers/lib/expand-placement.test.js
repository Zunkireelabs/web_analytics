import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { refineMarkerPlacement, placementOffset, classifyBlock, placeInImportedBody, layoutPrintsBodyBelowFooter } from './expand-placement.js';

const M = 'EXPAND';
const marker = '<!-- SEOAI:EXPAND:START --><!-- SEOAI:EXPAND:END -->';
const jsxMarker = '{/* SEOAI:EXPAND:START */}{/* SEOAI:EXPAND:END */}';
const ROLES = ['faq', 'cta'];
const place = (body, file = 'page.njk', m = marker) => refineMarkerPlacement(body + `\n${m}\n`, file, M, ROLES);

// where the marker sits, as the text that comes right after it
const after = (content, m = marker) => content.slice(content.indexOf(m) + m.length).replace(/\s+/g, ' ').trim();

describe('classifyBlock', () => {
  test('recognises faq and cta wording, not ordinary headings', () => {
    assert.equal(classifyBlock('Frequently asked questions', ROLES), 'faq');
    assert.equal(classifyBlock('Get in touch today', ROLES), 'cta');
    assert.equal(classifyBlock('Our visa process', ROLES), null);
  });
  test('only the roles asked about are matched', () => assert.equal(classifyBlock('FAQ', ['cta']), null));
});

describe('markup pages — HTML / templates', () => {
  const page = `<section class="hero"><h1>Study abroad</h1></section>
<section class="content"><h2>Why choose us</h2><p>text</p></section>
<section class="faq-section"><h2>FAQ</h2><details>q</details></section>
<section class="cta-banner"><h2>Get started</h2><a>Apply</a></section>`;

  test('the marker moves above the trailing FAQ and CTA sections', () => {
    const r = place(page);
    assert.equal(r.moved, true);
    assert.match(after(r.content), /^<section class="faq-section">/);
    // and the marker is after the content section
    assert.ok(r.content.indexOf(marker) > r.content.indexOf('Why choose us'));
  });

  test('a page with no trailing FAQ or CTA is left exactly as the engine placed it', () => {
    const plain = '<section><h2>One</h2></section>\n<section><h2>Two</h2></section>';
    const r = place(plain);
    assert.equal(r.moved, false);
    assert.equal(r.reason, 'no-trailing-faq-or-cta');
    assert.equal(r.content, `${plain}\n${marker}\n`);
  });

  test('only the TRAILING run moves it: an FAQ in the middle with content after it is not a boundary', () => {
    const mid = `<section><h2>FAQ</h2></section>\n<section><h2>More detail</h2></section>`;
    assert.equal(place(mid).moved, false);
  });

  test('an FAQ accordion NESTED in the content section is part of that section, not a trailing one', () => {
    const nested = `<section class="content"><h2>Details</h2><div class="faq-list"><details>q</details></div></section>`;
    assert.equal(place(nested).moved, false);
  });

  test('a div/class match counts as a block when it is positively an faq', () => {
    const divs = `<section><h2>Details</h2></section>\n<div class="faq-block"><h2>Questions</h2></div>`;
    const r = place(divs);
    assert.equal(r.moved, true);
    assert.match(after(r.content), /^<div class="faq-block">/);
  });

  test('a marker that already holds published content is never moved', () => {
    const body = `${page}\n${marker.replace(/(START\s*-->)/, '$1<p>Published</p>')}\n`;
    const r = refineMarkerPlacement(body, 'page.njk', M, ROLES, { markerWasPresent: true });
    assert.deepEqual([r.moved, r.reason, r.content], [false, 'marker-already-on-page', body]);
  });

  test('removal and reinsertion are symmetric — no blank-line drift on repeat', () => {
    const once = place(page);
    const twice = refineMarkerPlacement(once.content, 'page.njk', M, ROLES);
    // a marker now sits before the FAQ already, so a second pass finds no
    // trailing run AFTER it and leaves it alone
    assert.equal(twice.content, once.content);
  });

  test('no marker in the text is reported, not thrown', () => {
    assert.equal(refineMarkerPlacement('<section></section>', 'a.njk', M, ROLES).reason, 'marker-not-found');
  });

  test('no roles means nothing to do', () => {
    assert.equal(refineMarkerPlacement(`${page}\n${marker}\n`, 'a.njk', M, []).moved, false);
  });
});

describe('JSX pages', () => {
  const jsx = `export default function P() {
  return (
    <main>
      <section><h2>About the course</h2></section>
      <Faq items={faqs} />
      <CTA title="Apply" />
    </main>
  );
}`;
  test('component-tag FAQ and CTA are recognised and the marker goes above them', () => {
    // The engine puts the marker before </main>; reproduce that.
    const withMarker = jsx.replace('    </main>', `      ${jsxMarker}\n    </main>`);
    const r = refineMarkerPlacement(withMarker, 'page.tsx', M, ROLES);
    assert.equal(r.moved, true);
    assert.match(after(r.content, jsxMarker), /^<Faq /);
  });
});

describe('markdown pages', () => {
  const md = `Intro paragraph.\n\n## Eligibility\n\nText.\n\n## Frequently asked questions\n\nQ\n\n## Get in touch\n\nCall us.`;
  test('the marker moves above the trailing FAQ and CTA headings', () => {
    const r = place(md, 'page.md');
    assert.equal(r.moved, true);
    assert.match(after(r.content), /^## Frequently asked questions/);
  });
  test('a markdown page that ends on ordinary content is untouched', () => {
    assert.equal(place('## One\n\ntext\n\n## Two\n\nmore', 'page.md').moved, false);
  });
});

describe('placementOffset — safety', () => {
  test('a block that still encloses the marker position is never used as an anchor', () => {
    // <section> opened and not closed before the marker: the marker is INSIDE it.
    const text = '<section class="faq"><h2>FAQ</h2><p>x';
    assert.equal(placementOffset(text, text.length, { roles: ROLES }), null);
  });
  test('an FAQ at the very start of the file is not a trailing run to hop above', () => {
    const text = '<section class="faq"><h2>FAQ</h2></section>';
    assert.equal(placementOffset(text, text.length, { roles: ROLES }), null);
  });
});

describe('a main page: above the FAQ even when other sections follow it (owner, 2026-12-27)', () => {
  const sec = (h) => `<section><h2>${h}</h2><p>t</p></section>`;
  const main = (body, file = 'page.njk', m = marker) => refineMarkerPlacement(`${body}\n${m}\n`, file, M, ROLES, { aboveFaq: true });
  test('FAQ, then testimonials, then a closing banner', () => {
    const body = [sec('Intro'), sec('FAQ'), sec('What clients say'), sec('Get started')].join('\n');
    assert.match(after(main(body).content), /^<section><h2>FAQ/);
    assert.match(after(place(body).content), /^<section><h2>Get started/, 'an article keeps its own rule');
  });
  test('a FAQ page (it opens with its questions) is not given content on top', () => {
    assert.equal(main([sec('FAQ'), sec('More')].join('\n')).moved, false);
  });
  test('goes outside the condition, the label and our own FAQ region around the FAQ', () => {
    for (const [open, close, file, m] of [
      ['{% if faqs %}', '{% endif %}', 'p.njk', marker],
      ['<!-- FAQ -->\n{% if faqs.length %}', '{% endif %}', 'p.njk', marker],
      ['<!-- SEOAI:FAQ:START -->', '<!-- SEOAI:FAQ:END -->', 'p.njk', marker],
      ['{faqs.length > 0 && (', ')}', 'p.tsx', jsxMarker],
    ]) {
      const out = main(`${sec('Intro')}\n${open}\n${sec('FAQ')}\n${close}\n${sec('Stories')}`, file, m).content;
      assert.ok(after(out, m).startsWith(open.split('\n')[0]), out);
    }
  });
  test('one branch of an expression has no place beside it: left alone', () => {
    assert.equal(main(`${sec('Intro')}\n{% if a %}x{% else %}\n${sec('FAQ')}{% endif %}\n${sec('Stories')}`).moved, false);
  });
  test('a body kept in its own file gets the marker above its FAQ; one with no FAQ or call to action gets none', () => {
    assert.match(after(placeInImportedBody([sec('Intro'), sec('FAQ'), sec('Stories')].join('\n'), M)), /^<section><h2>FAQ/);
    assert.equal(placeInImportedBody([sec('Intro'), sec('Stories')].join('\n'), M), null);
    const has = `${sec('Intro')}${marker}`;
    assert.equal(placeInImportedBody(has, M), has);
  });
  test('a layout that prints the body under its footer is recognised, one that prints it under the FAQ but above the footer is not', () => {
    assert.equal(layoutPrintsBodyBelowFooter(`${sec('FAQ')}{% include "_footer-v2.njk" %}{{ content | safe }}`), true);
    assert.equal(layoutPrintsBodyBelowFooter(`<!-- <footer> -->${sec('FAQ')}{{ content | safe }}{% include "_footer-v2.njk" %}`), false);
  });
});
