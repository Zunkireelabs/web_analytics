import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardImage } from './target-meta.js';

test('a card for a page with only the site share picture gets that site\'s gradient, never another tenant\'s', () => {
  const own = { website_domain: 'zunkireelabs.com' };
  const og = 'https://zunkireelabs.com/assets/images/og-image.png';
  assert.match(cardImage(own, og, '/blog/a/'), /^data:image\/svg\+xml,/);
  assert.equal(cardImage(own, '/assets/images/blog/a.svg', '/blog/a/'), '/assets/images/blog/a.svg');
  assert.equal(cardImage({ website_domain: 'other.example' }, og, '/blog/a/'), null);
});
