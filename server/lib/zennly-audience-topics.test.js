import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveAudience } from './audience-fit.js';

const { clients } = JSON.parse(readFileSync(new URL('../config/client-roster.json', import.meta.url)));
const policy = (Array.isArray(clients) ? clients.find((c) => (c.siteId ?? c.id) === 8872) : clients['8872']).sitePolicy;
const read = (text) => resolveAudience({ url_file_map: { sitePolicy: policy } }, { text });

test('Zennly: software topics turned away on 2026-12-23 as "for nobody" are read as business topics', () => {
  for (const t of ['Which salon management system lets clients book appointments online?', 'best management system for a hair salon', 'Who offers good salon software for businesses in South Asia?',
    'salon management software with online booking for the US', "what's the best software for managing a multi-location salon chain in the United States?",
    "What's the best multi-location scheduling software for a growing chain of salons?", 'easy-to-use software to manage a lash and brow studio', 'Best beauty salon management system with billing and staff scheduling']) {
    assert.equal(read(t).audience?.id, 'business', t);
  }
});
test('Zennly: a customer topic stays a marketplace topic, and an unclear one is still held', () => {
  for (const t of ['find a salon near me', 'thai massage near me booking', 'facial cost near me', 'brow professional near me']) assert.equal(read(t).audience?.id, 'marketplace', t);
  assert.equal(read('spa money').status, 'unresolved');
});
