import { buildConvertedLandingPage, landingContentProblem } from './converted-landing-page.js';
import { fmValue } from './converted-blog-page.js';
import { originFor } from './converted-blog-resolve.js';
import { isFrontMatterFeed, buildFrontMatterPage } from './front-matter-page.js';
import { buildHub, addHubCard, addSitemapUrl, addNavLink } from './converted-landing-hub.js';

// Turns an approved landing-page draft into the files for a "converted" static site (see converted-landing-page.js): the page and its own head file.
// Configured per site as newContentTargets["landing-page"]:
//   { mode: "clone-sibling", dir: "src/solutions", filename: "index.njk", extension: ".njk", urlPattern: "/solutions/{slug}/", headDir: "src/_includes",
//     layouts: { offer: { referencePage: "src/services/index.njk" }, guide: { referencePage: "src/locations/bangalore/index.njk" }, checklist: { referencePage: "src/compare/index.njk" } } }
// Reads the reference pages from the site's base branch through the injected `readFile(site, path, ref)`. Never writes; returns the files.

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
const blocked = (reason, error) => ({ ok: false, reason, error });

export async function resolveConvertedLandingPage(site, content, cfg, { filePath, readFile, ref = 'main', today = new Date().toISOString().slice(0, 10) }) {
  const origin = originFor(site);
  if (!origin) return blocked('no-file-mapping', 'This site has no website domain recorded, so the new page\'s address cannot be written.');
  if (isFrontMatterFeed(cfg)) {
    const reference = await readFile(site, cfg.referencePage, ref);
    if (!reference) return blocked('no-file-mapping', `The reference page ${cfg.referencePage} was not found on "${ref}".`);
    if (await readFile(site, filePath, ref)) return blocked('slug-conflict', `${filePath} already exists in this site; refusing to overwrite it.`);
    const slug = filePath.split('/').pop().replace(/\.[a-z]+$/i, '');
    const page = buildFrontMatterPage(reference.content, content.fields, cfg, { slug, today });
    if (!page.ok) return blocked('draft-not-ready', `Landing page not written: ${page.error}`);
    return { ok: true, filePath, body: page.body, contentFormat: 'html-page', note: `Same template as ${cfg.referencePage}; only the text is new.` };
  }
  const problem = landingContentProblem(content);
  if (problem) return blocked('draft-not-ready', `Landing page not written: ${problem}.`);
  const layoutCfg = cfg.layouts?.[content.layout];
  if (!layoutCfg?.referencePage) return blocked('no-file-mapping', `newContentTargets["landing-page"].layouts.${content.layout}.referencePage is not set: name an existing page whose design the "${content.layout}" layout should copy.`);
  const slug = filePath.split('/').slice(-2)[0];
  if (await readFile(site, filePath, ref)) return blocked('slug-conflict', `"${slug}" already exists in this site (${filePath}); refusing to overwrite it.`);

  const refFile = await readFile(site, layoutCfg.referencePage, ref);
  if (!refFile) return blocked('no-file-mapping', `The reference page ${layoutCfg.referencePage} was not found on "${ref}".`);
  const headInclude = fmValue(FRONT.exec(refFile.content)?.[1] || '', 'headInclude');
  if (!headInclude) return blocked('no-file-mapping', `The reference page ${layoutCfg.referencePage} has no headInclude, so its head file cannot be found.`);
  const headDir = (cfg.headDir || 'src/_includes').replace(/\/+$/, '');
  const refHead = await readFile(site, `${headDir}/${headInclude}`, ref);
  if (!refHead) return blocked('no-file-mapping', `The reference page's head file ${headDir}/${headInclude} was not found on "${ref}".`);

  const built = buildConvertedLandingPage({ reference: { page: refFile.content, head: refHead.content }, content, target: { slug, urlPattern: cfg.urlPattern }, origin, today });
  if (!built.ok) return blocked(built.reason === 'no-content' ? 'draft-not-ready' : 'invalid-edit', `Landing page not written: ${built.error}`);
  const extraFiles = [{ path: `${headDir}/${built.headIncludePath}`, content: built.head }];
  const notes = [`Layout "${content.layout}", copied from ${layoutCfg.referencePage}.`];
  if (cfg.hub) {
    const card = { slug, title: content.headline, description: content.metaDescription };
    const hubFile = await readFile(site, cfg.hub.path, ref);
    if (hubFile) {
      const added = addHubCard(hubFile.content, card, cfg.hub.linkLabel);
      if (added.ok) extraFiles.push({ path: cfg.hub.path, content: added.content, adds: [{ kind: 'hub', card, linkLabel: cfg.hub.linkLabel }], merge: (current) => { const r = addHubCard(current, card, cfg.hub.linkLabel); return r.ok ? r.content : null; } });
      else notes.push(`The new page was not added to ${cfg.hub.path} (${added.reason}); add its card by hand.`);
    } else {
      const refHub = await readFile(site, cfg.hub.referencePage, ref);
      const refHubFm = refHub ? FRONT.exec(refHub.content)?.[1] : null;
      const refHubHead = refHubFm ? await readFile(site, `${headDir}/${fmValue(refHubFm, 'headInclude')}`, ref) : null;
      if (!refHubHead) notes.push(`The listing page ${cfg.hub.path} does not exist yet and its reference ${cfg.hub.referencePage} could not be read, so the new page is not listed.`);
      else {
        const hub = buildHub({ reference: { page: refHub.content, head: refHubHead.content }, hub: cfg.hub, page: card, origin, today });
        if (!hub.ok) notes.push(`The listing page ${cfg.hub.path} was not created (${hub.error}); create it by hand.`);
        else {
          extraFiles.push({ path: cfg.hub.path, content: hub.page, adds: [{ kind: 'hub', card, linkLabel: cfg.hub.linkLabel }], merge: (current) => { const r = addHubCard(current, card, cfg.hub.linkLabel); return r.ok ? r.content : null; } },
            { path: `${headDir}/${hub.headIncludePath}`, content: hub.head });
          notes.push(`Created the listing page ${cfg.hub.path}, copied from ${cfg.hub.referencePage}.`);
        }
      }
    }
  }
  // Sitemap (the site keeps one by hand) and the navigation link: each is changed on top of the base branch here and re-merged on the batch branch when the file is applied.
  const shared = async (path, label, change, adds) => {
    const file = await readFile(site, path, ref);
    if (!file) { notes.push(`${label} ${path} was not found, so it was not updated.`); return; }
    const r = change(file.content);
    if (!r.ok) { notes.push(`${label} ${path} was not updated (${r.reason}); update it by hand.`); return; }
    if (!r.already) extraFiles.push({ path, content: r.content, adds, merge: (cur) => { const x = change(cur); return x.ok ? x.content : null; } });
  };
  if (cfg.sitemap) {
    const loc = (p) => `${origin}${p}`;
    const urls = [...(cfg.hub ? [{ loc: loc(`/${cfg.hub.path.replace(/^src\//, '').replace(/index\.njk$/, '')}`), today, priority: '0.8' }] : []), { loc: loc(built.url), today }];
    await shared(cfg.sitemap, 'The sitemap', (xml) => {
      let r = { ok: true, content: xml, already: true };
      for (const url of urls) { const u = addSitemapUrl(r.content, url); if (!u.ok) return u; r = { ok: true, content: u.content, already: r.already && u.already }; }
      return r;
    }, urls.map((url) => ({ kind: 'sitemap', url })));
  }
  if (cfg.nav) await shared(cfg.nav.file, 'The footer', (nav) => addNavLink(nav, cfg.nav), [{ kind: 'nav', nav: cfg.nav }]);
  return { ok: true, filePath, body: built.page, contentFormat: 'html-page', extraFiles, notes };
}
