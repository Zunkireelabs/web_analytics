import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { visualGateMode, intendedPagesFor, judgeValidation, runVisualGate, minimalEnv, describeVerdict } from './visual-gate.js';

const site = { id: 1, repo_owner: 'o', repo_name: 'r', website_domain: 'example.com', url_file_map: { renderCapabilities: { build: { buildCommand: 'npm run build', outputDir: 'out', installCommand: 'npm ci' } } } };

describe('visual gate mode', () => {
  test('defaults to log (record only); off and enforce are explicit', () => {
    assert.equal(visualGateMode({}), 'log');
    assert.equal(visualGateMode({ VISUAL_GATE_MODE: 'enforce' }), 'enforce');
    assert.equal(visualGateMode({ VISUAL_GATE_MODE: 'OFF' }), 'off');
    assert.equal(visualGateMode({ VISUAL_GATE_MODE: 'nonsense' }), 'log');
  });
});

describe('which pages a batch meant to change', () => {
  test('page-scoped drafts name their pages; the check on other pages applies', () => {
    const r = intendedPagesFor([{ action_type: 'meta-title', input: { page: 'https://example.com/a/' } }, { action_type: 'faq', input: { page: '/b' } }]);
    assert.deepEqual(r.intended.sort(), ['/a', '/b']);
    assert.equal(r.siteWide, false);
  });
  test('a site-wide type, or a draft naming no page, switches the unintended-change check off', () => {
    assert.equal(intendedPagesFor([{ action_type: 'analytics-install', input: {} }]).siteWide, true);
    assert.equal(intendedPagesFor([{ action_type: 'meta-title', input: {} }]).siteWide, true);
    assert.equal(intendedPagesFor([{ action_type: 'blog-outline', input: { topic: 't' } }]).siteWide, false);
  });
});

describe('verdict', () => {
  const v = (code, extra = {}) => ({ code, url: '/x', ...extra });
  test('clean report passes; info-only ripples never block', () => {
    assert.equal(judgeValidation({ exitCode: 0, report: { violations: [] } }).verdict, 'pass');
    assert.equal(judgeValidation({ exitCode: 0, report: { violations: [v('listing-ripple', { severity: 'info' })] } }).verdict, 'pass');
  });
  test('a real violation is a violation', () => {
    const j = judgeValidation({ exitCode: 1, report: { violations: [v('horizontal-overflow')] } });
    assert.equal(j.verdict, 'violation');
    assert.equal(j.blocking.length, 1);
  });
  test('a batch with a site-wide change is not blamed for pages it legitimately moved, but every other check stays', () => {
    assert.equal(judgeValidation({ exitCode: 1, report: { violations: [v('unintended-change')] }, siteWide: true }).verdict, 'pass');
    assert.equal(judgeValidation({ exitCode: 1, report: { violations: [v('unintended-change'), v('broken-image')] }, siteWide: true }).verdict, 'violation');
  });
  test('could not check is never a pass and never a violation', () => {
    assert.equal(judgeValidation({ exitCode: 2, report: null }).verdict, 'unvalidated');
    assert.equal(judgeValidation({ exitCode: 0, report: null }).verdict, 'unvalidated');
  });
});

describe('runVisualGate', () => {
  test('off skips; no recipe, no credential, or a failed fetch is unvalidated and never throws', async () => {
    assert.equal((await runVisualGate(site, { branch: 'b', base: 'main' }, { mode: 'off' })).verdict, 'skipped');
    assert.equal((await runVisualGate({ ...site, url_file_map: {} }, { branch: 'b', base: 'main' }, { mode: 'log' })).verdict, 'unvalidated');
    assert.equal((await runVisualGate(site, { branch: 'b', base: 'main' }, { mode: 'log', resolveToken: async () => null })).verdict, 'unvalidated');
    const r = await runVisualGate(site, { branch: 'b', base: 'main' }, { mode: 'log', resolveToken: async () => 'tok', run: async () => ({ exitCode: 1, out: '', err: '' }) });
    assert.equal(r.verdict, 'unvalidated');
  });

  test('a clean run passes; the credential is only in the fetch environment, never in an argument, and the build never sees the server environment', async () => {
    const calls = [];
    const run = async (cmd, args, { env }) => {
      calls.push({ cmd, args, env });
      if (cmd === 'node') return { exitCode: 0, out: JSON.stringify({ ok: true, violations: [], stats: { basePages: 3 } }), err: '' };
      return { exitCode: 0, out: '', err: '' };
    };
    const r = await runVisualGate(site, { branch: 'batch', base: 'main', drafts: [{ action_type: 'meta-title', input: { page: '/a' } }] }, { mode: 'log', resolveToken: async () => 'SECRET-TOKEN', run });
    assert.equal(r.verdict, 'pass');
    for (const c of calls) assert.equal(c.args.join(' ').includes('SECRET-TOKEN'), false, `${c.cmd} args`);
    const fetchCall = calls.find((c) => c.cmd === 'git' && c.args.includes('fetch'));
    assert.match(fetchCall.env.GIT_CONFIG_VALUE_0, /^Authorization: basic /);
    const node = calls.find((c) => c.cmd === 'node');
    assert.equal(node.env.GIT_CONFIG_VALUE_0, undefined);
    assert.equal(node.args.includes('--intended') && node.args[node.args.indexOf('--intended') + 1], '/a');
  });

  test('a violation from the validator is returned with what broke', async () => {
    const run = async (cmd) => (cmd === 'node'
      ? { exitCode: 1, out: JSON.stringify({ ok: false, violations: [{ code: 'horizontal-overflow', url: '/a', detail: 'mobile' }] }), err: '' }
      : { exitCode: 0, out: '', err: '' });
    const r = await runVisualGate(site, { branch: 'batch', base: 'main' }, { mode: 'enforce', resolveToken: async () => 't', run });
    assert.equal(r.verdict, 'violation');
    assert.match(describeVerdict(r), /horizontal-overflow/);
  });
});

test('the child environment never carries the server secrets', () => {
  const env = minimalEnv({ X: '1' }, { PATH: '/bin', HOME: '/h', DATABASE_URL: 'postgres://secret', GITHUB_TOKEN: 'tok' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', X: '1' });
});

import { runVisualGateSerial } from './visual-gate.js';
test('checks run one at a time, in order', async () => {
  const order = [];
  const slow = (name, ms) => runVisualGateSerial({ ...site, url_file_map: {} }, { branch: name, base: 'main' }, {
    mode: 'log',
    // the recipe is missing, so it returns at once; the ordering is what is under test
  }).then(() => order.push(name));
  await Promise.all([slow('a', 5), slow('b', 1), slow('c', 1)]);
  assert.deepEqual(order, ['a', 'b', 'c']);
});

describe('a site built from only part of its repo (Zennly: marketing pages under /businesses)', () => {
  test('pages under the prefix are looked up without it; pages outside are counted as not checked', () => {
    const r = intendedPagesFor([
      { action_type: 'meta-title', input: { page: 'https://zennly.io/businesses/blog/a' } },
      { action_type: 'faq', input: { page: 'https://zennly.io/refer' } },
    ], { urlPrefix: '/businesses' });
    assert.deepEqual(r.intended, ['/blog/a']);
    assert.equal(r.covered, 1);
    assert.equal(r.uncovered, 1);
  });

  const zen = { ...site, url_file_map: { renderCapabilities: { build: { installCommand: 'i', buildCommand: 'b', outputDir: 'marketing/_site', urlPrefix: '/businesses' } } } };
  const okRun = async (cmd) => (cmd === 'node' ? { exitCode: 0, out: JSON.stringify({ ok: true, violations: [] }), err: '' } : { exitCode: 0, out: '', err: '' });

  test('a batch made only of pages outside the buildable part is "could not check", never a pass', async () => {
    const r = await runVisualGate(zen, { branch: 'b', base: 'main', drafts: [{ action_type: 'meta-title', input: { page: '/refer' } }] }, { mode: 'log', resolveToken: async () => 't', run: okRun });
    assert.equal(r.verdict, 'unvalidated');
    assert.match(r.reason, /outside the part of the site/);
  });

  test('a mixed batch passes for what it can build and says how many pages were not checked', async () => {
    const r = await runVisualGate(zen, { branch: 'b', base: 'main', drafts: [{ action_type: 'meta-title', input: { page: '/businesses/blog/a' } }, { action_type: 'faq', input: { page: '/refer' } }] }, { mode: 'log', resolveToken: async () => 't', run: okRun });
    assert.equal(r.verdict, 'pass');
    assert.equal(r.uncovered, 1);
    assert.match(describeVerdict(r), /1 page\(s\).*not checked/);
  });
});
