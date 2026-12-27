import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runQualityGate } from './quality-gate.js';

test('research notes are never judged as written content', async () => {
  const notes = 'Add a <script type="application/ld+json"> tag to the page. {broken </script>';
  const content = { title: 'T', sections: [{ heading: 'H', body: 'A plain body sentence about search.' }], groundingContext: notes };
  const { issues } = await runQualityGate(content, 'direct-answer', null);
  assert.equal(issues.filter((i) => JSON.stringify(i).includes('jsonld')).length, 0);
});
