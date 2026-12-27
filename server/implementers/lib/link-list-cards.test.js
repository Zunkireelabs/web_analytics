import test from 'node:test';
import assert from 'node:assert/strict';
import { upgradeLinkLists } from './link-list-cards.js';

const wrap = (inner) => `Text\n\n<!-- SEOAI:INTERNALLINKS:START -->${inner}<!-- SEOAI:INTERNALLINKS:END -->\n`;
const list = wrap('<ul><li><a href="https://x.test/blog/agency-resourcing/">one</a></li><li><a href="https://x.test/blog/agency-resourcing/">two</a></li></ul>');
const templates = { relatedGuidesCard: { card: '<a href="{{URL}}"><h3>{{TITLE}}</h3></a>', section: '<section>\n\n<div>{{CARDS}}</div></section>' } };
const at = { pageUrl: 'https://x.test/blog/a/', fit: async (_u, own) => ({ ok: true, templates: own }) };
const enrich = async (_s, links) => links.map((l) => ({ ...l, meta: { title: 'Agency resourcing' } }));

test('a shipped plain list becomes one card per target, once', async () => {
  const out = await upgradeLinkLists({ id: 1 }, list, { templates, enrich, ...at });
  assert.match(out, /<h3>Agency resourcing<\/h3>/);
  assert.equal(out.match(/<h3>/g).length, 1);
  assert.doesNotMatch(out, /<ul|<section>\n\n/);
  assert.equal(await upgradeLinkLists({ id: 1 }, out, { templates, enrich, ...at }), out);
});

test('left alone when the file\'s page is unknown or unreadable; the page\'s own look is used when the card has no styles there', async () => {
  assert.equal(await upgradeLinkLists({ id: 1 }, list, { templates, enrich }), list);
  assert.equal(await upgradeLinkLists({ id: 1 }, list, { templates, enrich, ...at, fit: async () => ({ ok: false }) }), list);
  const out = await upgradeLinkLists({ id: 1 }, list, { templates, enrich, ...at, fit: async () => ({ ok: true, templates: { relatedGuidesStandard: { h2Size: '24px' } } }) });
  assert.match(out, /data-seoai-standard-card/);
});

test('left alone when a title cannot be read or no card design exists', async () => {
  assert.equal(await upgradeLinkLists({ id: 1 }, list, { templates, enrich: async (_s, l) => l, ...at }), list);
  assert.equal(await upgradeLinkLists({ id: 1 }, list, { enrich, live: async () => null }), list);
});

test('a blog post takes the links in related:', async () => {
  const post = `---\ntitle: A\n---\n${list}`;
  const out = await upgradeLinkLists({ id: 1 }, post, { usesRelated: true });
  assert.match(out, /related: \["\/blog\/agency-resourcing\/"\]/);
  assert.match(out, /INTERNALLINKS:START --><!-- SEOAI:INTERNALLINKS:END/);
});
