// Blog day with fewer usable topics than the day's batch: the worker goes and finds more (owner, 2026-12-23). The topics go through the same
// evidence gate as every other. Once per project per day, so topics that keep failing do not re-run the research every pass.
const done = new Set();

export async function topUpBlogTopics(site, { have, written = 0, ceiling, knownIds, research, listOpen, usable, gate, log = console.log, now = new Date() }) {
  const want = ceiling - written - have;
  const key = `${site.id}:${now.toISOString().slice(0, 10)}`;
  if (want <= 0 || done.has(key)) return [];
  done.add(key);
  const run = await research(site, { want, log });
  const fresh = (await listOpen(site.id)).filter((r) => r.recommendation_type === 'blog-outline' && !knownIds.has(r.id) && usable(r));
  const kept = fresh.length ? (await gate(site, fresh)).kept : [];
  log(`[blog-top-up] site ${site.id}: ${have} usable topic(s) on a blog day, asked for ${want} more: ${run?.proposed ?? 0} proposed, ${kept.length} passed.`);
  return kept.slice(0, want);
}
