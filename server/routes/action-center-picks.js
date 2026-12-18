import { Router } from 'express';
import { previewsFor, stylesheetsPending } from '../lib/content-preview.js';
import { previewOptionLive } from '../lib/draft-article-preview.js';
import { cleanPickNotes } from '../lib/pick-notes.js';
import { CONTENT_OPTIONS, validatePick, validatePickBatch } from '../lib/content-options.js';
import { listContentPicks, saveContentPick, clearContentPick, getPickDay } from '../store/content-picks.js';
import { todayInTz } from '../util/dates.js';
import { validateDesignPick } from '../lib/fix-design-options.js';
import { listDesignChoices, getDesignChoice, chooseDesignOption, clearDesignChoice } from '../store/design-choices.js';
import { getSiteById } from '../store/read.js';

const router = Router(); // mounted by action-center.js after requireAuth and the site middleware, so req.siteId and req.userId are set

// Has today's run already built what people approved? Then anything approved now is built in tomorrow's run. The screens
// say so, so nobody expects a commit today.
async function builtTodayFor(siteId) {
  try {
    const site = await getSiteById(siteId);
    return (await getPickDay(siteId)) === todayInTz(site?.timezone || 'UTC');
  } catch { return false; }
}

// Content picks: the one-click approval on a content idea the agent found. Saving a pick builds nothing; the next
// scheduled run reads the saved picks and builds them, so a pick can be changed or cleared until then.
// GET also returns the option catalog, so the Content page never carries its own copy of the choices.
// A blog, landing-page or translation option drawn in a real captured page of the site's own template (screenshots), for the approval panel. On demand: each drawing opens a real browser.
router.get('/action-center/content-picks/blog-preview', async (req, res, next) => {
  try {
    const site = await getSiteById(req.siteId);
    const r = await previewOptionLive(site, { generatorId: String(req.query.generatorId || 'blog-outline'), optionKey: String(req.query.option || ''), title: String(req.query.title || ''), pageUrl: req.query.url ? String(req.query.url) : null });
    if (r.ok) return res.json(r);
    res.status(['not-an-article', 'no-reference-article'].includes(r.reason) ? 422 : 502).json({ error: r.error, reason: r.reason });
  } catch (e) { next(e); }
});

// The kinds a caller asked previews for (comma-separated generator ids), limited to kinds that exist; none given = all of them.
const contentKindsFor = (raw) => {
  const want = String(raw || '').split(',').map((x) => x.trim()).filter(Boolean);
  const kinds = want.length ? want.filter((g) => CONTENT_OPTIONS[g]) : Object.keys(CONTENT_OPTIONS);
  return Object.fromEntries(kinds.map((g) => [g, CONTENT_OPTIONS[g]]));
};

// Pictures for some kinds only, so the screen can open on the picks and fill the pictures in. Never waits on the client's own site (lib/content-preview.js).
router.get('/action-center/content-previews', async (req, res, next) => {
  try {
    const site = await getSiteById(req.siteId).catch(() => null);
    const previews = site ? await previewsFor(site, contentKindsFor(req.query.generatorId), { wait: false }).catch(() => ({})) : {};
    res.json({ previews, settling: site ? stylesheetsPending(site) : false }); // settling: the site's fonts are still loading, ask once more in a moment
  } catch (e) { next(e); }
});

router.get('/action-center/content-picks', async (req, res, next) => {
  try {
    // `previews`: each option drawn in this site's own look (lib/content-preview.js); a failure just means sketches. `?previews=none` leaves them out
    // (the screen then asks for them per kind from /content-previews); no value keeps the old all-in-one answer.
    const withPreviews = String(req.query.previews || '') !== 'none';
    const [previews, picks, builtToday] = await Promise.all([
      withPreviews ? getSiteById(req.siteId).then((site) => previewsFor(site, CONTENT_OPTIONS, { wait: false })).catch(() => ({})) : {},
      listContentPicks(req.siteId),
      builtTodayFor(req.siteId),
    ]);
    res.json({ picks, catalog: CONTENT_OPTIONS, previews, builtToday });
  } catch (e) { next(e); }
});

// Approve everything selected on the Content page in one go (the Approve button under the list). All of it is checked
// first; nothing is saved unless every selection is valid. Saving still builds nothing: the next run does.
router.put('/action-center/content-picks', async (req, res, next) => {
  try {
    const list = (req.body || {}).picks;
    const check = validatePickBatch(list);
    if (!check.ok) return res.status(400).json({ error: check.error, index: check.index });
    const saved = [];
    const cleaned = list.map((p) => cleanPickNotes(p.notes));
    const badNotes = cleaned.findIndex((c) => !c.ok);
    if (badNotes >= 0) return res.status(400).json({ error: cleaned[badNotes].error, index: badNotes });
    for (const [i, p] of list.entries()) saved.push(await saveContentPick(req.siteId, { findingId: p.findingId, generatorId: p.generatorId, optionKey: p.optionKey, userId: req.userId || null, notes: cleaned[i].notes }));
    res.json({ saved });
  } catch (e) { next(e); }
});

router.put('/action-center/content-picks/:findingId', async (req, res, next) => {
  try {
    const { generatorId, optionKey } = req.body || {};
    const check = validatePick({ generatorId, optionKey });
    if (!check.ok) return res.status(400).json({ error: check.error });
    const notes = cleanPickNotes((req.body || {}).notes);
    if (!notes.ok) return res.status(400).json({ error: notes.error });
    res.json(await saveContentPick(req.siteId, { findingId: req.params.findingId, generatorId, optionKey, userId: req.userId || null, notes: notes.notes }));
  } catch (e) { next(e); }
});

router.delete('/action-center/content-picks/:findingId', async (req, res, next) => {
  try {
    const ok = await clearContentPick(req.siteId, req.params.findingId);
    if (!ok) return res.status(409).json({ error: 'This pick is already being built, so it can no longer be taken back here.' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Design choices: fixes the agent could not fit into the client's design on its own (it tried, checked each try at
// desktop, tablet and phone width, and published nothing). A pick builds nothing now; the next scheduled run builds it.
router.get('/action-center/design-choices', async (req, res, next) => {
  try { res.json({ items: await listDesignChoices(req.siteId), builtToday: await builtTodayFor(req.siteId) }); } catch (e) { next(e); }
});

// Approve every design choice selected in the Action Center in one go. Each is checked against the options it was
// offered before any is saved. Saving builds nothing; the next run builds each chosen layout.
router.put('/action-center/design-choices/approve', async (req, res, next) => {
  try {
    const list = (req.body || {}).choices;
    if (!Array.isArray(list) || list.length === 0) return res.status(400).json({ error: 'Select an option first.' });
    if (list.length > 100) return res.status(400).json({ error: 'That is too many at once.' });
    const rows = [];
    for (const c of list) {
      const row = await getDesignChoice(req.siteId, c?.id);
      const check = validateDesignPick(row, c?.optionKey);
      if (!check.ok) return res.status(check.status).json({ error: check.error, id: c?.id });
      rows.push([row, c.optionKey]);
    }
    const items = [];
    for (const [row, optionKey] of rows) items.push(await chooseDesignOption(req.siteId, row.id, optionKey, req.userId || null));
    res.json({ items });
  } catch (e) { next(e); }
});

router.put('/action-center/design-choices/:id/choice', async (req, res, next) => {
  try {
    const row = await getDesignChoice(req.siteId, req.params.id);
    const check = validateDesignPick(row, (req.body || {}).optionKey);
    if (!check.ok) return res.status(check.status).json({ error: check.error });
    res.json(await chooseDesignOption(req.siteId, row.id, req.body.optionKey, req.userId || null));
  } catch (e) { next(e); }
});

router.delete('/action-center/design-choices/:id/choice', async (req, res, next) => {
  try {
    const row = await clearDesignChoice(req.siteId, req.params.id);
    if (!row) return res.status(409).json({ error: 'This choice is already being built, so it can no longer be taken back here.' });
    res.json(row);
  } catch (e) { next(e); }
});

export default router;
