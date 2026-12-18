import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const resolve = (p) => fileURLToPath(new URL(p, import.meta.url));

const SITE = { id: 8872, name: 'Zennly', property_type: 'website', website_domain: 'zennly.io' };
let siteError = null; let profileError = null; let siteCalls = 0;
const err = (code, msg = 'boom') => Object.assign(new Error(msg), { code });

mock.module(resolve('../store/read.js'), { namedExports: { getSiteById: async () => { siteCalls++; if (siteError) throw siteError; return SITE; } } });
mock.module(resolve('../store/site-goals.js'), { namedExports: { listActiveGoals: async () => [] } });
mock.module(resolve('../store/data-analyst.js'), { namedExports: { getProductKnowledge: async () => [], getSiteProfile: async () => { if (profileError) throw profileError; return null; } } });
mock.module(resolve('../store/product-growth-config.js'), { namedExports: { getProductGrowthConfig: async () => null } });
mock.module(resolve('../store/site-seo-policy.js'), { namedExports: { getSeoPolicy: async () => null } });
mock.module(resolve('./site-capabilities.js'), { namedExports: { computeSiteCapabilities: () => ({}) } });
mock.module(resolve('../store/business-profile.js'), { namedExports: { getCurrentBusinessProfile: async () => null } });

const { soft, loadTenantContext, loadBusinessContext, clearTenantContextCache } = await import('./tenant-context.js');

beforeEach(() => { siteError = null; profileError = null; siteCalls = 0; clearTenantContextCache(); });

describe('soft()', () => {
  test('swallows a missing table or column (migration not applied)', async () => {
    assert.equal(await soft(Promise.reject(err('42P01')), 'fb'), 'fb');
    assert.equal(await soft(Promise.reject(err('42703')), 'fb'), 'fb');
  });
  test('rethrows a lost connection, a timeout and a permission error', async () => {
    for (const code of ['ECONNRESET', '57014', '42501', undefined]) {
      await assert.rejects(soft(Promise.reject(err(code)), 'fb'), /boom/);
    }
  });
});

describe('loadTenantContext / loadBusinessContext', () => {
  test('a failing site lookup is an error, not "no-site"', async () => {
    siteError = err('ECONNRESET', 'connection lost');
    await assert.rejects(loadBusinessContext(8872), /connection lost/);
    await assert.rejects(loadTenantContext(8872), /connection lost/);
  });
  test('a missing site still reports no-site', async () => {
    assert.equal((await loadBusinessContext(null)).status, 'no-site');
  });
  test('a degraded (schema-absent) result is never cached', async () => {
    profileError = err('42P01');
    const a = await loadTenantContext(8872);
    assert.equal(a.siteProfile, null);
    profileError = null;
    await loadTenantContext(8872);
    assert.equal(siteCalls, 2, 'the second call must re-read, not reuse the degraded value');
  });
  test('a healthy result is cached', async () => {
    await loadTenantContext(8872); await loadTenantContext(8872);
    assert.equal(siteCalls, 1);
  });
});
