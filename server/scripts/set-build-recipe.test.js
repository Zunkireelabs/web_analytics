import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RECIPES, planRecipe } from './set-build-recipe.js';

test('every recorded recipe has the three things the visual gate needs', () => {
  for (const [id, r] of Object.entries(RECIPES)) {
    assert.ok(r.installCommand && r.buildCommand && r.outputDir, `site ${id}`);
    assert.equal(/\s(&&|;|\|)\s/.test(`${r.installCommand} ${r.buildCommand}`), false, `site ${id}: a plain command, nothing chained`);
  }
});
test('Zennly builds only its marketing workspace, with no install scripts (no Prisma), and says where it is served', () => {
  const r = RECIPES[8872];
  assert.match(r.installCommand, /--workspace=marketing/);
  assert.match(r.installCommand, /--ignore-scripts/);
  assert.match(r.buildCommand, /--workspace=marketing/);
  assert.equal(r.outputDir, 'marketing/_site');
  assert.equal(r.urlPrefix, '/businesses');
});
test('an unknown site is refused', () => {
  assert.equal(planRecipe(999, {}).ok, false);
});
test('a recorded identical recipe is a no-op; a different one is reported as existing', () => {
  assert.equal(planRecipe(8871, { renderCapabilities: { build: RECIPES[8871] } }).noop, true);
  const p = planRecipe(8871, { renderCapabilities: { build: { buildCommand: 'x', outputDir: 'y' } } });
  assert.equal(p.noop, false);
  assert.ok(p.existing);
  assert.equal(planRecipe(8871, {}).existing, null);
});
