import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alreadyLinkedPaths, pathKey } from './internal-links.js';

test('a link the page already has is recognised however it is spelled', () => {
  const have = alreadyLinkedPaths(['/blog/a/', { href: 'https://s.example/Services' }, '', null]);
  assert.equal(have.has(pathKey('https://s.example/blog/a')), true);
  assert.equal(have.has(pathKey('https://other.example/services/')), true);
  assert.equal(have.has(pathKey('https://s.example/blog/b/')), false);
});
