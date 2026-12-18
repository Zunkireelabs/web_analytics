// A site whose build requires `sources` on every post (url_file_map newContentTargets['blog-outline'].postContract.requiredContent) must not wait for a person
// when the system can find them: the same verifier the generator uses (generators/lib/verified-sources.js) fetches and checks every page. Nothing is invented;
// no verified source = the draft is unchanged and the contract refusal that names the reason stands.
import { buildVerifiedSources, describeSourcesReport } from '../generators/lib/verified-sources.js';

const hasSource = (c) => Array.isArray(c?.sources) && c.sources.some((x) => x?.label && /^https:\/\//.test(x.url || ''));

/** @returns the draft to use: the saved one with sources added, or the original. `deps` are for tests. */
export async function ensureRequiredSources(site, draft, { build = buildVerifiedSources, save } = {}) {
  const cfg = site?.url_file_map?.newContentTargets?.['blog-outline'];
  if (draft?.action_type !== 'blog-outline' || !cfg?.postContract?.requiredContent?.includes('sources')) return draft;
  const c = draft.content || {};
  const sections = (c.sections || []).filter((s) => s?.heading && s?.body);
  if (hasSource(c) || !sections.length) return draft;
  const report = {};
  let found = [];
  try { found = await build(sections, c.title || c.topic || '', { extraDomains: cfg.trustedSourceDomains, report }); } catch { found = []; }
  if (!found.length) return draft;
  const saved = await save({ ...c, sources: found, sourcesDiagnostic: undefined });
  return saved || draft;
}
export { describeSourcesReport };
