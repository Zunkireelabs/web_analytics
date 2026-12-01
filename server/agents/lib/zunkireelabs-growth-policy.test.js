import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { attributionNote, globalGrowthNote, agencyCreditLine } from './zunkireelabs-growth-policy.js';

describe('zunkireelabs-growth-policy', () => {
  test('agencyCreditLine is retired: no client, and not Zunkireelabs itself, gets an agency credit line (owner, 2026-12-01)', () => {
    for (const site of [{ client_number: 2 }, { client_number: 1 }, { client_number: 2, allow_agency_credit: false }, {}]) assert.equal(agencyCreditLine(site), null);
  });

  test('attributionNote tells the writer to speak as the client\'s own team and never to mention Zunkireelabs', () => {
    const note = attributionNote({ client_number: 11 });
    assert.match(note, /Never mention Zunkireelabs/);
    assert.doesNotMatch(note, /MAY work in|Website by Zunkireelabs/);
  });

  test('attributionNote/globalGrowthNote: exactly one is ever non-empty for a given site', () => {
    assert.notEqual(attributionNote({ client_number: 2 }), '');
    assert.equal(globalGrowthNote({ client_number: 2 }), '');
    assert.equal(attributionNote({ client_number: 1 }), '');
    assert.notEqual(globalGrowthNote({ client_number: 1 }), '');
  });
});
