import pLimit from 'p-limit';
import { analyzePageUrl } from './page-content.js';

// The agents of one run all ask for their pages at the same moment: over 100 requests at once made zennly.io slow enough that most were cut off at 5 s and came
// back as "page not readable". A few at a time is both faster and polite. The limit is per run (one site), and a page's own 5 s starts when its turn comes.
const MAX_CONCURRENT_PAGES = 5;

// One cache per runOrchestration() call, shared across every agent in that
// run — dedupes redundant live fetches when two agents' candidate pools
// overlap (confirmed real: content-gap.js and ai-visibility.js both draw
// from the same GSC-top-pages + page_inventory pool via
// selectCandidatePages, and technical-seo.js/opportunity.js touch
// overlapping GSC pages too). Stores the in-flight Promise, not just the
// resolved value, so two agents racing to fetch the same URL in the same
// tick coalesce into one real network request instead of two — same
// pattern opportunity.js already used locally (its own pageAnalysisCache),
// just promoted to be shared across agents instead of private to one.
//
// Deliberately a plain function, not an object/Map, on the returned value —
// runner.js persists the agent-run `input` object verbatim via
// JSON.stringify, and a bare function value is automatically omitted from
// that serialization (unlike a Map, which would flatten to "{}"), so
// threading this through orchestrator.js -> runAgent -> input.pageCache
// needs no extra stripping step to keep agent_runs.input clean.
export function createPageCache({ fetchPage = analyzePageUrl } = {}) {
  const cache = new Map();
  const limit = pLimit(MAX_CONCURRENT_PAGES);
  return function getOrFetch(url) {
    if (cache.has(url)) return cache.get(url);
    const promise = limit(() => fetchPage(url));
    cache.set(url, promise);
    return promise;
  };
}
