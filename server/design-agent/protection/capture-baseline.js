// CAPTURE A TEMPLATE BASELINE. Measures live pages of ONE template of ONE project, at 1440 and 390, after removing platform-written SEOAI marker content
// and cookie/consent/fixed overlays, and keeps what the pages AGREE on. Two or more agreeing samples make a ready baseline; samples that disagree beyond
// tolerance make an UNSTABLE one (not usable: someone decides which page is the template); no body region at all is a failed capture. Nothing is invented:
// a measurement that was not taken is absent, and the reader (decide.js) treats absent as awaiting-baseline.
//
// Reads only (GET). `runProtectionBaselineQueue` is what the Design Agent's queue calls for rows in status 'requested'.
import { launchBrowser } from '../../design-agent/live-analysis/capture.js';
import { measureBodyInPage, MEASURE_VIEWPORTS } from '../../design-agent/live-analysis/body-measure.js';
import { prepareForBaselineInPage, measureTemplateExtrasInPage, measureVocabularyInPage } from '../../lib/design-protection/tokens.js';
import { urlsForTemplateKey, absoluteUrls } from '../../lib/design-protection/template.js';
import { tagElementsInPage, captureStylesInPage, applyStyles, candidateIds } from '../../lib/design-protection/component-style.js';
import { renderComponent, verificationContent } from '../../lib/design-protection/component-render.js';
import { discoverComponents, fitInColumnInPage, settlePageInPage, verifyCandidateInPage, verifyStyledInPage, why, componentRecord, COMPONENT_KINDS } from '../../lib/design-protection/component-reference.js';
import { operatorDetail } from '../../lib/errors.js';

const median = (arr) => { const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; };
const modeOf = (arr) => { const c = new Map(); for (const v of arr.filter((x) => x != null)) c.set(JSON.stringify(v), (c.get(JSON.stringify(v)) || 0) + 1); let best = null; let top = 0; for (const [v, k] of c) if (k > top) { best = JSON.parse(v); top = k; } return best; };
const off = (a, b, tol) => a > 0 && b > 0 && Math.abs(b - a) / a > tol;

/** What makes two examples "the same component": the root element's tag and classes. A decoy appears on one page; the real component recurs across the template's pages. */
const signatureOf = (cand) => { const m = String(cand.wrapper || '').match(/^\s*<(\w+)([^>]*)>/); const cls = m && /class="([^"]*)"/.exec(m[2]); return `${m ? m[1] : '?'}.${cls ? cls[1].split(/\s+/).filter(Boolean).sort().join('.') : ''}`; };
const verifiedBoth = (e) => e.cand.status === 'candidate' && e.verified?.desktop?.ok && e.verified?.mobile?.ok;

/**
 * Pure. Per kind, the ONE example to store, chosen across every page of the template, not the first page:
 *   1. only examples verified in a browser at BOTH widths are eligible (when none is, the best-scored candidate is kept so its failure reason is recorded, never hidden)
 *   2. among them, the example whose structure RECURS on the most pages wins (a decoy appears once), then the detector's own score, then the page URL (never sampling order).
 * @param {Object<string, {cand, url, verified}[]>} byKind
 */
export function pickComponentExamples(byKind) {
  const out = {};
  for (const [kind, list] of Object.entries(byKind || {})) {
    const real = list.filter((e) => e.cand.status === 'candidate');
    const pool = real.filter(verifiedBoth);
    const count = new Map(); for (const e of real) { const k = signatureOf(e.cand); count.set(k, (count.get(k) || 0) + 1); }
    const rank = (e) => [count.get(signatureOf(e.cand)) || 0, e.cand.score || 0];
    const sorted = [...(pool.length ? pool : real)].sort((a, b) => { const [ac, as] = rank(a); const [bc, bs] = rank(b); return bc - ac || bs - as || String(a.url).localeCompare(String(b.url)); }); // the URL is the last word, so the pick never depends on which page happened to be sampled first
    out[kind] = sorted[0] || list[0];
  }
  return out;
}

/** Pure. One viewport's token set from one page's two measurements. */
export function tokensFromMeasures(body, extras, vocab = null) {
  if (!body?.found || !extras?.found) return null;
  const el = (m, x) => (m || x) ? { fontSize: m?.fontSize ?? x?.fontSize ?? null, fontWeight: String(m?.fontWeight ?? x?.fontWeight ?? ''), lineHeightRatio: m?.lineHeightRatio ?? null, family: x?.family ?? null, color: x?.color ?? null } : null;
  return { p: el(body.p, extras.p), h2: el(body.h2, extras.h2), h3: el(body.h3, extras.h3), link: extras.link ? { color: extras.link.color } : null, background: extras.background, containerWidth: extras.containerWidth || body.regionWidth || null, radii: [...new Set([...(extras.radii || []), ...[vocab?.button?.radius, vocab?.card?.radius].filter((r) => r > 0)])].sort((a, b) => a - b), button: vocab?.button || null, card: vocab?.card || null };
}

/** Pure. Merge per-page token sets (one viewport) by median/mode, and list where pages disagree beyond tolerance. */
export function mergeSamples(samples, viewport) {
  const ok = samples.filter(Boolean);
  const merged = {}; const disagreements = [];
  const num = (path, get, tol) => { const vals = ok.map(get); const med = median(vals); ok.forEach((s, i) => { if (off(med, vals[i], tol)) disagreements.push({ viewport, field: path, expected: med, actual: vals[i] }); }); return med; };
  const str = (path, get) => { const vals = ok.map(get); const m = modeOf(vals); ok.forEach((s, i) => { if (m != null && vals[i] != null && String(m).replace(/\s+/g, '') !== String(vals[i]).replace(/\s+/g, '')) disagreements.push({ viewport, field: path, expected: m, actual: vals[i] }); }); return m; };
  for (const k of ['p', 'h2', 'h3']) {
    if (!ok.some((s) => s[k])) continue;
    merged[k] = {
      fontSize: num(`${k}.fontSize`, (s) => s[k]?.fontSize, 0.15), lineHeightRatio: num(`${k}.lineHeightRatio`, (s) => s[k]?.lineHeightRatio, 0.15),
      fontWeight: str(`${k}.fontWeight`, (s) => s[k]?.fontWeight), family: str(`${k}.family`, (s) => s[k]?.family), color: str(`${k}.color`, (s) => s[k]?.color),
    };
  }
  merged.link = ok.some((s) => s.link) ? { color: modeOf(ok.map((s) => s.link?.color)) } : null;
  merged.background = modeOf(ok.map((s) => s.background));
  merged.containerWidth = num('containerWidth', (s) => s.containerWidth, 0.2);
  merged.radii = [...new Set(ok.flatMap((s) => s.radii || []))].sort((a, b) => a - b);
  merged.button = modeOf(ok.map((s) => s.button)); merged.card = modeOf(ok.map((s) => s.card)); // the client's own button / card vocabulary (measureVocabularyInPage)
  return { merged, disagreements };
}

/** Pure. Union patterns, element classes and vocabulary across pages of the template. */
export function mergePatterns(extrasList) {
  const ok = extrasList.filter((e) => e?.found);
  const patterns = {};
  for (const kind of ['faq', 'table', 'related-links', 'breadcrumbs']) {
    const present = ok.map((e) => e.patterns?.[kind]).filter((p) => p?.present);
    patterns[kind] = present.length ? { ...present[0], present: true } : { present: false };
  }
  const elementClasses = {};
  for (const k of ['h2', 'h3', 'p', 'ul', 'ol', 'table', 'blockquote', 'a', 'details', 'summary']) { const seen = ok.map((e) => e.elementClasses?.[k]).filter((v) => v !== undefined); if (seen.length) elementClasses[k] = modeOf(seen); }
  patterns.elementClasses = elementClasses;
  const vocabulary = [...new Set(ok.flatMap((e) => e.vocabulary || []))].slice(0, 600);
  return { patterns, vocabulary };
}


/** Some real pages come back DEGRADED on some loads (Zennly /search: on 3 of 10 identical loads a data request failed, the page rendered 2 paragraphs instead of 3 and had no body region), and a client-rendered
 * page may not have built its region when `load` fires. Either way the page used to drop out of the sample, or lose its components, at random, so two captures of one site disagreed.
 * Wait a little, then RE-LOAD (bounded: up to `reloads` more loads, ~10 s at most); a page that never yields a region ends as "not found", and the caller records it in `skipped`. */
export async function measureBodyWhenReady(page, { delaysMs = [0, 500, 1500], reloads = 2, navTimeoutMs = 20000 } = {}) {
  let body = null;
  for (let load = 0; load <= reloads; load++) {
    if (load) {
      // backoff: degraded loads cluster (a throttled or failing data request), so an immediate retry fails the same way
      await page.waitForTimeout(1500 * load); await page.reload({ waitUntil: 'load', timeout: navTimeoutMs }).catch(() => {}); await page.evaluate(prepareForBaselineInPage).catch(() => {});
    }
    for (const d of delaysMs) {
      if (d) await page.waitForTimeout(d);
      body = await page.evaluate(measureBodyInPage, true);
      if (body?.found) return body;
    }
  }
  return body;
}

/** A capture that could not read some page (`skipped`) rests on less than was asked for. The queue takes one more capture after a pause and keeps whichever read more (fewer skips; the first wins a tie),
 * so a throttled moment does not decide what is stored. Still partial after that: it is stored and labelled `partial-sample`, never presented as complete. */
export async function captureWithRetry(args, { capture = captureTemplateBaseline, attempts = 2, pauseMs = 5000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let best = await capture(args);
  for (let i = 1; i < attempts && best?.skipped?.length; i++) {
    await sleep(pauseMs);
    const next = await capture(args);
    if (next && (!best.status || best.status === 'failed' || (next.status !== 'failed' && (next.skipped?.length || 0) < best.skipped.length))) best = next;
  }
  return best;
}

export async function captureTemplateBaseline({ urls, viewports = MEASURE_VIEWPORTS, launchBrowserFn = launchBrowser, navTimeoutMs = 20000, designFingerprint = null } = {}) {
  if (!urls?.length) return { status: 'failed', error: 'the template has no live pages to measure' };
  let browser;
  try { browser = await launchBrowserFn(); } catch (err) { return { status: 'failed', error: `no browser: ${operatorDetail(err)}` }; }
  const perViewport = Object.fromEntries(viewports.map((v) => [v.name, []]));
  const extrasDesktop = []; const sampled = []; const errors = []; const skipped = []; // skipped: pages (or stages of a page) that could not be read, reported so a smaller sample is never mistaken for a full one
  // Component reference: per kind, the FIRST page of the template that shows it supplies the candidate; it is verified on that same page at every viewport.
  const comp = {}; // kind -> [{ cand, url, verified:{desktop,mobile} }] one per page that shows it
  try {
    for (const url of urls) {
      let usable = false;
      for (const vp of viewports) {
        // eslint-disable-next-line no-await-in-loop
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        try {
          // eslint-disable-next-line no-await-in-loop
          const page = await context.newPage();
          // eslint-disable-next-line no-await-in-loop
          try { await page.goto(url, { waitUntil: 'load', timeout: navTimeoutMs }); } catch (err) { errors.push(`${url}: ${operatorDetail(err)}`); skipped.push({ url, stage: `navigation@${vp.name}`, error: operatorDetail(err) }); continue; }
          // eslint-disable-next-line no-await-in-loop
          await page.evaluate(prepareForBaselineInPage);
          // eslint-disable-next-line no-await-in-loop
          const body = await measureBodyWhenReady(page, { navTimeoutMs });
          if (!body?.found) skipped.push({ url, stage: `body-region@${vp.name}`, error: errors.find((e) => e.startsWith(`${url}:`)) || 'no body region found after re-loading the page' });
          // eslint-disable-next-line no-await-in-loop
          const extras = body?.found ? await page.evaluate(measureTemplateExtrasInPage) : null;
          const vocab = body?.found ? await page.evaluate(measureVocabularyInPage).catch(() => null) : null;
          const t = tokensFromMeasures(body, extras, vocab);
          // scroll-reveals finish at every viewport: a component measured mid-reveal (opacity 0) is not its design
          // eslint-disable-next-line no-await-in-loop
          if (body?.found) await page.evaluate(settlePageInPage).catch(() => {});
          if (body?.found) await page.evaluate(tagElementsInPage).catch(() => {}); // data-cs ids: lets the candidates' elements be found again for computed-style capture
          if (body?.found && vp.name === viewports[0].name) {
            // eslint-disable-next-line no-await-in-loop
            // eslint-disable-next-line no-await-in-loop
            // A client-rendered page can still be navigating when its HTML is read (page.content() throws), which used to drop the whole page's components silently and made two
            // captures of the same site disagree. Retry after the page settles; if it still cannot be read, say so in `skipped` instead of returning a smaller answer as if complete.
            let found = null; let discoverError = null;
            for (let attempt = 0; attempt < 3 && !found; attempt++) {
              try { found = await discoverComponents(await page.content(), page); } catch (err) { discoverError = err; await page.waitForLoadState('load').catch(() => {}); await page.waitForTimeout(800 * (attempt + 1)); }
            }
            if (!found) skipped.push({ url, stage: 'component-discovery', error: operatorDetail(discoverError) });
            // EVERY page's candidate is kept and verified (not the first page's): the final pick compares them across the template's pages (pickComponentExamples)
            for (const kind of COMPONENT_KINDS) {
              const c = found?.[kind]; if (!c) continue;
              // `cand` stays the plain candidate (what verification and ranking always used); `raw` keeps the element ids the style layer is built from
              (comp[kind] ||= []).push({ cand: c.status === 'candidate' ? applyStyles(c, kind, null).plain : c, raw: c.status === 'candidate' ? c : null, url, verified: {}, styled: {}, styles: {} });
            }
            // desktop styles now; then the SAME page is resized to the mobile width and read again (ids match, which a second navigation cannot promise)
            const entries = COMPONENT_KINDS.map((k) => comp[k]?.find((x) => x.url === url)).filter((x) => x?.raw?.roles || x?.raw?.source === 'page-native-details');
            const mob = viewports.find((v) => v.name === 'mobile');
            // each component is read while ON screen (a scroll-reveal page hides what has left the viewport: Zunkiree's CTA link reads transparent after the page is scrolled back to the top)
            const onScreen = async (e) => { await page.evaluate((id) => { const el = document.querySelector(`[data-cs="${id}"]`); if (el) el.scrollIntoView({ block: 'center' }); }, candidateIds(e.raw)[0]).catch(() => {}); await page.waitForTimeout(700); };
            for (const e of entries) { await onScreen(e); e.styles.desktop = await page.evaluate(captureStylesInPage, candidateIds(e.raw)).catch(() => null); }
            if (mob && entries.length) {
              await page.setViewportSize({ width: mob.width, height: mob.height }).catch(() => {}); await page.waitForTimeout(600);
              for (const e of entries) { await onScreen(e); e.styles.mobile = await page.evaluate(captureStylesInPage, candidateIds(e.raw)).catch(() => null); }
              await page.setViewportSize({ width: vp.width, height: vp.height }).catch(() => {}); await page.waitForTimeout(600);
            }
          }
          if (body?.found) {
            for (const [kind, list] of Object.entries(comp)) {
              const c = list.find((x) => x.url === url);
              // eslint-disable-next-line no-await-in-loop
              if (c && c.cand.status === 'candidate') {
                c.verified[vp.name] = await verifyCandidateInPage(page, kind, c.cand);
                // Fits the template's own body column? (a layout built for a wide section must not collapse in an article column; see fitInColumnInPage)
                const colW = t?.containerWidth;
                const fits = async (cand) => { if (!colW || !cand) return null; const rr = renderComponent(kind, cand, verificationContent(kind, cand)); return rr.ok ? page.evaluate(fitInColumnInPage, [rr.html, colW]).catch(() => null) : null; };
                const pf = c.verified[vp.name]?.ok ? await fits(c.cand) : null;
                if (pf && !pf.ok) c.verified[vp.name] = { ...c.verified[vp.name], ok: false, error: `layout: does not fit the ${colW}px body column (${pf.squeezed[0]})` };
                // computed-style layer: the original's own computed styles, desktop AND mobile read from this ONE page load (same element ids), then checked in a page with no stylesheet
                if (c.raw?.roles || c.raw?.source === 'page-native-details') {
                  try {
                    const { styled } = applyStyles(c.raw, kind, c.styles, c.raw.state || {});
                    c.styled[vp.name] = styled ? await verifyStyledInPage(page, kind, styled) : { ok: false, error: 'nothing-captured' };
                    const sf = styled && c.styled[vp.name]?.ok ? await fits(styled) : null;
                    if (sf && !sf.ok) c.styled[vp.name] = { ...c.styled[vp.name], ok: false, error: `layout: does not fit the ${colW}px body column (${sf.squeezed[0]})` };
                    if (c.styled[vp.name] && !c.styled[vp.name].ok) c.styled[vp.name].error = c.styled[vp.name].error || why(c.styled[vp.name]);
                    c.styleCand = styled;
                  } catch (err) { c.styled[vp.name] = { ok: false, error: `style-capture: ${err.message.split('\n')[0]}` }; }
                }
              }
            }
          }
          if (t) { perViewport[vp.name].push(t); usable = true; if (vp.name === viewports[0].name) extrasDesktop.push(extras); }
        } finally { await context.close().catch(() => {}); }
      }
      if (usable) sampled.push(url);
    }
  } finally { await browser.close().catch(() => {}); }
  // `skipped` rides along: a capture where every page failed to load is usually a throttled or slow moment, and captureWithRetry only takes a second try when it sees skipped pages.
  if (!sampled.length) return { status: 'failed', error: errors[0] || 'no page of the template had a body region to measure', skipped: skipped.length ? skipped : null };
  const tokens = {}; const disagreements = [];
  for (const vp of viewports) { const { merged, disagreements: d } = mergeSamples(perViewport[vp.name], vp.name); tokens[vp.name] = merged; disagreements.push(...d); }
  const { patterns, vocabulary } = mergePatterns(extrasDesktop);
  const picked = pickComponentExamples(comp);
  // the styled variant is the component only when it verified at BOTH viewports (real page + self-contained); otherwise the plain one, exactly as before
  for (const e of Object.values(picked)) if (e?.styleCand && viewports.every((v) => e.styled?.[v.name]?.ok)) { e.cand = e.styleCand; e.verified = e.styled; }
  const components = Object.fromEntries(COMPONENT_KINDS.map((kind) => [kind, picked[kind] ? componentRecord(picked[kind].cand, picked[kind].verified, { sourceUrl: picked[kind].url, designFingerprint }) : { status: 'unsupported', reason: 'none-on-page', designFingerprint }]));
  for (const k of COMPONENT_KINDS) { const e = picked[k]; const styleable = e?.raw?.roles || e?.raw?.source === 'page-native-details'; if (components[k] && styleable) components[k].styleLayer = Boolean(e.cand.styleLayer); if (components[k] && styleable && !e.cand.styleLayer) components[k].styleNote = viewports.map((v) => `${v.name}: ${e.styled?.[v.name]?.ok ? 'ok' : (e.styled?.[v.name]?.error || 'failed')}`).join('; '); }
  // EVIDENCE: every candidate considered per kind (page, structure, score, both-width verification, why rejected) and which one was chosen, so two runs can be compared.
  const rejection = (e) => {
    if (e.cand.status !== 'candidate') return e.cand.reason || e.cand.status;
    if (verifiedBoth(e)) return null;
    return ['desktop', 'mobile'].filter((v) => !e.verified?.[v]?.ok).map((v) => `${v}: ${e.verified?.[v]?.error || 'not-verified'}`).join('; ');
  };
  const evidence = Object.fromEntries(Object.entries(comp).map(([kind, list]) => [kind, list.map((e) => ({ url: e.url, status: e.cand.status, signature: e.cand.status === 'candidate' ? signatureOf(e.cand) : null, score: e.cand.score ?? null, verified: verifiedBoth(e), rejected: rejection(e), chosen: picked[kind] === e }))]));
  const base = { tokens, patterns, vocabulary, components, componentEvidence: evidence, sampleUrls: sampled, skipped: skipped.length ? skipped : null, disagreements: disagreements.length ? disagreements : null };
  if (disagreements.length) return { ...base, status: 'unstable', confidence: skipped.length ? 'partial-sample' : 'samples-disagree' };
  // pages (or a whole viewport of a page) that could not be read mean the answer rests on less than was asked for: said in the label, never presented as a full sample
  return { ...base, status: 'ready', confidence: skipped.length ? 'partial-sample' : sampled.length >= 2 ? 'agreeing-samples' : 'single-sample' };
}

/**
 * Processes requested baselines. `loadSite(siteId)` returns the site row (profile + domain). One project failing never stops the others.
 * Safe to run from the Design Agent's queue: it only reads client pages and writes design_baselines.
 */
export async function runProtectionBaselineQueue({ limit = 5, deps = {} } = {}) {
  const store = deps.store || await import('../../lib/design-protection/store.js');
  const loadSite = deps.loadSite || (async (id) => (await import('../../store/read.js')).getSiteById(id));
  const originOf = deps.originOf || (await import('../../agents/lib/site-domain.js')).siteOriginFor;
  const capture = deps.capture || captureTemplateBaseline;
  const rows = await store.listRequestedBaselines({ limit });
  const results = [];
  for (const row of rows) {
    try {
      const site = await loadSite(row.site_id);
      const profile = site?.url_file_map?.siteRoot?.designProfile || null;
      const urls = absoluteUrls(urlsForTemplateKey(profile, row.template_key), originOf(site));
      const r = await captureWithRetry({ urls, designFingerprint: site?.design_fingerprint || null }, { capture });
      await store.saveBaseline(row.site_id, row.template_key, { status: r.status, tokens: r.tokens || null, patterns: r.patterns || null, vocabulary: r.vocabulary || null, sampleUrls: r.sampleUrls || null, confidence: r.confidence || null, disagreements: r.disagreements || null, error: r.error || null });
      if (r.components && ['ready', 'unstable'].includes(r.status)) await store.saveComponents(row.site_id, row.template_key, r.components);
      results.push({ siteId: row.site_id, templateKey: row.template_key, status: r.status, confidence: r.confidence || null, skipped: r.skipped?.length || 0, components: r.components ? Object.fromEntries(Object.entries(r.components).map(([k, v]) => [k, v.status])) : null, samples: r.sampleUrls?.length || 0, error: r.error || null });
    } catch (err) {
      await store.saveBaseline(row.site_id, row.template_key, { status: 'failed', error: err.message }).catch(() => {});
      results.push({ siteId: row.site_id, templateKey: row.template_key, status: 'failed', error: err.message });
    }
  }
  return results;
}
