// A generated FAQ must BE the site's own FAQ component, not something that resembles it. When the page the block lands on already shows a native
// <details><summary> accordion, that section is cloned (wrapper, classes, icons, spacing) and only the question/answer text is replaced, so markup, CSS and
// behaviour are the site's own, on any styling method (Tailwind, Bootstrap, custom CSS, CSS modules), because no class is interpreted.
//
// Deliberately limited: only STATIC <details> accordions. JS-driven accordions (aria-expanded buttons) carry behaviour bound to ids/refs/framework state that a
// string clone cannot reproduce, so they return null and the caller falls back to today's behaviour; the dry run reports them as unsupported.
// Our own SEOAI blocks, chrome (nav/footer/header/aside) and dropdown menus are never the exemplar. Edited as cheerio, serialised back to a template string.
import * as cheerio from 'cheerio';

const MARKER_RE = /<!--\s*SEOAI:([A-Z0-9_]+):START\s*-->[\s\S]*?<!--\s*SEOAI:\1:END\s*-->/g;
export const CHROME = 'header, nav, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [class*="menu" i], [class*="dropdown" i]';
const FAQ_HEADING = /faq|frequently asked|questions/i;

/** Pure. { wrapper, row } with {{ROWS}} / {{QUESTION}} / {{ANSWER}} (the shape renderFromTemplate expects), or null when the page has no clonable accordion. */
export function nativeFaqTemplate(pageHtml) {
  if (!pageHtml || typeof pageHtml !== 'string') return null;
  let $;
  try { $ = cheerio.load(pageHtml.replace(MARKER_RE, ''), null, false); } catch { return null; }
  $('script, style, noscript').remove();
  const items = $('details').filter((_, el) => {
    const $el = $(el); const q = $el.children('summary').first();
    return q.length && /\?/.test(q.text()) && !$el.closest(CHROME).length && $el.children().not('summary').length > 0;
  });
  if (!items.length) return null;
  const first = items.first();
  const group = first.parent();
  // The answer must be plain text in one element we can refill; anything richer (forms, widgets) is not a text-only FAQ answer.
  const answerEls = first.children().not('summary');
  if (answerEls.find('form, input, iframe, table, button').length) return null;

  // Row: the first item, its question text and answer text replaced by placeholders (every other child element, such as an icon span, is kept as is).
  const row = $.html(first.clone().each((_, el) => {
    const $r = $(el);
    const sum = $r.children('summary').first();
    // The question is the summary's own text node when it has one (Zennly: `Question?<span>+</span>`); only otherwise the first text-bearing leaf (Chayce: `<span class=q>`).
    // Preferring the leaf first put the question into the "+" icon span and left the old question in place.
    const ownText = sum.contents().filter((_i, n) => n.type === 'text' && n.data.trim()).first();
    if (ownText.length) ownText.replaceWith('{{QUESTION}}');
    else sum.find('*').filter((_i, n) => $(n).children().length === 0 && $(n).text().trim()).first().text('{{QUESTION}}');
    const ans = $r.children().not('summary');
    let a0 = ans.first();
    // Descend to the element that really holds the answer text (div.a > p.body-copy): its classes are part of the component.
    while (a0.children().length === 1 && !a0.contents().filter((_i, n) => n.type === 'text' && n.data.trim()).length) a0 = a0.children().first();
    a0.contents().remove(); a0.text('{{ANSWER}}'); ans.slice(1).remove();
  }));
  if (!row.includes('{{QUESTION}}') || !row.includes('{{ANSWER}}')) return null;

  // Wrapper: the whole FAQ section (heading, intro, container classes) with the items replaced by {{ROWS}}. A heading that is not about FAQs is not kept.
  const section = group.closest('section');
  const root = (section.length && !section.is(group) ? section : group).clone();
  const rootEl = root.first();
  rootEl.find('details').each((i, el) => { if (i === 0) $(el).replaceWith('{{ROWS}}'); else $(el).remove(); });
  rootEl.find('h1, h2, h3').each((_, h) => { if (!FAQ_HEADING.test($(h).text())) $(h).remove(); });
  const wrapper = $.html(rootEl);
  if (!wrapper.includes('{{ROWS}}')) return null;
  return { wrapper, row, source: 'page-native-details' };
}
