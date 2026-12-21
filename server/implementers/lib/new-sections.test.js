import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSectionsOnly } from './marker-merge.js';

test('a section whose heading the page already has is dropped; our own earlier block does not count', () => {
  const file = '## When Headless Is the Right Choice\n<h2 class="x">Cost <em>over</em> time</h2>\n<!-- SEOAI:EXPANDEDCONTENT:START -->\n## Team needs\n<!-- SEOAI:EXPANDEDCONTENT:END -->';
  const out = newSectionsOnly(file, [{ heading: 'When headless is the right choice?' }, { heading: 'Cost over time' }, { heading: 'Team needs' }]);
  assert.deepEqual(out.map((s) => s.heading), ['Team needs']);
});
