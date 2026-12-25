import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isTrustedHost, claimSupported, verifySource, buildVerifiedSources, searchVerifiedSources, keyClaims, parseSourceLibrary } from './verified-sources.js';

const page = (title, bodyText, extra = {}) => async () => ({ ok: true, analysis: { title, bodyText, wasRedirected: false, ...extra } });
const CLAIM = 'Stamp duty land tax applies to residential property purchases above the nil rate threshold in England';
const TEXT = 'Stamp Duty Land Tax: residential property rates. You pay Stamp Duty Land Tax on purchases above the nil rate threshold in England and Northern Ireland.';

describe('isTrustedHost', () => {
  test('government, education and intergovernmental domains are trusted anywhere', () => {
    for (const h of ['www.gov.uk', 'hmrc.gov.uk', 'www.nhs.uk', 'ox.ac.uk', 'mit.edu', 'ec.europa.eu', 'en.wikipedia.org', 'who.int', 'immigration.gov.np']) assert.equal(isTrustedHost(h), true, h);
  });
  test('a random blog, a look-alike domain and a bare word are not', () => {
    for (const h of ['myblog.com', 'gov.uk.evil.com', 'notwikipedia.org', 'localhost', '', 'fakegov.uk']) assert.equal(isTrustedHost(h), false, h);
  });
  test('a domain the site itself lists is trusted, with its subdomains', () => {
    assert.equal(isTrustedHost('www.rics.org', ['rics.org']), true);
    assert.equal(isTrustedHost('data.rics.org', ['rics.org']), true);
    assert.equal(isTrustedHost('rics.org.evil.com', ['rics.org']), false);
  });
});

describe('claimSupported', () => {
  test('a page that states the claim supports it; an unrelated page, or a claim too vague to check, does not', () => {
    assert.equal(claimSupported(CLAIM, TEXT), true);
    assert.equal(claimSupported(CLAIM, 'Contact us about our opening hours and parking arrangements for visitors.'), false);
    assert.equal(claimSupported('It is good.', TEXT), false);
  });
});

describe('verifySource', () => {
  const good = { url: 'https://www.gov.uk/stamp-duty-land-tax/residential-property-rates', claim: CLAIM };
  test('a trusted, loading page that contains the claim is kept, labelled with the PAGE title, not the model wording', async () => {
    const r = await verifySource({ ...good, label: 'Totally made up label' }, { fetchPage: page('Stamp Duty Land Tax: residential property rates', TEXT) });
    assert.deepEqual(r, { ok: true, source: { label: 'Stamp Duty Land Tax: residential property rates', url: good.url } });
  });
  test('each way a source can be fake or wrong is refused, with the reason', async () => {
    const ok = page('T', TEXT);
    assert.equal((await verifySource({ ...good, url: 'http://www.gov.uk/x' }, { fetchPage: ok })).reason, 'not-https');
    assert.equal((await verifySource({ ...good, url: 'https://myblog.com/x' }, { fetchPage: ok })).reason, 'untrusted-host');
    assert.equal((await verifySource({ ...good, url: 'not a url' }, { fetchPage: ok })).reason, 'invalid-url');
    assert.equal((await verifySource({ url: good.url }, { fetchPage: ok })).reason, 'no-claim');
    assert.equal((await verifySource(good, { fetchPage: async () => ({ ok: false, error: 'HTTP 404' }) })).reason, 'fetch-failed');
    assert.equal((await verifySource(good, { fetchPage: async () => { throw new Error('boom'); } })).reason, 'fetch-failed');
    assert.equal((await verifySource(good, { fetchPage: page('T', TEXT, { wasRedirected: true }) })).reason, 'redirected');
    assert.equal((await verifySource(good, { fetchPage: page('', TEXT) })).reason, 'no-title');
    assert.equal((await verifySource(good, { fetchPage: page('Other', 'Opening hours and parking for visitors to the council offices.') })).reason, 'claim-not-on-page');
  });
});

test('a verified source records only the claim percentages its own page states', async () => {
  const claim = 'Stamp duty land tax applies to residential property purchases above the nil rate threshold in England at 5% and 71%';
  const r = await verifySource({ url: 'https://www.gov.uk/x', claim }, { fetchPage: page('Rates', `${TEXT} The rate is 5% on the first band.`) });
  assert.deepEqual(r.source.figures, ['5%']);
});

describe('buildVerifiedSources', () => {
  const sections = [{ heading: 'Tax', body: CLAIM + '.' }];
  const fetchPage = async (url) => (url.includes('good') ? { ok: true, analysis: { title: 'Good page', bodyText: TEXT, wasRedirected: false } } : { ok: false, error: 'HTTP 404' });
  test('keeps only the verified ones, drops duplicates, and caps the list', async () => {
    const propose = async () => [
      { url: 'https://www.gov.uk/good-1', claim: CLAIM }, { url: 'https://www.gov.uk/good-1/', claim: CLAIM }, { url: 'https://www.gov.uk/missing', claim: CLAIM },
      { url: 'https://myblog.com/good-2', claim: CLAIM }, { url: 'https://www.gov.uk/good-3', claim: CLAIM }, { url: 'https://www.gov.uk/good-4', claim: CLAIM },
    ];
    const out = await buildVerifiedSources(sections, 'tax', { propose, fetchPage, max: 2 });
    assert.deepEqual(out.map((s) => s.url), ['https://www.gov.uk/good-1', 'https://www.gov.uk/good-3']);
  });
  test('never throws and never invents: bad proposals, a throwing proposer or an empty post give an empty list', async () => {
    assert.deepEqual(await buildVerifiedSources(sections, 't', { propose: async () => 'nonsense', fetchPage }), []);
    assert.deepEqual(await buildVerifiedSources(sections, 't', { propose: async () => { throw new Error('x'); }, fetchPage }), []);
    assert.deepEqual(await buildVerifiedSources([], 't', { propose: async () => [{ url: 'https://www.gov.uk/good', claim: CLAIM }], fetchPage }), []);
  });
});

test('buildVerifiedSources fills a report saying why nothing was kept', async () => {
  const { describeSourcesReport } = await import('./verified-sources.js');
  const sections = [{ heading: 'A', body: 'Student visas need a confirmation of acceptance for studies.' }];
  const report = {};
  const kept = await buildVerifiedSources(sections, 'visas', {
    report,
    propose: async () => [{ url: 'https://www.britishcouncil.org/study-uk', claim: 'Student visas need a confirmation of acceptance for studies' }],
    fetchPage: async () => { throw new Error('should not fetch an untrusted host'); },
  });
  assert.deepEqual(kept, []);
  assert.equal(report.proposed, 1);
  assert.equal(report.rejected['untrusted-host'], 1);
  assert.ok(report.hosts['britishcouncil.org']);
  assert.match(describeSourcesReport(report), /britishcouncil\.org/);
  // the same host is kept once the site names it
  const ok = await buildVerifiedSources(sections, 'visas', {
    extraDomains: ['britishcouncil.org'], report: {},
    propose: async () => [{ url: 'https://www.britishcouncil.org/study-uk', claim: 'Student visas need a confirmation of acceptance for studies' }],
    fetchPage: async () => ({ ok: true, analysis: { title: 'Study UK', bodyText: 'Student visas need a confirmation of acceptance for studies from a licensed sponsor.', wasRedirected: false } }),
  });
  assert.equal(ok.length, 1);
  // a failed search is reported as such
  const failed = {};
  await buildVerifiedSources(sections, 'visas', { report: failed, propose: async () => null });
  assert.equal(failed.proposeFailed, true);
});

describe('second chance: the server searches itself when the worker\'s proposals verified nothing', () => {
  const sections = [{ heading: 'Tax', body: `${CLAIM}. Other text here.` }, { heading: 'Intro', body: 'Short.' }];
  test('keyClaims picks checkable sentences, skips short or vague ones', () => {
    assert.deepEqual(keyClaims(sections), [CLAIM + '.']);
  });
  test('a search hit on a trusted host that states the claim is kept; an untrusted host is not', async () => {
    const search = async () => [{ url: 'https://random-blog.com/a', title: 'x' }, { url: 'https://www.gov.uk/stamp-duty-land-tax', title: 'y' }];
    const kept = await searchVerifiedSources(sections, 't', { search, fetchPage: page('Stamp Duty Land Tax - GOV.UK', TEXT) });
    assert.deepEqual(kept, [{ label: 'Stamp Duty Land Tax - GOV.UK', url: 'https://www.gov.uk/stamp-duty-land-tax' }]);
  });
  test('nothing verifies -> empty, never a guess; a failing search -> empty, never throws; no provider -> empty', async () => {
    assert.deepEqual(await searchVerifiedSources(sections, 't', { search: async () => [{ url: 'https://www.gov.uk/x', title: 'y' }], fetchPage: page('Cats', 'Cats sleep a lot.') }), []);
    assert.deepEqual(await searchVerifiedSources(sections, 't', { search: async () => { throw new Error('quota'); } }), []);
    const report = {};
    assert.deepEqual(await searchVerifiedSources(sections, 't', { search: null, report }), []);
  });
  test('buildVerifiedSources falls through to the search only when the proposals kept nothing', async () => {
    const search = async () => [{ url: 'https://www.gov.uk/stamp-duty-land-tax', title: 'y' }];
    const out = await buildVerifiedSources(sections, 't', { propose: async () => [], search, fetchPage: page('Stamp Duty Land Tax - GOV.UK', TEXT) });
    assert.equal(out.length, 1);
  });
});

describe("the client's own source list", () => {
  const md = `# Sources\n\n## UK\n- [Stamp duty](https://www.gov.uk/sdlt): ${CLAIM}\n- [No claim](https://www.gov.uk/x)\n- [Pensions](https://www.gov.uk/pension): Workplace pension contributions employers automatic enrolment\n- [Wales](https://www.gov.uk/wales): Land tax applies to residential property purchases above the threshold in Wales\n`;
  const sections = [{ heading: 'Tax', body: `${CLAIM}.` }];
  test('only complete https lines are read', () => {
    assert.deepEqual(parseSourceLibrary(md).map((e) => e.url), ['https://www.gov.uk/sdlt', 'https://www.gov.uk/pension', 'https://www.gov.uk/wales']);
  });
  test('an entry about the same subject is used after a fresh check; an unrelated one, or one naming another country, is not', async () => {
    const run = (fetchPage) => buildVerifiedSources(sections, 't', { propose: async () => [], search: async () => [], library: parseSourceLibrary(md), fetchPage });
    assert.deepEqual((await run(page('SDLT', TEXT))).map((s) => s.url), ['https://www.gov.uk/sdlt']);
    assert.deepEqual(await run(page('Gone', 'This page has moved.')), []);
  });
});
