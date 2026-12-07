import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const roll = join(here, '..', '..', 'docs', 'migrations-rollback');

test('285 rollback exists, is outside the runner folder, and undoes exactly what 285 adds', () => {
  const up = readFileSync(join(here, '285_design_component_reference.sql'), 'utf8');
  const down = readFileSync(join(roll, '285.sql'), 'utf8');
  assert.match(up, /ADD COLUMN IF NOT EXISTS components JSONB/);
  assert.match(down, /DROP COLUMN IF EXISTS components/); // idempotent, like the migration
  assert.ok(!readdirSync(here).some((f) => /^285.*\.sql$/.test(f) && f !== '285_design_component_reference.sql'), 'rollback must not sit where the runner would apply it');
  assert.ok(existsSync(join(roll, '285.sql')));
});
