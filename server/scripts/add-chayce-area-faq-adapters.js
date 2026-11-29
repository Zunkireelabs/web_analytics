// Lets the FAQ fix write to Chayce's 20 local-area pages and 4 regional pages without touching their templates.
//
// Both kinds are generated from a data file by a shared template (src/areas/local-area.njk over src/_data/localAreas.json, src/areas/region.njk over
// src/_data/regions.json), so there is no per-page file. The template already renders each entry's FAQ list as the visible FAQ AND as the FAQPage JSON-LD,
// so writing to that list adds to the existing section and the schema follows it: no duplicate, no new markup.
//
// Code needed: none. data-array-content.js already writes `{ q, a }` items (itemKeys) and strips the `elderly-removals-` prefix (idPrefix); both are tested
// there. This script only adds the url_file_map entries. Like the title script it never maps the shared template as a `file`, so no other fix can edit all
// 24 pages at once.
//
//   - local areas: an `faq` adapter on the existing local-area pattern (itemsField localFaqs). 6 towns have no list yet; the adapter creates it.
//   - regions:     one new pattern for the 4 region URLs (itemsField faqs). Their slugs already carry the prefix, so no idPrefix.
//
// This is prose-as-Q&A only. Longer prose sections (expand-content) have no slot in these two templates; that needs a template change, proposed separately.
//
// Dry run by default (reads, prints, writes nothing); writing needs a human's explicit OK. Idempotent.
//
//   node server/scripts/add-chayce-area-faq-adapters.js            # show what would change
//   node server/scripts/add-chayce-area-faq-adapters.js --apply    # write it
import 'dotenv/config';
import { pool, updateSiteRepoConfig } from '../db.js';
import { withLocalAreaPattern, LOCAL_AREA_PATTERN } from './add-chayce-local-area-title-adapter.js';

const SITE_ID = 8864;
const REGIONS = ['london-south-east', 'home-counties', 'south-west-coast', 'cotswolds-midlands'];
const ITEM_KEYS = Object.freeze({ question: 'q', answer: 'a' });

export const LOCAL_AREA_FAQ = Object.freeze({
  id: 'data-array-content', format: 'json-array', idField: 'slug', idPrefix: 'elderly-removals-',
  dataFile: 'src/_data/localAreas.json', itemsField: 'localFaqs', itemKeys: ITEM_KEYS,
});

export const REGION_PATTERN = Object.freeze({
  match: `^/elderly-removals-(${REGIONS.join('|')})/?$`,
  adapters: {
    faq: { id: 'data-array-content', format: 'json-array', idField: 'slug', dataFile: 'src/_data/regions.json', itemsField: 'faqs', itemKeys: ITEM_KEYS },
  },
});

/** Pure. Adds the local-area FAQ adapter and the region pattern; every existing page, pattern and adapter is kept. */
export function withAreaFaqAdapters(urlFileMap) {
  let map = withLocalAreaPattern(urlFileMap).urlFileMap;
  let changed = map !== urlFileMap;
  const patterns = (map.patterns || []).map((p) => {
    if (p.match !== LOCAL_AREA_PATTERN.match || p.adapters?.faq) return p;
    changed = true;
    return { ...p, adapters: { ...p.adapters, faq: LOCAL_AREA_FAQ } };
  });
  if (!patterns.some((p) => p.match === REGION_PATTERN.match)) { patterns.push(REGION_PATTERN); changed = true; }
  return { changed, urlFileMap: changed ? { ...map, patterns } : urlFileMap };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const { rows } = await pool.query('SELECT id, name, url_file_map FROM sites WHERE id = $1', [SITE_ID]);
  if (!rows[0]) throw new Error(`Site ${SITE_ID} not found.`);
  const { changed, urlFileMap } = withAreaFaqAdapters(rows[0].url_file_map || {});
  console.log(`Site ${SITE_ID} (${rows[0].name}): ${(rows[0].url_file_map?.patterns || []).length} pattern(s) today.`);
  if (!changed) { console.log('Both FAQ routes are already there. Nothing to do.'); return; }
  console.log(`Would add: faq adapter on the local-area pattern, and the region pattern:\n${JSON.stringify({ LOCAL_AREA_FAQ, REGION_PATTERN }, null, 2)}`);
  if (!apply) { console.log('\nDry run: nothing written. Re-run with --apply (after a human OK) to write it.'); return; }
  await updateSiteRepoConfig({ siteId: SITE_ID, urlFileMap });
  console.log('\nWritten. Everything else in url_file_map is unchanged.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => pool.end()).catch((err) => { console.error(err.message); pool.end(); process.exit(1); });
}
