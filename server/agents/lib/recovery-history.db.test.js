// Real-SQL tests for migrations 283/284: the recovery history store and generator restoration. Runs ONLY against a database named in RECOVERY_TEST_DATABASE_URL (a throwaway one with the
// migrations applied), never against DATABASE_URL, which on a developer laptop can be production.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

const url = process.env.RECOVERY_TEST_DATABASE_URL;
const skip = url ? false : 'set RECOVERY_TEST_DATABASE_URL to a throwaway database with migrations 097, 114, 117, 140, 283, 284 applied';
if (url) { process.env.DATABASE_URL = url; process.env.DB_SSL = 'off'; }

describe('recovery history and generator restoration (real SQL)', { skip }, async () => {
  const { pool, query } = await import('../../db.js');
  const { openCase, recordStep, closeCase, listCases } = await import('../../store/recovery-cases.js');
  const { restoreGeneratorIfValidated, getLearnedConfidenceMap } = await import('./generator-learning.js');
  const mk = async () => (await query(`INSERT INTO sites (name, gsc_property, ga4_property_id, timezone) VALUES ('recovery-test', $1, $1, 'UTC') RETURNING id`, [`rt-${Math.random()}`])).rows[0].id;
  const ids = [];
  after(async () => { for (const id of ids) await query('DELETE FROM sites WHERE id = $1', [id]); await query(`DELETE FROM agent_fix_memory WHERE problem_signature LIKE 'recovery-test:%'`); await pool.end(); });

  test('a repeat failure joins the one open case; steps, files and retries accumulate; a case that needs a person must say what', async () => {
    const site = await mk(); ids.push(site);
    const a = await openCase(site, { kind: 'stale-mapping', recommendationId: 7, page: '/x', originalFailure: 'file gone' });
    const b = await openCase(site, { kind: 'stale-mapping', recommendationId: 7, page: '/x', originalFailure: 'file gone again' });
    assert.equal(a, b);
    await recordStep(a, 'investigate', 'looked for the page', { ok: true, rootCause: 'file was renamed' });
    await recordStep(a, 'repair', 'mapping moved', { ok: true, affectedFiles: ['src/a.njk', 'src/a.njk', 'src/b.njk'], status: 'repaired' });
    await recordStep(a, 'validate', 'file carries the heading', { ok: true, validation: { passed: true, checks: [{ name: 'h1', ok: true }] }, status: 'validated' });
    await recordStep(a, 'retry', 'fix retried', { ok: true, retried: true, status: 'retried' });
    let [c] = await listCases(site);
    assert.deepEqual([c.root_cause, c.retries, c.status, c.affected_files.sort(), c.steps.length, c.validation.passed], ['file was renamed', 1, 'retried', ['src/a.njk', 'src/b.njk'], 4, true]);
    await assert.rejects(closeCase(a, { status: 'needs-intervention', finalOutcome: 'x' }));
    await closeCase(a, { status: 'resolved', finalOutcome: 'fix shipped after repair' });
    [c] = await listCases(site);
    assert.equal(c.status, 'resolved'); assert.ok(c.closed_at);
    const next = await openCase(site, { kind: 'stale-mapping', recommendationId: 7, page: '/x', originalFailure: 'broke again' });
    assert.notEqual(next, a); // the closed case is history; a new failure is a new case
  });

  test('a demoted generator is restored only after a repair is on record AND enough later attempts succeeded with none failing', async () => {
    const site = await mk(); ids.push(site);
    const gen = 'rt-faq';
    const out = (o, ago) => query(`INSERT INTO generator_outcomes (site_id, generator_id, outcome, detail, created_at) VALUES ($1, $2, $3, 'bad json', now() - ($4 || ' hours')::interval)`, [site, gen, o, String(ago)]);
    for (const h of [100, 99, 98]) await out('failed', h);
    await out('shipped', 97);
    assert.equal((await getLearnedConfidenceMap(site)).get(gen).demote, true);
    assert.equal((await restoreGeneratorIfValidated(site, gen)).reason, 'no repair on record for this generator');
    await query(`INSERT INTO agent_fix_memory (category, scope, execution_permission, status, generator_id, problem_signature, symptoms, affected_pattern, fix_strategy, source_ref, updated_at)
                 VALUES ('code', 'repo', 'informational', 'candidate', $1, 'recovery-test:' || $1, 's', 'p', 'f', 'https://example.test/pr/1', now() - interval '50 hours')`, [gen]);
    await out('shipped', 40); await out('shipped', 30);
    const few = await restoreGeneratorIfValidated(site, gen);
    assert.equal(few.restored, false); assert.match(few.reason, /2 of 3/);
    await out('failed', 20);
    assert.match((await restoreGeneratorIfValidated(site, gen)).reason, /failed after the repair/);
    await query(`DELETE FROM generator_outcomes WHERE site_id = $1 AND outcome = 'failed' AND created_at > now() - interval '30 hours'`, [site]);
    await out('merged', 10);
    const done = await restoreGeneratorIfValidated(site, gen);
    assert.equal(done.restored, true);
    assert.equal((await getLearnedConfidenceMap(site)).get(gen).demote, false);
    assert.equal((await restoreGeneratorIfValidated(site, gen)).reason, 'not demoted');
    await query(`UPDATE generator_outcomes SET created_at = now() - interval '5 hours' WHERE site_id = $1 AND outcome = 'repair-validated'`, [site]);
    for (const h of [3, 2, 1]) await out('failed', h); // what it does AFTER the validation still counts
    assert.equal((await getLearnedConfidenceMap(site)).get(gen).demote, true);
  });
});
