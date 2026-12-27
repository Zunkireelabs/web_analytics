// WHERE DOES THIS PROMPT GO? (owner, 2026-12-25): not every AI-visibility prompt is a new post. Before one is written the worker reads the closest pages of the site and decides:
//   covered  a page already answers it: the item is closed, nothing is written
//   add      a page is about this subject but does not answer it: the answer goes on THAT page, as an FAQ (questions shown, plus FAQ schema) when the page has none and the site
//            is under its visible-FAQ cap, otherwise as a section (expand-content). An FAQ that gets refused comes back as a section.
//   new      no page fits: it stays a new blog post
// Runs in the shipping pass (the worker's hours). An item that could not be judged is held for the next pass, never guessed.
// LANDING PAGES TOO (owner, 2026-12-27: improve the pages we have first): on a site with no page template to copy (Zunkiree), a landing topic goes the same way. It improves the
// service page that is about it, or is closed when that page already does the job. With no such page it stays open and is not drafted: the writer would only refuse it again.
import { isPromptBlog } from '../../lib/blog-day.js';
import { classifyPageType } from '../../design-agent/live-analysis/schema.js';
import { untrustedPageText } from '../../generators/lib/untrusted-text.js';

const PAGES_READ = 3;
const PER_PASS = 25; // the rest are judged in the next pass, so writing starts soon
const AT_ONCE = 4;

const SYSTEM = 'You decide where the answer to one buyer question belongs on a website. You are given the question and the closest existing pages. Reply with ONLY JSON: '
  + '{"action": "covered" | "add" | "new", "page": "<url of the page, or null>"}. '
  + '"covered": the page text shown already answers this question directly. "add": the page is about the same subject and a reader would expect the answer there, but it is missing. '
  + '"new": no page shown is about this subject. Sharing a few words, or only the country, is not the same subject.';

const LANDING_PAGES_READ = 5;
const REJUDGE_MS = 7 * 86400e3;
const LANDING_SYSTEM = 'You decide where a commercial search topic belongs on a website. You are given the topic and the closest existing pages. Reply with ONLY JSON: '
  + '{"action": "covered" | "add" | "new", "page": "<url of the page, or null>"}. '
  + '"covered": one page shown is already the page a buyer searching this would want, and its text says so. "add": a page sells this same service, but its text does not speak to this topic yet. '
  + '"new": no page shown sells this service. Sharing a few words is not the same service. A page about another city or country is never right for a topic that names a place.';

const landingTopic = (r) => r.params?.topic || r.params?.city || r.params?.market;
/** Pages a landing topic may improve: not articles, legal pages, files or translated copies, and not another town's page when the topic is a service. */
export function landingCandidates(pages, rec) {
  return pages.filter((url) => {
    let path; try { path = new URL(url).pathname; } catch { return false; }
    const type = classifyPageType(url);
    return !['blog-article', 'legal'].includes(type) && !(type === 'location' && rec.params?.topic) && !/^\/[a-z]{2}(-[a-z]{2})?\//i.test(path) && !/\.(png|jpe?g|webp|svg|gif|pdf|xml|txt)$/i.test(path);
  });
}

export const pageHasFaq = (a) => Boolean(a?.hasFaqSchema || a?.hasFaqHeading || a?.hasVisibleFaqContent || a?.faqVisibleQuestionCount || a?.faqVisibleItems?.length);

export async function defaultDeps() {
  const [gq, inv, pc, llm, recs, gates, coord, tiers, claims, place, db, mode] = await Promise.all([
    import('../growth-queries.js'), import('../../store/page-inventory.js'), import('./page-content.js'), import('../../llm.js'), import('../../store/recommendations.js'),
    import('./recommendation-gates.js'), import('./recommendation-coordinator.js'), import('./risk-tiers.js'), import('./work-claims.js'), import('./content-placement-policy.js'), import('../../db.js'),
    import('../../implementers/lib/faq-render-mode.js'),
  ]);
  const [fm, gh, ops] = await Promise.all([import('../../implementers/lib/front-matter-page.js'), import('../../github/client.js'), import('../../implementers/lib/github-ops.js')]);
  // Returns false when the site's own gates or another item's claim refuse it.
  const insert = async (site, generatorId, params, findingId, topic, reason, from = { agent: 'ai-visibility', issue: `AI visibility: this page does not answer "${topic}"` }) => {
    const gate = await gates.createRecommendationGates(site.id, site).evaluate(generatorId, params);
    if (gate.drop || gate.blockedReason) return false;
    if (!(await claims.claimForItem(site.id, { generatorId, params }, from.agent, {})).ok) return false;
    await recs.insertRecommendation(site.id, {
      page: coord.recommendationPageKey({ generatorId, params }), recommendationType: generatorId, issue: from.issue, reason, params,
      findingId, detectingAgent: from.agent, priority: 'medium', riskTier: tiers.riskTierForGenerator(generatorId),
    });
    return true;
  };
  const addSection = async (site, page, topic, findingId, reason) => {
    const params = { page, query: topic, focus: topic, shapeHint: place.CONTENT_FACT_RULES };
    if (await recs.findOpenRecommendation(site.id, coord.recommendationPageKey({ generatorId: 'expand-content', params }), 'expand-content')) return true;
    return insert(site, 'expand-content', params, findingId, topic, reason);
  };
  const faqRefused = async (siteId, page) => (await db.query(
    `SELECT 1 FROM drafts WHERE site_id = $1 AND action_type = 'faq' AND status = 'abandoned' AND input->>'page' = $2 AND created_at > now() - interval '30 days' LIMIT 1`, [siteId, page])).rows.length > 0;
  let room = null; // visible-FAQ places left on this site, read once per pass
  const faqRoom = async (site) => {
    room ??= (async () => {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM recommendations WHERE site_id = $1 AND status = 'open' AND recommendation_type = 'faq' AND params ? 'questions'`, [site.id]);
      return { left: (site.visible_faq_cap ?? 0) - rows[0].n - await mode.countCurrentlyVisibleFaqPages(site) };
    })();
    return (await room).left-- > 0;
  };
  return {
    listPages: async (siteId) => (await inv.listPageInventory(siteId)).filter((p) => !p.orphaned).map((p) => p.page),
    overlap: gq.urlSlugOverlap,
    analyze: pc.analyzePageUrl,
    judge: (siteId, user, system = SYSTEM) => llm.callLLMForJson(system, user, { task: 'content', maxTokens: 150, siteId }),
    mayAdd: (page) => place.mayInsertContentBlock('expand-content', page).allowed,
    // The same test the landing-page writer makes before it refuses (generators/landing-page.js). An unreadable page throws, so a bad connection never counts as "no template".
    hasLandingTemplate: async (site, rec) => {
      const targets = site.url_file_map?.newContentTargets;
      if (!targets || targets['landing-page']?.mode === 'clone-sibling') return true;
      const { city, market } = rec.params;
      const topic = city ? `${city}${market ? `, ${market}` : ''}` : landingTopic(rec);
      return Boolean(await fm.findFrontMatterTarget(site, { readFile: gh.getFileContent, fetchPage: pc.fetchHtml, ref: ops.baseBranch(site), topic, place: city || market || null, strict: true }));
    },
    // One landing topic per page a month: five "custom software in <country>" topics must not become five sections on one page.
    pageBusy: async (siteId, page) => (await db.query(
      `SELECT 1 FROM recommendations WHERE site_id = $1 AND recommendation_type = 'expand-content' AND params->>'page' = $2 AND params ? 'fromLanding' AND created_at > now() - interval '30 days' LIMIT 1`, [siteId, page])).rows.length > 0,
    improvePage: async (site, rec, page) => {
      const topic = landingTopic(rec);
      const params = { page, query: topic, focus: topic, shapeHint: place.CONTENT_FACT_RULES, fromLanding: rec.id };
      if (await recs.findOpenRecommendation(site.id, coord.recommendationPageKey({ generatorId: 'expand-content', params }), 'expand-content')) return true;
      return insert(site, 'expand-content', params, rec.finding_ids[0], topic, rec.reason, { agent: rec.detecting_agents?.[0] || 'analyst-keyword-gaps', issue: `This page does not speak to "${topic}" yet` });
    },
    dismiss: recs.dismissRecommendation,
    mark: (id, routed) => db.query('UPDATE recommendations SET params = params || $2::jsonb, updated_at = now() WHERE id = $1', [id, JSON.stringify(routed)]),
    addToPage: async (site, rec, page, analysis) => {
      const topic = rec.params.topic;
      if (!pageHasFaq(analysis) && !(await faqRefused(site.id, page))) {
        const open = await recs.findOpenRecommendation(site.id, coord.recommendationPageKey({ generatorId: 'faq', params: { page } }), 'faq');
        if (open?.params?.questions) { // several prompts for one page share its one FAQ
          await db.query(`UPDATE recommendations SET params = jsonb_set(params, '{questions}', (params->'questions') || to_jsonb($2::text)), finding_ids = finding_ids || $3::text, updated_at = now() WHERE id = $1`, [open.id, topic, rec.finding_ids[0]]);
          return true;
        }
        if (!open && await faqRoom(site) && await insert(site, 'faq', { page, query: topic, questions: [topic] }, rec.finding_ids[0], topic, rec.reason)) return true;
      }
      return addSection(site, page, topic, rec.finding_ids[0], rec.reason);
    },
    // Prompt FAQs whose draft was refused: each question becomes a section instead, or a post when the page cannot take one.
    refusedFaqs: async (site) => {
      const { rows } = await db.query(`SELECT * FROM recommendations r WHERE site_id = $1 AND status = 'open' AND recommendation_type = 'faq' AND params ? 'questions'
        AND EXISTS (SELECT 1 FROM drafts d WHERE d.site_id = r.site_id AND d.action_type = 'faq' AND d.status = 'abandoned' AND d.input->>'page' = r.params->>'page' AND d.created_at > r.created_at)`, [site.id]);
      for (const r of rows) {
        const asks = r.params.questions;
        for (let i = 0; i < asks.length; i++) {
          const findingId = r.finding_ids[i] || r.finding_ids[0];
          if (await addSection(site, r.params.page, asks[i], findingId, r.reason)) continue;
          const params = { topic: asks[i], context: r.reason, routed: 'new' }; // the page takes neither: a post, so the question is never lost
          const page = coord.recommendationPageKey({ generatorId: 'blog-outline', params });
          if (!(await recs.findOpenRecommendation(site.id, page, 'blog-outline'))) await recs.insertRecommendation(site.id, {
            page, recommendationType: 'blog-outline', issue: `AI visibility: no AI engine names this company for "${asks[i]}"`, reason: r.reason, params,
            findingId, detectingAgent: 'ai-visibility', priority: 'medium', riskTier: tiers.riskTierForGenerator('blog-outline'),
          });
        }
        await recs.dismissRecommendation(r.id);
      }
      return rows.map((r) => r.id);
    },
  };
}

/** Landing topics of a site with no page template: each improves an existing page, is closed, or waits. Everything else passes through untouched. */
export async function routeLandingTopics(site, eligible, { deps = null, log = console.log, now = Date.now() } = {}) {
  const todo = eligible.filter((r) => r.recommendation_type === 'landing-page' && landingTopic(r));
  if (!todo.length) return eligible;
  const drop = new Set();
  const n = { covered: 0, add: 0, new: 0, held: 0 };
  try {
    const d = deps || await defaultDeps();
    let judged = 0; let pages = null;
    for (const rec of todo) { // one at a time: a page taken by one topic must be seen as taken by the next
      try {
        if (await d.hasLandingTemplate(site, rec)) continue; // it gets its own page, as before
      } catch (err) { console.error(`[landing-route] site ${site.id}: template check failed (${err.message}); "${landingTopic(rec)}" is left as it was.`); continue; }
      drop.add(rec.id);
      try {
        const { routed, routedPage, routedAt } = rec.params;
        // Looked at again after a week: a service page may have been added, or the page that refused it was only busy with another fix.
        if (['new', 'refused'].includes(routed) && now - Date.parse(routedAt) < REJUDGE_MS) { n.new++; continue; }
        if ((routed === 'waiting' && await d.pageBusy(site.id, routedPage)) || judged >= PER_PASS) { n.held++; continue; }
        judged++;
        const topic = landingTopic(rec);
        pages ??= await d.listPages(site.id);
        const near = landingCandidates(pages, rec).filter((url) => d.mayAdd(url)).map((url) => ({ url, s: d.overlap(url, topic) })).filter((p) => p.s > 0).sort((a, b) => b.s - a.s).slice(0, LANDING_PAGES_READ);
        const shown = (await Promise.all(near.map(async ({ url }) => ({ url, r: await d.analyze(url).catch(() => ({ ok: false })) })))).filter((p) => p.r.ok);
        if (near.length && !shown.length) throw new Error('its closest pages could not be read');
        let v = { action: 'new' };
        if (shown.length) {
          v = await d.judge(site.id, `Topic: ${topic}\n\n${shown.map((p) => `PAGE ${p.url}${untrustedPageText(`${p.r.analysis.title || ''}\n${(p.r.analysis.bodyText || '').slice(0, 4000)}`)}`).join('\n\n')}`, LANDING_SYSTEM);
          if (!['covered', 'add', 'new'].includes(v?.action)) throw new Error('no usable answer');
          if (v.action !== 'new' && !shown.some((p) => p.url === v.page)) throw new Error('it named a page it was not shown');
        }
        if (v.action === 'add') {
          if (await d.pageBusy(site.id, v.page)) { await d.mark(rec.id, { routed: 'waiting', routedPage: v.page }); n.held++; continue; }
          if (!await d.improvePage(site, rec, v.page)) { await d.mark(rec.id, { routed: 'refused', routedPage: v.page, routedAt: new Date(now).toISOString() }); n.new++; continue; }
        }
        await d.mark(rec.id, { routed: v.action, routedPage: v.page || null, routedAt: new Date(now).toISOString() });
        if (v.action !== 'new') await d.dismiss(rec.id);
        n[v.action]++;
      } catch (err) { n.held++; console.error(`[landing-route] site ${site.id}: "${landingTopic(rec)}" held for the next pass: ${err.message}`); }
    }
  } catch (err) { console.error(`[landing-route] site ${site.id}: could not decide where landing topics go (${err.message}).`); }
  if (drop.size) log(`[landing-route] site ${site.id}: no page template here. ${n.covered} already covered, ${n.add} improve an existing page, ${n.new} need a new page, ${n.held} waiting.`);
  return eligible.filter((r) => !drop.has(r.id));
}

/** Returns the eligible list with only the prompt blogs that really need a new post. Everything that is not a prompt blog passes through untouched. */
export async function routePrompts(site, eligible, { deps = null, log = console.log } = {}) {
  const todo = eligible.filter((r) => isPromptBlog(r) && !r.params?.routed);
  const drop = new Set(todo.map((r) => r.id)); // held unless it is decided "new" below
  const n = { covered: 0, add: 0, new: 0, held: Math.max(0, todo.length - PER_PASS) };
  try {
    const d = deps || await defaultDeps();
    for (const id of await d.refusedFaqs(site)) drop.add(id);
    const pages = todo.length ? await d.listPages(site.id) : [];
    const read = new Map();
    const analysisOf = (url) => { if (!read.has(url)) read.set(url, d.analyze(url).catch(() => ({ ok: false }))); return read.get(url); };

    const one = async (rec) => {
      const topic = rec.params.topic;
      const near = pages.map((url) => ({ url, s: d.overlap(url, topic) })).filter((p) => p.s > 0).sort((a, b) => b.s - a.s).slice(0, PAGES_READ);
      const shown = [];
      for (const { url } of near) {
        const r = await analysisOf(url);
        if (r.ok) shown.push({ url, a: r.analysis });
      }
      if (near.length && !shown.length) throw new Error('its closest pages could not be read');
      let v = { action: 'new' };
      if (shown.length) {
        v = await d.judge(site.id, `Question: ${topic}\n\n${shown.map((p) => `PAGE ${p.url}${untrustedPageText(`${p.a.title || ''}\n${(p.a.bodyText || '').slice(0, 4000)}`)}`).join('\n\n')}`);
        if (!['covered', 'add', 'new'].includes(v?.action)) throw new Error('no usable answer');
        if (v.action !== 'new' && !shown.some((p) => p.url === v.page)) throw new Error('it named a page it was not shown');
      }
      if (v.action === 'add' && !(d.mayAdd(v.page) && await d.addToPage(site, rec, v.page, shown.find((p) => p.url === v.page).a))) v = { action: 'new' };
      await d.mark(rec.id, { routed: v.action, routedPage: v.page || null });
      if (v.action === 'new') drop.delete(rec.id); else await d.dismiss(rec.id);
      n[v.action]++;
    };

    const queue = todo.slice(0, PER_PASS);
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let rec = queue.shift(); rec; rec = queue.shift()) {
        try { await one(rec); } catch (err) { n.held++; console.error(`[prompt-route] site ${site.id}: "${rec.params?.topic}" held for the next pass: ${err.message}`); }
      }
    }));
  } catch (err) { console.error(`[prompt-route] site ${site.id}: could not decide where prompts go (${err.message}); they wait for the next pass.`); }
  log(`[prompt-route] site ${site.id}: ${n.covered} already answered, ${n.add} added to an existing page, ${n.new} need a new post, ${n.held} waiting.`);
  return eligible.filter((r) => !drop.has(r.id));
}
