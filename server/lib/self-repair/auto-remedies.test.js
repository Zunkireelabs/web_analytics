import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { hostOf, domainsCitedByOwnPosts, canUseOwnCover, REMEDY_ACTIONS } from './auto-remedies.js';
import { actOnFindings } from './index.js';

const post = (...urls) => `---\ntitle: x\nsources:\n${urls.map((u) => `  - ${u}`).join('\n')}\n---\nbody`;
const cover = { cover: { style: 'gradient', dir: 'a/b', urlBase: '/a/b' } };

describe('auto remedies', () => {
  test('hostOf', () => { assert.equal(hostOf('https://www.GOV.uk/x'), 'gov.uk'); assert.equal(hostOf('nope'), null); });
  test('only domains two different live posts already cite, never the project\'s own', () => {
    const posts = [post('https://www.gov.uk/a', 'https://own.com/x'), post('https://gov.uk/b', 'https://rare.org/c'), post('https://gov.uk/c')];
    assert.deepEqual(domainsCitedByOwnPosts(posts, { ownDomain: 'https://www.own.com/' }), ['gov.uk']);
  });
  test('a project without its own cover is never switched off images', async () => {
    const query = async (sql) => (/^SELECT/.test(sql) ? { rows: [{ id: 1, url_file_map: { newContentTargets: { 'blog-outline': {} } } }] } : assert.fail('must not write'));
    assert.deepEqual(await REMEDY_ACTIONS['set-blog-featured-image-none'](1, { query }), { applied: false, reason: 'no-own-cover' });
    assert.equal(canUseOwnCover({ url_file_map: { newContentTargets: { 'blog-outline': cover } } }), true);
  });
  test('with its own cover it sets featuredImage none, one key, atomically', async () => {
    const writes = [];
    const query = async (sql, p) => { if (/^SELECT/.test(sql)) return { rows: [{ id: 1, url_file_map: { newContentTargets: { 'blog-outline': { ...cover, featuredImage: 'insights-only' } } } }] }; writes.push(sql); return { rows: [{ id: 1 }] }; };
    const r = await REMEDY_ACTIONS['set-blog-featured-image-none'](1, { query });
    assert.deepEqual(r, { applied: true, key: 'featuredImage', before: 'insights-only', after: 'none' });
    assert.equal(writes.length, 1); assert.match(writes[0], /jsonb_set/); assert.doesNotMatch(writes[0], /SET url_file_map = \$/);
  });
  test('trusted domains: none cited twice -> nothing applied, nothing invented', async () => {
    const query = async () => ({ rows: [{ id: 1, website_domain: 'own.com', url_file_map: { newContentTargets: { 'blog-outline': { dir: 'p' } } } }] });
    const r = await REMEDY_ACTIONS['add-trusted-source-domains'](1, { query, readOwnPosts: async () => [post('https://a.org/x'), post('https://b.org/y')] });
    assert.deepEqual(r, { applied: false, reason: 'no-evidence', postsRead: 2 });
  });
  test('trusted domains: adds only the evidenced ones, keeps the existing list', async () => {
    const writes = [];
    const query = async (sql, p) => { if (/^SELECT/.test(sql)) return { rows: [{ id: 1, website_domain: 'own.com', url_file_map: { newContentTargets: { 'blog-outline': { dir: 'p', trustedSourceDomains: ['x.org'] } } } }] }; writes.push(p); return { rows: [] }; };
    const r = await REMEDY_ACTIONS['add-trusted-source-domains'](1, { query, readOwnPosts: async () => [post('https://gov.uk/a'), post('https://gov.uk/b')] });
    assert.deepEqual(r.added, ['gov.uk']); assert.deepEqual(JSON.parse(writes[0][1]), ['x.org', 'gov.uk']);
  });
  test('actOnFindings runs them only when SELF_REPAIR_ACT=on, and a failed attempt leaves exactly what a person must supply', async () => {
    const f = [{ kind: 'repeated-refusal', subject: 's', proposal: { action: 'add-trusted-source-domains', safe: true } }];
    assert.deepEqual(await actOnFindings(1, f, { env: {}, query: async () => assert.fail('off means off') }), []);
    const updates = [];
    const done = await actOnFindings(1, f, { env: { SELF_REPAIR_ACT: 'on' }, actions: { 'add-trusted-source-domains': async () => ({ applied: false, reason: 'no-evidence' }) }, query: async (sql, p) => { updates.push(p); return { rows: [] }; } });
    assert.equal(done[0].result.applied, false);
    assert.match(updates[0][3], /Needs a person: none of this project's live posts cite a source twice/);
  });
});
