import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPageMapped, resolveFile, resolveHostScope, resolveNewContentTarget, resolveNewContentUrl, resolveNewContentLayout,
  resolveMarkers, resolveTranslationTarget, resolveActionFile, resolvePlacement, resolveLineKeys, resolveNotApplicable, resolveNewContentNotApplicable } from './url-file-map.js';

describe('resolveTranslationTarget', () => {
  test('a normal file gets a language-code suffix sibling, same as any other framework', () => {
    assert.equal(resolveTranslationTarget('src/pages/about.njk', 'Spanish'), 'src/pages/about.es.njk');
  });

  test('null source path -> null, no guessing', () => {
    assert.equal(resolveTranslationTarget(null, 'Spanish'), null);
  });

  // Next.js App Router reserves the literal filename `page.tsx` as its route
  // marker — `page.fr.tsx` is not a recognized route at all, so a naive
  // suffix (correct for every other framework above) would silently never
  // be served. This must produce a sibling DIRECTORY instead.
  test('Next.js App Router: page.tsx gets a language-suffixed sibling DIRECTORY, not a suffixed file', () => {
    assert.equal(resolveTranslationTarget('src/app/about/page.tsx', 'French'), 'src/app/about-fr/page.tsx');
  });

  test('Next.js App Router: nested route segments are handled the same way', () => {
    assert.equal(resolveTranslationTarget('src/app/study-in-canada/page.tsx', 'Spanish'), 'src/app/study-in-canada-es/page.tsx');
  });

  test('Next.js App Router: also covers page.jsx and page.js, not just page.tsx', () => {
    assert.equal(resolveTranslationTarget('src/app/about/page.jsx', 'French'), 'src/app/about-fr/page.jsx');
    assert.equal(resolveTranslationTarget('src/app/about/page.js', 'French'), 'src/app/about-fr/page.js');
  });
});

// Regression coverage for a real report: zunkireelabs-web's `/compare/:slug`
// pattern configures `adapters` for faq/meta-title only (no `file`, no
// `schema` adapter) — a schema recommendation for
// /compare/zunkiree-vs-elasticsearch/ generated an "auto-eligible" card that
// failed every time someone tried to apply it ("No url_file_map entry
// matches..."). isPageMapped is the pre-check that lets
// agents/lib/recommendations.js skip creating that recommendation at all.
// None of these marker names are a genuine per-tenant naming choice — there
// is exactly one real field per action type, fixed by the generator itself,
// and no tenant has a real reason to want a different name for e.g. "the FAQ
// marker" — so every marker-merge action type falls back to a built-in
// platform default rather than requiring a human to hand-author
// `defaults.placements` first. Real incidents this generalizes:
// site #8862 had ga4/facebook-pixel IDs configured in the database but no
// placements config at all, so every analytics-install draft failed "no
// markers configured" regardless (fixed first, for that one action type
// only) — then the SAME site, being the first Next.js/App-Router site ever
// connected, hit the identical failure for all 9 other marker-merge action
// types, because only Zunkiree Labs (Eleventy) had ever hand-authored a
// `defaults.placements` block. Generalizing the platform default to every
// marker-merge type (not just analytics-install) is the actual fix — see
// MARKER_FIELD_BY_ACTION_TYPE in url-file-map.js.
describe('resolveMarkers — every marker-merge action type has a built-in platform default', () => {
  test('falls back to the platform default when nothing is configured', () => {
    const site = { url_file_map: {} };
    assert.deepEqual(resolveMarkers(site, null, 'analytics-install'), {
      analyticsScriptGa4: 'ANALYTICSSCRIPTGA4',
      analyticsScriptFacebookPixel: 'ANALYTICSSCRIPTFACEBOOKPIXEL',
    });
    // meta-title has two real fields, not one — see PLATFORM_DEFAULT_MARKERS'
    // own comment for the bug this fixed (description silently had no
    // default marker at all, so it could never be written).
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'meta-title'), { title: 'TITLE', description: 'METADESCRIPTION' });
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'faq'), { faq: 'FAQ' });
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'schema'), { schema: 'SCHEMA' });
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'internal-links'), { links: 'INTERNALLINKS' });
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'canonical'), { canonical: 'CANONICAL' });
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'open-graph'), { openGraph: 'OPENGRAPH' });
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'expand-content'), { expandedContent: 'EXPANDEDCONTENT' });
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'qa-content'), { qaContent: 'QACONTENT' });
    assert.deepEqual(resolveMarkers(site, 'https://example.com/', 'breadcrumbs'), { breadcrumbSchema: 'BREADCRUMBSCHEMA' });
  });

  test('an explicit site-level default still wins over the platform default', () => {
    const site = { url_file_map: { defaults: { placements: { 'analytics-install': { markers: { analyticsScriptGa4: 'CUSTOM_GA4' } } } } } };
    assert.deepEqual(resolveMarkers(site, null, 'analytics-install'), { analyticsScriptGa4: 'CUSTOM_GA4' });
  });

  test('an action type outside the marker-merge set still returns no platform default', () => {
    const site = { url_file_map: {} };
    assert.equal(resolveMarkers(site, 'https://example.com/', 'blog-outline'), null);
  });
});

describe('resolveMarkers — a meta-title config that names only the title keeps the description marker', () => {
  const url = 'https://example.com/blog/a/';
  test('site defaults with only a title marker still write the description', () => {
    const site = { url_file_map: { defaults: { placements: { 'meta-title': { markers: { title: 'TITLE' } } } } } };
    assert.deepEqual(resolveMarkers(site, url, 'meta-title'), { title: 'TITLE', description: 'METADESCRIPTION' });
  });
  test('a configured description marker is never overwritten', () => {
    const site = { url_file_map: { defaults: { placements: { 'meta-title': { markers: { title: 'T', description: 'D' } } } } } };
    assert.deepEqual(resolveMarkers(site, url, 'meta-title'), { title: 'T', description: 'D' });
  });
  test('other action types are untouched', () => {
    const site = { url_file_map: { defaults: { placements: { faq: { markers: { faq: 'FAQ2' } } } } } };
    assert.deepEqual(resolveMarkers(site, url, 'faq'), { faq: 'FAQ2' });
  });
});

describe('isPageMapped', () => {
  const site = {
    url_file_map: {
      pages: { '/about': { file: 'src/pages/about.njk' } },
      patterns: [
        {
          match: '^/compare/([^/]+)$',
          adapters: {
            faq: { id: 'data-array-content', dataFile: 'src/_data/comparisons.js', itemsField: 'faqs' },
            'meta-title': { id: 'data-array-content', dataFile: 'src/_data/comparisons.js', fields: { title: 'title' } },
          },
        },
        { match: '^/blog/([^/]+)$', file: 'src/blog/$1.md' },
      ],
    },
  };

  test('a page with no adapter and no file/pattern match is not mapped', () => {
    assert.equal(isPageMapped(site, 'https://example.com/compare/zunkiree-vs-elasticsearch/', 'schema'), false);
  });

  test('an action type with an adapter route counts as mapped, even without a `file`', () => {
    assert.equal(isPageMapped(site, 'https://example.com/compare/zunkiree-vs-elasticsearch/', 'faq'), true);
    assert.equal(isPageMapped(site, 'https://example.com/compare/zunkiree-vs-elasticsearch/', 'meta-title'), true);
  });

  test('an exact `pages` entry with a real file counts as mapped for any action type', () => {
    assert.equal(isPageMapped(site, 'https://example.com/about', 'schema'), true);
  });

  test('a `patterns` entry with a real file counts as mapped for any action type', () => {
    assert.equal(isPageMapped(site, 'https://example.com/blog/my-post', 'schema'), true);
  });

  test('a page matching nothing at all is not mapped', () => {
    assert.equal(isPageMapped(site, 'https://example.com/nowhere', 'schema'), false);
  });
});

// Real incident, 2026-08-24: site 1 (Zunkiree Labs) has THREE registered
// real hostnames — website_domain zunkireelabs.com, plus
// additional_own_domains edgex.zunkireelabs.com and zenly.zunkireelabs.com
// (migration 123, the "hero product on its own subdomain" case). `pages`/
// `patterns` were path-only, so edgex.zunkireelabs.com/ silently resolved
// to the MAIN site's homepage file the moment `/` got mapped for
// zunkireelabs.com — 17 real recommendations had to be manually dismissed.
// This is the fix: hostname is now part of a page's identity via the
// explicit-only `url_file_map.hosts[hostname]` namespace (see
// resolveHostScope's own doc comment in url-file-map.js).
describe('hostname-aware resolution — the same path on different hostnames must never collapse into one mapping', () => {
  const multiHostSite = {
    website_domain: 'zunkireelabs.com',
    additional_own_domains: ['edgex.zunkireelabs.com', 'zenly.zunkireelabs.com'],
    url_file_map: {
      // Primary domain — the flat, legacy namespace. Unchanged shape.
      pages: {
        '/': { file: 'src/pages/index.njk' },
        '/contact': { file: 'src/pages/contact.njk' },
      },
      patterns: [{ match: '^/resources/([^/]+)/?$', file: 'src/pages/resources/$1.njk' }],
      // A registered non-primary domain with its OWN, independent
      // mappings — explicitly configured, never auto-derived.
      hosts: {
        'edgex.zunkireelabs.com': {
          pages: { '/': { file: 'src/edgex/home.njk' } },
          patterns: [{ match: '^/pricing/?$', file: 'src/edgex/pricing.njk' }],
        },
        // zenly.zunkireelabs.com is registered but has NO hosts[] entry at
        // all yet — must resolve to nothing, not silently borrow the
        // primary domain's mapping.
      },
    },
  };

  test('same path ("/") on two different registered hostnames resolves to two different files', () => {
    assert.equal(resolveFile(multiHostSite, 'https://zunkireelabs.com/'), 'src/pages/index.njk');
    assert.equal(resolveFile(multiHostSite, 'https://edgex.zunkireelabs.com/'), 'src/edgex/home.njk');
  });

  test('root "/" on a registered hostname with no hosts[] entry resolves to nothing — never inherits the primary mapping', () => {
    assert.equal(resolveFile(multiHostSite, 'https://zenly.zunkireelabs.com/'), null);
    assert.equal(isPageMapped(multiHostSite, 'https://zenly.zunkireelabs.com/', 'meta-title'), false);
  });

  test('/contact/ on a registered hostname with no hosts[] entry resolves to nothing, even though the exact path exists on the primary domain', () => {
    assert.equal(resolveFile(multiHostSite, 'https://edgex.zunkireelabs.com/contact/'), null);
    assert.equal(resolveFile(multiHostSite, 'https://zenly.zunkireelabs.com/contact/'), null);
    // The real incident this regression covers: this must NEVER equal
    // 'src/pages/contact.njk', the primary domain's own file.
    assert.notEqual(resolveFile(multiHostSite, 'https://edgex.zunkireelabs.com/contact/'), 'src/pages/contact.njk');
  });

  test('a pattern-based mapping is also hostname-scoped, not just exact pages[] entries', () => {
    assert.equal(resolveFile(multiHostSite, 'https://edgex.zunkireelabs.com/pricing/'), 'src/edgex/pricing.njk');
    assert.equal(resolveFile(multiHostSite, 'https://zunkireelabs.com/pricing/'), null, 'the primary domain never configured this pattern');
  });

  test('legitimate same-host mappings keep working exactly as before — zero behavior change for the common single-hostname case', () => {
    assert.equal(resolveFile(multiHostSite, 'https://zunkireelabs.com/'), 'src/pages/index.njk');
    assert.equal(resolveFile(multiHostSite, 'https://zunkireelabs.com/contact/'), 'src/pages/contact.njk');
    assert.equal(resolveFile(multiHostSite, 'https://zunkireelabs.com/resources/what-is-gaas/'), 'src/pages/resources/what-is-gaas.njk');
    assert.equal(isPageMapped(multiHostSite, 'https://zunkireelabs.com/', 'meta-title'), true);
  });

  test('a URL on a hostname the site never registered at all is likewise never accidentally resolved', () => {
    // resolveFile itself does not distinguish "foreign" from "registered but
    // unconfigured" (that judgment belongs to the own-domain guard in
    // discover-file-mapping.js) — both correctly resolve to nothing here,
    // which is exactly the protection foreign-domain rejection depends on.
    assert.equal(resolveFile(multiHostSite, 'https://supreme-court.zunkireelabs.com/'), null);
    assert.equal(resolveFile(multiHostSite, 'https://dev-web.zunkireelabs.com/contact/'), null);
  });

  test('a bare path with no hostname (an existing internal calling convention) still resolves via the legacy flat namespace', () => {
    assert.equal(resolveFile(multiHostSite, '/'), 'src/pages/index.njk');
    assert.equal(resolveFile(multiHostSite, '/contact'), 'src/pages/contact.njk');
  });

  test('a site with no website_domain configured at all is never hostname-scoped — full backward compatibility for pre-onboarding sites', () => {
    const noDomainSite = { url_file_map: { pages: { '/about': { file: 'src/pages/about.njk' } } } };
    assert.equal(resolveFile(noDomainSite, 'https://example.com/about'), 'src/pages/about.njk');
    assert.equal(resolveFile(noDomainSite, 'https://totally-different-host.com/about'), 'src/pages/about.njk');
  });

  test('resolveHostScope reports which scope it used, for callers (autoHealFileMapping) that need to branch on it', () => {
    assert.equal(resolveHostScope(multiHostSite, 'https://zunkireelabs.com/').scope, 'primary');
    assert.equal(resolveHostScope(multiHostSite, 'https://edgex.zunkireelabs.com/').scope, 'host');
    assert.equal(resolveHostScope(multiHostSite, '/about').scope, 'legacy');
    assert.equal(resolveHostScope({ url_file_map: {} }, 'https://example.com/').scope, 'legacy');
  });
});

// A new page's public URL — the half that makes it reachable in a build-time
// generated sitemap without a second draft/PR. Deliberately config-driven:
// the directory -> URL mapping is a property of the site's build setup this
// code cannot observe, and a guessed URL would publish a real page at a URL
// that 404s and then advertise it in the sitemap.
describe('resolveNewContentUrl', () => {
  const site = (targets) => ({ url_file_map: { newContentTargets: targets } });

  test('resolves the configured urlPattern against the same slug as the file path', () => {
    const s = site({ 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern: '/blog/{slug}/' } });
    assert.equal(resolveNewContentUrl(s, 'blog-outline', 'Boiler Care 101'), '/blog/boiler-care-101/');
    assert.equal(resolveNewContentTarget(s, 'blog-outline', 'Boiler Care 101'), 'src/blog/boiler-care-101.md');
  });

  test('the URL slug and the file slug can never diverge, however odd the title', () => {
    const s = site({ 'landing-page': { dir: 'src/pages', extension: '.njk', urlPattern: '/services/{slug}/' } });
    const title = '  AI & Automation — Kathmandu!! ';
    const filePath = resolveNewContentTarget(s, 'landing-page', title);
    const url = resolveNewContentUrl(s, 'landing-page', title);
    assert.equal(filePath, 'src/pages/ai-automation-kathmandu.njk');
    assert.equal(url, '/services/ai-automation-kathmandu/');
  });

  test('no urlPattern configured returns null — the page is still created, it just gets no permalink', () => {
    const s = site({ 'blog-outline': { dir: 'src/blog', extension: '.md' } });
    assert.equal(resolveNewContentUrl(s, 'blog-outline', 'Anything'), null);
    assert.equal(resolveNewContentTarget(s, 'blog-outline', 'Anything'), 'src/blog/anything.md');
  });

  test('no config at all for that action type returns null', () => {
    assert.equal(resolveNewContentUrl(site({}), 'landing-page', 'X'), null);
    assert.equal(resolveNewContentUrl({ url_file_map: {} }, 'landing-page', 'X'), null);
  });

  test('a urlPattern with no {slug} token is unusable config, not a URL to guess at', () => {
    assert.equal(resolveNewContentUrl(site({ 'blog-outline': { urlPattern: '/blog/' } }), 'blog-outline', 'X'), null);
  });

  test('rejects a malformed pattern rather than normalizing it into a guess', () => {
    const bad = ['https://example.com/{slug}/', 'blog/{slug}/', '/blog/../{slug}/', '/blog//{slug}/'];
    for (const urlPattern of bad) {
      assert.equal(resolveNewContentUrl(site({ 'blog-outline': { urlPattern } }), 'blog-outline', 'X'), null, urlPattern);
    }
  });
});

// A new page with the right content but no layout renders as a bare document —
// no navbar, no footer, no site chrome. Resolved by BASENAME because that is
// what Eleventy's `layout:` value means: it resolves relative to dir.layouts,
// not the project root (zunkireelabs-web sets dir.layouts = "_includes/layouts"
// and its own pages declare `layout: base.njk`).
describe('resolveNewContentLayout', () => {
  const withLayout = (extra = {}) => ({
    url_file_map: { siteRoot: { layoutTemplate: 'src/_includes/layouts/base.njk' }, ...extra },
  });

  test('derives the layout name from the configured layoutTemplate path', () => {
    assert.equal(resolveNewContentLayout(withLayout(), 'landing-page'), 'base.njk');
  });

  test('no layoutTemplate configured -> null, key omitted, exactly today\'s behavior', () => {
    assert.equal(resolveNewContentLayout({ url_file_map: {} }, 'landing-page'), null);
    assert.equal(resolveNewContentLayout({}, 'landing-page'), null);
    assert.equal(resolveNewContentLayout(null, 'landing-page'), null);
  });

  // The real hazard: front matter overrides directory data, so emitting the
  // generic site layout onto a new blog post would silently downgrade it from
  // the blog layout its directory already assigns.
  test('an explicit per-target null suppresses it, for a directory that supplies its own layout', () => {
    const site = withLayout({ newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', layout: null } } });
    assert.equal(resolveNewContentLayout(site, 'blog-outline'), null);
    assert.equal(resolveNewContentLayout(site, 'landing-page'), 'base.njk', 'other targets still get the site default');
  });

  test('an explicit per-target string overrides the site default outright', () => {
    const site = withLayout({ newContentTargets: { 'blog-outline': { layout: 'blog-post.njk' } } });
    assert.equal(resolveNewContentLayout(site, 'blog-outline'), 'blog-post.njk');
  });

  test('a target with no layout key at all falls back to the site default', () => {
    const site = withLayout({ newContentTargets: { 'landing-page': { dir: 'src/pages', extension: '.njk' } } });
    assert.equal(resolveNewContentLayout(site, 'landing-page'), 'base.njk');
  });
});

// ---- a fix type can name its own target file (MOBILISE: the <head> lives in a per-page include; real file names from the repo) ----
describe('resolveActionFile: per-action-type target file', () => {
  const site = {
    website_domain: 'mobilise.agency',
    url_file_map: {
      pages: {
        '/services': { file: 'src/services/index.njk', placements: { 'open-graph': { file: 'src/_includes/heads/services-index.njk' }, canonical: { file: 'src/_includes/heads/services-index.njk', markers: { canonical: 'CANONICAL' } } } },
        '/about-us': { file: 'src/about-us/index.njk' },
      },
      patterns: [{ match: '^/blog/([^/]+)/?$', file: 'src/blog/$1/index.njk', placements: { 'open-graph': { file: 'src/_includes/heads/blog-$1-index.njk' } } }],
    },
  };

  test('a page with a configured file for the action type sends it there; every other type, and every other page, stays on the page file', () => {
    assert.equal(resolveActionFile(site, 'https://mobilise.agency/services/', 'open-graph'), 'src/_includes/heads/services-index.njk');
    assert.equal(resolveActionFile(site, 'https://mobilise.agency/services/', 'meta-title'), 'src/services/index.njk');
    assert.equal(resolveActionFile(site, 'https://mobilise.agency/about-us/', 'open-graph'), 'src/about-us/index.njk');
    assert.equal(resolveFile(site, 'https://mobilise.agency/services/'), 'src/services/index.njk');   // resolveFile itself is unchanged
  });

  test('a pattern-level file fills its $1 from the pattern\'s own match: one entry covers every blog post', () => {
    assert.equal(resolveActionFile(site, 'https://mobilise.agency/blog/dark-social-attribution/', 'open-graph'), 'src/_includes/heads/blog-dark-social-attribution-index.njk');
    assert.equal(resolveActionFile(site, 'https://mobilise.agency/blog/dark-social-attribution/', 'faq'), 'src/blog/dark-social-attribution/index.njk');
  });

  test('a placement that names a file but no markers gets the platform default marker names, not "no markers configured"', () => {
    assert.deepEqual(resolveMarkers(site, 'https://mobilise.agency/services/', 'open-graph'), { openGraph: 'OPENGRAPH' });
    assert.deepEqual(resolveMarkers(site, 'https://mobilise.agency/services/', 'canonical'), { canonical: 'CANONICAL' });
  });

  test('a project with no configured file behaves exactly as before, for every page and type', () => {
    const plain = { website_domain: 'example.com', url_file_map: { pages: { '/a': { file: 'src/a.njk' } }, patterns: [{ match: '^/blog/([^/]+)$', file: 'src/blog/$1.md' }] } };
    for (const [url, type] of [['https://example.com/a', 'faq'], ['https://example.com/blog/x', 'canonical'], ['https://example.com/none', 'meta-title']]) {
      assert.equal(resolveActionFile(plain, url, type), resolveFile(plain, url));
    }
    assert.deepEqual(resolvePlacement(plain, 'https://example.com/a', 'faq').file, null);
  });

  test('a site-wide default file applies to pages with no entry of their own; an unmapped page still resolves to null', () => {
    const d = { website_domain: 'x.com', url_file_map: { pages: { '/p': { file: 'src/p.njk' } }, defaults: { placements: { 'open-graph': { file: 'src/head.njk' } } } } };
    assert.equal(resolveActionFile(d, 'https://x.com/p', 'open-graph'), 'src/head.njk');
    assert.equal(resolveActionFile(d, 'https://x.com/missing', 'faq'), null);
  });
});


describe('lineKeys placement', () => {
  const site = { website_domain: 'zennly.io', url_file_map: { pages: { '/a': { file: 'src/a.njk' } }, defaults: { placements: { 'meta-title': { lineKeys: { description: 'metaDescription' } } } } } };
  test('a site-wide lineKeys setting is returned for that action type only, and markers fall back to the platform defaults', () => {
    assert.deepEqual(resolveLineKeys(site, 'https://zennly.io/a', 'meta-title'), { description: 'metaDescription' });
    assert.equal(resolveLineKeys(site, 'https://zennly.io/a', 'faq'), null);
    assert.deepEqual(resolveMarkers(site, 'https://zennly.io/a', 'meta-title'), { title: 'TITLE', description: 'METADESCRIPTION' });
  });
  test('no setting: no keys, as before', () => {
    assert.equal(resolveLineKeys({ website_domain: 'x.com', url_file_map: { pages: { '/p': { file: 'p.md' } } } }, 'https://x.com/p', 'meta-title'), null);
  });
});

describe('one site, several apps: mounts and otherApps (zennly.io = marketplace at "/" + web-zenly under /businesses)', async () => {
  const { mapPathOf, resolveOwnership, resolveFile, isPageMapped } = await import('./url-file-map.js');
  const site = {
    website_domain: 'zennly.io',
    url_file_map: {
      mounts: [{ prefix: '/businesses' }],
      otherApps: [{ name: 'zennly-marketplace', repo: 'Zunkireelabs/zennly-marketplace', paths: ['/'], prefixes: ['/search', '/providers', '/account'] }],
      pages: { '/faq': { file: 'src/faq.njk' }, '/privacy-policy/': { file: 'src/privacy-policy.njk' }, '/': { file: 'src/index.njk' } },
      patterns: [{ match: '^/blog/([a-z0-9-]+)/?$', file: 'src/blog/$1.njk' }],
    },
  };

  test('a /businesses URL resolves to the repo file for the path inside the mount', () => {
    assert.equal(resolveFile(site, 'https://zennly.io/businesses/faq'), 'src/faq.njk');
    assert.equal(resolveFile(site, 'https://zennly.io/businesses/privacy-policy'), 'src/privacy-policy.njk');
  });
  test('pattern routes work under the mount too', () => {
    assert.equal(resolveFile(site, 'https://zennly.io/businesses/blog/daily-reconciliation'), 'src/blog/daily-reconciliation.njk');
  });
  test('the mount root is the repo homepage, and the marketplace homepage is NOT mapped to it', () => {
    assert.equal(resolveFile(site, 'https://zennly.io/businesses'), 'src/index.njk');
    assert.equal(resolveFile(site, 'https://zennly.io/'), null);
    assert.equal(isPageMapped(site, 'https://zennly.io/', 'schema'), false);
  });
  test('ownership: marketplace URLs belong to the other app, mounted ones to the connected repo', () => {
    const home = resolveOwnership(site, 'https://zennly.io/');
    assert.equal(home.owner, 'other'); assert.equal(home.repo, 'Zunkireelabs/zennly-marketplace'); assert.match(home.message, /zennly-marketplace/);
    assert.equal(resolveOwnership(site, 'https://zennly.io/providers/nuad-thai-spa').owner, 'other');
    assert.equal(resolveOwnership(site, 'https://zennly.io/businesses/faq').owner, 'connected');
    assert.equal(resolveOwnership(site, 'https://zennly.io/businesses').owner, 'connected');
  });
  test('a site with no mounts or otherApps behaves exactly as before', () => {
    const plain = { website_domain: 'a.com', url_file_map: { pages: { '/about': { file: 'about.njk' } } } };
    assert.equal(mapPathOf(plain, 'https://a.com/about'), '/about');
    assert.equal(resolveFile(plain, 'https://a.com/about'), 'about.njk');
    assert.equal(resolveOwnership(plain, 'https://a.com/').owner, 'connected');
  });
});

describe('resolveNotApplicable (a site declares, with a reason, that its own template already provides an action)', () => {
  const site = (rules) => ({ url_file_map: { notApplicable: rules } });
  const rule = { match: '^/products/(orca|search)/?$', actions: ['schema', 'internal-links'], reason: 'FAQ and FAQPage schema are rendered from platformProducts.js' };

  test('matches the page and the action, and returns the reason', () => {
    const r = resolveNotApplicable(site([rule]), 'https://acme.com/products/orca/', 'schema');
    assert.equal(r.reason, 'FAQ and FAQPage schema are rendered from platformProducts.js');
  });
  test('does not match another action type, another page, or a site with no declarations', () => {
    assert.equal(resolveNotApplicable(site([rule]), 'https://acme.com/products/orca/', 'faq'), null);
    assert.equal(resolveNotApplicable(site([rule]), 'https://acme.com/products/ai-crm/', 'schema'), null);
    assert.equal(resolveNotApplicable({ url_file_map: {} }, 'https://acme.com/products/orca/', 'schema'), null);
    assert.equal(resolveNotApplicable(null, 'https://acme.com/products/orca/', 'schema'), null);
  });
  test('"*" covers every action type', () => {
    assert.ok(resolveNotApplicable(site([{ ...rule, actions: ['*'] }]), 'https://acme.com/products/search', 'qa-content'));
  });
  test('a declaration with no reason, no actions or a broken regex is ignored — it must say why', () => {
    assert.equal(resolveNotApplicable(site([{ ...rule, reason: '  ' }]), 'https://acme.com/products/orca/', 'schema'), null);
    assert.equal(resolveNotApplicable(site([{ ...rule, reason: undefined }]), 'https://acme.com/products/orca/', 'schema'), null);
    assert.equal(resolveNotApplicable(site([{ ...rule, actions: [] }]), 'https://acme.com/products/orca/', 'schema'), null);
    assert.equal(resolveNotApplicable(site([{ ...rule, match: '([' }]), 'https://acme.com/products/orca/', 'schema'), null);
  });
  test("one site's declaration is read only from that site's own map (multi-tenant isolation)", () => {
    const a = site([rule]); const b = { url_file_map: { pages: {} } };
    assert.ok(resolveNotApplicable(a, 'https://acme.com/products/orca/', 'schema'));
    assert.equal(resolveNotApplicable(b, 'https://acme.com/products/orca/', 'schema'), null);
  });
});

describe('resolveNewContentNotApplicable (page types a site builds by hand)', () => {
  const site = { url_file_map: { newContentNotApplicable: { 'cookie-policy': 'The page exists at /cookie-policy and is maintained by hand.', translation: '  ', 'landing-page': 42 } } };
  test('returns the reason for a declared type', () => {
    assert.equal(resolveNewContentNotApplicable(site, 'cookie-policy').reason, 'The page exists at /cookie-policy and is maintained by hand.');
  });
  test('an undeclared type, an empty reason and a non-string reason all return null — a declaration must say why', () => {
    assert.equal(resolveNewContentNotApplicable(site, 'blog-outline'), null);
    assert.equal(resolveNewContentNotApplicable(site, 'translation'), null);
    assert.equal(resolveNewContentNotApplicable(site, 'landing-page'), null);
  });
  test('no declarations, an array, or no site gives null (per-site isolation)', () => {
    assert.equal(resolveNewContentNotApplicable({ url_file_map: {} }, 'cookie-policy'), null);
    assert.equal(resolveNewContentNotApplicable({ url_file_map: { newContentNotApplicable: ['cookie-policy'] } }, 'cookie-policy'), null);
    assert.equal(resolveNewContentNotApplicable(null, 'cookie-policy'), null);
  });
});

import { resolveNewContentUrlForFile } from './url-file-map.js';
test('the public URL of a written post comes from its file, so an edited title cannot move it', () => {
  const flat = { url_file_map: { newContentTargets: { 'blog-outline': { dir: 'marketing/src/blog', extension: '.njk', urlPattern: '/businesses/blog/{slug}' } } } };
  assert.equal(resolveNewContentUrlForFile(flat, 'blog-outline', 'marketing/src/blog/glp-1-and-fitness.njk'), '/businesses/blog/glp-1-and-fitness');
  const dirPerPage = { url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/app', filename: 'page.tsx', urlPattern: '/{slug}' } } } };
  assert.equal(resolveNewContentUrlForFile(dirPerPage, 'blog-outline', 'src/app/compex-guide/page.tsx'), '/compex-guide');
  assert.equal(resolveNewContentUrlForFile(flat, 'blog-outline', null), null);
  assert.equal(resolveNewContentUrlForFile({ url_file_map: { newContentTargets: { 'blog-outline': { dir: 'x' } } } }, 'blog-outline', 'x/a.md'), null);
  assert.equal(resolveNewContentUrlForFile(flat, 'blog-outline', 'marketing/src/blog/bad name!.njk'), null);
});

import { newPostUrlFor } from './url-file-map.js';
const blogSite = (dir = 'src/blog', extra = {}) => ({ url_file_map: { newContentTargets: { 'blog-outline': { dir, extension: '.md', urlPattern: '/blog/{slug}/', ...extra } } } });
test('a post file outside the configured target folder gets no public URL (no guess)', () => {
  const site = blogSite();
  assert.equal(resolveNewContentUrlForFile(site, 'blog-outline', 'src/blog/real-post.md'), '/blog/real-post/');
  assert.equal(resolveNewContentUrlForFile(site, 'blog-outline', 'docs/real-post.md'), null);
  assert.equal(resolveNewContentUrlForFile(site, 'blog-outline', 'src/blog-old/real-post.md'), null);
  assert.equal(resolveNewContentUrlForFile(site, 'blog-outline', 'src/blog/nested/real-post.md'), null);
  assert.equal(resolveNewContentUrlForFile(blogSite('src/blog/'), 'blog-outline', 'src/blog/real-post.md'), '/blog/real-post/');
  const perPage = blogSite('src/app', { filename: 'page.tsx' });
  assert.equal(resolveNewContentUrlForFile(perPage, 'blog-outline', 'src/app/guide/page.tsx'), '/blog/guide/');
  assert.equal(resolveNewContentUrlForFile(perPage, 'blog-outline', 'src/app/guide/other.tsx'), null);
  assert.equal(resolveNewContentUrlForFile(perPage, 'blog-outline', 'elsewhere/guide/page.tsx'), null);
});
test('newPostUrlFor: a recorded file decides alone; the title only stands in when no file was recorded', () => {
  const site = blogSite();
  assert.equal(newPostUrlFor(site, { target_file_path: 'src/blog/a-post.md', content: { title: 'Other Title' } }), '/blog/a-post/');
  assert.equal(newPostUrlFor(site, { target_file_path: 'docs/a-post.md', content: { title: 'A Post' } }), null);
  assert.equal(newPostUrlFor(site, { content: { appliedFiles: [{ filePath: 'docs/x.md' }], title: 'A Post' } }), null);
  assert.equal(newPostUrlFor(site, { content: { title: 'A Post' } }), '/blog/a-post/');
  assert.equal(newPostUrlFor(blogSite('src/blog', { urlPattern: undefined }), { target_file_path: 'src/blog/a.md', content: {} }), null);
});
