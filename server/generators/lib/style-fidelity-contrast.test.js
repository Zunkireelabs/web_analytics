import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeStyleFidelity, repairStyleIssues, STYLE_REPAIRABLE } from './style-fidelity-gate.js';

const facts = { injected: 'marker', pairs: [], pageSizes: [], pageColours: [], pageBackgrounds: [] };

test('text that cannot be read on its background is refused, whatever else matches', () => {
  assert.deepEqual(judgeStyleFidelity({ ...facts, lowContrast: 3 }, { kind: 'prose' }).issues.map((i) => i.type), ['low-contrast']);
  assert.equal(judgeStyleFidelity({ ...facts, lowContrast: 0 }, { kind: 'prose' }).status, 'passed');
  assert.equal(STYLE_REPAIRABLE.has('low-contrast'), false);
});

test('a table too wide for a phone is put in its own scrolling box, once; a block without a table is left to be refused', () => {
  const issues = [{ type: 'mobile-overflow' }];
  const r = repairStyleIssues('<p>a</p><table><tr><td>b</td></tr></table>', issues, {});
  assert.match(r.html, /<p>a<\/p><div style="overflow-x:auto;[^"]*"><table>.*<\/table><\/div>/);
  assert.equal(repairStyleIssues(r.html, issues, {}), null);
  assert.equal(repairStyleIssues('<p>a</p>', issues, {}), null);
});
