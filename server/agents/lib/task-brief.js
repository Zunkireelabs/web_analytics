// The full task sheet for one recommendation, derived from the row and the site's own file map (no AI call, no database).
// It reaches the worker's drafting prompt through design-shots.js itemContext.
import { resolveFile, resolveAdapter, resolveSiteRootFile } from '../../implementers/lib/url-file-map.js';

// type -> [what to implement, expected outcome, acceptance criterion]
const TASKS = {
  'meta-title': ['Write a new title and meta description for the page.', 'The search snippet matches what the page offers and what people search.', 'The live page serves the new title and description, within normal length.'],
  faq: ['Add FAQ questions and answers about this page, with FAQPage schema.', 'The page answers its searchers\' questions.', 'The questions and answers are visible on the live page and in its FAQPage schema, with no duplicate of an existing one.'],
  'qa-content': ['Add a question-and-answer block to the page.', 'The page answers the question directly.', 'The block is visible on the live page and repeats nothing already there.'],
  'direct-answer': ['Add a short direct answer to the page\'s main question.', 'Search and AI engines can quote the page.', 'The answer is visible on the live page.'],
  'expand-content': ['Add the missing sections to the page.', 'The page covers its topic fully.', 'The new sections are on the live page and existing content is unchanged.'],
  'refresh-content': ['Update the outdated parts of the page.', 'The page is current.', 'The live page shows the update and keeps what was already correct.'],
  'internal-links': ['Add links from this page to related pages of the same site.', 'Related pages are connected.', 'The links are on the live page, resolve, and were not there before.'],
  schema: ['Add the structured data the page lacks.', 'Search engines can read what the page is.', 'The live page serves valid JSON-LD that describes only what the page shows.'],
  'schema-repair': ['Repair the invalid structured data.', 'The structured data validates.', 'The live JSON-LD parses and passes the structure check.'],
  canonical: ['Set the page\'s canonical address.', 'One address is indexed.', 'The live page serves exactly that canonical link.'],
  'open-graph': ['Add the Open Graph tags.', 'Shared links preview correctly.', 'The live page serves the tags.'],
  'alt-text': ['Describe the page\'s images that have no alt text.', 'Images are readable by search engines and screen readers.', 'The live images carry the alt text.'],
  table: ['Add a comparison or summary table.', 'The facts are easy to compare and quote.', 'The table is on the live page and states only supported facts.'],
  cta: ['Add a call to action for the page\'s visitors.', 'Visitors have a next step.', 'The call to action is on the live page and its link resolves.'],
  breadcrumbs: ['Add breadcrumbs with their schema.', 'The page\'s place in the site is clear.', 'The live page shows the trail and its schema.'],
  'blog-outline': ['Write a new blog post on the task\'s topic.', 'A new page earns searches the site does not cover.', 'The post is live at its own address, listed on the blog, and not a duplicate of an existing post.'],
  'landing-page': ['Create a new landing page for the task\'s topic.', 'A new page serves this search.', 'The page is live at its own address and not a duplicate.'],
  translation: ['Translate the page.', 'Readers of that language are served.', 'The translated page is live with the same facts.'],
  'broken-link-fix': ['Repair or remove the broken link.', 'No visitor hits a dead link.', 'The live page has no link to the broken address.'],
  'redirect-fix': ['Fix the redirect.', 'The address reaches the right page in one step.', 'Requesting the old address reaches the target.'],
};
const DEFAULT_TASK = ['Fix the problem described in the task.', 'The problem is gone.', 'A re-check of the live page no longer finds the problem.'];

// These cannot be done without a page; site-wide and new-content types can.
const PAGE_TYPES = new Set(['meta-title', 'faq', 'qa-content', 'direct-answer', 'expand-content', 'refresh-content', 'internal-links', 'schema', 'canonical', 'open-graph', 'alt-text', 'table', 'cta', 'breadcrumbs']);
const SITE_ROOT_KEYS = { sitemap: 'sitemap', 'robots-fix': 'robots', 'llms-txt': 'llmsTxt' };

const clean = (v, n = 500) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export const taskPage = (rec) => rec.params?.page || rec.params?.pageUrl || rec.params?.url || (/^(https?:|\/)/.test(String(rec.page || '')) ? rec.page : null);

/** Why this task cannot be drafted at all, or null. Only a missing page on a page-level change: everything else can be derived. */
export function briefHoldReason(rec) {
  return PAGE_TYPES.has(rec.recommendation_type) && !taskPage(rec)
    ? `Held: this ${rec.recommendation_type} task names no affected page, so there is nothing to change. It returns when a detector reports it with a page.`
    : null;
}

function relevantFiles(site, type, page) {
  if (!site?.url_file_map) return [];
  const target = site.url_file_map.newContentTargets?.[type];
  if (target?.dir) return [`new file under ${target.dir}/`];
  const root = SITE_ROOT_KEYS[type] && resolveSiteRootFile(site, SITE_ROOT_KEYS[type]);
  if (root) return [root];
  if (!page) return [];
  try {
    return [...new Set([resolveFile(site, page), resolveAdapter(site, page, type)?.file].filter(Boolean))];
  } catch { return []; }
}

export function buildTaskBrief(site, rec) {
  const type = rec.recommendation_type;
  const page = taskPage(rec);
  const [implementation, outcome, accept] = TASKS[type] || DEFAULT_TASK;
  const files = relevantFiles(site, type, page);
  const agents = [...(rec.detecting_agents || []), ...(rec.supporting_agents || [])];
  const impact = rec.expected_impact && Object.keys(rec.expected_impact).length ? clean(JSON.stringify(rec.expected_impact), 300) : '';
  return {
    client: site?.name || site?.domain || '',
    repo: site?.repo_owner && site?.repo_name ? `${site.repo_owner}/${site.repo_name}` : '',
    page: page || (site?.url_file_map?.newContentTargets?.[type] ? 'a new page' : 'the whole site'),
    evidence: [agents.length ? `found by ${agents.join(', ')}` : '', impact].filter(Boolean).join('; '),
    rootCause: clean(rec.reason || rec.issue),
    priority: rec.priority || 'medium',
    implementation,
    files: files.join(', ') || 'chosen by the publisher from the site\'s file map',
    outcome,
    acceptance: accept,
    validation: 'Before publishing: quality, design and rendering gates. After the merge: the live page is fetched again and checked against the acceptance criterion.',
  };
}

const LABELS = { client: 'Client', repo: 'Repository', page: 'Affected page', evidence: 'Evidence', rootCause: 'Root cause (from the detector)', priority: 'Priority', implementation: 'Required change', files: 'Relevant files', outcome: 'Expected outcome', acceptance: 'Acceptance criteria', validation: 'How it is validated' };

export function renderTaskBrief(brief) {
  return Object.entries(LABELS).filter(([k]) => brief[k]).map(([k, label]) => `\n- ${label}: ${brief[k]}`).join('');
}
