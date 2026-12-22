import test from 'node:test';
import assert from 'node:assert/strict';
import { addRelated, relatedEntries } from './related-front-matter.js';

test('targets join the related list, once, whatever form it had', () => {
  const block = '---\ntitle: A\nrelated:\n  - /blog/one/\ntags: x\n---\nBody';
  const out = addRelated(block, ['https://s.test/blog/two/', 'https://s.test/blog/one/']);
  assert.equal(out, '---\ntitle: A\nrelated: ["/blog/one/", "/blog/two/"]\ntags: x\n---\nBody');
  assert.deepEqual(relatedEntries(out), ['/blog/one/', '/blog/two/']);
  assert.equal(addRelated('---\ntitle: A\n---\nB', ['/blog/two/']), '---\ntitle: A\nrelated: ["/blog/two/"]\n---\nB');
  assert.equal(addRelated('no front matter', ['/x/']), null);
  assert.equal(relatedEntries('---\ntitle: A\n---\n'), null);
});
