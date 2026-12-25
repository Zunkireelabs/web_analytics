import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// The rule end to end with the database and GitHub replaced: site 1's rules forbid naming competitors, site 2 has no rules file.
const real = await import('./site-style-rules.js');
const read = await import('../../store/read.js');
const profiles = await import('../../store/competitor-profiles.js');
mock.module('../../store/read.js', { namedExports: { ...read, getSiteById: async (id) => ({ id, name: 'Admizz Education', website_domain: 'admizzeducation.com' }) } });
mock.module('../../store/competitor-profiles.js', { namedExports: { ...profiles, listAllCompetitorDomains: async () => [{ domain: 'idp.com', excluded_reason: null }] } });
mock.module('./site-style-rules.js', { namedExports: { ...real, loadSiteStyleRules: async (site) => (site.id === 1 ? real.parseStyleRules('Never make claims about named competitors.') : null) } });
const { withCompetitorContext } = await import('../../agents/lib/competitor-policy.js');
const { findCompetitorProminenceIssues } = await import('./competitor-prominence.js');
const draft = { title: 'Admizz Education guide', sections: [{ heading: 'Help', body: 'Admizz Education helps you. Admizz Education is not a large agency like IDP.' }] };

test('the prompt forbids names for that client and still allows them for others', async () => {
  const banned = await withCompetitorContext('SYS', 'blog-outline', 1);
  assert.match(banned, /Never name, link to or describe/);
  assert.doesNotMatch(banned, /You MAY name/);
  assert.match(await withCompetitorContext('SYS', 'blog-outline', 2), /You MAY name/);
});
test('a named competitor is blocked with a correction for that client only, and only for writers of new prose', async () => {
  const { issues } = await findCompetitorProminenceIssues(draft, 1, 'blog-outline');
  assert.equal(issues[0].patternId, 'competitor-named');
  assert.match(issues[0].correction, /IDP/);
  assert.notEqual(issues[0].blocking, false);
  assert.deepEqual((await findCompetitorProminenceIssues(draft, 2, 'blog-outline')).issues, []);
  assert.deepEqual((await findCompetitorProminenceIssues(draft, 1, 'alt-text')).issues, []);
});
