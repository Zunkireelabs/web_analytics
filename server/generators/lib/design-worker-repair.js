// EXACT DESIGN REPAIR (owner, 2026-12-25): the server says WHICH element is wrong, WHERE and BY HOW MUCH; the Claude worker answers with style changes for those elements only;
// the server applies them and measures again. The worker never sees a way to change the words: it can only name an element number and css values.
import { launchBrowser, DESKTOP_VIEWPORT } from '../../design-agent/live-analysis/capture.js';
import { moveMarkerIntoArticleInPage } from '../../implementers/lib/expand-placement.js';
import { measureBlockStyle, measureReferenceScale, mergeReferenceScale, MOBILE_VIEWPORT, describeStyleIssues } from './style-fidelity-gate.js';
import { untrustedPageText } from './untrusted-text.js';
import { workerMode } from '../../lib/claude-worker-provider.js';
import { extractJson } from '../../llm.js';

const ROUNDS = 3;
const ATTR = 'data-fix-el';
const ALLOWED = new Set(['font-family', 'font-size', 'color', 'background-color', 'text-align', 'margin', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right',
  'padding', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right', 'width', 'min-width', 'max-width', 'overflow-x', 'overflow-wrap']);
const SAFE_VALUE = /^(?!.*(?:url|expression|var)\s*\()[#\w\s.,%()'-]{1,80}$/i;

// Scripts, styles and comments are not markup to number.
const OPAQUE = /(<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>)/gi;
/** Every element of the block gets its number, in the order the html writes them. */
export function numberElements(html) {
  let n = 0;
  return String(html).split(OPAQUE).map((part, i) => (i % 2 ? part : part.replace(/<([a-z][\w-]*)(?=[\s/>])/gi, (m) => `${m} ${ATTR}="${++n}"`))).join('');
}
const unnumber = (html) => html.replace(new RegExp(` ${ATTR}="\\d+"`, 'g'), '');

const colourKey = (v) => {
  const s = v.toLowerCase().replace(/^white$/, '#fff').replace(/^black$/, '#000');
  const h = /^#([\da-f]{3}|[\da-f]{6})$/.exec(s)?.[1];
  if (h) return (h.length === 3 ? [...h].map((c) => c + c) : h.match(/../g)).map((x) => parseInt(x, 16)).join();
  return /^rgb\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*\)$/.exec(s)?.slice(1).join() || null;
};
/** No new design: a font, size or colour is taken only when this website's own page already uses it. Nothing measured for it means nothing is allowed. */
function fromThePage(prop, value, uses) {
  const colourIn = (list) => { const k = colourKey(value); return k != null && (list || []).some((c) => colourKey(c) === k); };
  if (prop === 'font-family') return (uses.allFonts || []).includes(value.split(',')[0].replace(/["']/g, '').trim().toLowerCase());
  if (prop === 'font-size') return /^[\d.]+px$/i.test(value) && (uses.sizesPx || []).includes(parseFloat(value));
  if (prop === 'color') return colourIn(uses.textColours);
  if (prop === 'background-color') return colourIn(uses.backgrounds);
  return true; // spacing, width and alignment: judged by the measured checks
}

const PAGE_LIST = { 'font-family': 'allFonts', 'font-size': 'sizesPx', color: 'textColours', 'background-color': 'backgrounds' };
/** What the worker is told about a value that was thrown away: which element, what was wrong, and what this page does have. */
function whyRefused(el, prop, value, uses) {
  const at = `Element ${el}: ${prop} "${value.replace(/[^#\w\s.,%()'-]/g, '').slice(0, 60)}" was not used`;
  if (!ALLOWED.has(prop)) return `${at}, because ${prop.replace(/[^a-z-]/g, '').slice(0, 30)} may not be changed.`;
  const has = uses[PAGE_LIST[prop]];
  if (!PAGE_LIST[prop]) return `${at}, because it is not a plain css value.`;
  return has?.length ? `${at}, because this page does not have it. Choose one of: ${has.join(' | ')}.` : `${at}, because nothing was measured on this page for it. Leave it as it is.`;
}

/** Puts the worker's css on the numbered elements. A property outside the allowed set, or a look the page (`uses`) does not have, is dropped and named in `refused`. */
export function applyChanges(numbered, changes, uses = {}) {
  let out = numbered; const applied = []; const refused = [];
  for (const c of (Array.isArray(changes) ? changes : []).slice(0, 60)) {
    const css = Object.entries(c?.css || {}).map(([k, v]) => [k.toLowerCase().trim(), String(v).replace(/"/g, "'").replace(/\s*!important/i, '').trim()]).filter(([k, v]) => {
      const good = ALLOWED.has(k) && SAFE_VALUE.test(v) && fromThePage(k, v, uses);
      if (!good && Number.isInteger(c?.el)) refused.push(whyRefused(c.el, k, v, uses));
      return good;
    });
    if (!Number.isInteger(c?.el) || !css.length) continue;
    out = out.replace(new RegExp(`<[a-z][\\w-]* ${ATTR}="${c.el}"[^>]*>`, 'i'), (tag) => {
      const old = /\sstyle\s*=\s*"([^"]*)"/i.exec(tag)?.[1] || '';
      const kept = old.split(';').map((d) => d.trim()).filter((d) => d && !css.some(([k]) => d.toLowerCase().startsWith(`${k}:`) || d.toLowerCase().startsWith(`${k} :`)));
      applied.push(`#${c.el} ${css.map(([k, v]) => `${k}: ${v}`).join('; ')}`);
      const style = ` style="${[...kept, ...css.map(([k, v]) => `${k}:${v}`)].join(';')}"`;
      return old || /\sstyle\s*=\s*"/i.test(tag) ? tag.replace(/\sstyle\s*=\s*"[^"]*"/i, () => style) : tag.replace(new RegExp(` ${ATTR}="${c.el}"`), (a) => a + style);
    });
  }
  return { html: unnumber(out), applied, refused };
}

/* eslint-disable no-undef */
function readElements([attr, phone]) {
  const vw = document.documentElement.clientWidth;
  const clip = (el, right) => { for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(a).overflowX)) right = Math.min(right, a.getBoundingClientRect().right); return right; };
  return [...document.querySelectorAll(`[${attr}]`)].slice(0, 120).map((e) => {
    const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); const el = Number(e.getAttribute(attr));
    if (phone) return { el, tooWidePx: Math.max(0, Math.round(clip(e, r.right) - vw)) };
    let bg = null; for (let n = e; n && !bg; n = n.parentElement) { const b = getComputedStyle(n).backgroundColor; if (b && !/, 0\)$|transparent/.test(b)) bg = b; }
    const own = [...e.childNodes].filter((x) => x.nodeType === 3).map((x) => x.textContent.trim()).join(' ').trim();
    return { el, tag: e.tagName.toLowerCase(), ...(own ? { text: own.slice(0, 40), font: cs.fontFamily.split(',')[0], size: cs.fontSize, colour: cs.color, align: cs.textAlign } : {}), behind: bg, width: Math.round(r.width), left: Math.round(r.left) };
  });
}
/* eslint-enable no-undef */

/** What the browser really shows for every element of the block, next to what the page itself uses. */
export async function inspectBlock({ pageUrl, marker, html, intoArticle = false, ownContainer = false, referenceUrl = null, launchBrowserFn = launchBrowser }) {
  const browser = await launchBrowserFn();
  try {
    const page = await (await browser.newContext({ viewport: { width: DESKTOP_VIEWPORT.width, height: DESKTOP_VIEWPORT.height } })).newPage();
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
    if (intoArticle) await page.evaluate(moveMarkerIntoArticleInPage, marker);
    let f = await page.evaluate(measureBlockStyle, [marker, html, ownContainer]);
    // The design came from another page of the same website: what that page uses is the website's own look too, exactly as the gate judges it.
    if (referenceUrl) {
      const other = await page.context().newPage();
      try { await other.goto(referenceUrl, { waitUntil: 'load', timeout: 20_000 }); f = mergeReferenceScale(f, await other.evaluate(measureReferenceScale)); } catch { /* judged on its own page alone */ }
      await other.close();
    }
    const elements = await page.evaluate(readElements, [ATTR, false]);
    await page.setViewportSize({ width: MOBILE_VIEWPORT.width, height: MOBILE_VIEWPORT.height });
    const phone = new Map((await page.evaluate(readElements, [ATTR, true])).map((x) => [x.el, x.tooWidePx]));
    const rgb = (list) => (list || []).slice(0, 30).map((k) => `rgb(${k})`);
    return {
      page: { bodyFonts: f.refFamilies, allFonts: f.pageFamilies, sizesPx: f.pageSizes, textColours: rgb(f.pageColours), backgrounds: rgb(f.pageBackgrounds), align: f.refAlign, gapBetweenParagraphsPx: f.rhythm },
      elements: elements.map((e) => ({ ...e, ...(phone.get(e.el) ? { tooWideOnPhonePx: phone.get(e.el) } : {}) })),
    };
  } finally { await browser.close().catch(() => {}); }
}

export const SYSTEM = 'You repair the design of one block on a web page so it looks like the rest of that page. You get the exact problems a browser measured, what the page itself uses, and every element of the '
  + 'block with its measured font, size, colour, the colour behind it, and how far it sticks out on a phone. Fix ONLY the listed problems, on the elements that cause them, with values the page already uses: never invent a look. A font, size or colour not listed under THE PAGE USES is thrown away. Sizes in px. '
  + 'Text must be clearly readable on the colour behind it. You cannot change words or structure. A wide table is fixed on the element around it (overflow-x:auto; width:0; min-width:100%). '
  + `Allowed css properties: ${[...ALLOWED].join(', ')}. Reply with ONLY JSON: {"changes": [{"el": <number>, "css": {"<property>": "<value>"}}]}`;

export const repairRequest = (issues, seen, refused = []) => `${refused.length ? `YOUR LAST ANSWER HAD VALUES THAT WERE THROWN AWAY. Fix these places again:\n${refused.slice(0, 20).join('\n')}\n\n` : ''}PROBLEMS MEASURED: ${describeStyleIssues(issues)}\n\nTHE PAGE USES: ${JSON.stringify(seen.page)}\n\nTHE BLOCK'S ELEMENTS:${untrustedPageText(seen.elements.map((e) => JSON.stringify(e)).join('\n'))}`;

async function askWorker(user, siteId) {
  const { callLLMForJson } = await import('../../llm.js');
  return callLLMForJson(SYSTEM, user, { task: 'content', maxTokens: 2500, siteId, validate: (v) => Array.isArray(v?.changes) });
}

/**
 * Up to three rounds of: measure every element, ask the worker, apply, `check` again (the same gate that refused it). A value that was thrown away is named in the next round, with what the page has instead. Resolves { html, applied, result } only when the gate passes;
 * null otherwise, and the caller refuses the block with its original evidence. Never throws: a worker that is away means no repair, not a pass.
 */
export async function repairDesignWithWorker({ html, issues, siteId, check, inspect, ask = askWorker, log = console.log }) {
  let current = html; let problems = issues; let refused = []; const applied = [];
  try {
    for (let round = 0; round < ROUNDS; round++) {
      const numbered = numberElements(current);
      const seen = await inspect(numbered);
      const fix = applyChanges(numbered, (await ask(repairRequest(problems, seen, refused), siteId)).changes, seen.page);
      refused = fix.refused;
      if (!fix.applied.length) { if (refused.length) continue; return null; }
      applied.push(...fix.applied); current = fix.html;
      const result = await check(current);
      if (!result?.ok || result.skip) return null;
      if (result.passed) return { html: current, applied, result };
      problems = result.issues;
    }
    log(`[design-worker-repair] still refused after ${ROUNDS} repairs: ${describeStyleIssues(problems)}`);
  } catch (err) { console.error(`[design-worker-repair] no repair this time: ${err.message}`); }
  return null;
}

// ---- LOOKING at it (owner, 2026-12-25): measurements cannot see everything a person would, so the worker looks at real screenshots of the block on its page. ----------------
const SHOT_MAX_PX = 2200;
export async function shootBlock({ pageUrl, marker, html, intoArticle = false, ownContainer = false, launchBrowserFn = launchBrowser }) {
  const browser = await launchBrowserFn();
  try {
    const shots = [];
    for (const v of [DESKTOP_VIEWPORT, MOBILE_VIEWPORT]) {
      const page = await (await browser.newContext({ viewport: { width: v.width, height: v.height } })).newPage();
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
      if (intoArticle) await page.evaluate(moveMarkerIntoArticleInPage, marker);
      await page.evaluate(measureBlockStyle, [marker, html, ownContainer]);
      const block = await page.$('[data-sf-block]');
      if (!block) return null;
      // sections that fade in on scroll must be shown before they are judged
      await page.evaluate(async () => { const el = document.querySelector('[data-sf-block]'); const top = el.getBoundingClientRect().top + scrollY; for (let y = Math.max(0, top - 900); y < top + el.offsetHeight + 600; y += 500) { scrollTo(0, y); await new Promise((r) => { setTimeout(r, 120); }); } }); // eslint-disable-line no-undef
      const at = await page.evaluate(() => { const r = document.querySelector('[data-sf-block]').getBoundingClientRect(); return { top: r.top + scrollY, height: r.height, page: document.documentElement.scrollHeight }; }); // eslint-disable-line no-undef
      const y = Math.max(0, at.top - 600);
      shots.push((await page.screenshot({ type: 'jpeg', quality: 70, fullPage: true, clip: { x: 0, y, width: v.width, height: Math.min(SHOT_MAX_PX, at.height + 1000, at.page - y) } })).toString('base64'));
    }
    return shots;
  } finally { await browser.close().catch(() => {}); }
}

export const LOOK_SYSTEM = 'You check one new block on a real web page before it goes live. Screenshot 1 is desktop, screenshot 2 is a phone; each shows the page\'s own content above the block, the block, and what follows. '
  + 'Report ONLY defects in the NEW block that an ordinary visitor would clearly see as broken or as not belonging to this website: text or boxes overlapping, cut off or hard to read, elements crammed together or with a '
  + 'big empty hole, misaligned with the content around it, uneven cards, headings or questions much larger than the same kind of text elsewhere on the page, an accordion already open or showing the browser\'s plain arrow where the page\'s own does not,  a look plainly foreign to the rest of the page. Do NOT report matters of taste, wording, small differences, floating headers, chat buttons, '
  + 'cookie bars, or anything in the page\'s own content. These are normal, never a defect: a table on a phone that is cut at the '
  + 'right edge (it scrolls sideways), and the column or empty side the page\'s own layout gives the block. A block that simply looks ordinary is fine. Most blocks are fine. '
  + 'Reply with ONLY JSON: {"problems": [{"el": <element number or null>, "what": "<what is wrong, where, and about how much>"}]}, with an empty list when nothing is clearly broken.';

async function askEyes(user, shots, siteId) {
  const { callLLMWithImages } = await import('../../llm.js');
  return callLLMWithImages(LOOK_SYSTEM, user, shots, { task: 'content', siteId, maxTokens: 1200 });
}

const looked = new Map(); // the same block is built again for its preview and its pull request: it is looked at once
/**
 * The defects the worker sees, as gate issues; [] when it looks right; null when nobody could look (worker away, no picture, no usable answer). null is not a finding: the measured checks
 * still decide then, as they did before this existed.
 */
export async function lookAtBlock({ html, siteId, pageUrl, shoot, ask = askEyes, enabled = workerMode() }) {
  if (!enabled) return null;
  const key = `${pageUrl}\n${html}`;
  if (looked.has(key)) return looked.get(key);
  try {
    const shots = await shoot(html);
    if (!shots?.length) return null;
    const list = [...numberElements(html).matchAll(new RegExp(`<([a-z][\\w-]*) ${ATTR}="(\\d+)"[^>]*>([^<]{0,60})`, 'gi'))].slice(0, 120).map((m) => `${m[2]} ${m[1]} ${m[3].trim()}`).join('\n');
    const answer = extractJson(await ask(`THE NEW BLOCK'S ELEMENTS (number, tag, first words):${untrustedPageText(list)}`, shots, siteId));
    if (!Array.isArray(answer?.problems)) return null;
    const issues = answer.problems.filter((p) => p?.what).slice(0, 8).map((p) => ({ type: 'looks-wrong', detail: `${Number.isInteger(p.el) ? `Element ${p.el}: ` : ''}${String(p.what).replace(/\s+/g, ' ').slice(0, 240)}` }));
    if (looked.size > 500) looked.clear();
    looked.set(key, issues);
    return issues;
  } catch (err) { console.error(`[design-worker-repair] could not look at the block: ${err.message}`); return null; }
}
