// All six clients through the shipped roster and every per-site policy reader: each rule lands on its own client only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRoster, rosterProblems, planClient } from './client-roster.js';
import { ownerRulesFor, gateModeFor, blogGapDaysFor } from './site-policy.js';
import { isNotificationSuppressed } from './notification-suppression.js';

const NAMES = { 1: 'Zunkiree', 8862: 'Admizz', 8864: 'Chayce', 8871: 'SuperRank', 8872: 'Zennly', 8874: 'MOBILISE' };
const roster = loadRoster();
// Each client starts with a different, person-made url_file_map; the roster is applied on top of it.
const sites = Object.fromEntries(roster.clients.map((c) => {
  const current = { siteRoot: { marker: c.name }, renderCapabilities: c.siteId === 8864 ? { generator: 'astro' } : undefined };
  const { next } = planClient(c, current);
  return [c.siteId, { id: c.siteId, url_file_map: next || current }];
}));

test('the roster is exactly the six clients and is valid', () => {
  assert.deepEqual(rosterProblems(roster), []);
  assert.deepEqual(roster.clients.map((c) => [c.siteId, c.name]), Object.entries(NAMES).map(([id, n]) => [Number(id), n]));
});

test('keepLoadMore belongs to Admizz alone; stagingOnly to MOBILISE alone', () => {
  for (const [id, s] of Object.entries(sites)) {
    const r = ownerRulesFor(s);
    assert.equal(r.keepLoadMore, Number(id) === 8862, `keepLoadMore for ${NAMES[id]}`);
    assert.equal(r.stagingOnly, Number(id) === 8874, `stagingOnly for ${NAMES[id]}`);
  }
});

test('notifications are suppressed for MOBILISE only, by id or by row', () => {
  for (const id of Object.keys(NAMES)) {
    assert.equal(isNotificationSuppressed(Number(id), {}), Number(id) === 8874, NAMES[id]);
    assert.equal(isNotificationSuppressed(sites[id], {}), Number(id) === 8874, NAMES[id]);
  }
});

test('no client gets a gate-mode or schedule override from the roster; fallbacks stand for all six', () => {
  for (const s of Object.values(sites)) {
    assert.equal(gateModeFor(s, 'designProtection', 'log'), 'log');
    assert.equal(gateModeFor(s, 'designGate', 'enforce'), 'enforce');
    assert.equal(blogGapDaysFor(s, 3), 3);
  }
});

test('the roster touches only its own keys: the person-made siteRoot marker survives; a person-set generator is not overwritten', () => {
  for (const [id, s] of Object.entries(sites)) assert.equal(s.url_file_map.siteRoot.marker, NAMES[id]);
  assert.equal(sites[8872].url_file_map.renderCapabilities.generator, 'nextjs');
  assert.equal(sites[8864].url_file_map.renderCapabilities.generator, 'astro');
  for (const id of [1, 8862, 8871, 8874]) assert.equal(sites[id].url_file_map.renderCapabilities?.generator, undefined);
});

test('applying the roster twice changes nothing (idempotent)', () => {
  for (const c of roster.clients) assert.equal(planClient(c, sites[c.siteId].url_file_map).next, null, NAMES[c.siteId]);
});

test('audiences exist for Zennly only; its prompt note names both readers and no other client gets one', async () => {
  const { audienceNoteFor, audienceForPath } = await import('./site-policy.js');
  for (const [id, s] of Object.entries(sites)) assert.equal(audienceNoteFor(s) !== '', Number(id) === 8872, NAMES[id]);
  assert.equal(audienceForPath(sites[8872], '/businesses/blog/x').id, 'business');
  assert.equal(audienceForPath(sites[8872], '/business/blog/x').id, 'marketplace'); // the old, wrong prefix is not the business section
  assert.equal(audienceForPath(sites[8872], '/blog/x').id, 'marketplace');
  assert.equal(audienceForPath(sites[8874], '/business'), null);
});
