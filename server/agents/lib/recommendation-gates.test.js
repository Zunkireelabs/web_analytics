import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { liveDataRouteOf } from '../../implementers/lib/action-scope.js';

const resolve = (p) => new URL(p, import.meta.url).href;

// createRecommendationGates pulls in a long chain of real modules (github
// client, design-drift, technical-seo-analysis, pagination-routes) — these
// focused tests exercise ONLY the new shared-capability-repair wiring
// (healNewContentTarget) via the module's own dependency-injection surface
// (healContentTargetFn, healFn, discoverRoutes, fetchFingerprint), the same
// pattern discover-file-mapping.test.js and discover-content-target.test.js
// already use. Everything else the module does (page-mapping healing,
// soft-404 detection, design verification) is out of scope here.
const { createRecommendationGates, samePageAddress } = await import(resolve('./recommendation-gates.js'));

const { repairStaleFileMapping } = await import(resolve('../../implementers/lib/stale-mapping-repair.js'));

const baseSite = { id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', url_file_map: {} };

// Neutralizes every gate this test isn't about: no pagination routes, no
// soft-404 signal, healFn is never reached (net-new content has no
// params.page to heal), and no real GitHub reads — healUnmappedPage now also
// builds a permalink index (buildPermalinkIndex) before invoking healFn, so
// even a test whose healFn ignores the tree entirely still needs a
// non-network fetchTree here or it hits the real GitHub API.
const neutralDeps = () => ({
  discoverRoutes: async () => [],
  fetchFingerprint: async () => null,
  // no network in tests: a missing file on a page that is not live drops exactly as it always did
  checkPageLive: async () => false,
  checkPageMoved: async () => false,
  // no repo scan / audit writes in tests that are not about the repair
  repairStaleMapping: async (_s, _p, oldFile) => ({ outcome: 'unverifiable', oldFile, reason: 'not exercised in this test' }),
  healFn: async () => null,
  fetchTree: async () => ({ files: [], truncated: false }),
  log: { log: () => {}, warn: () => {} },
});

describe('createRecommendationGates — healNewContentTarget wiring', () => {
  test('attempts the shared repair when newContentTargets is missing, and clears the block once it succeeds', async () => {
    let healCalls = 0;
    const healContentTargetFn = async (site, actionType) => {
      healCalls++;
      return { ...site, url_file_map: { ...site.url_file_map, newContentTargets: { [actionType]: { dir: 'src/blog', extension: '.md' } } } };
    };

    const gates = createRecommendationGates(1, baseSite, { ...neutralDeps(), healContentTargetFn });
    const result = await gates.evaluate('blog-outline', { topic: 'x' });

    assert.equal(healCalls, 1);
    // A fresh site fixture also fails the SEPARATE design-verification gate
    // (no component template derived yet) — real, correct, and out of scope
    // for this test. What matters here is that the repair cleared THIS
    // gate: the reason returned must no longer be the newContentTargets one.
    assert.doesNotMatch(result.blockedReason || '', /newContentTargets/, 'the repair resolved the target, so this recommendation is no longer blocked on IT specifically');
  });

  test('keeps the original blocked reason when the repair cannot safely resolve one', async () => {
    const healContentTargetFn = async () => null; // ambiguous/not-found — never guesses
    const gates = createRecommendationGates(1, baseSite, { ...neutralDeps(), healContentTargetFn });
    const result = await gates.evaluate('blog-outline', { topic: 'x' });

    assert.match(result.blockedReason, /newContentTargets\["blog-outline"\]/);
  });

  test('attempts the repair only ONCE per actionType per pass, not once per recommendation', async () => {
    let healCalls = 0;
    const healContentTargetFn = async () => { healCalls++; return null; };
    const gates = createRecommendationGates(1, baseSite, { ...neutralDeps(), healContentTargetFn });

    await gates.evaluate('blog-outline', { topic: 'a' });
    await gates.evaluate('blog-outline', { topic: 'b' });
    await gates.evaluate('blog-outline', { topic: 'c' });

    assert.equal(healCalls, 1, 'three blog-outline recommendations in one pass must share one repair attempt');
  });

  test('a repair for one actionType does not suppress a genuinely separate actionType\'s attempt', async () => {
    const attempted = [];
    const healContentTargetFn = async (site, actionType) => { attempted.push(actionType); return null; };
    const gates = createRecommendationGates(1, baseSite, { ...neutralDeps(), healContentTargetFn });

    await gates.evaluate('blog-outline', { topic: 'a' });
    await gates.evaluate('landing-page', { topic: 'b' });

    assert.deepEqual(attempted.sort(), ['blog-outline', 'landing-page']);
  });

  test('never attempts a repair for a site with no repository configured', async () => {
    let healCalls = 0;
    const healContentTargetFn = async () => { healCalls++; return null; };
    const gates = createRecommendationGates(1, { ...baseSite, repo_owner: null, repo_name: null }, { ...neutralDeps(), healContentTargetFn });

    await gates.evaluate('blog-outline', { topic: 'a' });

    assert.equal(healCalls, 0);
  });

  test('never attempts a repair when the target already resolves', async () => {
    let healCalls = 0;
    const healContentTargetFn = async () => { healCalls++; return null; };
    const configured = { ...baseSite, url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md' } } } };
    const gates = createRecommendationGates(1, configured, { ...neutralDeps(), healContentTargetFn });

    const result = await gates.evaluate('blog-outline', { topic: 'a' });

    assert.equal(healCalls, 0);
    assert.doesNotMatch(result.blockedReason || '', /newContentTargets/, 'the target already resolved, so this gate never blocks on it — a separate design-verification gate blocking on this fresh fixture is expected and out of scope here');
  });

  test('does not touch page-gated generators — they have their own healFn path, not this one', async () => {
    let healCalls = 0;
    const healContentTargetFn = async () => { healCalls++; return null; };
    const gates = createRecommendationGates(1, baseSite, {
      ...neutralDeps(), healContentTargetFn,
      healFn: async (site, page) => ({ ...site, url_file_map: { pages: { [new URL(page).pathname]: { file: 'src/pages/x.njk' } } } }),
    });

    await gates.evaluate('meta-title', { page: 'https://x.com/about/' });

    assert.equal(healCalls, 0, 'meta-title is not a FRONTEND_ACTION_TYPE, so healNewContentTarget must never run for it');
  });
});

// A missing services.<id> entry used to be a permanent drop
// ('adapter-data-not-ready') — these cover the SAFE_RECOVERY wiring: a
// qualifying gap now gets ONE real recommendation created for it (via the
// SAME store functions/dedup key every other writer uses) and the ORIGINAL
// recommendation stays open with a real, honest blocked reason instead of
// silently vanishing as "healthy". agents/lib/location-service-gap.js's own
// evidence logic is out of scope here — this only tests that the gate wires
// its verdict correctly, via the module's `resolveGap` injection point.
describe('createRecommendationGates — location-service-bootstrap (SAFE_RECOVERY) wiring', () => {
  const nestedSite = {
    id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main',
    url_file_map: {
      patterns: [{
        match: '^/locations/([^/]+)/([^/]+)/?$',
        adapters: { 'meta-title': { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/locations.js', idField: 'id', nestedField: 'services', fields: { title: 'title' } } },
      }],
    },
  };
  const page = 'https://acme.com/locations/pokhara/aeo-seo/';
  // A real location with NO services entry for this service — exactly the
  // adapter-data-not-ready shape, content irrelevant beyond that (the real
  // evidence check is stubbed via resolveGap in these tests).
  const missingEntryFile = 'export default [{ id: "pokhara", name: "Pokhara" }];';

  test('SAFE_RECOVERY: creates the bootstrap recommendation once, keeps the original open with an honest reason (never drops it)', async () => {
    const inserted = [];
    const gates = createRecommendationGates(1, nestedSite, {
      ...neutralDeps(),
      fetchFile: async () => ({ content: missingEntryFile }),
      resolveGap: async () => ({ verdict: 'SAFE_RECOVERY', reason: 'test', evidence: { locationId: 'pokhara', serviceId: 'aeo-seo' } }),
      getCachedGap: async () => null,
      saveGap: async (siteId, dataFile, locationId, serviceId, verdict) => verdict,
      findOpenRec: async () => null,
      insertRec: async (siteId, payload) => { inserted.push(payload); return { id: 1 }; },
    });

    const result = await gates.evaluate('meta-title', { page });

    assert.equal(result.drop, null);
    assert.match(result.blockedReason, /hasn't been derived yet/);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].recommendationType, 'location-service-bootstrap');
    assert.equal(inserted[0].riskTier, 'safe');
    assert.equal(inserted[0].params.baseConfig.dataFile, 'src/_data/locations.js');
  });

  test('INSUFFICIENT_DATA: keeps the original drop, never creates a bootstrap recommendation', async () => {
    let insertCalls = 0;
    const gates = createRecommendationGates(1, nestedSite, {
      ...neutralDeps(),
      fetchFile: async () => ({ content: missingEntryFile }),
      resolveGap: async () => ({ verdict: 'INSUFFICIENT_DATA', reason: 'no-verified-search-demand' }),
      getCachedGap: async () => null,
      saveGap: async (siteId, dataFile, locationId, serviceId, verdict) => verdict,
      findOpenRec: async () => null,
      insertRec: async () => { insertCalls++; return { id: 1 }; },
    });

    const result = await gates.evaluate('meta-title', { page });

    assert.equal(result.drop, 'adapter-data-not-ready');
    assert.equal(insertCalls, 0);
  });

  test('does not create a duplicate recommendation when one is already open, and evaluates the gap only once per pass', async () => {
    let resolveCalls = 0;
    let insertCalls = 0;
    const gates = createRecommendationGates(1, nestedSite, {
      ...neutralDeps(),
      fetchFile: async () => ({ content: missingEntryFile }),
      resolveGap: async () => { resolveCalls++; return { verdict: 'SAFE_RECOVERY', reason: 'test', evidence: {} }; },
      getCachedGap: async () => null,
      saveGap: async (siteId, dataFile, locationId, serviceId, verdict) => verdict,
      findOpenRec: async () => ({ id: 99 }), // already exists
      insertRec: async () => { insertCalls++; return { id: 1 }; },
    });

    await gates.evaluate('meta-title', { page });
    await gates.evaluate('meta-title', { page });

    assert.equal(insertCalls, 0, 'an already-open bootstrap recommendation must not be duplicated');
    assert.equal(resolveCalls, 1, 'the same gap in one pass must not re-evaluate evidence twice');
  });

  test('a cached prior verdict is reused instead of re-evaluating evidence', async () => {
    let resolveCalls = 0;
    const gates = createRecommendationGates(1, nestedSite, {
      ...neutralDeps(),
      fetchFile: async () => ({ content: missingEntryFile }),
      resolveGap: async () => { resolveCalls++; return { verdict: 'SAFE_RECOVERY', reason: 'test', evidence: {} }; },
      getCachedGap: async () => ({ verdict: 'SAFE_RECOVERY', reason: 'cached', evidence: {} }),
      saveGap: async () => { throw new Error('must not save when already cached'); },
      findOpenRec: async () => null,
      insertRec: async (siteId, payload) => ({ id: 1 }),
    });

    const result = await gates.evaluate('meta-title', { page });

    assert.equal(resolveCalls, 0);
    assert.equal(result.drop, null);
  });
});

// The /compare/* FAQ shape: a pagination/data-array route with no per-page
// template file at all, so nothing else here can ever verify the shared
// layout genuinely renders the adapter's itemsField before a draft ships.
// This is deliberately never a 'drop' (the recommendation stays open) and
// never routed to a human — a real, named, auto-re-evaluated dependency
// that clears itself once the template ships, same daily-refresh mechanism
// every other blocked_reason here already uses.
describe('createRecommendationGates — faq template-capability gate (pagination/data-array routes)', () => {
  const compareSite = {
    id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main',
    url_file_map: {
      patterns: [{
        match: '^/compare/([^/]+)/?$',
        adapters: { faq: { id: 'data-array-content', dataFile: 'src/_data/comparisons.js', itemsField: 'faqs', templateFile: 'src/_includes/layouts/comparison.njk' } },
      }],
    },
  };
  const page = 'https://acme.com/compare/a-vs-b/';

  // The data-array entry itself DOES exist (isDataReady must pass) so these
  // tests exercise the NEW templateFile check specifically, not the
  // pre-existing adapter-data-not-ready gate above it.
  const comparisonEntryContent = 'export default [{ id: "a-vs-b", title: "A vs B" }];';

  test('blocked, not dropped, when the shared layout does not yet render the field — waiting, not asking a human', async () => {
    const gates = createRecommendationGates(1, compareSite, {
      ...neutralDeps(),
      fetchFile: async (site, path) => {
        if (path === 'src/_includes/layouts/comparison.njk') return { content: '<h2>FAQ</h2>' };
        if (path === 'src/_data/comparisons.js') return { content: comparisonEntryContent };
        return null;
      },
    });

    const result = await gates.evaluate('faq', { page });

    assert.equal(result.drop, null);
    assert.match(result.blockedReason, /waiting on a template capability/i);
    assert.match(result.blockedReason, /comparison\.njk/);
  });

  test('clears automatically once the template genuinely renders the field — no code change needed to unblock, only fresh repo state', async () => {
    const gates = createRecommendationGates(1, compareSite, {
      ...neutralDeps(),
      fetchFile: async (site, path) => {
        if (path === 'src/_includes/layouts/comparison.njk') return { content: '{% for faq in comp.faqs %}{{ faq.question }}{% endfor %}' };
        if (path === 'src/_data/comparisons.js') return { content: comparisonEntryContent };
        return null;
      },
    });

    const result = await gates.evaluate('faq', { page });

    assert.doesNotMatch(result.blockedReason || '', /template capability/i);
  });

  test('blocked with a specific reason when no templateFile is configured at all', async () => {
    const noTemplateFileSite = {
      ...compareSite,
      url_file_map: {
        patterns: [{
          match: '^/compare/([^/]+)/?$',
          adapters: { faq: { id: 'data-array-content', dataFile: 'src/_data/comparisons.js', itemsField: 'faqs' } },
        }],
      },
    };
    const gates = createRecommendationGates(1, noTemplateFileSite, {
      ...neutralDeps(),
      fetchFile: async (site, path) => (path === 'src/_data/comparisons.js' ? { content: comparisonEntryContent } : null),
    });

    const result = await gates.evaluate('faq', { page });

    assert.equal(result.drop, null);
    assert.match(result.blockedReason, /No "templateFile" is configured/);
  });

  test('does not run this check for a normal, per-page-mapped faq route', async () => {
    const normalSite = {
      id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main',
      url_file_map: { pages: { '/about/': { file: 'src/pages/about.njk' } } },
    };
    let fetchCalls = 0;
    const gates = createRecommendationGates(1, normalSite, {
      ...neutralDeps(),
      fetchFile: async () => { fetchCalls++; return { content: '<p>about page</p>' }; },
    });

    await gates.evaluate('faq', { page: 'https://acme.com/about/' });

    // The normal per-page file gate (line ~475) fetches the page's own file
    // once — the new templateFile check must never fire on top of that for
    // a route that resolveFile already resolves.
    assert.equal(fetchCalls, 1);
  });
});

// The Action Center's own real complaint (2026-08-24): componentTemplateVerification/
// contentWrapperAvailability are deliberately synchronous/in-memory-only (see
// design-drift.js's own "safe on the hot path" comment — they're also read
// from generateDraft's hot HTTP path), so they always returned the same
// static "queued, no action needed" text — even when a real Design Agent
// job had already failed hours earlier. These tests cover the async
// enrichment layer (implementers/lib/design-agent-status.js) this pass adds
// on top, via the module's own `designAgentStatus` injection point.
describe('createRecommendationGates — Design Agent status enrichment (honest blocked_reason, not a static reassurance)', () => {
  // A page whose url_file_map mapping already resolves, so ONLY the design
  // check can be the source of any blockedReason — isolates what's under test
  // from the (already covered elsewhere) page-mapping gate.
  const designSite = {
    id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', auto_remediation_enabled: true,
    url_file_map: { pages: { '/page': { file: 'src/pages/page.njk' } } }, // no componentTemplates entry -> design check fails
  };
  // The page mapping above already resolves, so evaluate()'s file-existence
  // check (cachedFetchFile) is reached — without a stub it would hit the
  // real GitHub API for a fake repo, 404, and drop the recommendation as
  // 'file-missing' before ever reaching the design check this suite is
  // actually about.
  const designDeps = (extra = {}) => ({ ...neutralDeps(), fetchFile: async () => ({ content: 'ok' }), ...extra });

  test('enriches a blocked design-check with the real, persisted job status', async () => {
    let calls = 0;
    const designAgentStatus = async (site, { succeeded }) => {
      calls++;
      assert.equal(site.id, 1);
      assert.equal(succeeded, false);
      return { state: 'failed', jobId: 628, detail: 'Design Agent setup failed (job #628). See the latest attempt for details.' };
    };
    const gates = createRecommendationGates(1, designSite, designDeps({ designAgentStatus }));

    const result = await gates.evaluate('expand-content', { page: 'https://acme.com/page' });

    assert.equal(calls, 1);
    assert.equal(result.blockedReason, 'Design Agent setup failed (job #628). See the latest attempt for details.');
  });

  test('one status lookup per PASS, not per recommendation — shared across every generatorId', async () => {
    let calls = 0;
    const designAgentStatus = async () => { calls++; return { state: 'queued', detail: 'Design Agent setup is queued and will run shortly.' }; };
    const gates = createRecommendationGates(1, designSite, designDeps({ designAgentStatus }));

    await gates.evaluate('expand-content', { page: 'https://acme.com/page' });
    await gates.evaluate('qa-content', { page: 'https://acme.com/page' });
    await gates.evaluate('faq', { page: 'https://acme.com/page' });

    assert.equal(calls, 1, 'every actionType\'s template is projected from the SAME site-wide design-profile job — one lookup covers all of them');
  });

  test('never queried for a site that has not been through its auto-remediation review — nothing will ever run automatically for it', async () => {
    let calls = 0;
    const designAgentStatus = async () => { calls++; return { state: 'never_attempted', detail: 'x' }; };
    const unreviewedSite = { ...designSite, auto_remediation_enabled: false };
    const gates = createRecommendationGates(1, unreviewedSite, designDeps({ designAgentStatus }));

    const result = await gates.evaluate('expand-content', { page: 'https://acme.com/page' });

    assert.equal(calls, 0);
    assert.match(result.blockedReason, /component template/i, 'falls back to design-drift.js\'s own static message, unenriched');
  });

  test('never queried for a site with no repository connected', async () => {
    let calls = 0;
    const designAgentStatus = async () => { calls++; return { state: 'never_attempted', detail: 'x' }; };
    const noRepoSite = { ...designSite, repo_owner: null, repo_name: null };
    const gates = createRecommendationGates(1, noRepoSite, designDeps({ designAgentStatus }));

    await gates.evaluate('expand-content', { page: 'https://acme.com/page' });

    assert.equal(calls, 0);
  });

  test('not queried at all once the design check already passes — a verified template needs no status lookup', async () => {
    let calls = 0;
    const designAgentStatus = async () => { calls++; return { state: 'never_attempted', detail: 'x' }; };
    const verifiedSite = {
      ...designSite,
      url_file_map: {
        ...designSite.url_file_map,
        siteRoot: { componentTemplates: { expandContent: { wrapper: '<div>{{ROWS}}</div>', row: '<p>{{HEADING}}{{BODY}}</p>', verifiedAt: new Date().toISOString(), verifiedBy: 'design-agent' } } },
      },
    };
    const gates = createRecommendationGates(1, verifiedSite, designDeps({ designAgentStatus }));

    const result = await gates.evaluate('expand-content', { page: 'https://acme.com/page' });

    assert.equal(calls, 0);
    assert.equal(result.blockedReason, null);
  });

  test('a status-lookup failure degrades to the original static message rather than throwing the whole pass', async () => {
    const designAgentStatus = async () => { throw new Error('db unreachable'); };
    const gates = createRecommendationGates(1, designSite, designDeps({ designAgentStatus, log: { log: () => {}, warn: () => {} } }));

    const result = await gates.evaluate('expand-content', { page: 'https://acme.com/page' });

    assert.match(result.blockedReason, /component template/i);
  });

  test('the mapping gate still wins over the design gate when both would block — unchanged precedence', async () => {
    const designAgentStatus = async () => ({ state: 'failed', detail: 'Design Agent setup failed.' });
    const unmappedSite = { id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', auto_remediation_enabled: true, url_file_map: {} };
    const gates = createRecommendationGates(1, unmappedSite, {
      ...neutralDeps(), designAgentStatus, healFn: async () => null, fetchTree: async () => ({ files: [], truncated: false }),
    });

    const result = await gates.evaluate('expand-content', { page: 'https://acme.com/page' });

    assert.doesNotMatch(result.blockedReason || '', /Design Agent/, 'the page-mapping reason must win — no point discussing a template for a page we cannot even locate a file for');
  });
});

describe('createRecommendationGates — faq/qa-content vs an already-schema\'d file', () => {
  // Mirrors the /resources/?type=report vs ?type=ebook vs ?type=webinar
  // shape: several distinct GSC URLs that all resolve (resolveFile matches on
  // pathname only) to the SAME file.
  const mappedSite = { id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', url_file_map: { pages: { '/resources/': { file: 'src/pages/resources.njk' } } } };

  test('drops a qa-content candidate whose file already carries an FAQPage schema', async () => {
    const gates = createRecommendationGates(1, mappedSite, {
      ...neutralDeps(), fetchFile: async () => ({ content: '<script type="application/ld+json">{"@type":"FAQPage"}</script>' }),
    });

    const result = await gates.evaluate('qa-content', { page: 'https://acme.com/resources/?type=ebook' });

    assert.equal(result.drop, 'faq-schema-already-present');
  });

  test('drops a faq candidate the same way', async () => {
    const gates = createRecommendationGates(1, mappedSite, {
      ...neutralDeps(), fetchFile: async () => ({ content: '{"@type": "FAQPage"}' }),
    });

    const result = await gates.evaluate('faq', { page: 'https://acme.com/resources/?type=webinar' });

    assert.equal(result.drop, 'faq-schema-already-present');
  });

  test('does not drop when the file has no FAQPage schema yet', async () => {
    const gates = createRecommendationGates(1, mappedSite, {
      ...neutralDeps(), fetchFile: async () => ({ content: '<div>no schema here</div>' }),
    });

    const result = await gates.evaluate('qa-content', { page: 'https://acme.com/resources/?type=report' });

    assert.equal(result.drop, null);
  });

  test('does not drop a non-faq generator sharing the same schema\'d file', async () => {
    const gates = createRecommendationGates(1, mappedSite, {
      ...neutralDeps(), fetchFile: async () => ({ content: '<script type="application/ld+json">{"@type":"FAQPage"}</script>' }),
    });

    const result = await gates.evaluate('meta-title', { page: 'https://acme.com/resources/?type=ebook' });

    assert.equal(result.drop, null);
  });
});

// The stale-gate fix. This gate used to mirror a hard 422 in generateDraft;
// that 422 was removed (routes/action-center.js now warns and generates with
// whatever the render path can produce), but the demotion here stayed — so
// real, shippable faq/expand-content/internal-links/qa-content work kept
// being forced to the 'manual' tier on behalf of a block that no longer
// existed. These cover the replacement rule: block only when the render path
// would genuinely fall through to generic DEFAULT_* markup.
describe('createRecommendationGates — design context availability (not stored-template presence)', () => {
  // A real v2 profile: enough for design-profile.js's projectors to compose a
  // template for every marker-merge action type.
  const USABLE_PROFILE = {
    version: 2,
    typography: {
      heading: { section: 'text-3xl font-bold', item: 'text-xl font-semibold' },
      body: 'text-gray-600 leading-relaxed',
      link: 'text-blue-600 underline',
    },
    color: { primary: '#111827', background: '#ffffff', text: '#374151' },
    spacing: { section: 'py-12', stack: 'space-y-4' },
    layout: { container: 'max-w-4xl mx-auto px-4' },
    components: {
      accordion: { wrapper: 'divide-y', trigger: 'font-medium py-3', panel: 'pb-3 text-gray-600' },
      button: { primary: 'btn btn-primary' },
      card: { wrapper: 'rounded-lg border p-6', body: 'mt-2' },
    },
    responsive: { breakpoints: ['sm:', 'md:'] },
  };

  const siteWith = (siteRoot) => ({
    id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', auto_remediation_enabled: true,
    url_file_map: { pages: { '/page': { file: 'src/pages/page.njk' } }, ...(siteRoot ? { siteRoot } : {}) },
  });
  const deps = () => ({ ...neutralDeps(), fetchFile: async () => ({ content: 'ok' }), designAgentStatus: async () => null });

  for (const generatorId of ['faq', 'expand-content', 'internal-links', 'qa-content']) {
    test(`${generatorId} is NOT blocked when the site's design profile can project a template`, async () => {
      const gates = createRecommendationGates(1, siteWith({ designProfile: USABLE_PROFILE }), deps());

      const result = await gates.evaluate(generatorId, { page: 'https://acme.com/page' });

      assert.equal(result.drop, null);
      assert.equal(
        result.blockedReason, null,
        `${generatorId} renders through marker-merge's projection branch (the site's own typography and components), so there is nothing to block on`,
      );
    });
  }

  test('still blocked when there is no design knowledge at all — the fix would be generic DEFAULT_* markup', async () => {
    const gates = createRecommendationGates(1, siteWith(null), deps());

    const result = await gates.evaluate('faq', { page: 'https://acme.com/page' });

    assert.equal(result.drop, null, 'a real finding is never dropped — it stays visible');
    assert.ok(result.blockedReason, 'blocked, because nothing about this site is known yet');
  });

  test('still blocked when a stored profile exists but is too incomplete to project from', async () => {
    const unusable = { version: 2, typography: {}, layout: {} };
    const gates = createRecommendationGates(1, siteWith({ designProfile: unusable }), deps());

    const result = await gates.evaluate('expand-content', { page: 'https://acme.com/page' });

    assert.ok(result.blockedReason);
  });

  test('a verified stored template still passes on its own, with no profile present', async () => {
    const stored = {
      componentTemplates: {
        faq: {
          wrapper: '<dl class="divide-y">{{ROWS}}</dl>',
          row: '<dt>{{QUESTION}}</dt><dd>{{ANSWER}}</dd>',
          verifiedAt: new Date().toISOString(),
          verifiedBy: 'test',
        },
      },
    };
    const gates = createRecommendationGates(1, siteWith(stored), deps());

    const result = await gates.evaluate('faq', { page: 'https://acme.com/page' });

    assert.equal(result.blockedReason, null);
  });

  test("action types with no component-template concept are unaffected", async () => {
    const gates = createRecommendationGates(1, siteWith(null), deps());

    const result = await gates.evaluate('meta-title', { page: 'https://acme.com/page' });

    assert.equal(result.blockedReason, null);
  });
});

// zunkireelabs-web replaced its homepage template on 2 Oct 2026; the stored mapping kept pointing at the deleted file and every
// homepage finding was silently dropped as 'file-missing'. A missing mapped file on a LIVE page is a stale mapping: blocked and
// visible, never dropped as if the finding were unreal.
describe('createRecommendationGates — a missing mapped file on a live page is a stale mapping, not an unreal finding', () => {
  const site = {
    id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', auto_remediation_enabled: true,
    url_file_map: { pages: { '/': { file: 'src/pages/index.njk' } } },
  };
  test('file gone, page live -> kept, blocked, with the stale-mapping reason', async () => {
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async () => null, checkPageLive: async () => true });
    const out = await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    assert.equal(out.drop, null);
    assert.match(out.blockedReason, /mapping is stale/);
    assert.match(out.blockedReason, /src\/pages\/index\.njk/);
  });
  test('file gone, page gone -> dropped as before', async () => {
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async () => null, checkPageLive: async () => false });
    const out = await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    assert.equal(out.drop, 'file-missing');
  });
  test('the liveness check runs once per page per pass', async () => {
    let n = 0;
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async () => null, checkPageLive: async () => { n++; return true; } });
    await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    await gates.evaluate('expand-content', { page: 'https://acme.com/' });
    assert.equal(n, 1);
  });
});

describe('createRecommendationGates — Zennly pages that were blocked for no good reason', () => {
  const site = {
    id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', auto_remediation_enabled: true,
    url_file_map: {
      pages: { '/businesses/blog/one': { file: 'src/app/one/page.tsx' }, '/nepal': { file: 'src/app/[...unmatched]/page.tsx' } },
      sitePolicy: { audiences: [{ id: 'business', blogTarget: { dir: 'src/content/business-blog', extension: '.json', urlPattern: '/businesses/blog/{slug}' } }] },
    },
  };
  const fetchFile = async (_s, path) => (path === 'src/content/business-blog/one.json' ? { content: '{"title":"T","body":"<p>x</p>"}' } : path.includes('unmatched') ? { content: 'export default () => null' } : null);
  test('a JSON post is not blocked by an old page entry whose file is gone', async () => {
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile, checkPageLive: async () => true });
    assert.deepEqual(await gates.evaluate('meta-title', { page: 'https://acme.com/businesses/blog/one' }), { drop: null, blockedReason: null });
  });
  test('a shared-template address that redirects elsewhere is dropped; one that does not stays blocked', async () => {
    const run = (moved) => createRecommendationGates(1, site, { ...neutralDeps(), fetchFile, checkPageMoved: async () => moved }).evaluate('meta-title', { page: 'https://acme.com/nepal' });
    assert.equal((await run(true)).drop, 'page-moved'); assert.match((await run(false)).blockedReason, /shared template/);
  });
  test('a page the site builds from live data names the route file to improve; one with no route of its own stays a shared-template block', async () => {
    const own = 'src/app/(shop)/areas/[area]/[service]/page.tsx';
    const s = { ...site, url_file_map: { patterns: [{ match: '^/(.+)/?$', file: 'src/app/(shop)/[...unmatched]/page.tsx' }] } };
    const run = (path) => createRecommendationGates(1, s, {
      ...neutralDeps(), checkPageMoved: async () => false, fetchTree: async () => ({ files: [own, 'src/app/(shop)/areas/[area]/page.tsx'], truncated: false }), fetchFile: async (_s, f) => ({ content: f === own ? 'export async function generateMetadata() {}' : 'x' }),
    }).evaluate('meta-title', { page: `https://acme.com${path}` });
    const live = await run('/areas/kathmandu/nails');
    assert.equal(live.drop, null); assert.equal(liveDataRouteOf(live.blockedReason), own);
    assert.match((await run('/other/kathmandu/nails')).blockedReason, /shared template/);
  });
});

// Gate-level behaviour of the automatic repair (module-level cases live in stale-mapping-repair.test.js).
describe('createRecommendationGates — stale mapping repair continues or blocks', () => {
  const site = {
    id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', auto_remediation_enabled: true,
    url_file_map: { pages: { '/': { file: 'src/pages/index.njk' } } },
  };
  const files = { 'src/pages/homepage-v2.njk': { content: '---\npermalink: /\n---\n<h1>Hi</h1>' } };
  const fetchFile = async (_s, path) => files[path] || null;
  test('repaired -> the site map is updated, the stale block is gone and the same finding is re-evaluated against the new file', async () => {
    let repairs = 0;
    const repairStaleMapping = async (s, page, oldFile) => {
      repairs++;
      return { outcome: 'repaired', oldFile, newFile: 'src/pages/homepage-v2.njk', site: { ...s, url_file_map: { pages: { '/': { file: 'src/pages/homepage-v2.njk' } } } } };
    };
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile, checkPageLive: async () => true, repairStaleMapping });
    const out = await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    assert.equal(repairs, 1);
    assert.equal(out.drop, null);
    assert.doesNotMatch(out.blockedReason || '', /mapping is stale/);
    assert.equal(gates.site.url_file_map.pages['/'].file, 'src/pages/homepage-v2.njk');
  });
  for (const [outcome, extra, pattern] of [
    ['no-match', {}, /Manual re-mapping is required/],
    ['ambiguous', { candidates: ['a.njk', 'b.njk'] }, /a\.njk, b\.njk/],
    ['unverifiable', { reason: 'timed out' }, /retried on the next pass/],
  ]) {
    test(`${outcome} -> finding stays visible and blocked, never dropped`, async () => {
      const repairStaleMapping = async (_s, _p, oldFile) => ({ outcome, oldFile, ...extra });
      const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile, checkPageLive: async () => true, repairStaleMapping });
      const out = await gates.evaluate('meta-title', { page: 'https://acme.com/' });
      assert.equal(out.drop, null);
      assert.match(out.blockedReason, pattern);
    });
  }
  test('page not live -> no repair is attempted and the finding drops as before', async () => {
    let repairs = 0;
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile, checkPageLive: async () => false, repairStaleMapping: async () => { repairs++; } });
    const out = await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    assert.equal(repairs, 0);
    assert.equal(out.drop, 'file-missing');
  });
  test('a repair that throws is unverifiable: blocked, visible, nothing dropped', async () => {
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile, checkPageLive: async () => true, repairStaleMapping: async () => { throw new Error('boom'); } });
    const out = await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    assert.equal(out.drop, null);
    assert.match(out.blockedReason, /could not be verified/);
  });
  test('two findings on one page cause one repair attempt per pass', async () => {
    let repairs = 0;
    const repairStaleMapping = async (_s, _p, oldFile) => { repairs++; return { outcome: 'no-match', oldFile }; };
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile, checkPageLive: async () => true, repairStaleMapping });
    await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    await gates.evaluate('expand-content', { page: 'https://acme.com/' });
    assert.equal(repairs, 1);
  });
});

// End to end through the REAL gate and the REAL repair (only GitHub, the database and the live-page probe are faked): the homepage
// case from zunkireelabs-web. index.njk was deleted, homepage-v2.njk declares permalink /.
describe('stale mapping repair — homepage end to end', () => {
  const mk = (extraFiles = {}) => {
    const tree = { 'src/pages/homepage-v2.njk': { content: '---\npermalink: /\n---\n<h1>Hi</h1>' }, 'src/pages/about.njk': { content: '---\npermalink: /about/\n---\n' }, ...extraFiles };
    const site = { id: 7, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', website_domain: 'acme.com', auto_remediation_enabled: true,
      url_file_map: { pages: { '/': { file: 'src/pages/index.njk' } } } };
    const state = { site, writes: [], audits: [] };
    const repair = (s, page, oldFile, o) => repairStaleFileMapping(s, page, oldFile, {
      ...o, loadSite: async () => state.site,
      persist: async (a) => { state.writes.push(a); state.site = { ...state.site, url_file_map: a.urlFileMap }; return state.site; },
      record: async (id, r) => { state.audits.push(r); return true; },
    });
    const deps = { ...neutralDeps(), checkPageLive: async () => true, repairStaleMapping: repair,
      fetchTree: async () => ({ files: Object.keys(tree), truncated: false }), fetchFile: async (_s, path) => tree[path] || null };
    return { state, deps };
  };
  test('stale index.njk is detected, homepage-v2.njk is found by permalink, the mapping is repaired and the finding is not blocked by it', async () => {
    const { state, deps } = mk();
    const gates = createRecommendationGates(7, state.site, deps);
    const out = await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    assert.equal(state.writes.length, 1);
    assert.equal(state.site.url_file_map.pages['/'].file, 'src/pages/homepage-v2.njk');
    assert.equal(out.drop, null);
    assert.doesNotMatch(out.blockedReason || '', /stale|no longer exists/);
    assert.equal(state.audits[0].detail.oldFile, 'src/pages/index.njk');
    assert.equal(state.audits[0].detail.newFile, 'src/pages/homepage-v2.njk');
    // a second finding on the same page reuses the repaired map: no second write
    await gates.evaluate('expand-content', { page: 'https://acme.com/' });
    assert.equal(state.writes.length, 1);
  });
  test('two files claim permalink / -> stays blocked and visible with both candidates, nothing written', async () => {
    const { state, deps } = mk({ 'src/pages/home-copy.njk': { content: '---\npermalink: /\n---\n' } });
    const gates = createRecommendationGates(7, state.site, deps);
    const out = await gates.evaluate('meta-title', { page: 'https://acme.com/' });
    assert.equal(out.drop, null);
    assert.match(out.blockedReason, /home-copy\.njk/);
    assert.match(out.blockedReason, /homepage-v2\.njk/);
    assert.equal(state.writes.length, 0);
  });
});

// A numbered page of a list (/blog/page/3) has no file of its own by design. Its card used to say "No url_file_map entry resolves ..." (a setup
// problem to repair), which was false: nothing is missing. It now states the real reason.
describe('createRecommendationGates — numbered list pages are not reported as a mapping gap', () => {
  const site = { id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', auto_remediation_enabled: true, url_file_map: {} };
  const run = async (generatorId, page) => {
    let healed = 0;
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), healFn: async () => { healed++; return null; } });
    const out = await gates.evaluate(generatorId, { page });
    return { out, healed };
  };
  test('a content fix on /blog/page/3 says what is true, and never tries to heal a mapping', async () => {
    for (const g of ['schema', 'faq', 'qa-content']) {
      const { out, healed } = await run(g, 'https://acme.com/blog/page/3/');
      assert.match(out.blockedReason, /numbered page of a list/, g);
      assert.match(out.blockedReason, /Nothing needs to be set up/, g);
      assert.doesNotMatch(out.blockedReason, /url_file_map|connect-repo/, g);
      assert.equal(healed, 0, `${g}: no mapping repair attempted`);
    }
  });
  test('a language-prefixed numbered page is the same', async () => {
    const { out } = await run('schema', 'https://acme.com/de/blog/page/12');
    assert.match(out.blockedReason, /numbered page of a list/);
  });
  test('an ordinary unmapped page keeps the mapping reason (and does try to heal)', async () => {
    const { out, healed } = await run('schema', 'https://acme.com/blog/some-post/');
    assert.match(out.blockedReason, /No url_file_map entry resolves/);
    assert.equal(healed, 1);
  });
  test('a page that merely contains "page" in its name is not mistaken for a numbered page', async () => {
    const { out } = await run('schema', 'https://acme.com/landing-page/3-things/');
    assert.match(out.blockedReason, /No url_file_map entry resolves/);
  });
});

describe('createRecommendationGates — GA4 measurement id (property id is not a measurement id)', () => {
  const ga4Site = { ...baseSite, ga4_property_id: '561094281', ga4_measurement_id: null };
  const gates = (ensureGa4Id, site = ga4Site) => createRecommendationGates(1, site, { ...neutralDeps(), ensureGa4Id });

  test('blocks with the exact thing needed when no measurement id can be found', async () => {
    const g = gates(async () => ({ status: 'no-web-stream' }));
    const r = await g.evaluate('analytics-install', { provider: 'ga4', page: 'https://example.com/' });
    assert.match(r.blockedReason, /^Needs input: .*no web data stream/i);
  });
  test('does not block when the id is discovered from the connected property', async () => {
    const g = gates(async () => ({ status: 'found', measurementId: 'G-FOUND0001', saved: true }));
    const r = await g.evaluate('analytics-install', { provider: 'ga4', page: 'https://example.com/' });
    assert.doesNotMatch(r.blockedReason || '', /Needs input/);
  });
  test('a temporary lookup failure never blocks (it is not a client problem)', async () => {
    const g = gates(async () => ({ status: 'unavailable' }));
    const r = await g.evaluate('analytics-install', { provider: 'ga4', page: 'https://example.com/' });
    assert.doesNotMatch(r.blockedReason || '', /Needs input/);
    const g2 = gates(async () => { throw new Error('boom'); });
    assert.doesNotMatch((await g2.evaluate('analytics-install', { provider: 'ga4', page: 'https://example.com/' })).blockedReason || '', /Needs input/);
  });
  test('a stored measurement id skips discovery entirely', async () => {
    const g = gates(async () => { throw new Error('must not be called'); }, { ...ga4Site, ga4_measurement_id: 'G-STORED0001' });
    const r = await g.evaluate('analytics-install', { provider: 'ga4', page: 'https://example.com/' });
    assert.doesNotMatch(r.blockedReason || '', /Needs input/);
  });
  test('Facebook Pixel is never gated on the GA4 lookup', async () => {
    const g = gates(async () => { throw new Error('must not be called'); });
    const r = await g.evaluate('analytics-install', { provider: 'facebook-pixel', page: 'https://example.com/' });
    assert.doesNotMatch(r.blockedReason || '', /Needs input/);
  });
});

// The tests above only show that the GA4 gate itself stays quiet. These use a site that is otherwise COMPLETELY ready for an
// analytics install (its homepage mapped to a real file that exists), so the result is the whole gate system's verdict: the only
// thing that differs between "blocked" and "unblocked" is whether a valid measurement ID exists.
describe('createRecommendationGates — a valid GA4 measurement ID fully unblocks the install', () => {
  const PAGE = 'https://example.com/';
  const ready = (over = {}) => ({ ...baseSite, ga4_property_id: '561094281', ga4_measurement_id: null, url_file_map: { pages: { '/': { file: 'src/pages/index.njk' } } }, ...over });
  const gates = (site, ensureGa4Id) => createRecommendationGates(1, site, {
    ...neutralDeps(), ensureGa4Id,
    fetchFile: async () => ({ content: '<html><head></head><body>home</body></html>' }),
  });

  test('control: with no measurement ID anywhere, the ready site is blocked with "Needs input"', async () => {
    const r = await gates(ready(), async () => ({ status: 'no-web-stream' })).evaluate('analytics-install', { provider: 'ga4', page: PAGE });
    assert.equal(r.drop, null);
    assert.match(r.blockedReason, /^Needs input:/);
  });
  test('a measurement ID discovered from the connected property leaves NO block and NO drop', async () => {
    const r = await gates(ready(), async () => ({ status: 'found', measurementId: 'G-FOUND0001', saved: true })).evaluate('analytics-install', { provider: 'ga4', page: PAGE });
    assert.equal(r.drop, null);
    assert.equal(r.blockedReason, null);
  });
  test('a stored measurement ID leaves NO block, and discovery is not called', async () => {
    let called = 0;
    const r = await gates(ready({ ga4_measurement_id: 'G-STORED0001' }), async () => { called++; return { status: 'no-web-stream' }; }).evaluate('analytics-install', { provider: 'ga4', page: PAGE });
    assert.equal(r.blockedReason, null);
    assert.equal(called, 0);
  });
  test('the same recommendation clears on the next sync once the ID appears (blocked -> unblocked, nothing else changed)', async () => {
    let id = null;
    const site = ready();
    const g = gates(site, async () => (id ? { status: 'found', measurementId: id } : { status: 'ambiguous' }));
    assert.match((await g.evaluate('analytics-install', { provider: 'ga4', page: PAGE })).blockedReason, /^Needs input:/);
    id = 'G-LATER00001';
    assert.equal((await gates(site, async () => ({ status: 'found', measurementId: id })).evaluate('analytics-install', { provider: 'ga4', page: PAGE })).blockedReason, null);
  });
  test('a property ID typed into the measurement-ID field is not accepted as one', async () => {
    const r = await gates(ready({ ga4_measurement_id: '561094281' }), async () => ({ status: 'no-web-stream' })).evaluate('analytics-install', { provider: 'ga4', page: PAGE });
    assert.match(r.blockedReason, /^Needs input:/);
  });
});


describe('createRecommendationGates — declared not applicable and template-supplied actions', () => {
  const O = 'https://acme.com';
  const mk = (url_file_map) => ({ id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', url_file_map });
  const decl = { match: '^/products/(orca|search)/?$', actions: ['schema', 'internal-links'], reason: 'rendered from the data file' };

  test('a declared action is dropped before anything is read or drafted', async () => {
    let reads = 0;
    const gates = createRecommendationGates(1, mk({ pages: { '/products/orca': { file: 'src/pages/products/orca.njk' } }, notApplicable: [decl] }), { ...neutralDeps(), fetchFile: async () => { reads++; return { content: '' }; } });
    const r = await gates.evaluate('schema', { page: `${O}/products/orca/` });
    assert.equal(r.drop, 'declared-not-applicable');
    assert.equal(reads, 0);
  });
  test('the declaration covers only the listed actions and pages', async () => {
    const site = mk({ pages: { '/products/orca': { file: 'src/pages/products/orca.njk' }, '/products/ai-crm': { file: 'src/pages/products/ai-crm.njk' } }, notApplicable: [decl] });
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async () => ({ content: '<section><p>Body text for this page.</p></section>' }) });
    assert.notEqual((await gates.evaluate('faq', { page: `${O}/products/orca/` })).drop, 'declared-not-applicable');
    assert.notEqual((await gates.evaluate('schema', { page: `${O}/products/ai-crm/` })).drop, 'declared-not-applicable');
  });
  test('a declaration without a reason is ignored', async () => {
    const site = mk({ pages: { '/products/orca': { file: 'src/pages/products/orca.njk' } }, notApplicable: [{ ...decl, reason: '' }] });
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async () => ({ content: '<section><p>Body text for this page.</p></section>' }) });
    assert.notEqual((await gates.evaluate('schema', { page: `${O}/products/orca/` })).drop, 'declared-not-applicable');
  });
  test('schema on a data-to-component page is blocked before any draft, with the reason', async () => {
    const site = mk({ pages: { '/study-in-x': { file: 'src/app/study-in-x/page.tsx' } } });
    const gates = createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async () => ({ content: 'export default function P() { return <CountryPageTemplate data={xData} />; }' }) });
    const r = await gates.evaluate('schema', { page: `${O}/study-in-x` });
    assert.equal(r.drop, null);
    assert.match(r.blockedReason, /structured data/);
  });
  test('faq on a faqSchemaOnly page is dropped, but a configured adapter is left to decide for itself', async () => {
    const content = 'const post = { "faqItems": [], "faqSchemaOnly": true };\nexport default function P() { return <GeneratedBlogPost {...post} />; }';
    const noAdapter = mk({ pages: { '/post-a': { file: 'src/app/post-a/page.tsx' } } });
    const withAdapter = mk({ pages: { '/post-a': { file: 'src/app/post-a/page.tsx', adapters: { faq: { id: 'page-data-object' } } } } });
    const g1 = createRecommendationGates(1, noAdapter, { ...neutralDeps(), fetchFile: async () => ({ content }) });
    assert.equal((await g1.evaluate('faq', { page: `${O}/post-a` })).drop, 'page-has-own-faq');
    const g2 = createRecommendationGates(1, withAdapter, { ...neutralDeps(), fetchFile: async () => ({ content }) });
    assert.notEqual((await g2.evaluate('faq', { page: `${O}/post-a` })).drop, 'page-has-own-faq');
  });
  test('a page that permanently redirects elsewhere is dropped, whether its file is gone or it was never mapped; a failed check proves nothing', async () => {
    const site = mk({ pages: { '/old': { file: 'src/app/old/page.tsx' } } });
    const deps = (moved) => ({ ...neutralDeps(), checkPageLive: async () => true, checkPageMoved: async () => moved, fetchFile: async () => null });
    assert.equal((await createRecommendationGates(1, site, deps(true)).evaluate('internal-links', { page: `${O}/old` })).drop, 'page-moved');
    assert.equal((await createRecommendationGates(1, site, deps(true)).evaluate('internal-links', { page: `${O}/never-mapped` })).drop, 'page-moved');
    const notMoved = await createRecommendationGates(1, site, deps(false)).evaluate('internal-links', { page: `${O}/old` });
    assert.equal(notMoved.drop, null);
    assert.match(notMoved.blockedReason, /stale/);
  });
  test('a translation of a template page is dropped; of a Markdown page it goes ahead', async () => {
    const site = mk({ pages: { '/': { file: 'src/index.njk' }, '/a': { file: 'src/a.md' } }, renderCapabilities: { extensions: { '.njk': { markdown: false }, '.md': { markdown: true } } } });
    const run = (page) => createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async () => ({ content: 'x' }) }).evaluate('translation', { page, targetLanguage: 'Chinese' });
    assert.equal((await run(`${O}/`)).drop, 'translation-source-not-markdown');
    assert.equal((await run(`${O}/a`)).drop, null);
  });
  test('a page with its own file behind a [slug] route is mapped to that file and judged again', async () => {
    const adapter = { id: 'portable-text-post-body', bodyField: 'content', urlPattern: '^/([^/]+)/?$', contentFile: 'posts/{key}.json' };
    const site = mk({ patterns: [{ match: '^/([^/]+)/?$', file: 'src/app/[slug]/page.tsx', adapters: { 'expand-content': adapter } }] });
    const own = mk({ pages: { '/p': { file: 'src/app/p/page.tsx' } } });
    const page = 'const d = { sections: [{ heading: "H", body: "B" }] };\nexport default function P() { return <GeneratedBlogPost {...d} />; }';
    const run = (mapped) => createRecommendationGates(1, site, { ...neutralDeps(), mapStaticRouteFn: async () => mapped, fetchFile: async (_s, f) => (f.endsWith('.json') ? null : { content: page }) }).evaluate('expand-content', { page: `${O}/p` });
    assert.match((await run(null)).blockedReason, /not a known post/);
    assert.doesNotMatch((await run(own)).blockedReason || '', /not a known post/);
  });
  test('samePageAddress treats trailing-slash and www hops as the same page', () => {
    assert.equal(samePageAddress('https://zennly.io/blog/a/', 'https://www.zennly.io/blog/a'), true);
    assert.equal(samePageAddress('https://zunkireelabs.com/services/', 'https://zunkireelabs.com/solutions/'), false);
  });
  test('a sign-in screen closes; Q&A on a shared category list closes', async () => {
    const site = mk({ patterns: [{ match: '^/category/[^/]+/?$', file: 'src/app/category/[slug]/page.tsx' }] });
    const run = (type, path) => createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async () => ({ content: 'export default function P() { return <main><p>x</p></main>; }' }) }).evaluate(type, { page: `${O}${path}` });
    assert.equal((await run('qa-content', '/affiliate-dashboard')).drop, 'app-screen');
    assert.equal((await run('qa-content', '/category/canada')).drop, 'category-list-qa');
  });
  test('data-object pages: Q&A on a page already showing its FAQ is dropped, links with no template slot are dropped, sections and relatedLinks are not blocked', async () => {
    const site = mk({ pages: { '/p': { file: 'src/app/p/page.tsx' } } });
    const tplImport = 'import CountryPageTemplate from "@/components/ui/CountryPageTemplate";\n';
    const withFaq = `${tplImport}const d = { faqItems: [{ question: "Q?", answer: "A." }] };\nexport default function P() { return <CountryPageTemplate data={d} />; }`;
    const withSections = `${tplImport}const d = { sections: [{ heading: "H", body: "B" }], faqItems: [] };\nexport default function P() { return <CountryPageTemplate data={d} />; }`;
    const gate = (page, tpl) => createRecommendationGates(1, site, { ...neutralDeps(), fetchFile: async (_s, path) => ({ content: path.includes('components') ? tpl : page }) });
    assert.equal((await gate(withFaq, 'x').evaluate('qa-content', { page: `${O}/p` })).drop, 'page-already-shows-faq');
    assert.equal((await gate(withFaq.replace(/\{ question[^}]*\}/, ''), 'x').evaluate('qa-content', { page: `${O}/p` })).drop, null, 'no FAQ yet: still blocked, not dropped');
    assert.equal((await gate(withFaq, 'data.countryName').evaluate('internal-links', { page: `${O}/p` })).drop, 'template-has-no-links-slot');
    const links = await gate(withFaq, 'data.relatedLinks').evaluate('internal-links', { page: `${O}/p` });
    assert.doesNotMatch(String(links.blockedReason), /no page markup/);
    assert.equal((await gate(withSections, 'data.countryName').evaluate('qa-content', { page: `${O}/p` })).drop, 'qa-is-page-content', 'no Q&A writer for a data object: done as page content');
    const expand = await gate(withSections, 'data.countryName').evaluate('expand-content', { page: `${O}/p` });
    assert.doesNotMatch(String(expand.blockedReason), /no page markup/);
  });
});

describe('createRecommendationGates — net-new page types a site builds by hand', () => {
  const mk = (url_file_map) => ({ id: 8862, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', url_file_map });
  test('a declared type is dropped before any repair or draft, with no target configured', async () => {
    let heals = 0;
    const gates = createRecommendationGates(1, mk({ newContentNotApplicable: { 'cookie-policy': 'Exists at /cookie-policy, maintained by hand.' } }), { ...neutralDeps(), healContentTargetFn: async () => { heals++; return null; } });
    const r = await gates.evaluate('cookie-policy', {});
    assert.equal(r.drop, 'declared-not-applicable');
    assert.equal(heals, 0);
  });
  test('an undeclared type with no target is still blocked with the same reason as before', async () => {
    const gates = createRecommendationGates(1, mk({ newContentNotApplicable: { 'cookie-policy': 'x.' } }), { ...neutralDeps(), healContentTargetFn: async () => null });
    const r = await gates.evaluate('landing-page', {});
    assert.equal(r.drop, null);
    assert.match(r.blockedReason, /newContentTargets\["landing-page"\]/);
  });
  test('a declaration without a reason does not hide the block', async () => {
    const gates = createRecommendationGates(1, mk({ newContentNotApplicable: { 'cookie-policy': '' } }), { ...neutralDeps(), healContentTargetFn: async () => null });
    assert.equal((await gates.evaluate('cookie-policy', {})).drop, null);
  });
});

describe('createRecommendationGates — a site with areas is judged area by area', () => {
  const areaSite = {
    id: 8872, repo_owner: 'acme', repo_name: 'zennly', repo_default_branch: 'main',
    url_file_map: {
      areas: [
        { name: 'business', include: ['/businesses'], override: { mounts: [{ prefix: '/businesses' }], pages: { '/faq': { file: 'marketing/src/faq.njk', markers: { 'meta-title': 'SEOAI:TITLE' } } } } },
        { name: 'marketplace', include: [], exclude: ['/businesses'], override: { pages: { '/search': { file: 'src/app/search/page.tsx' } } } },
      ],
    },
  };
  const calls = { heal: 0 };
  const deps = () => ({ ...neutralDeps(), healFn: async () => { calls.heal++; return null; }, healContentTargetFn: async () => { calls.heal++; return null; } });

  test('a page mapped in ITS area is not reported unmapped', async () => {
    const gates = createRecommendationGates(8872, areaSite, deps());
    const r = await gates.evaluate('meta-title', { page: 'https://zennly.io/search' });
    assert.doesNotMatch(r.blockedReason || '', /No url_file_map entry/);
  });

  test('the same path in the OTHER area is unmapped: /businesses/search is not the marketplace /search', async () => {
    const gates = createRecommendationGates(8872, areaSite, deps());
    const r = await gates.evaluate('meta-title', { page: 'https://zennly.io/businesses/search' });
    assert.match(r.blockedReason, /No url_file_map entry resolves https:\/\/zennly\.io\/businesses\/search/);
  });

  test('inside an area nothing self-heals, so no map write can be attempted', async () => {
    calls.heal = 0;
    const gates = createRecommendationGates(8872, areaSite, deps());
    await gates.evaluate('meta-title', { page: 'https://zennly.io/businesses/pricing' });
    await gates.evaluate('blog-outline', {});
    assert.equal(calls.heal, 0);
  });

  test('a declaration in one area does not drop the same action in the other', async () => {
    const s = structuredClone(areaSite);
    s.url_file_map.areas[0].override.notApplicable = [{ match: '/faq', actions: ['faq'], reason: 'FAQ is part of the template.' }];
    s.url_file_map.areas[1].override.pages['/faq'] = { file: 'src/app/faq/page.tsx' };
    const gates = createRecommendationGates(8872, s, deps());
    assert.equal((await gates.evaluate('faq', { page: 'https://zennly.io/businesses/faq' })).drop, 'declared-not-applicable');
    assert.notEqual((await gates.evaluate('faq', { page: 'https://zennly.io/faq' })).drop, 'declared-not-applicable');
  });

  test('a site without areas gets the original gates object (behaviour unchanged)', async () => {
    const gates = createRecommendationGates(1, baseSite, neutralDeps());
    assert.equal(typeof gates.evaluate, 'function');
    assert.equal(typeof gates.cachedFetchFile, 'function');
  });
});

describe('createRecommendationGates: a shared template is design, the page content lives in a data store', () => {
  const POST = 'https://example.com/alpha-post';
  const shared = {
    id: 8862, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', website_domain: 'example.com',
    url_file_map: { patterns: [{ match: '^/([^/]+)/?$', file: 'src/app/[slug]/page.tsx' }] },
  };
  const withFile = () => ({
    ...neutralDeps(),
    fetchFile: async (_s, path) => (path === 'src/app/[slug]/page.tsx' ? { content: 'export default function P() { return null; }' } : null),
    fetchTree: async () => ({ files: ['src/app/[slug]/page.tsx'], truncated: false }),
  });

  test('blocked as a shared template when no store is found, exactly as before', async () => {
    let looked = 0;
    const gates = createRecommendationGates(8862, shared, { ...withFile(), healTemplateStoreFn: async () => { looked++; return null; } });
    const r = await gates.evaluate('meta-title', { page: POST });
    assert.equal(looked, 1, 'it looked for a store before giving up');
    assert.match(String(r.blockedReason), /shared template/);
  });

  test('not blocked once the page\'s data store is found and its adapter saved for the page', async () => {
    const adapter = { id: 'ts-keyed-record-fields', dataFile: 'src/data/post-seo-overrides.ts', exportName: 'postSeoOverrides', urlPattern: '^/([^/]+)/?$' };
    const healTemplateStoreFn = async (site) => ({ ...site, url_file_map: { ...site.url_file_map, pages: { '/alpha-post': { adapters: { 'meta-title': adapter } } } } });
    const gates = createRecommendationGates(8862, shared, { ...withFile(), healTemplateStoreFn });
    const r = await gates.evaluate('meta-title', { page: POST });
    assert.ok(!/shared template/.test(String(r.blockedReason)), `still blocked as a shared template: ${r.blockedReason}`);
  });

  test('a failing store lookup never takes the pass down: the page stays blocked with the reason', async () => {
    const gates = createRecommendationGates(8862, shared, { ...withFile(), healTemplateStoreFn: async () => { throw new Error('GitHub down'); } });
    const r = await gates.evaluate('meta-title', { page: POST });
    assert.match(String(r.blockedReason), /shared template/);
  });
});

describe('createRecommendationGates: a post body adapter blocks a raw-HTML post once, with the reason', () => {
  const POST = 'https://example.com/alpha-post';
  const blk = (t) => ({ _key: 'k', _type: 'block', children: [{ _key: 's', _type: 'span', marks: [], text: t }], markDefs: [], style: 'normal' });
  const cfg = { id: 'portable-text-post-body', contentFile: 'src/content/blog/posts/{key}.json', urlPattern: '^/([^/]+)/?$' };
  const site = {
    id: 8862, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main', website_domain: 'example.com',
    url_file_map: { patterns: [{ match: '^/([^/]+)/?$', file: 'src/app/[slug]/page.tsx' }], pages: { '/alpha-post': { adapters: { 'expand-content': cfg } } } },
  };
  const depsFor = (post) => ({
    ...neutralDeps(),
    fetchFile: async (_s, path) => {
      if (path === 'src/app/[slug]/page.tsx') return { content: 'export default function P() { return null; }' };
      if (path === 'src/content/blog/posts/alpha-post.json') return { content: `${JSON.stringify(post, null, 2)}\n` };
      return null;
    },
    fetchTree: async () => ({ files: ['src/app/[slug]/page.tsx', 'src/content/blog/posts/alpha-post.json'], truncated: false }),
  });

  test('an editable block post is not blocked by the body check', async () => {
    const gates = createRecommendationGates(8862, site, depsFor({ title: 'x', content: [blk('A real paragraph of text.')] }));
    const r = await gates.evaluate('expand-content', { page: POST });
    assert.ok(!/raw HTML/.test(String(r.blockedReason)), String(r.blockedReason));
  });
  test('a post that is one raw-HTML page is blocked with the reason, before any AI draft is spent', async () => {
    const raw = { title: 'x', content: [{ _key: 'r', _type: 'rawHtml', html: `<section><h2>Guide</h2><p>${'long text '.repeat(300)}</p></section>` }] };
    const gates = createRecommendationGates(8862, site, depsFor(raw));
    const r = await gates.evaluate('expand-content', { page: POST });
    assert.match(String(r.blockedReason), /raw HTML/);
  });
});

describe('createRecommendationGates — a meta-title that cannot be applied is held before any draft is written', () => {
  const PAGE = 'https://acme.example/blog/a-post';
  // Each test gets its own site id: the sibling pages are cached per site and folder for an hour.
  const siteWith = (id) => ({ ...baseSite, id, url_file_map: { pages: { '/blog/a-post': { file: 'src/blog/a-post.md' } } } });
  const post = (extra = '') => `---\ntitle: "A post"\ndate: 2026-01-01\n${extra}---\n\nBody text here that is long enough to count as a real page of content for the gate.\n`;
  const deps = (siblingFm) => ({
    ...neutralDeps(),
    fetchFile: async (_s, path) => ({ content: path === 'src/blog/a-post.md' ? post() : post(siblingFm), sha: 'x' }),
    fetchTree: async () => ({ files: ['src/blog/a-post.md', 'src/blog/other-1.md', 'src/blog/other-2.md'], truncated: false }),
  });

  test('title is also the visible headline and no sibling has a separate SEO-title field: blocked with the exact reason', async () => {
    const gates = createRecommendationGates(9101, siteWith(9101), deps(''));
    const r = await gates.evaluate('meta-title', { page: PAGE });
    assert.equal(r.drop ?? null, null);
    assert.match(String(r.blockedReason), /front-matter title is also the visible headline/);
  });

  test('a sibling that already uses seoTitle means the site supports one: not blocked by this rule', async () => {
    const gates = createRecommendationGates(9102, siteWith(9102), deps('seoTitle: "A different SEO title"\n'));
    const r = await gates.evaluate('meta-title', { page: PAGE });
    assert.doesNotMatch(String(r.blockedReason || ''), /visible headline/);
  });

  test('the rule is for meta-title only: an FAQ on the same page is not held by it', async () => {
    const gates = createRecommendationGates(9103, siteWith(9103), deps(''));
    const r = await gates.evaluate('faq', { page: PAGE });
    assert.doesNotMatch(String(r.blockedReason || ''), /visible headline/);
  });
});

describe('SRANK-49: the shared gate stops a blog on a landing-page site, whichever producer found it', () => {
  const landing = { ...baseSite, url_file_map: { ...(baseSite.url_file_map || {}), newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md' }, 'landing-page': { mode: 'clone-sibling', topicsAsLandingPages: true } } } };
  test('blog-outline is dropped with its own reason', async () => {
    const r = await createRecommendationGates(1, landing, neutralDeps()).evaluate('blog-outline', { topic: 'x' });
    assert.equal(r.drop, 'landing-site-writes-no-blogs');
  });
  test('a landing page on the same site is not dropped by it', async () => {
    const r = await createRecommendationGates(1, landing, neutralDeps()).evaluate('landing-page', { topic: 'x' });
    assert.notEqual(r.drop, 'landing-site-writes-no-blogs');
  });
});

describe('SRANK-49: internal links on a data-object post are decided before drafting, with the apply route\'s own answer', () => {
  const site = { ...baseSite, id: 8862, website_domain: 'acme.com', url_file_map: { patterns: [{ match: '^/([a-z0-9-]+)/?$', file: 'src/app/$1/page.tsx' }] } };
  const page = 'https://acme.com/how-to-get-your-noc';
  const POST = 'import GeneratedBlogPost from "@/components/GeneratedBlogPost";\n\nconst post = {\n  "title": "NOC",\n  "sections": [\n    { "heading": "A", "body": "b" }\n  ]\n};\n\nexport default function Page() {\n  return <GeneratedBlogPost {...post} />;\n}\n';
  const gatesWith = (tpl) => createRecommendationGates(8862, site, { ...neutralDeps(), fetchFile: async (_s, path) => (path === 'src/app/how-to-get-your-noc/page.tsx' ? { content: POST } : path === 'src/components/GeneratedBlogPost.tsx' ? (tpl == null ? null : { content: tpl }) : null) });
  test('a template that draws its own related cards: dropped before any draft is written', async () => {
    const r = await gatesWith('const related = relatedPosts(slug, categories);').evaluate('internal-links', { page });
    assert.equal(r.drop, 'template-shows-own-related-links');
  });
  test('a post that still carries our earlier managed list is NOT dropped: the removal has to reach the apply step', async () => {
    const withList = POST.replace('"sections": [', '"sections": [\n    /* SEOAI:INTERNALLINKS:START */\n    { heading: "Related guides", body: "- [a](/a)", },\n    /* SEOAI:INTERNALLINKS:END */');
    const g = createRecommendationGates(8862, site, { ...neutralDeps(), fetchFile: async (_s, path) => (path === 'src/app/how-to-get-your-noc/page.tsx' ? { content: withList } : path === 'src/components/GeneratedBlogPost.tsx' ? { content: 'const related = relatedPosts(slug);' } : null) });
    assert.notEqual((await g.evaluate('internal-links', { page })).drop, 'template-shows-own-related-links');
  });
  test('a template that takes relatedSlugs is not blocked as template-driven (the route can carry the links)', async () => {
    const r = await gatesWith('relatedSlugs?: string[]').evaluate('internal-links', { page });
    assert.notEqual(r.drop, 'template-shows-own-related-links');
    assert.doesNotMatch(r.blockedReason || '', /no page markup of its own/);
  });
  test('an unreadable template never drops the recommendation', async () => {
    const r = await gatesWith(null).evaluate('internal-links', { page });
    assert.notEqual(r.drop, 'template-shows-own-related-links');
  });
});
