// WRITING AHEAD. A project's items are published strictly one after another (two fixes may touch the same file), and each one also waited for its own text to be written first.
// On 2026-12-25 that left the worker's four lanes about one-quarter used while projects ran out of time with items "not reached". Writing touches no repo file, so the next
// items' drafts are written while the current one is being published. Publishing, budgets and failure handling stay in the loop, one item at a time.

// New pages are never written side by side: each picks its picture and checks its subject against the drafts already saved.
const NEW_PAGE = new Set(['blog-outline', 'landing-page', 'comparison-page']);

export const draftAheadCount = (env = process.env) => {
  const n = Number(env.DRAFT_AHEAD ?? 2);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, 3) : 2;
};

/** Blog, fix, blog, fix: a prompt day may hold up to 100 blogs per project, and with every blog first the fixes were never reached. Each kind keeps its own order. */
export function alternateBlogsAndFixes(queue) {
  const isBlog = (i) => i.rec?.recommendation_type === 'blog-outline';
  const blogs = queue.filter(isBlog); const fixes = queue.filter((i) => !isBlog(i));
  const out = [];
  for (let i = 0; i < Math.max(blogs.length, fixes.length); i++) {
    if (blogs[i]) out.push(blogs[i]);
    if (fixes[i]) out.push(fixes[i]);
  }
  return out;
}

/**
 * @param {object} d
 * @param {number} d.ahead  how many drafts may be written before their turn (0 = off)
 * @param {(rec) => Promise<object|null>} d.write  checks the item and writes its draft; null when it should not be written yet
 * @param {(rec) => string|null} d.targetOf  what the item changes: two items on the same target are never written side by side
 */
export function makeDraftAhead({ ahead, write, targetOf }) {
  const prepared = new Map(); // rec.id -> { rec, promise }
  return {
    /** Starts drafts for the next items after `cursor`. `canStart(rec)` is the loop's own say (budget, quarantine, time). */
    start(workQueue, cursor, canStart) {
      if (ahead <= 0) return;
      const current = workQueue[cursor].rec;
      const near = [current, ...[...prepared.values()].map((p) => p.rec).filter((r) => r.id !== current.id)];
      for (let i = cursor + 1; i < workQueue.length && prepared.size < ahead; i++) {
        const rec = workQueue[i].rec;
        if (prepared.has(rec.id) || rec.id === current.id || !canStart(rec, prepared.size)) continue;
        const target = targetOf(rec);
        if (near.some((r) => (target && targetOf(r) === target) || (NEW_PAGE.has(rec.recommendation_type) && NEW_PAGE.has(r.recommendation_type)))) continue;
        const promise = Promise.resolve().then(() => write(rec));
        promise.catch(() => {}); // the error is thrown again when the item's turn comes
        prepared.set(rec.id, { rec, promise });
        near.push(rec);
      }
    },
    /** The item's draft, if one was started: a promise (it may still be in progress), or null. */
    take(rec) {
      const p = prepared.get(rec.id);
      prepared.delete(rec.id);
      return p?.promise ?? null;
    },
    /** Drafts whose turn never came (the run stopped first). */
    async leftovers() {
      const settled = await Promise.allSettled([...prepared.values()].map((p) => p.promise));
      prepared.clear();
      return settled.filter((s) => s.status === 'fulfilled' && s.value?.id).map((s) => s.value);
    },
  };
}
