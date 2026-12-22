import { posix } from 'node:path';
import { findRootArrayBounds } from '../implementers/adapters/lib/js-data-splice.js';
import { parseDataLiteral, findNamedExport, listTopLevelEntries } from '../implementers/adapters/lib/ts-export-data.js';

// CONTENT-SOURCE MAPPING: for data-driven page families, traces route -> template -> data file -> the field the template really renders,
// and proposes the existing adapter config (data-array-content) that edits it. This is what the per-client wiring scripts
// (add-chayce-*-adapter.js, the hand-written proposals) did by hand; here it is inferred from the repository alone, for any site that
// uses the same mechanism. Pure: callers pass the file list and a synchronous reader.
//
// Supported mechanism today: Eleventy pagination (`pagination: { data: X, size: 1, alias: a }` + a permalink built from ONE `a.field`).
// Anything else is returned in `unresolved` with the reason, never guessed.

const QUESTION_KEYS = ['q', 'question'];
const ANSWER_KEYS = ['a', 'answer'];
const DATA_EXT = /\.(json|js|cjs|mjs)$/;
// Above this many entries a family is matched with a generic capture instead of an exact id list (a regex of thousands of ids is unreadable).
const MAX_ENUMERATED_IDS = 300;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const unquote = (v) => String(v ?? '').trim().replace(/^(["'])([\s\S]*)\1$/, '$2');

// The leading front-matter block, raw. Nested keys (pagination, eleventyComputed) are read by indentation below.
function frontMatterText(content) {
  const m = typeof content === 'string' ? content.match(/^---\r?\n([\s\S]*?)\r?\n---/) : null;
  return m ? m[1] : null;
}

// One nested block's `key: value` children (two-level YAML only — what pagination/eleventyComputed use).
function nestedBlock(fm, key) {
  const lines = fm.split(/\r?\n/);
  const at = lines.findIndex((l) => new RegExp(`^${key}:\\s*$`).test(l));
  if (at === -1) return null;
  const out = {};
  for (const line of lines.slice(at + 1)) {
    if (!/^\s+\S/.test(line)) break;
    const kv = line.match(/^\s+([A-Za-z_][\w-]*):\s*(.*)$/);
    if (kv) out[kv[1]] = unquote(kv[2]);
  }
  return out;
}

const topLevel = (fm, key) => { const m = fm.match(new RegExp(`^${key}:\\s*(.+)$`, 'm')); return m ? unquote(m[1]) : null; };

export function parsePagination(content) {
  const fm = frontMatterText(content);
  if (!fm) return null;
  const p = nestedBlock(fm, 'pagination');
  if (!p?.data) return null;
  const computed = nestedBlock(fm, 'eleventyComputed') || {};
  return {
    data: p.data, alias: p.alias || 'pagination.items', size: Number(p.size || 1),
    permalink: topLevel(fm, 'permalink'), layout: topLevel(fm, 'layout'),
    title: computed.title ?? topLevel(fm, 'title'), description: computed.description ?? topLevel(fm, 'description'),
  };
}

// `{{ alias.field }}` in a permalink -> the route shape. Exactly ONE expression, no filters (a filter changes the value, so the URL segment
// would no longer equal the data field the adapter matches on).
export function permalinkShape(permalink, alias) {
  const exprs = [...String(permalink || '').matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)];
  if (exprs.length !== 1) return { ok: false, reason: exprs.length ? 'permalink uses more than one expression' : 'permalink has no data expression' };
  const m = exprs[0][1].match(new RegExp(`^${escapeRe(alias)}\\.([A-Za-z_][\\w]*)$`));
  if (!m) return { ok: false, reason: `permalink expression "${exprs[0][1]}" is not a plain ${alias}.<field> (filters or whole-URL fields cannot be matched back to one entry)` };
  const route = permalink.startsWith('/') ? permalink : `/${permalink}`;
  const [before, after] = route.split(exprs[0][0]);
  if (/[^/]/.test(after.replace(/\/+$/, ''))) return { ok: false, reason: 'permalink has text after the data expression' };
  const dir = before.slice(0, before.lastIndexOf('/') + 1);
  return { ok: true, idField: m[1], dir, idPrefix: before.slice(dir.length) || null };
}

// The data file Eleventy resolves `data: X` to: `<something>/_data/X.<ext>`, nearest to the template when there are several inputs.
export function findDataFile(files, dataName, templatePath) {
  if (!/^[A-Za-z_][\w]*$/.test(dataName)) return null; // collections.x / nested paths are not data files
  const hits = files.filter((f) => DATA_EXT.test(f) && posix.basename(f).replace(DATA_EXT, '') === dataName && /(^|\/)_data\//.test(f));
  const shared = (f) => { const a = f.split('/'); const b = templatePath.split('/'); let n = 0; while (n < a.length && a[n] === b[n]) n++; return n; };
  return hits.sort((x, y) => shared(y) - shared(x))[0] || null;
}

// Reads the entries WITHOUT executing the file. A computed module (imports, .map, functions) yields entries: null — still editable
// byte-wise by the adapter, but nothing here can be inferred from its values.
export function readDataEntries(path, content) {
  if (/\.json$/.test(path)) {
    try { const v = JSON.parse(content); return Array.isArray(v) ? { format: 'json-array', entries: v } : { format: 'json-object', entries: null }; }
    catch { return { format: 'json-invalid', entries: null }; }
  }
  if (/module\.exports\s*=/.test(content)) return { format: 'commonjs', entries: null };
  const b = findRootArrayBounds(content, 'js-export-array');
  if (!b) return { format: 'js-unknown', entries: null };
  const parsed = parseDataLiteral(`[${content.slice(b.start, b.end)}]`);
  return { format: 'js-export-array', entries: parsed.ok ? parsed.value : null };
}

// The template plus the layout chain it renders through, as text (where the fields are really used).
function templateChain(templatePath, content, files, readFile) {
  const texts = [content];
  let layout = parsePagination(content)?.layout || topLevel(frontMatterText(content) || '', 'layout');
  for (let depth = 0; layout && depth < 4; depth++) {
    const file = files.find((f) => /(^|\/)_includes\//.test(f) && (f.endsWith(`/${layout}`) || f.endsWith(`/layouts/${layout}`) || f.endsWith(`/${layout}.njk`)));
    const text = file ? readFile(file) : null;
    if (!text) break;
    texts.push(text);
    layout = topLevel(frontMatterText(text) || '', 'layout');
  }
  return texts.join('\n');
}

// A field is RENDERED when the template chain loops over it or hands it to an include (`set x = v.field`). Data alone is not evidence.
// A field is RENDERED when template logic consumes it: a `for` over it, or a `set` that hands it on (`set faqItems = v.faq`,
// `set all = all.concat(v.faqs)`). Data alone is not evidence, and neither is an `if` that only tests it.
const rendersArrayField = (chain, field) => [...chain.matchAll(/\{%-?\s*(for|set)\b([\s\S]*?)-?%\}/g)]
  .some((t) => new RegExp(`\\w\\.${field}\\b`).test(t[2]));

// The FAQ field: an array of {question, answer}-shaped items in the data that the template really renders.
export function inferFaqField(entries, chain) {
  if (!Array.isArray(entries)) return null;
  const candidates = new Map();
  const qaKeys = (v) => {
    if (!Array.isArray(v) || !v.length || typeof v[0] !== 'object' || !v[0]) return null;
    const keys = Object.keys(v[0]);
    const question = QUESTION_KEYS.find((k) => keys.includes(k));
    const answer = ANSWER_KEYS.find((k) => keys.includes(k));
    return question && answer ? { question, answer } : null;
  };
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    for (const [field, v] of Object.entries(e)) {
      const top = qaKeys(v);
      if (top) { candidates.set(field, { itemKeys: top }); continue; }
      // One fixed level down (`objections.items`): data-array-content's itemsParentField.
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [sub, sv] of Object.entries(v)) {
          const nested = qaKeys(sv);
          if (nested) candidates.set(`${field}.${sub}`, { itemKeys: nested, itemsParentField: field, itemsField: sub });
        }
      }
    }
  }
  const rendered = [...candidates].filter(([path]) => rendersArrayField(chain, escapeRe(path)));
  if (rendered.length !== 1) return null; // none, or ambiguous: not guessed
  const [path, c] = rendered[0];
  return c.itemsParentField
    ? { itemsParentField: c.itemsParentField, itemsField: c.itemsField, itemKeys: c.itemKeys }
    : { itemsField: path, itemKeys: c.itemKeys };
}

// Title/description fields: only when the computed value IS the field (`{{ a.x }}`) or an override of it (`{% if a.x %}{{ a.x }}...`).
// A composed title ("{{ a.title }} | Brand") would get the brand twice if the adapter wrote a full title into the field.
export function inferMetaFields(pagination) {
  const { alias } = pagination;
  const one = (expr) => {
    const v = String(expr || '').trim();
    const plain = v.match(new RegExp(`^\\{\\{\\s*${escapeRe(alias)}\\.(\\w+)\\s*(\\|\\s*safe\\s*)?\\}\\}$`));
    if (plain) return plain[1];
    const override = v.match(new RegExp(`^\\{%-?\\s*if\\s+${escapeRe(alias)}\\.(\\w+)\\s*-?%\\}\\{\\{\\s*${escapeRe(alias)}\\.(\\w+)\\s*\\}\\}\\{%-?\\s*else`));
    return override && override[1] === override[2] ? override[1] : null;
  };
  const fields = {};
  const t = one(pagination.title); if (t) fields.title = t;
  const d = one(pagination.description); if (d) fields.metaDescription = d; // the adapter's value key for a description
  return Object.keys(fields).length ? fields : null;
}

const idsOf = (entries, idField) => (Array.isArray(entries) ? entries.map((e) => e?.[idField]).filter((v) => typeof v === 'string' && v) : null);
const EDITABLE_FORMATS = ['json-array', 'js-export-array'];

const OWN_FIELDS = [['expand-content', 'expandedContent', 'expandedContent'], ['qa-content', 'qaContent', 'qaContentHtml'], ['internal-links', 'links', 'internalLinksHtml'], ['schema', null, 'reviewSchema']];

// Shared by both mechanisms: reads the data, finds the rendered FAQ field (and, for pagination, the title/description fields), and builds
// the family. `exact` forces an exact id list in the route regex. Returns { family } or { reason }.
function buildFamily({ files, readFile, template, chainFrom, dataFile, alias, idField, idPrefix = null, dir, exact, ids: givenIds = null, pagination = null, pageDir = null, evidence }) {
  const dataText = readFile(dataFile);
  if (!dataText) return { reason: `could not read ${dataFile}` };
  const { format, entries } = readDataEntries(dataFile, dataText);
  if (!EDITABLE_FORMATS.includes(format)) return { reason: `${dataFile} is ${format}: no existing adapter writes this format yet (needs a data-file adapter for it)` };
  const dataIds = idsOf(entries, idField);
  const ids = givenIds ? givenIds.filter((id) => !dataIds || dataIds.includes(id)) : dataIds;
  if (exact && !(ids && ids.length && ids.length <= MAX_ENUMERATED_IDS)) {
    return { reason: `routes under ${dir} need an exact id list (the static part alone would match unrelated pages) but ${dataFile}'s ids could not be read` };
  }
  const idRe = exact ? `(${ids.map(escapeRe).join('|')})` : '([^/]+)';
  const match = `^${escapeRe(dir)}${idPrefix ? escapeRe(idPrefix) : ''}${idRe}/?$`;
  const chain = templateChain(chainFrom, readFile(chainFrom) || '', files, readFile);
  const base = { id: 'data-array-content', format, dataFile, idField, ...(idPrefix ? { idPrefix } : {}) };
  const adapters = {};
  const ev = [...evidence];
  // The platform's own content fields: offered only where the template already draws them.
  for (const [type, valueKey, field] of OWN_FIELDS) {
    if (!reads(chain, field)) continue;
    adapters[type] = type === 'schema' ? { ...base, schemaField: field } : { ...base, fields: { [valueKey]: field } };
    ev.push({ kind: 'rendered-field', detail: `template chain renders ${field}`, source: chainFrom });
  }
  const faq = inferFaqField(entries, chain);
  if (faq) {
    adapters.faq = { ...base, ...faq };
    ev.push({ kind: 'rendered-field', detail: `template chain renders ${faq.itemsParentField ? `${faq.itemsParentField}.` : ''}${faq.itemsField}[] of {${faq.itemKeys.question}, ${faq.itemKeys.answer}}`, source: chainFrom });
  }
  const meta = pagination ? inferMetaFields(pagination) : null;
  if (meta) {
    adapters['meta-title'] = { ...base, fields: meta };
    ev.push({ kind: 'computed-meta', detail: `page title/description come straight from ${Object.values(meta).join(', ')}`, source: template });
  }
  return {
    family: {
      template, dataFile, format, match, dir, idField, idPrefix, ids: ids || null, pageDir, alias,
      sampleRoute: ids?.length ? `${dir}${idPrefix || ''}${ids[0]}/` : null,
      adapters, evidence: ev,
      // Readable entries are direct evidence; a computed module is editable but inferred from bytes only.
      confidence: entries ? 0.9 : 0.6,
    },
  };
}

// Mechanism 1: one template paginating a data file, one page per entry.
function paginatedFamilies(files, readFile, out) {
  const templates = files.filter((f) => /\.(njk|liquid|md|html|hbs)$/.test(f) && !/(^|\/)(_includes|_data|node_modules)\//.test(f));
  for (const template of templates) {
    const content = readFile(template);
    const p = content ? parsePagination(content) : null;
    if (!p) continue;
    const skip = (reason) => out.unresolved.push({ mechanism: 'pagination', template, data: p.data, reason });
    if (p.size !== 1) { skip(`pagination size ${p.size}: a listing page, not one page per entry`); continue; }
    const dataFile = findDataFile(files, p.data, template);
    if (!dataFile) { skip(`no _data file for "${p.data}" (a collection or computed data, not an editable file)`); continue; }
    const shape = permalinkShape(p.permalink, p.alias);
    if (!shape.ok) { skip(shape.reason); continue; }
    const r = buildFamily({
      files, readFile, template, chainFrom: template, dataFile, alias: p.alias, idField: shape.idField, idPrefix: shape.idPrefix,
      dir: shape.dir, exact: Boolean(shape.idPrefix) || shape.dir === '/', pagination: p,
      evidence: [
        { kind: 'pagination', detail: `paginates "${p.data}" one entry per page, alias "${p.alias}"`, source: template },
        { kind: 'permalink', detail: `permalink ${p.permalink} -> id field "${shape.idField}"`, source: template },
      ],
    });
    if (r.family) out.families.push({ mechanism: 'pagination', ...r.family }); else skip(r.reason);
  }
}

// Mechanism 2: one page file per entry, bound to its data entry by a directory data file
// (`x: (data) => (data.D || []).find((item) => item.F === data.page.fileSlug)`).
const BINDING = /(\w+)\s*:\s*\(?\s*data\s*\)?\s*=>\s*\(\s*data\.(\w+)\s*\|\|\s*\[\s*\]\s*\)\s*\.find\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*\3\.(\w+)\s*===\s*data\.page\.fileSlug\s*\)/;
function directoryDataFamilies(files, readFile, out) {
  for (const dd of files.filter((f) => /(^|\/)([\w-]+)\/\2\.11tydata\.(c?js)$/.test(f))) {
    const m = (readFile(dd) || '').match(BINDING);
    if (!m) continue;
    const [, alias, dataName, , idField] = m;
    const pageDir = posix.dirname(dd);
    const skip = (reason) => out.unresolved.push({ mechanism: 'directory-data', template: dd, data: dataName, reason });
    const dataFile = findDataFile(files, dataName, dd);
    if (!dataFile) { skip(`no _data file for "${dataName}"`); continue; }
    const pages = files.filter((f) => posix.dirname(f) === pageDir && /\.(njk|liquid|md|html)$/.test(f) && !/\/index\.\w+$/.test(f));
    // A page with its own permalink is not at the default address; it is left out rather than guessed.
    const slugs = pages.filter((f) => !topLevel(frontMatterText(readFile(f) || '') || '', 'permalink')).map((f) => posix.basename(f).replace(/\.\w+$/, ''));
    if (!slugs.length) { skip(`no page files in ${pageDir}`); continue; }
    const inputRoot = dataFile.slice(0, dataFile.lastIndexOf('/_data/'));
    const rel = pageDir.startsWith(`${inputRoot}/`) ? pageDir.slice(inputRoot.length + 1) : pageDir;
    const r = buildFamily({
      files, readFile, template: dd, chainFrom: pages[0], dataFile, alias, idField, dir: `/${rel}/`, exact: true, ids: slugs, pageDir,
      evidence: [{ kind: 'directory-data', detail: `each page in ${pageDir} is bound to its "${dataName}" entry by ${idField} === fileSlug, as "${alias}"`, source: dd }],
    });
    if (r.family) out.families.push({ mechanism: 'directory-data', ...r.family }); else skip(r.reason);
  }
}

export function inferDataFamilies({ files = [], readFile = () => null } = {}) {
  const out = { families: [], unresolved: [] };
  paginatedFamilies(files, readFile, out);
  directoryDataFamilies(files, readFile, out);
  // Two families on the same route shape (two data files both paginating into /compare/<id>/) cannot share a directory capture: each is
  // narrowed to its own exact id list, or dropped as ambiguous when its ids cannot be read.
  const byMatch = new Map(); // not Map.groupBy: CI runs Node 20
  for (const f of out.families) byMatch.set(f.match, [...(byMatch.get(f.match) || []), f]);
  const families = [];
  for (const group of byMatch.values()) {
    if (group.length === 1) { families.push(group[0]); continue; }
    for (const f of group) {
      if (!f.ids?.length || f.ids.length > MAX_ENUMERATED_IDS) {
        out.unresolved.push({ mechanism: f.mechanism, template: f.template, data: f.dataFile, reason: `shares route ${f.match} with another data family and its ids cannot be listed` });
        continue;
      }
      const match = `^${escapeRe(f.dir)}${f.idPrefix ? escapeRe(f.idPrefix) : ''}(${f.ids.map(escapeRe).join('|')})/?$`;
      families.push({ ...f, match, evidence: [...f.evidence, { kind: 'route-overlap', detail: `shares ${f.match} with another data family: narrowed to its own ${f.ids.length} id(s)`, source: f.template }] });
    }
  }
  return { families, unresolved: out.unresolved };
}

// The url_file_map fragment the families imply, merged onto an existing map WITHOUT replacing anything a human configured: an existing
// pattern for the same pages (same `match`, or for directory-bound pages one whose `file` lives in that directory, which also carries any
// URL mount prefix the repo cannot show) keeps its own adapters and only gains missing action types. Returns { map, added }.
export function proposeAdapterPatterns(existingMap = {}, families = []) {
  const patterns = (existingMap.patterns || []).map((p) => ({ ...p, adapters: { ...(p.adapters || {}) } }));
  const added = [];
  for (const f of families) {
    if (!Object.keys(f.adapters).length) continue;
    let p = patterns.find((x) => x.match === f.match)
      || (f.pageDir ? patterns.find((x) => typeof x.file === 'string' && x.file.startsWith(`${f.pageDir}/`)) : null);
    if (!p) {
      // no `file`: a shared template is not a per-page marker target. Placed before the first existing pattern that would also match
      // these pages, because the first matching pattern wins and a broader one would otherwise shadow it.
      p = { match: f.match, adapters: {} };
      const re = (x) => { try { return new RegExp(x.match); } catch { return null; } };
      const at = f.sampleRoute ? patterns.findIndex((x) => re(x)?.test(f.sampleRoute)) : -1;
      if (at === -1) patterns.push(p); else patterns.splice(at, 0, p);
    }
    for (const [type, cfg] of Object.entries(f.adapters)) {
      if (p.adapters[type]) continue;
      p.adapters[type] = cfg; added.push({ match: p.match, actionType: type, dataFile: f.dataFile });
    }
  }
  return { map: { ...existingMap, patterns }, added };
}

// Next.js pages whose SEO fields live in a static `export const metadata = {...}` literal: the nextjs-metadata-export adapter edits it in
// place. canonical/open-graph need their parent object (`alternates`, `openGraph`) already there, so they are only proposed when it is.
// `routes` are discovery's own exact static routes ({ route, file }). A page using generateMetadata() is listed, not proposed.
const STATIC_METADATA = /export\s+const\s+metadata\s*(?::\s*[\w.]+)?\s*=\s*\{/;
export function inferNextMetadataPages({ routes = [], readFile = () => null } = {}) {
  const pages = []; const unresolved = [];
  for (const { route, file } of routes) {
    const text = readFile(file);
    if (!text) continue;
    if (!STATIC_METADATA.test(text)) {
      if (/export\s+(async\s+)?function\s+generateMetadata/.test(text)) unresolved.push({ route, file, reason: 'metadata comes from generateMetadata(), which no adapter edits' });
      continue;
    }
    const adapters = { 'meta-title': { id: 'nextjs-metadata-export' } };
    if (/\balternates\s*:\s*\{/.test(text)) adapters.canonical = { id: 'nextjs-metadata-export' };
    if (/\bopenGraph\s*:\s*\{/.test(text)) adapters['open-graph'] = { id: 'nextjs-metadata-export' };
    pages.push({ route, file, adapters, evidence: [{ kind: 'static-metadata', detail: `exports a literal metadata object (${Object.keys(adapters).join(', ')})`, source: file }] });
  }
  return { pages, unresolved };
}

// Pages entries for those, merged like proposeAdapterPatterns: an existing page keeps its file and adapters and only gains missing types.
export function proposeAdapterPages(existingMap = {}, pages = []) {
  const out = { ...(existingMap.pages || {}) };
  const added = [];
  for (const p of pages) {
    const cur = out[p.route] || { file: p.file };
    if (cur.file && cur.file !== p.file) continue; // mapped to another file by someone: not second-guessed
    const adapters = { ...(cur.adapters || {}) };
    for (const [type, cfg] of Object.entries(p.adapters)) if (!adapters[type]) { adapters[type] = cfg; added.push({ page: p.route, actionType: type }); }
    out[p.route] = { ...cur, adapters };
  }
  return { map: { ...existingMap, pages: out }, added };
}

// Mechanism 3: a dynamic route (`app/[slug]/page.tsx`) that looks its own entry up in a keyed record exported by a data module
// (`import { X } from '@/data/f'` ... `X[slug]` / `X[post.slug.current]`). Entries shaped { title, description } are SEO overrides
// (ts-keyed-record-fields); entries that are arrays of {q, a} are FAQs (ts-named-export-content, keyed-record). Only keys that already exist
// are writable: creating a key needs proof the page exists, which a human sets (allowCreateKey + keyEvidence).
// `families` are discovery's route families ({ routePattern, templateFile }).
// `@/x` is the Next.js default alias for `src/x`; a relative import resolves from the importing file. Bare packages are never data.
function moduleResolver(files) {
  const fileSet = new Set(files);
  return (spec, from) => {
    const base = spec.startsWith('@/') ? `src/${spec.slice(2)}` : spec.startsWith('.') ? posix.normalize(posix.join(posix.dirname(from), spec)) : null;
    if (!base) return null;
    return ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts'].map((e) => base + e).find((p) => fileSet.has(p)) || null;
  };
}

// The data modules the dynamic route templates import, so a caller can read them before inferKeyedRecordSources (which reads synchronously).
export function keyedRecordImports({ families = [], files = [], readFile = () => null } = {}) {
  const resolveModule = moduleResolver(files);
  const out = new Set();
  for (const fam of families) {
    const text = fam.templateFile && /\.(t|j)sx?$/.test(fam.templateFile) ? readFile(fam.templateFile) : null;
    for (const imp of (text || '').matchAll(/import\s*\{[^}]+\}\s*from\s*["']([^"']+)["']/g)) { const f = resolveModule(imp[1], fam.templateFile); if (f) out.add(f); }
  }
  return [...out];
}

export function inferKeyedRecordSources({ families = [], files = [], readFile = () => null } = {}) {
  const sources = []; const unresolved = [];
  const resolveModule = moduleResolver(files);
  for (const fam of families) {
    const tpl = fam.templateFile;
    if (!tpl || !/\.(t|j)sx?$/.test(tpl)) continue;
    const param = tpl.match(/\[(\w+)\]/g)?.pop()?.slice(1, -1);
    const text = readFile(tpl);
    if (!param || !text) continue;
    for (const imp of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
      const dataFile = resolveModule(imp[2], tpl);
      if (!dataFile) continue;
      for (const name of imp[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop()).filter(Boolean)) {
        // Indexed by an expression that carries the route's own parameter.
        const idx = text.match(new RegExp(`\\b${escapeRe(name)}\\[\\s*([\\w.]*\\b${param}\\b[\\w.]*)\\s*\\]`));
        if (!idx) continue;
        const data = readFile(dataFile) || '';
        const exp = findNamedExport(data, name);
        if (!exp?.ok || exp.kind !== 'object') { unresolved.push({ template: tpl, data: dataFile, reason: `${name} is not an exported object literal` }); continue; }
        const listed = listTopLevelEntries(data, exp.start, exp.end);
        const entries = (listed.ok ? listed.entries : []).map((e) => ({ key: e.key, value: parseDataLiteral(data.slice(e.valueStart, e.valueEnd)) })).filter((e) => e.value.ok);
        if (!entries.length) { unresolved.push({ template: tpl, data: dataFile, reason: `${name} has no entries that can be read without running the file` }); continue; }
        const v = entries[0].value.value;
        const base = { dataFile, exportName: name, urlPattern: fam.routePattern };
        let actionType; let adapter;
        if (v && !Array.isArray(v) && typeof v === 'object' && 'title' in v) { actionType = 'meta-title'; adapter = { id: 'ts-keyed-record-fields', ...base }; }
        else if (Array.isArray(v) && v[0] && QUESTION_KEYS.some((k) => k in v[0]) && ANSWER_KEYS.some((k) => k in v[0])) { actionType = 'faq'; adapter = { id: 'ts-named-export-content', ...base, shape: 'keyed-record' }; }
        else { unresolved.push({ template: tpl, data: dataFile, reason: `${name} entries are neither {title, description} overrides nor FAQ lists` }); continue; }
        sources.push({
          mechanism: 'keyed-record', template: tpl, dataFile, exportName: name, match: fam.routePattern, actionType, adapter,
          keys: entries.map((e) => e.key), sampleKey: entries[0].key,
          evidence: [
            { kind: 'route-lookup', detail: `${tpl} reads ${name}[${idx[1]}] for its [${param}] route`, source: tpl },
            { kind: 'data-shape', detail: `${name} in ${dataFile}: ${entries.length} ${actionType === 'faq' ? 'FAQ list' : 'title/description'} entr${entries.length === 1 ? 'y' : 'ies'}`, source: dataFile },
          ],
          confidence: 0.9,
        });
      }
    }
  }
  return { sources, unresolved };
}

// Next.js pages that hand a local data object with an FAQ list to a shared component (`const data = { faqItems: [...] }` ... `<T data={data} />`).
// Only candidates: the caller keeps the ones the page-data-object adapter accepts.
export function inferPageDataObjects({ routes = [], readFile = () => null } = {}) {
  return routes.filter(({ file }) => /\bfaqItems\s*:/.test(readFile(file) || ''))
    .map(({ route, file }) => ({ route, file, adapters: { faq: { id: 'page-data-object' } }, evidence: [{ kind: 'data-object', detail: 'the page passes its own data object with faqItems to a shared component', source: file }] }));
}

// Hugo: a layout that looks a page's entry up in a site data file by the page's own file name
// (`index .Site.Data.faqs .File.ContentBaseName`). No existing adapter writes YAML/TOML keyed maps, so this is never proposed: it is
// returned as an adapter specification (format, shape, file, key) so the missing adapter can be built once for every Hugo site.
export function inferHugoDataLookups({ files = [], readFile = () => null } = {}) {
  const needed = [];
  for (const layout of files.filter((f) => /(^|\/)layouts\/.*\.html$/.test(f))) {
    for (const m of (readFile(layout) || '').matchAll(/index\s+\.Site\.Data\.(\w+)\s+\.File\.(ContentBaseName|BaseFileName)/g)) {
      const dataFile = files.find((f) => new RegExp(`(^|/)data/${m[1]}\\.(ya?ml|toml|json)$`).test(f));
      if (!dataFile) continue;
      const format = dataFile.split('.').pop().replace('yml', 'yaml');
      needed.push({
        mechanism: 'hugo-data-lookup', template: layout, data: dataFile,
        reason: `${layout} renders each page's entry from ${dataFile} keyed by the page's file name; no adapter writes ${format} keyed maps yet`,
        adapterNeeded: { format, shape: 'keyed-map', dataFile, keyedBy: `page file name (.File.${m[2]})`, actionTypes: ['faq'] },
      });
    }
  }
  return { unresolved: needed };
}

// Mechanism 4: one page renders a WHOLE data file as its FAQ (`{% for item in aboutFaq %}` over src/_data/aboutFaq.json, a flat list of
// question/answer items) -> a flat-array data-array-content adapter on that page. A list rendered by several pages is not proposed: an
// edit would show on all of them, which is a human's call. `routes` are discovery's exact routes ({ route, file }).
export function inferPageDataLists({ files = [], readFile = () => null, routes = [] } = {}) {
  const pages = []; const unresolved = [];
  const users = new Map(); // dataFile -> [{ route, file, itemKeys, format }]
  // Front-matter routes carry `sourceFile`, filesystem routes `file`.
  for (const { route, file: f, sourceFile } of routes) {
    const file = f ?? sourceFile;
    const text = file && /\.(njk|liquid|html|md)$/.test(file) ? readFile(file) : null;
    if (!text) continue;
    for (const name of new Set([...text.matchAll(/\{%-?\s*for\s+\w+\s+in\s+([A-Za-z_]\w*)\s*-?%\}/g)].map((m) => m[1]))) {
      const dataFile = findDataFile(files, name, file);
      if (!dataFile) continue;
      const { format, entries } = readDataEntries(dataFile, readFile(dataFile) || '');
      if (!EDITABLE_FORMATS.includes(format) || !entries?.length || typeof entries[0] !== 'object') continue;
      const keys = Object.keys(entries[0]);
      const question = QUESTION_KEYS.find((k) => keys.includes(k)); const answer = ANSWER_KEYS.find((k) => keys.includes(k));
      if (!question || !answer) continue;
      if (!users.has(dataFile)) users.set(dataFile, []);
      users.get(dataFile).push({ route, file, format, itemKeys: { question, answer }, name });
    }
  }
  for (const [dataFile, list] of users) {
    if (list.length > 1) { unresolved.push({ template: list.map((u) => u.file).join(', '), data: dataFile, reason: `${list.length} pages render ${dataFile} whole: an edit would show on all of them` }); continue; }
    const u = list[0];
    const isDefault = u.itemKeys.question === 'question' && u.itemKeys.answer === 'answer';
    pages.push({
      route: u.route, file: u.file,
      adapters: { faq: { id: 'data-array-content', shape: 'flat-array', format: u.format, dataFile, ...(isDefault ? {} : { itemKeys: u.itemKeys }) } },
      evidence: [{ kind: 'rendered-list', detail: `${u.file} loops over "${u.name}" (${dataFile}), a list of {${u.itemKeys.question}, ${u.itemKeys.answer}}`, source: u.file }],
    });
  }
  return { pages, unresolved };
}

// --- checking settings that already exist ------------------------------------------------------------------------------------------------
// A data-array-content setting was often wired by hand. It is only correct while the site still reads what it writes, so each one is
// compared with the templates that read its data file. Nothing is judged without a reader: no reader, no verdict.

const TEMPLATE_EXT = /\.(njk|liquid|md|html|hbs)$/;
const INCLUDE = /\{%-?\s*(?:include|from|extends)\s+["']([^"']+)["']/g;
const dataName = (f) => posix.basename(f).replace(DATA_EXT, '');

// The templates that read a data file (paginate it, loop over it, or `find` in it), each as one text with its layouts and includes.
// A data module that imports the file (locationServicePages.js over locations.js) passes its own readers on.
function readerChains(files, readFile, dataFile) {
  const names = new Set([dataName(dataFile)]);
  for (const f of files) {
    if (f === dataFile || !/(^|\/)_data\//.test(f) || !/\.(js|cjs|mjs)$/.test(f)) continue;
    if (new RegExp(`(?:from\\s*|require\\()["']\\./${escapeRe(dataName(dataFile))}(\\.\\w+)?["']`).test(readFile(f) || '')) names.add(dataName(f));
  }
  const uses = new RegExp(`\\bdata:\\s*["']?(${[...names].map(escapeRe).join('|')})\\b|\\{%[^%]*\\b(in|=)\\s*(${[...names].map(escapeRe).join('|')})\\b`);
  const withIncludes = (text, depth) => text + (depth >= 3 ? '' : [...text.matchAll(INCLUDE)].map((m) => {
    const file = files.find((x) => /(^|\/)_includes\//.test(x) && x.endsWith(`/${m[1]}`));
    return file ? `\n${withIncludes(readFile(file) || '', depth + 1)}` : '';
  }).join(''));
  return files.filter((f) => TEMPLATE_EXT.test(f) && !/(^|\/)(_data|node_modules)\//.test(f) && uses.test(readFile(f) || ''))
    .map((template) => ({ template, pagination: parsePagination(readFile(template) || ''), text: withIncludes(templateChain(template, readFile(template), files, readFile), 0) }));
}

// Every {question, answer}-shaped list in the data: field path -> the keys its items carry.
export function faqShapes(entries) {
  const shapes = new Map();
  const look = (path, v) => {
    const first = Array.isArray(v) ? v[0] : null;
    if (!first || typeof first !== 'object') return;
    const question = QUESTION_KEYS.find((k) => k in first); const answer = ANSWER_KEYS.find((k) => k in first);
    if (question && answer) shapes.set(path, { question, answer });
  };
  for (const e of Array.isArray(entries) ? entries : []) {
    for (const [field, v] of Object.entries(e || {})) {
      look(field, v);
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const [sub, sv] of Object.entries(v)) look(`${field}.${sub}`, sv);
    }
  }
  return shapes;
}

const reads = (text, field) => new RegExp(`[\\w\\]]\\.${escapeRe(field)}\\b`).test(text);
const configPath = (c) => (c.itemsParentField ? `${c.itemsParentField}.${c.itemsField}` : c.itemsField);

// One setting against its readers -> { problem, correction? } or null. `correction` is given only when there is one right answer:
// a replacement setting, or null to remove a setting that writes something nothing shows.
function checkOne(actionType, cfg, readers, entries) {
  const text = readers.map((r) => r.text).join('\n');
  if (actionType === 'faq' && cfg.itemsField && cfg.shape !== 'flat-array') {
    const used = { question: cfg.itemKeys?.question || 'question', answer: cfg.itemKeys?.answer || 'answer' };
    const shapes = cfg.nestedField ? new Map() : faqShapes(entries);
    const has = shapes.get(configPath(cfg));
    const rendered = reads(text, cfg.itemsField);
    if (rendered && (!has || (has.question === used.question && has.answer === used.answer))) return null;
    const candidates = [...shapes].filter(([p]) => reads(text, p));
    const problem = rendered
      ? `writes {${used.question}, ${used.answer}} items but ${cfg.dataFile} and its template use {${has.question}, ${has.answer}}: new questions would show blank`
      : `writes "${configPath(cfg)}", which no template reading ${cfg.dataFile} shows`;
    if (candidates.length !== 1) return candidates.length ? { problem } : { problem, correction: null };
    const [path, keys] = candidates[0];
    const [a, b] = path.split('.');
    const { itemsParentField, itemKeys, ...rest } = cfg;
    return { problem, correction: { ...rest, ...(b ? { itemsParentField: a, itemsField: b } : { itemsField: a }), ...(keys.question === 'question' && keys.answer === 'answer' ? {} : { itemKeys: keys }) } };
  }
  if (cfg.fields) {
    const unread = Object.values(cfg.fields).filter((f) => !reads(text, f));
    if (unread.length) {
      const kept = Object.entries(cfg.fields).filter(([, f]) => !unread.includes(f));
      return { problem: `writes ${unread.map((f) => `"${f}"`).join(', ')}, which no template reading ${cfg.dataFile} shows`, correction: kept.length ? { ...cfg, fields: Object.fromEntries(kept) } : null };
    }
    if (actionType !== 'meta-title' || !cfg.fields.title) return null;
    // A composed title ("What is {{ t.term }}? | Brand") reads the field as a part: writing a whole title there repeats the rest around it.
    const composed = readers.map((r) => r.pagination).filter((p) => p?.title).find((p) => new RegExp(`\\b${escapeRe(p.alias)}\\.${escapeRe(cfg.fields.title)}\\b`).test(p.title) && inferMetaFields(p)?.title !== cfg.fields.title);
    if (!composed) return null;
    const { title, ...fields } = cfg.fields;
    return { problem: `writes a whole page title into "${title}", which the page title only includes as one part (${composed.title})`, correction: Object.keys(fields).length ? { ...cfg, fields } : null };
  }
  const own = cfg.schemaField || (actionType === 'internal-links' ? cfg.itemsField : null);
  if (own && !reads(text, own)) return { problem: `writes "${own}", which no template reading ${cfg.dataFile} shows`, correction: null };
  return null;
}

export function checkDataSettings({ files = [], readFile = () => null, map = {} } = {}) {
  const problems = []; const unverified = [];
  const cache = new Map();
  const about = (dataFile) => {
    if (!cache.has(dataFile)) {
      const content = readFile(dataFile);
      cache.set(dataFile, content == null ? null : { readers: readerChains(files, readFile, dataFile), entries: readDataEntries(dataFile, content).entries });
    }
    return cache.get(dataFile);
  };
  const scopes = [...(map.patterns || []).map((p) => ({ kind: 'patterns', key: p.match, adapters: p.adapters })), ...Object.entries(map.pages || {}).map(([key, p]) => ({ kind: 'pages', key, adapters: p.adapters }))];
  for (const { kind, key, adapters } of scopes) {
    for (const [actionType, cfg] of Object.entries(adapters || {})) {
      if (cfg.id !== 'data-array-content') continue;
      const where = { kind, scope: key, actionType, dataFile: cfg.dataFile };
      const d = about(cfg.dataFile);
      if (!d) { problems.push({ ...where, problem: `${cfg.dataFile} is not in the repository` }); continue; }
      if (!d.readers.length) { unverified.push({ ...where, reason: `no template found that reads ${cfg.dataFile}` }); continue; }
      const r = checkOne(actionType, cfg, d.readers, d.entries);
      if (r) problems.push({ ...where, ...r });
    }
  }
  return { problems, unverified };
}

// The map with every unambiguous correction made. A setting with no single right answer is left as it is, and stays in `problems`.
export function correctSettings(map = {}, problems = []) {
  const out = structuredClone(map);
  const corrected = [];
  for (const p of problems) {
    if (p.correction === undefined) continue;
    const scope = p.kind === 'pages' ? out.pages?.[p.scope] : out.patterns?.find((x) => x.match === p.scope);
    if (!scope?.adapters?.[p.actionType]) continue;
    if (p.correction) scope.adapters[p.actionType] = p.correction; else delete scope.adapters[p.actionType];
    corrected.push({ match: p.scope, actionType: p.actionType, dataFile: p.dataFile, removed: !p.correction });
  }
  return { map: out, corrected };
}
