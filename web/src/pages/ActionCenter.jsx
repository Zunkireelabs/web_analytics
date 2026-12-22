import { Fragment, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { api, daysAgo, timeAgo } from '../api.js';
import DraftModal from '../components/DraftModal.jsx';
import PageIntro from '../components/layout/PageIntro.jsx';
import DraftPanel from '../components/content/DraftPanel.jsx';
import { shape as shapeDraft } from '../lib/content-history.js';
import { initialDraftsTab } from '../lib/content-tabs.js';
import KpiStrip from '../components/layout/KpiStrip.jsx';
import Section from '../components/layout/Section.jsx';
import SegmentedTabs from '../components/SegmentedTabs.jsx';
import Button from '../components/Button.jsx';
import Badge from '../components/Badge.jsx';
import {
  AlertTriangle,
  Clock,
  CheckCircle2,
  ChevronRight,
  ArrowRight,
  History,
  Layers,
  Zap,
  GitPullRequest,
  XCircle,
  RefreshCw,
  Lock,
  Check,
  ShieldAlert,
  ShieldCheck,
  Wrench,
  Sparkles,
  X,
} from 'lucide-react';
import { STATUS } from '../lib/palette.js';
import { inDraftScope } from '../lib/draft-scope.js';
import { runOutcome } from '../lib/run-outcome.js';
import SignalBoxes from '../components/SignalBoxes.jsx';
import DesignChoices from '../components/DesignChoices.jsx';

const GENERATOR_META = {
  'meta-title': { label: 'Meta Titles' },
  faq: { label: 'FAQ Blocks' },
  schema: { label: 'Schema Markup' },
  'internal-links': { label: 'Internal Links' },
  'blog-outline': { label: 'Blog Posts' },
  'landing-page': { label: 'Landing Pages' },
  translation: { label: 'Translations' },
  'llms-txt': { label: 'llms.txt Files' },
  'security-headers': { label: 'Security Headers' },
  'html-lang': { label: 'Page Language' },
  viewport: { label: 'Viewport Meta Tag' },
  canonical: { label: 'Canonical Tags' },
  'robots-fix': { label: 'Robots.txt Fixes' },
  indexnow: { label: 'IndexNow Key File' },
  'open-graph': { label: 'Open Graph Tags' },
  'broken-link-fix': { label: 'Broken Link Removal' },
  'redirect-fix': { label: 'Redirect Fixes' },
  'expand-content': { label: 'Content Expansion' },
  sitemap: { label: 'Sitemap Updates' },

  'geo-audit': { label: 'GEO Audit Reports' },
  'direct-answer': { label: 'Direct Answers' },

  'cookie-policy': { label: 'Cookie Policy' },
  'privacy-policy': { label: 'Privacy Policy' },
  'terms-of-service': { label: 'Terms of Service' },

  'duplicate-id-fix': { label: 'Duplicate ID Fix Plans' },
  breadcrumbs: { label: 'Breadcrumbs Schema' },
  'schema-repair': { label: 'Structured Data Repairs' },
  'alt-text': { label: 'Image Alt Text' },
};

// Source filter (decision: redesign the existing Action Center into a
// source-filterable universal hub rather than a new page) — every
// recommendation already carries `bucket`/`category` from
// server/agents/lib/recommendation-taxonomy.js (an additive-only
// classification layered onto the existing recommendations feed; it never
// changes which recommendations exist or how a draft is generated).
const SOURCE_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'seo', label: 'SEO' },
  { value: 'aeo', label: 'AEO' },
  { value: 'geo', label: 'GEO' },
];
const BUCKET_META = {
  seo: { label: 'SEO' },
  aeo: { label: 'AEO' },
  geo: { label: 'GEO' },
};
function pagePathFor(url) {
  try { const u = new URL(url); return u.pathname === '/' ? u.hostname : u.pathname; } catch { return null; }
}

// A specific, scannable headline instead of a generic recurring label (e.g.
// every content-gap finding used to read as the same "Cover this topic")
// — built entirely from fields the recommendations feed already returns
// (item.params.query/.topic/.page), no backend change needed.
function titleFor(item, { bare = false } = {}) {
  const topic = item.params?.query || item.params?.topic;
  if (topic && (item.generatorId === 'blog-outline' || item.generatorId === 'direct-answer')) {
    // bare: just the topic, for the Content page, where the group header already names the kind of idea.
    return bare ? topic : `${topic} — ${item.tag}`;
  }
  if (item.params?.page) {
    const path = pagePathFor(item.params.page);
    if (path) return `${item.tag} — ${path}`;
  }
  // blog-image (agents/blog-image.js) has no page URL at all — it keys on
  // the post's real repo path instead (recommendationPageKey), so there is
  // nothing for pagePathFor's URL parse to work with. The raw path is still
  // a real, specific, reviewer-useful identifier on its own.
  if (item.params?.filePath) return `${item.tag} — ${item.params.filePath}`;
  return item.tag;
}

// WHY a recommendation is blocked reads very differently depending on kind
// (server/store/recommendations.js's classifyBlockedKind): 'our-config' is
// something the tenant can act on right now; 'awaiting-derivation' means the
// system is already working on it unattended and there's nothing to click;
// 'site-fact' is a real architectural constraint (e.g. a shared programmatic
// template), not a gap. Showing all three under one "Blocked" amber banner —
// as this used to — reads as "something is wrong here" even for the middle
// case, where nothing is. Falls back to the 'our-config' framing (the
// original blockedReason text, unornamented) for any older row that predates
// blocked_kind, or a kind this UI doesn't recognize yet.
const BLOCKED_KIND_META = {
  'our-config': {
    icon: Lock, badge: 'Blocked — setup needed', heading: "Can't be drafted yet",
    className: 'amber',
  },
  'awaiting-derivation': {
    icon: Clock, badge: 'Being set up automatically', heading: 'Nothing to do — this will unblock on its own',
    className: 'blue',
  },
  'design-degraded': {
    icon: Clock, badge: 'Drafting with default look', heading: 'Not blocked — using the fallback template for now',
    className: 'blue',
  },
  'site-fact': {
    icon: Layers, badge: "Can't be drafted here", heading: 'How this page is built',
    className: 'amber',
  },
};
// A change to a live page that nothing here made (seo-drift) is not "blocked on setup": there is nothing to set up and nothing to
// draft. It needs a decision (undo it, or mark it intended), so it says that instead of the generic blocked wording.
const DRIFT_META = { icon: AlertTriangle, badge: 'Needs your decision', heading: 'A live page changed', className: 'amber' };
// A client never sees our internal "blocked" / "setup needed" / "retry" wording: those describe the platform's own work queue, which the client cannot act on. For a client the
// same item reads as being prepared. Our team (isInternal) keeps every detail. A live page that changed (seo-drift) is a real decision for the client and stays as it is.
const CLIENT_PREPARING_META = { icon: Clock, badge: 'Being prepared', heading: 'Nothing to do — we are preparing this', className: 'blue' };
const CLIENT_PREPARING_TEXT = 'We are preparing this fix. It will appear here, ready for your approval, as soon as it is ready. You do not need to do anything.';
function blockedMetaFor(item, internal = true) {
  if (item?.generatorId === 'seo-drift') return DRIFT_META;
  if (!internal) return CLIENT_PREPARING_META;
  return BLOCKED_KIND_META[item?.blockedKind] || BLOCKED_KIND_META['our-config'];
}

// Server: goal-alignment.js's five levels, on recommendations.goal_alignment
// (set at sync time by recommendation-coordinator.js, only when the site has
// an active goal). 'none'/'insufficient_evidence'/no active goal all read as
// "not tied to a goal" here — the distinction between them is a detector
// detail, not something the user acts on differently.
const GOAL_ALIGNMENT_META = {
  strong: { label: 'Strong fit' },
  partial: { label: 'Partial fit' },
  weak: { label: 'Weak fit' },
};

// Where a recommendation is in its life (server: recommendation-coordinator.js's
// deriveLifecycle). One card now persists through the whole lifecycle instead
// of vanishing the moment a draft exists and reappearing later as a brand-new
// entry — so the card has to say which part of that life it's in, or the list
// just looks like it grew duplicates.
//
// 'new' deliberately has no chip. Most of the list is new most of the time,
// and a badge on nearly every row is noise that makes the rows that DO carry
// state (in progress, retrying) harder to pick out. 'fixed' never reaches the
// UI — the server filters it off the active board.
const LIFECYCLE_META = {
  in_progress: { label: 'In progress', tone: 'grey' },
  retry: { label: 'Retry', tone: 'amber' },
};

// What the last failure means for what happens next, in the user's terms.
// Mirrors lib/attempt-classification.js's RETRY_POLICY: the difference
// between "we'll pick this up again on our own" and "this is waiting on you"
// is the single most useful thing a returning card can say, and it's exactly
// what the old UI could not express — a reappearing card looked identical
// whether the system was still trying or had quietly given up.
const RETRY_POLICY_COPY = {
  retry: 'A temporary problem stopped the last attempt. This will be tried again automatically.',
  needs_human: 'The last attempt needs something from you before it can succeed.',
  already_resolved: 'Something else already fixed this — it should drop off shortly.',
  item_defect: "The last attempt couldn't be applied cleanly to this page.",
  never: 'The last pull request was closed without merging, so this came back for another decision.',
};

const DRAFT_STATUS_LABEL = {
  draft: 'draft', edited: 'edited', submitted_for_approval: 'pending approval',
  approved: 'approved', branch_pushed: 'branch pushed', merged_to_stage: 'merged to stage',
  pr_opened: 'PR opened', implemented: 'implemented', abandoned: 'abandoned',
};

const STATUS_ORDER = ['draft', 'edited', 'submitted_for_approval', 'approved', 'branch_pushed', 'merged_to_stage', 'pr_opened', 'implemented'];

// No 'implemented' entry — implemented drafts live only on the dedicated
// Implemented tab (see implementedDrafts below), never inside the Drafts
// tab's own list, "All Drafts" included.
const STATUS_FILTERS = [
  { value: '', label: 'All Drafts' },
  { value: 'submitted_for_approval', label: 'Pending Approval' },
  { value: 'approved', label: 'Approved' },
  { value: 'branch_pushed', label: 'Branch Pushed' },
  { value: 'pr_opened', label: 'PR Opened' },
];

// Sentence-case draft status for Badges (DRAFT_STATUS_LABEL is lower-case, for prose).
const draftStatusText = (st) => { const l = DRAFT_STATUS_LABEL[st] || st; return l.charAt(0).toUpperCase() + l.slice(1); };

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

// The Action Center is the page for what is wrong or missing on the site, in three groups, security first:
//   Security issues  headers and the like — things that expose the site or its visitors
//   Fixes            on-page and technical problems: titles, tags, links, structured data, crawling
//   Other            AI-answer and growth opportunities, and the legal pages
// (The Content page keeps grouping by category, as before.) Decided from what each recommendation
// already carries: its generator, bucket and category (server/agents/lib/recommendation-taxonomy.js).
const KINDS = {
  security: { label: 'Security issues', blurb: 'Fix these first', icon: ShieldAlert, danger: true },
  fixes: { label: 'Fixes', blurb: 'On-page and technical problems', icon: Wrench },
  other: { label: 'Other', blurb: 'AI answers, growth and legal pages', icon: Sparkles },
};
const KIND_ORDER = ['security', 'fixes', 'other'];
const LEGAL_GENERATORS = new Set(['cookie-policy', 'privacy-policy', 'terms-of-service']);
const GROWTH_CATEGORIES = new Set(['CTR Opportunities', 'Traffic Anomalies', 'Growth Opportunities']);
function kindOf(item) {
  const category = item.category || 'Technical Fixes';
  if (item.generatorId === 'security-headers' || /security|ssl|https|header/i.test(category)) return 'security';
  if (item.bucket === 'aeo' || item.bucket === 'geo' || GROWTH_CATEGORIES.has(category) || LEGAL_GENERATORS.has(item.generatorId)) return 'other';
  return 'fixes';
}

// Human labels for the stepper (DRAFT_STATUS_LABEL is lower-case, for prose).
const STEP_LABEL = {
  draft: 'Draft', edited: 'Edited', submitted_for_approval: 'Submitted for approval', approved: 'Approved',
  branch_pushed: 'Branch pushed', merged_to_stage: 'Merged to stage', pr_opened: 'PR opened', implemented: 'Implemented',
};

// Draft status → Badge tone (list rows and detail header).
const DRAFT_TONE = {
  draft: 'grey', edited: 'grey', abandoned: 'grey',
  submitted_for_approval: 'amber',
  approved: 'green', implemented: 'green',
  branch_pushed: 'outline', merged_to_stage: 'outline', pr_opened: 'outline',
};

// Vertical checklist of the draft's path to staging. `implemented` reads as
// all-done (no "current" step).
function DraftStepper({ status }) {
  const idx = Math.max(0, STATUS_ORDER.indexOf(status));
  const allDone = status === 'implemented';
  return (
    <div aria-label={`Status: ${DRAFT_STATUS_LABEL[status] || status}`}>
      {STATUS_ORDER.map((s, i) => {
        const done = allDone || i < idx;
        const current = !allDone && i === idx;
        return (
          <div key={s} className="flex items-center gap-2.5 py-1.5 text-sm">
            {done ? (
              <span className="w-4 h-4 rounded-full bg-fg grid place-items-center shrink-0"><Check size={10} className="text-white" strokeWidth={3} /></span>
            ) : current ? (
              <span className="w-4 h-4 rounded-full bg-[#fdf3e1] shrink-0" style={{ boxShadow: `inset 0 0 0 4px ${STATUS.warning.color}` }} />
            ) : (
              <span className="w-4 h-4 rounded-full shrink-0" style={{ boxShadow: 'inset 0 0 0 1.5px #d4d4d4' }} />
            )}
            <span className={done ? 'text-text' : current ? 'font-medium text-fg' : 'text-faint'}>{STEP_LABEL[s]}</span>
            {current && <Badge tone="amber" className="ml-auto">Current</Badge>}
          </div>
        );
      })}
    </div>
  );
}

// scope: 'fixes' is the Action Center (every issue and fix); 'content' is the Content page (the
// blog posts, landing pages and translations the agent drafts). They are two views of the same
// board, so nothing is hidden twice or lost: see lib/draft-scope.js. Undefined = everything.
// A list never gets its own scroll box (a scroll area inside the page steals the wheel and cuts rows in half): it shows its first
// LIST_ROWS rows, and this button opens the rest in place so the page has one scroll.
const LIST_ROWS = 8;
function ShowAllRow({ total, expanded, onToggle }) {
  if (total <= LIST_ROWS) return null;
  return (
    <button type="button" onClick={onToggle} aria-expanded={expanded}
      className="w-full py-2.5 border-t border-border text-[13px] font-medium text-primary-strong hover:bg-muted">
      {expanded ? 'Show fewer' : `Show all ${total}`}
    </button>
  );
}

export default function ActionCenter({ scope, isInternal = false }) {
  const isContent = scope === 'content';
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  // Set only when a platform_admin arrived here via a cross-client deep link
  // (e.g. the Analyst's "Send to Action Center" — see AnalystGrowthOpportunities.jsx
  // / AnalystMetricIntelligence.jsx). Undefined for every normal session, in
  // which case every api.actionCenter.* call below falls back to the
  // session's own site, same as before this existed.
  const siteId = searchParams.get('siteId') || undefined;
  // 'recommendations' | 'drafts' | 'implemented'. The content screen opens on the drafts to review, or the tab named in ?tab=.
  const [tab, setTab] = useState(() => initialDraftsTab(searchParams.get('tab'), isContent));
  // Following a Content tab (To review / Live history) while this screen is already open changes ?tab=, so follow it.
  const tabParam = searchParams.get('tab');
  useEffect(() => { if (tabParam) setTab(initialDraftsTab(tabParam, isContent)); }, [tabParam]);
  const [recs, setRecs] = useState(null); // null = loading
  const [drafts, setDrafts] = useState(null);
  // Exact tab-badge counts, loaded independently of `drafts` itself — the
  // unfiltered drafts list is capped server-side (listDraftsForBoard), so a
  // badge derived from that capped list would silently undercount once a
  // site's history grew past the cap. null = loading, never rendered as 0.
  const [draftCounts, setDraftCounts] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [range, setRange] = useState({ start: daysAgo(7), end: daysAgo(0) });
  const [generatingId, setGeneratingId] = useState(null);
  const [activeDraft, setActiveDraft] = useState(null);
  const [error, setError] = useState(null);
  const [queuedNote, setQueuedNote] = useState(null);
  const [executingSafeFixes, setExecutingSafeFixes] = useState(false);
  const [executionResult, setExecutionResult] = useState(null);
  const [executionJobDetail, setExecutionJobDetail] = useState(null);
  const [executingBulkApprove, setExecutingBulkApprove] = useState(false);
  const [bulkApproveResult, setBulkApproveResult] = useState(null);
  // True only while re-fetching a bulk run whose HTTP response the browser
  // abandoned — the work itself is still fine, so this must never read as an
  // error state (see executeSafeFixes' catch).
  const [recoveringExecution, setRecoveringExecution] = useState(false);
  // True while executionResult reflects an in-progress job (server still
  // shipping items) rather than a finished one — lets the banner below show
  // "shipping…" instead of a premature "done" the instant the POST above
  // responds, now that the route responds as soon as selection finishes
  // rather than after the whole batch ships (see the route's own comment).
  const [isRunningExecution, setIsRunningExecution] = useState(false);
  const executionPollRef = useRef(null);
  const [loadingExecutionJobDetail, setLoadingExecutionJobDetail] = useState(false);
  const [shippingId, setShippingId] = useState(null);
  const [recheckingId, setRecheckingId] = useState(null);
  const [recheckResult, setRecheckResult] = useState(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState('all'); // 'all' | 'seo' | 'aeo' | 'geo'

  // Sidebar category selections
  const [activeCategory, setActiveCategory] = useState(null);
  const [showAllRecommendations, setShowAllRecommendations] = useState(false);

  // Selected item inside lists for split-screen preview
  const [selectedRecommendation, setSelectedRecommendation] = useState(null);
  const [selectedDraftItem, setSelectedDraftItem] = useState(null);
  const [panelItem, setPanelItem] = useState(null); // the fix whose side panel is open
  const [listExpanded, setListExpanded] = useState({ drafts: false, implemented: false });
  const toggleList = (k) => setListExpanded((e) => ({ ...e, [k]: !e[k] }));
  // Action Center layout only (the Content page keeps the permanent details column): the details of the
  // clicked issue or draft open in a side drawer; each group card can show all of its issues; the date
  // range is tucked behind a button.
  const [drawerOpen, setDrawerOpen] = useState(false);
  useEffect(() => {
    if (!drawerOpen) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setDrawerOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  useEffect(() => {
    setShowAllRecommendations(false);
    setSelectedRecommendation(null);
  }, [activeCategory, tab]);

  // The group a recommendation sits in on THIS page: security / fixes / other on the Action Center,
  // its category on the Content page.
  const groupKey = (item) => (isContent ? (item.category || 'Technical Fixes') : kindOf(item));
  const firstGroup = (items) => {
    const keys = new Set((items || []).map(groupKey));
    return isContent ? [...keys][0] : KIND_ORDER.find((k) => keys.has(k));
  };

  const loadRecs = () => api.actionCenter.recommendations(siteId).then((all) => {
    const data = all && { ...all, items: (all.items || []).filter((item) => inDraftScope(item.generatorId, scope)) };
    setRecs(data);
    const first = firstGroup(data?.items);
    if (first) setActiveCategory(first);
  }).catch(() => setRecs({ items: [], lastAnalyzedAt: {} }));

  const loadDrafts = () => api.actionCenter.drafts({}, siteId).then((all) => {
    const data = (all || []).filter((d) => inDraftScope(d.action_type, scope));
    setDrafts(data);
    if (data && data.length > 0) setSelectedDraftItem(data[0]);
  }).catch((e) => {
    setDrafts([]);
    // Previously silent — a failed fetch here used to read as "Drafts (0)
    // / Done (0)", indistinguishable from a genuinely empty board. Real
    // counts (below) no longer depend on this call succeeding, but the
    // list itself failing to load is still worth telling a human about.
    setError(e.message || 'Could not load drafts');
  });

  // The server's exact counts cover every draft on the board, so on a scoped page they would count the other
  // page's drafts too. A scoped page counts its own (already filtered) list instead.
  const loadDraftCounts = () => (scope ? Promise.resolve() : api.actionCenter.draftCounts(siteId).then(setDraftCounts).catch(() => {}));

  // Where the day's fix-writing stands (laptop worker connected or not). Null when the platform writes fixes through the API.
  const [workerStatus, setWorkerStatus] = useState(null);
  useEffect(() => {
    if (scope) return undefined;
    let alive = true;
    const load = () => api.actionCenter.workerStatus(siteId).then((s) => { if (alive) setWorkerStatus(s?.mode === 'worker' ? s : null); }).catch(() => {});
    load();
    const t = setInterval(load, 60000);
    return () => { alive = false; clearInterval(t); };
  }, [siteId, scope]);

  const [todayStats, setTodayStats] = useState(null); // null | { shipped, failed, batchLimit }
  // The server's real cap (routes/action-center.js's SAFE_FIX_BATCH_LIMIT),
  // not a copy of it. Null until the mount fetch lands, which is why the
  // button below falls back to the plain eligible count rather than a
  // hardcoded guess for that first moment.
  const safeFixBatchLimit = todayStats?.batchLimit ?? null;
  const loadTodayStats = () => api.actionCenter.todayExecutionStats(siteId).then(setTodayStats).catch(() => {});

  useEffect(() => { loadRecs(); loadDrafts(); loadDraftCounts(); loadTodayStats(); }, [siteId]);
  useEffect(() => { if (tab === 'drafts' || tab === 'implemented' || tab === 'recommendations') { loadDrafts(); loadDraftCounts(); } }, [tab]); // the signal boxes on the Open tab list what was fixed too

  // Deep link from a notification's "where the agent decided how to fix
  // it" click (NotificationBell.jsx's targetFor) — ?openDraft=<id> lands
  // straight on that specific draft, modal open, instead of the default
  // recommendations view. Consumed once drafts has actually loaded (so the
  // target draft is guaranteed present in the list to select), then
  // stripped from the URL so switching tabs/refreshing drafts afterward
  // doesn't re-trigger it.
  useEffect(() => {
    const openId = searchParams.get('openDraft');
    if (!openId) return undefined;
    let cancelled = false;
    // Looked up on its own rather than waiting for the board's list: the board is filtered to this page's own
    // kind of draft (fixes here, writing on Content), and a link can point at either. The link is stripped
    // once handled so refreshing or switching tabs does not re-trigger it.
    api.actionCenter.drafts({}, siteId)
      .then((all) => {
        if (cancelled) return;
        const target = (all || []).find((d) => String(d.id) === openId);
        if (target && !inDraftScope(target.action_type, scope)) {
          // A writing draft opened from the Action Center (or the reverse): send it to the page that shows it.
          navigate(scope === 'content' ? `/action-center?openDraft=${openId}` : `/content?view=${target.status === 'implemented' ? 'history' : 'review'}&openDraft=${openId}`, { replace: true });
          return;
        }
        if (target) {
          setTab(target.status === 'implemented' ? 'implemented' : 'drafts');
          setSelectedDraftItem(target);
          setActiveDraft(target);
        }
        setSearchParams((p) => { p.delete('openDraft'); return p; }, { replace: true });
      })
      .catch(() => { if (!cancelled) setSearchParams((p) => { p.delete('openDraft'); return p; }, { replace: true }); });
    return () => { cancelled = true; };
  }, [searchParams, siteId, scope]);

  // Implemented drafts belong on the Implemented tab only, and abandoned
  // ones (a PR closed without merging, or a leftover superseded by another
  // draft — see markDraftAbandoned/supersedeLegacyLlmsTxtDrafts in
  // store/drafts.js) never shipped and never will — neither belongs mixed
  // into the Drafts tab's own list, "All Drafts" included.
  const nonImplementedDrafts = drafts === null ? null : drafts.filter((d) => d.status !== 'implemented' && d.status !== 'abandoned');
  const visibleDrafts = statusFilter ? (nonImplementedDrafts || []).filter((d) => d.status === statusFilter) : nonImplementedDrafts;

  const refresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      const fresh = await api.actionCenter.refresh(range.start, range.end, siteId);
      setRecs(fresh);
      const first = firstGroup(fresh?.items);
      if (first) setActiveCategory(first);
    } catch (e) {
      setError(e.message || 'Refresh failed');
    } finally {
      setRefreshing(false);
    }
  };

  const generate = async (item) => {
    setGeneratingId(item.id);
    setError(null);
    try {
      // findingId must be the recommendation's real finding key (item.findingIds[0]),
      // NOT item.id (the recommendation's own row id) — getRecommendations only
      // hides a recommendation once one of its real finding_ids has a draft, so a
      // draft stamped with the row id instead can never match and the
      // recommendation stays "open" forever even after its PR ships. Confirmed
      // live: two shipped drafts (PR #53) whose recommendations never closed.
      const draft = await api.actionCenter.generate(item.generatorId, item.params, item.source, item.findingIds?.[0], siteId);
      setActiveDraft(draft);
      // The backend now excludes any already-drafted finding from
      // recommendations — refresh recs too so this item disappears from the
      // list immediately instead of only in the Drafts tab.
      loadRecs();
      loadDrafts();
      loadDraftCounts();
    } catch (e) {
      setError(`${item.tag}: ${e.message || 'Generation failed'}`);
    } finally {
      setGeneratingId(null);
    }
  };

  // Phase 4 M3 — bulk-ships every open, safe-tier recommendation (up to the
  // server's SAFE_FIX_BATCH_LIMIT) through the existing Generate -> Submit ->
  // Approve chain automatically, one execution job, one shared branch/PR.
  // Manual-tier recommendations (landing pages, pricing, nav, etc.) are never
  // included — they always need the stepped flow below.
  //
  // Sends NO limit on purpose: the cap is the server's to decide (see
  // routes/action-center.js's SAFE_FIX_BATCH_LIMIT), and this component reads
  // the same number back via todayStats.batchLimit purely to label the button.
  // Passing one from here is what let the UI promise 15 while the server was
  // free to ship a different number.
  // Stops an in-flight poll (a fresh run superseding it, or the component
  // unmounting) so two intervals never race on the same jobId.
  const stopExecutionPoll = () => {
    if (executionPollRef.current) {
      clearInterval(executionPollRef.current);
      executionPollRef.current = null;
    }
  };
  useEffect(() => stopExecutionPoll, []);

  // Polls one execution_jobs row every 4s until it leaves 'preparing'/
  // 'executing', updating the banner with live shipped/failed counts each
  // tick. Split out from executeSafeFixes below so both the fresh-run path
  // and the timed-out-POST recovery path (which also lands on a possibly
  // still-running job) drive the same loop.
  const pollExecutionJob = (jobId, total) => {
    stopExecutionPoll();
    setIsRunningExecution(true);
    const tick = async () => {
      try {
        const job = await api.actionCenter.getExecutionJob(jobId, siteId);
        const shipped = job.items.filter((i) => i.status === 'approved').length;
        const failed = job.items.filter((i) => i.status === 'failed').length;
        setExecutionResult({ job, shipped, failed, total });
        if (job.status !== 'preparing' && job.status !== 'executing') {
          stopExecutionPoll();
          setIsRunningExecution(false);
          setExecutingSafeFixes(false);
          loadRecs();
          loadDrafts();
          loadDraftCounts();
          loadTodayStats();
        }
      } catch {
        // A transient poll failure (network blip) isn't the run failing —
        // just skip this tick and try again on the next one.
      }
    };
    tick();
    executionPollRef.current = setInterval(tick, 4000);
  };

  const executeSafeFixes = async () => {
    setExecutingSafeFixes(true);
    setError(null);
    setExecutionResult(null);
    setExecutionJobDetail(null);
    try {
      // The route now responds as soon as candidate selection finishes (a few
      // DB reads, never an LLM call or git push) — not after the whole batch
      // ships — so this normally resolves in well under a second even for a
      // full 60-item run. What follows is deciding whether there's a
      // background job to watch.
      const result = await api.actionCenter.executeSafeFixes(undefined, siteId, scope);
      if (!result.job || result.job.status === 'completed' || result.job.status === 'failed') {
        // Nothing to ship (already-drafted/paced down to zero) — done already.
        setExecutionResult(result);
        setExecutingSafeFixes(false);
        loadRecs();
        loadDrafts();
        loadDraftCounts();
        loadTodayStats();
      } else {
        pollExecutionJob(result.job.id, result.total);
      }
    } catch (e) {
      // Only reachable now if the fast prepare step itself times out or the
      // request never lands — the shipping loop itself can no longer strand
      // the browser, since the response comes back before it starts. Recover
      // by asking for the run we already started (it's the site's latest
      // bulk job) and picking up its poll instead of reporting a failure.
      const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
      if (timedOut) {
        setRecoveringExecution(true);
        try {
          const recovered = await api.actionCenter.latestExecutionJob(siteId);
          if (recovered.job) {
            pollExecutionJob(recovered.job.id);
          } else {
            setError('The safe-fix run is still going. It will finish on the server — reload in a few minutes to see the result.');
            setExecutingSafeFixes(false);
          }
        } catch {
          setError('The safe-fix run is still going on the server. Reload in a few minutes to see which fixes shipped and which failed.');
          setExecutingSafeFixes(false);
        } finally {
          setRecoveringExecution(false);
        }
      } else {
        setError(e.message || 'Execute Safe Fixes failed');
        setExecutingSafeFixes(false);
      }
    }
  };

  // "Approve All Pending" — ships every draft awaiting approval (any
  // generator, not just safe-tier) as one batch branch/push/PR instead of
  // one push per draft. Before this, approving several blog-outline (or
  // other content) drafts one at a time meant each one raced the previous
  // draft's still-building Vercel preview and usually cancelled it.
  const bulkApproveAllPending = async () => {
    setExecutingBulkApprove(true);
    setError(null);
    setBulkApproveResult(null);
    try {
      const result = await api.actionCenter.bulkApproveDrafts(undefined, siteId, scope);
      setBulkApproveResult(result);
      loadDrafts();
      loadDraftCounts();
      loadTodayStats();
    } catch (e) {
      setError(e.message || 'Approve All Pending failed');
    } finally {
      setExecutingBulkApprove(false);
    }
  };

  // Lazily loads the per-item breakdown (which recs failed and why) for the
  // most recent execute-safe-fixes run — the summary banner only has counts.
  const toggleExecutionFailures = async () => {
    if (executionJobDetail) { setExecutionJobDetail(null); return; }
    const jobId = executionResult?.job?.id;
    if (!jobId) return;
    setLoadingExecutionJobDetail(true);
    try {
      setExecutionJobDetail(await api.actionCenter.getExecutionJob(jobId, siteId));
    } catch (e) {
      setError(e.message || 'Failed to load execution job detail');
    } finally {
      setLoadingExecutionJobDetail(false);
    }
  };

  // A failed item only has a draft to open when the chain got as far as
  // generateDraft before failing (e.g. an apply-time placeholder-field
  // rejection) — items that failed inside generateDraft itself (e.g. "model
  // did not return valid JSON") never got a draft row, so draft_id is null
  // and there's nothing to open; that finding is already back in Recs untouched.
  const openFailedDraft = async (draftId) => {
    try {
      setActiveDraft(await api.actionCenter.draft(draftId, siteId));
    } catch (e) {
      setError(e.message || 'Could not load draft');
    }
  };

  // Single-item version of the same chain — for a safe-tier recommendation
  // the user wants to ship right now instead of waiting for the next bulk
  // run, without the separate Generate/Submit/Approve clicks.
  const approveAndShip = async (item) => {
    setShippingId(item.id);
    setError(null);
    setQueuedNote(null);
    setExecutionResult(null);
    try {
      const draft = await api.actionCenter.approveAndShip(item.id, siteId);
      if (draft?.queued) {
        // Keywords and blogs wait for the project's next blog day instead of shipping on the spot.
        setQueuedNote(draft.scheduledFor ? `Approved. It ships on ${draft.scheduledFor}, the next blog day.` : 'Approved. It ships on the next blog day.');
      } else {
        setExecutionResult({ shipped: 1, failed: 0, job: { pr_url: draft.pr_url, pr_number: draft.pr_number } });
      }
      setSelectedRecommendation(null);
      setDrawerOpen(false);
      loadRecs();
      loadDrafts();
      loadDraftCounts();
      loadTodayStats();
    } catch (e) {
      setError(`${item.tag}: ${e.message || 'Approve & Ship failed'}`);
    } finally {
      setShippingId(null);
    }
  };

  // On-demand re-verification of a single finding — for when the user just
  // fixed something on their own site and doesn't want to wait for its page
  // to come back around in that agent's daily rotation batch (see
  // recommendation-coordinator.js's recheckRecommendation).
  const recheckNow = async (item) => {
    setRecheckingId(item.id);
    setRecheckResult(null);
    try {
      const result = await api.actionCenter.recheckRecommendation(item.id, siteId);
      setRecheckResult({ id: item.id, ...result });
      if (result.changed) {
        setSelectedRecommendation(null);
        setDrawerOpen(false);
        loadRecs();
      }
    } catch (e) {
      setError(`${item.tag}: ${e.message || 'Re-check failed'}`);
    } finally {
      setRecheckingId(null);
    }
  };

  // A change to a live page that nothing here made (seo-drift): "this is intended" makes the page as it is now the one future checks
  // compare against, and the item goes away. Without it the same change would be reported every night.
  const [acceptingId, setAcceptingId] = useState(null);
  const acceptChange = async (item) => {
    setAcceptingId(item.id);
    try {
      await api.actionCenter.acceptChange(item.id, siteId);
      setSelectedRecommendation(null);
      setDrawerOpen(false);
      loadRecs();
    } catch (e) {
      setError(`${item.tag}: ${e.message || 'Could not mark this change as intended'}`);
    } finally {
      setAcceptingId(null);
    }
  };

  // "Not worth acting on": closes this one recommendation for this project (a sign-in or search page that is not content, say). A fresh one opens only if the page truly regresses later.
  const [dismissingId, setDismissingId] = useState(null);
  const dismissRecommendation = async (item) => {
    if (!window.confirm('Dismiss this recommendation? It will leave the list and only come back if the page really changes.')) return;
    setDismissingId(item.id);
    try {
      await api.actionCenter.dismissRecommendation(item.id, siteId);
      setSelectedRecommendation(null);
      setDrawerOpen(false);
      loadRecs();
    } catch (e) {
      setError(`${item.tag}: ${e.message || 'Could not dismiss this recommendation'}`);
    } finally {
      setDismissingId(null);
    }
  };

  const bucketFiltered = (recs?.items || []).filter((item) => sourceFilter === 'all' || item.bucket === sourceFilter);
  const grouped = bucketFiltered.reduce((acc, item) => {
    (acc[groupKey(item)] ||= []).push(item);
    return acc;
  }, {});
  // Security first, then fixes, then the rest; Content keeps the order the categories arrive in.
  const groupEntries = isContent ? Object.entries(grouped) : KIND_ORDER.filter((k) => grouped[k]).map((k) => [k, grouped[k]]);
  const kindCount = (k) => (recs?.items || []).filter((i) => kindOf(i) === k).length;
  const kindCritical = (k) => (recs?.items || []).filter((i) => kindOf(i) === k && i.priority === 'high').length;

  // Switching the source filter can only add/remove whole categories (every
  // category maps to exactly one bucket in recommendation-taxonomy.js), so
  // a category still present after filtering never loses/gains items — only
  // reset the selection when the currently-active one drops out of view.
  useEffect(() => {
    const categories = groupEntries.map(([key]) => key);
    if (categories.length && !categories.includes(activeCategory)) setActiveCategory(categories[0]);
    else if (!categories.length) setActiveCategory(null);
  }, [sourceFilter, recs]);

  const implementedDrafts = (drafts || []).filter((d) => d.status === 'implemented')
    .sort((a, b) => new Date(b.implemented_at) - new Date(a.implemented_at));

  const highPriorityCount = (recs?.items || []).filter((i) => i.priority === 'high').length;
  const safeEligibleCount = (recs?.items || []).filter((i) => i.riskTier === 'safe').length;
  const pendingApprovalCount = (drafts || []).filter((d) => d.status === 'submitted_for_approval').length;
  // From the accurate server-side count, not the (now-capped, most-recent-
  // 150) implemented list — a site shipping more than that in a week would
  // otherwise silently undercount here.
  const implementedThisWeekCount = draftCounts?.implementedThisWeek
    ?? (drafts || []).filter((d) => d.status === 'implemented' && d.implemented_at >= daysAgo(7)).length;

  // Selected category items mapping
  const activeItems = activeCategory ? (grouped[activeCategory] || []) : [];
  const sortedItems = [...activeItems].sort((a, b) => (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1));
  const activeMeta = activeCategory ? { label: activeCategory } : null;

  // Default active selection helper
  useEffect(() => {
    if (sortedItems.length > 0 && !selectedRecommendation) {
      setSelectedRecommendation(sortedItems[0]);
    }
  }, [sortedItems]);

  // Details always shows an item from the list on screen: switching between To review and Done must not leave the panel on a
  // draft from the other list. Keep the selection if it is in the current list, else take its first row (or none).
  useEffect(() => {
    if (tab === 'recommendations') return;
    const list = tab === 'implemented' ? implementedDrafts : visibleDrafts;
    if (!list) return;
    if (selectedDraftItem && list.some((d) => d.id === selectedDraftItem.id)) return;
    setSelectedDraftItem(list[0] || null);
  }, [tab, visibleDrafts, drafts]);

  // Below lg the details panel sits under the list, so selecting a row scrolls
  // it into view (above lg it is a sticky right column and already visible).
  const detailsRef = useRef(null);
  const reveal = () => {
    if (window.matchMedia('(max-width: 1023px)').matches) {
      detailsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };
  const pickRecommendation = (item) => { setSelectedRecommendation(item); reveal(); };
  const pickDraft = (d) => { setSelectedDraftItem(d); reveal(); };

  const tabCount = (n) => (n !== undefined ? <span className="text-faint ml-1">{n}</span> : null);
  const tabOptions = [
    { value: 'recommendations', label: <>Recommendations{tabCount(recs?.items.length)}</> },
    // From the accurate server-side counts (drafts/counts), not the
    // board list's own length — that list is capped server-side
    // (listDraftsForBoard) so history can't grow the page unbounded
    // again the way it did before; the badges must still be right.
    { value: 'drafts', label: <>Drafts{tabCount(draftCounts?.nonImplemented ?? nonImplementedDrafts?.length)}</> },
    { value: 'implemented', label: <>Done{tabCount(draftCounts?.implemented ?? implementedDrafts.length)}</> },
  ];

  const plural = (n, one, many) => (n === 1 ? one : many);
  const introTitle = tab === 'recommendations'
    ? (recs === null ? (isContent ? 'Loading content ideas…' : 'Loading recommendations…')
      : isContent
        ? (highPriorityCount > 0 ? `${highPriorityCount} high-priority content ${plural(highPriorityCount, 'idea is', 'ideas are')} waiting` : 'No high-priority content ideas right now')
        : (kindCount('security') > 0 ? `${kindCount('security')} security ${plural(kindCount('security'), 'issue needs', 'issues need')} attention`
          : highPriorityCount > 0 ? `${highPriorityCount} critical ${plural(highPriorityCount, 'issue needs', 'issues need')} attention` : 'No critical issues right now'))
    : tab === 'drafts'
      ? (pendingApprovalCount > 0
        ? `${pendingApprovalCount} draft${pendingApprovalCount === 1 ? '' : 's'} ${plural(pendingApprovalCount, 'is', 'are')} waiting for approval`
        : 'No drafts waiting for approval')
      : `${implementedThisWeekCount} ${isContent ? 'piece' : 'change'}${implementedThisWeekCount === 1 ? '' : 's'} shipped this week`;
  const introSubtitle = tab === 'recommendations'
    ? (isContent
      ? `${recs?.items.length ?? 0} content ${plural(recs?.items.length ?? 0, 'idea', 'ideas')} from your agents. Pick one to have it written, read the draft, then approve it. Nothing goes live without you.`
      : `${recs?.items.length ?? 0} recommendations from your agents. ${safeEligibleCount} are safe to ship automatically; review the rest before they go to staging.`)
    : tab === 'drafts'
      ? 'Review each draft, then approve it to push a branch and open a pull request.'
      : (isContent ? 'Content your agents drafted and you approved, newest first.' : 'Changes your agents shipped to your site, newest first.');

  const kpis = isContent ? [
    { label: 'Recommendations', value: recs?.items.length ?? 0, sub: `across ${Object.keys(grouped).length} categories` },
    { label: 'High priority', value: highPriorityCount, sub: 'write these first' },
    { label: 'Needs review', value: pendingApprovalCount, sub: 'drafts waiting on you' },
    { label: 'Published this week', value: implementedThisWeekCount, sub: 'approved and live' },
  ] : [
    { label: 'Security issues', value: kindCount('security'), sub: kindCritical('security') ? `${kindCritical('security')} critical` : 'none critical' },
    { label: 'Fixes', value: kindCount('fixes'), sub: kindCritical('fixes') ? `${kindCritical('fixes')} critical` : 'on-page and technical' },
    { label: 'Other', value: kindCount('other'), sub: 'AI answers, growth, legal' },
    { label: 'Auto-fixable', value: safeEligibleCount, sub: 'safe to ship automatically' },
  ];

  // One badge per recommendation describing its state. Lifecycle first: a card
  // with work actually in flight, or one that has come back after a failed
  // attempt, is describing its own state more usefully than the risk tier can.
  // Blocked still wins over both — it's the one state where nothing is going to
  // happen without someone acting. Most blocked_kinds mean the server really
  // does refuse the draft, so a blocked item must never wear the "Safe" badge.
  const stateBadge = (item, detailed) => {
    // The agent works through its own failures (retry, an item it will redo, something already done): nobody is shown "Retry" or "Blocked" for those. Only an item that
    // truly waits for a person is labelled, and as "Needs input", not "Blocked".
    const agentOwned = ['retry', 'item_defect', 'already_resolved'].includes(item.lastFailurePolicy);
    if (item.lifecycle === 'retry' || (item.lifecycle === 'blocked' && agentOwned)) {
      return <Badge tone="outline" className="shrink-0">{item.lastFailurePolicy === 'already_resolved' ? 'Already done' : 'In progress'}</Badge>;
    }
    if (LIFECYCLE_META[item.lifecycle] && !item.blockedReason) {
      return <Badge tone={LIFECYCLE_META[item.lifecycle].tone} className="shrink-0">{LIFECYCLE_META[item.lifecycle].label}</Badge>;
    }
    if (item.blockedReason) {
      const meta = blockedMetaFor(item, isInternal);
      const blue = meta.className === 'blue';
      return <Badge tone={blue ? 'outline' : 'amber'} className="shrink-0">{detailed ? meta.badge : blue ? 'In progress' : 'Needs input'}</Badge>;
    }
    if (item.riskTier === 'safe') return <Badge tone="green" className="shrink-0">{detailed ? 'Safe · auto-eligible' : 'Safe'}</Badge>;
    return detailed && !isContent ? <Badge tone="amber" className="shrink-0">Manual review required</Badge> : null;
  };

  const priorityTone = { high: 'red', medium: 'amber', low: 'grey' };
  const rowCls = (selected) => `w-full flex items-center gap-3 border-b border-border text-left hover:bg-[#fafafa] ${selected ? 'bg-primary-tint' : ''}`;
  const rowRing = (selected) => (selected ? { boxShadow: 'inset 2px 0 0 var(--primary)' } : undefined);
  const draftTarget = (d) => d.input?.page || d.input?.filePath || d.input?.topic || d.input?.market || d.input?.city || '';

  const Fact = ({ label, children }) => (
    <div className="grid grid-cols-1 md:grid-cols-[130px_1fr] gap-0.5 md:gap-3 px-4 py-3 border-b border-border text-sm">
      <dt className="text-faint">{label}</dt>
      <dd className="text-fg min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
  const callout = 'mx-5 my-3 rounded-control px-3.5 py-3 text-[13px]';
  const link = 'text-primary font-medium underline-offset-2 hover:underline';

  const sel = selectedRecommendation;
  const selMeta = sel?.blockedReason ? blockedMetaFor(sel, isInternal) : null;
  const selBlue = selMeta?.className === 'blue';
  const alignment = sel ? GOAL_ALIGNMENT_META[sel.goalAlignment?.level] : null;

  // Pieces both layouts use, defined once so the Action Center's own layout and the Content page's board show
  // exactly the same banners, the same details panel and the same draft editor.
  const banners = (
    <>
      {queuedNote && (
        <div className="rounded-card bg-[#e8f5ee] text-[#05603a] text-sm px-4 py-3 mb-6">{queuedNote}</div>
      )}
      {error && (
        <div className="rounded-card bg-[#fdecec] text-[#b42318] text-sm px-4 py-3 mb-6 flex items-start gap-2">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {recoveringExecution && (
        <div className="rounded-card bg-muted text-text text-sm px-4 py-3 mb-6 flex items-start gap-2">
          <Zap size={14} className="shrink-0 mt-0.5" />
          <span>This batch is taking longer than the browser will wait — the run is still going on the server. Fetching its result…</span>
        </div>
      )}

      {executionResult && (
        <div className={`rounded-card text-sm px-4 py-3 mb-6 ${isRunningExecution ? 'bg-muted text-text' : runOutcome(executionResult).ok ? 'bg-[#e8f7ee] text-[#1a7f4b]' : 'bg-[#fdf3e1] text-[#8a5300]'}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              {isRunningExecution
                ? <Zap size={14} className="shrink-0" />
                : runOutcome(executionResult).ok
                  ? <CheckCircle2 size={14} className="shrink-0" />
                  : <AlertTriangle size={14} className="shrink-0" />}
              <span>
                {isRunningExecution
                  ? `Shipping… ${executionResult.shipped + executionResult.failed} of ${executionResult.total ?? executionResult.job?.items?.length ?? '?'} processed so far (${executionResult.shipped} shipped${executionResult.failed > 0 ? `, ${executionResult.failed} failed` : ''}).`
                  : runOutcome(executionResult).text}
              </span>
            </span>
            <span className="flex items-center gap-2 shrink-0">
              {executionResult.failed > 0 && executionResult.job?.id && (
                <Button variant="light" size="sm" onClick={toggleExecutionFailures} disabled={loadingExecutionJobDetail}>
                  {loadingExecutionJobDetail ? 'Loading…' : <>{executionResult.failed} failed</>}
                </Button>
              )}
              {executionResult.job?.pr_url && (
                <a href={executionResult.job.pr_url} target="_blank" rel="noreferrer" className="btn btn--light btn--sm">
                  <GitPullRequest size={12} /> View PR
                </a>
              )}
              <Button variant="ghost" size="sm" icon aria-label="Dismiss" onClick={() => { setExecutionResult(null); setExecutionJobDetail(null); }}>×</Button>
            </span>
          </div>

          {/* Scrolls rather than truncates: a full batch can fail every item,
              and a silently cut-off list would read as "only these failed."
              Every failure stays reachable, the banner just stops pushing the
              rest of the page down. */}
          {executionJobDetail && (
            <div className="mt-3 space-y-1.5 max-h-80 overflow-y-auto">
              {executionJobDetail.items.filter((it) => it.status === 'failed').map((it) => {
                const Row = it.draft_id ? 'button' : 'div';
                return (
                  <Row
                    key={it.id}
                    type={it.draft_id ? 'button' : undefined}
                    onClick={it.draft_id ? () => openFailedDraft(it.draft_id) : undefined}
                    className={`w-full flex items-start gap-2 bg-white rounded-control px-3 py-2 text-[13px] text-left ${it.draft_id ? 'cursor-pointer' : ''}`}
                  >
                    <XCircle size={13} className="shrink-0 mt-0.5" style={{ color: STATUS.critical.color }} />
                    <span>
                      <span className="font-medium text-fg">{it.recommendation_type}</span>
                      {it.page ? <span className="text-text"> — {it.page}</span> : null}
                      <span className="block text-text mt-0.5">{it.error || 'No error message recorded'}</span>
                      {it.draft_id && (
                        <span className="block text-primary font-medium mt-1">Open draft</span>
                      )}
                    </span>
                  </Row>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'drafts' && bulkApproveResult && (
        <div className={`rounded-card ${runOutcome(bulkApproveResult).ok ? 'bg-[#e8f7ee] text-[#1a7f4b]' : 'bg-[#fdf3e1] text-[#8a5300]'} text-sm px-4 py-3 mb-6 flex flex-wrap items-center justify-between gap-2`}>
          <span>
            {runOutcome(bulkApproveResult).text}
          </span>
          {bulkApproveResult.job?.pr_url && (
            <a href={bulkApproveResult.job.pr_url} target="_blank" rel="noreferrer" className="btn btn--light btn--sm shrink-0">
              <GitPullRequest size={12} /> View PR
            </a>
          )}
        </div>
      )}

    </>
  );
  const detailsPanel = (
        <div ref={detailsRef} className="min-w-0 lg:sticky lg:top-[72px] scroll-mt-20 h-full [&>section]:h-full [&>section>.tray]:h-full [&>section>.tray>.tray-card]:h-full">
          {tab === 'recommendations' && (
            <Section tray title="Details" subtitle="The selected recommendation">
              <div className="border-t border-border">
                {sel ? (
                  <>
                    <div className="px-4 py-3 border-b border-border">
                      <h3 className="text-[15px] font-medium tracking-[-0.01em] text-fg break-words">{titleFor(sel, { bare: isContent })}</h3>
                      <div className="flex flex-wrap gap-1.5 mt-2.5">
                        {stateBadge(sel, true)}
                        {BUCKET_META[sel.bucket] && <Badge tone="outline">{BUCKET_META[sel.bucket].label}</Badge>}
                        {activeMeta && <Badge tone="outline">{activeMeta.label}</Badge>}
                      </div>
                    </div>

                    <dl>
                      {(alignment || !isContent) && (
                        <Fact label="Goal">
                          {alignment ? (
                            <>
                              <span className="font-medium">{alignment.label}</span>
                              <span className="block text-text mt-0.5">{sel.goalAlignment.rationale}</span>
                            </>
                          ) : (
                            <span className="text-faint">Not tied to an active business goal</span>
                          )}
                        </Fact>
                      )}
                      <Fact label="Found by">{sel.agentName || activeMeta?.label || 'Website Check'}</Fact>
                      {sel.lastSeenAt && <Fact label="Last seen">{timeAgo(sel.lastSeenAt)}</Fact>}
                      <Fact label="Reason">{sel.reason}</Fact>
                      {sel.params.page && <Fact label="Page"><span className="font-mono text-[13px] break-all">{sel.params.page}</span></Fact>}
                      {/* blog-image (agents/blog-image.js) keys on the post's real repo
                          path, not a page URL — a distinct label so a raw path is never
                          shown as though it were a live URL. */}
                      {sel.params.filePath && <Fact label="File"><span className="font-mono text-[13px] break-all">{sel.params.filePath}</span></Fact>}
                      <Fact label="Priority">
                        <Badge tone={priorityTone[sel.priority] || 'grey'}>{sel.priority === 'high' ? 'High' : sel.priority === 'medium' ? 'Medium' : 'Low'}</Badge>
                      </Fact>
                      {sel.expectedImpact?.label && (
                        <Fact label="Expected impact"><Badge tone="green">{sel.expectedImpact.label} impact</Badge></Fact>
                      )}
                    </dl>

                    {/* Work in flight. Names the PR so "in progress" is a claim the
                        user can click on and verify, rather than one they have to
                        trust — this card used to disappear entirely at this point,
                        which is how a draft stalled at 'branch_pushed' for three days
                        stayed invisible. */}
                    {sel.draft && sel.lifecycle === 'in_progress' && (
                      <div className={`${callout} bg-muted text-text`}>
                        <p className="flex items-center gap-1.5 font-medium text-fg">
                          <GitPullRequest size={14} />
                          {sel.draft.awaitingReview ? 'Waiting on your review' : 'Being worked on now'}
                        </p>
                        <p className="mt-1.5">
                          A fix for this is at{' '}
                          <span className="font-medium text-fg">{DRAFT_STATUS_LABEL[sel.draft.status] || sel.draft.status}</span>.
                          {sel.draft.awaitingReview
                            ? ' It needs someone to approve it before it can ship.'
                            : ' Nothing to do — it will finish on its own.'}
                        </p>
                        {sel.draft.prUrl && (
                          <a href={sel.draft.prUrl} target="_blank" rel="noreferrer" className={`inline-flex items-center gap-1 mt-2 ${link}`}>
                            View pull request #{sel.draft.prNumber} <ArrowRight size={12} />
                          </a>
                        )}
                      </div>
                    )}

                    {/* Why this is back. A recommendation that has been attempted
                        before and returned is a different thing from a brand-new one,
                        and the user is owed the difference — including whether the
                        system intends to try again by itself. */}
                    {isInternal && sel.attemptCount > 0 && sel.lifecycle !== 'in_progress' && (
                      <div className={`${callout} bg-[#fdf3e1] text-[#8a5300]`}>
                        <p className="flex items-center gap-1.5 font-medium">
                          <History size={14} />
                          Tried {sel.attemptCount}{sel.attemptCount === 1 ? ' time' : ' times'} before
                          {sel.lastAttemptAt ? ` · last ${timeAgo(sel.lastAttemptAt)}` : ''}
                        </p>
                        {RETRY_POLICY_COPY[sel.lastFailurePolicy] && (
                          <p className="mt-1.5">{RETRY_POLICY_COPY[sel.lastFailurePolicy]}</p>
                        )}
                        {/* The raw reason is already customer-safe by the time it is
                            stored (every writer passes it through lib/errors.js or an
                            author-written constant), and it is the one detail that
                            makes a repeat failure diagnosable rather than mysterious. */}
                        {sel.lastFailureReason && (
                          <p className="mt-1.5 break-words">Last outcome: {sel.lastFailureReason}</p>
                        )}
                      </div>
                    )}

                    {/* The server already refuses to draft this (422 in
                        routes/action-center.js) — this states WHY, and what to do
                        about it, instead of leaving the user to discover it by
                        clicking a button that always fails. */}
                    {sel.blockedReason && (() => {
                      const BlockedIcon = selMeta.icon;
                      return (
                        <div className={`${callout} flex items-start gap-2.5 ${selBlue ? 'bg-muted text-text' : 'bg-[#fdf3e1] text-[#8a5300]'}`}>
                          <BlockedIcon size={14} className="shrink-0 mt-0.5" />
                          <div className="min-w-0">
                            <div className={`font-medium mb-1 ${selBlue ? 'text-fg' : ''}`}>{selMeta.heading}</div>
                            <p>{isInternal || sel.generatorId === 'seo-drift' ? sel.blockedReason : CLIENT_PREPARING_TEXT}</p>
                          </div>
                        </div>
                      );
                    })()}

                    <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3.5">
                      {(sel.params?.page || sel.params?.href) && (
                        <Button variant="light" onClick={() => recheckNow(sel)} disabled={recheckingId === sel.id}
                          title="Re-examine this page/link right now instead of waiting for its next scheduled scan">
                          <RefreshCw size={14} className={recheckingId === sel.id ? 'animate-spin' : ''} />
                          {recheckingId === sel.id ? 'Re-checking…' : 'Re-check now'}
                        </Button>
                      )}
                      {recheckResult?.id === sel.id && !recheckResult.changed && (
                        <span className="text-[13px] text-faint">Still detected — not fixed yet.</span>
                      )}
                      {sel.generatorId === 'seo-drift' && (
                        <Button variant="light" onClick={() => acceptChange(sel)} disabled={acceptingId === sel.id}
                          title="Use the page as it is now as the one to compare against from here on, and stop reporting this change">
                          <Check size={14} />
                          {acceptingId === sel.id ? 'Saving…' : 'This change is intended'}
                        </Button>
                      )}
                      <Button variant="light" onClick={() => dismissRecommendation(sel)} disabled={dismissingId === sel.id}
                        title="Not worth acting on: remove it from the list">
                        {dismissingId === sel.id ? 'Dismissing…' : 'Dismiss'}
                      </Button>
                      {sel.riskTier === 'safe' && (
                        <Button variant="light" onClick={() => generate(sel)} disabled={generatingId === sel.id || shippingId === sel.id}>
                          {generatingId === sel.id ? 'Drafting…' : 'Preview draft only'}
                        </Button>
                      )}
                      {/* 'design-degraded' is deliberately excluded here: unlike
                          every other blocked_kind, it's a failed Design Context
                          run, which never stops drafting (action-center.js's
                          generateDraft falls back to the generator's zero-config
                          template) — swapping out the real button for a
                          disabled pill would contradict the note above, which
                          already says "not blocked." */}
                      {sel.generatorId === 'seo-drift' ? null : sel.blockedReason && sel.blockedKind !== 'design-degraded' ? (
                        <Badge tone={selBlue ? 'outline' : 'amber'}>
                          {selBlue ? 'In progress — nothing to do' : 'Blocked — resolve the setup above'}
                        </Badge>
                      ) : (
                        <Button variant="primary" onClick={() => sel.riskTier === 'safe' ? approveAndShip(sel) : generate(sel)}
                          disabled={generatingId === sel.id || shippingId === sel.id}>
                          {sel.riskTier === 'safe' ? (
                            <><Zap size={14} /> {shippingId === sel.id ? 'Shipping…' : (sel.generatorId === 'blog-outline' || sel.params?.fromGapId ? 'Approve: ships on the next blog day' : 'Approve & ship')}</>
                          ) : (
                            generatingId === sel.id ? (isContent ? 'Writing…' : 'Drafting fix…') : (isContent ? 'Write this draft' : 'Generate solution draft')
                          )}
                        </Button>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="text-sm text-faint text-center py-16">Select a recommendation to see its details.</div>
                )}
              </div>
            </Section>
          )}

          {(tab === 'drafts' || tab === 'implemented') && (
            <Section tray title="Details" subtitle="The selected draft">
              <div className="border-t border-border">
                {selectedDraftItem ? (
                  <>
                    <div className="px-4 py-3 border-b border-border">
                      <h3 className="text-[15px] font-medium tracking-[-0.01em] text-fg break-words">
                        {GENERATOR_META[selectedDraftItem.action_type]?.label || selectedDraftItem.action_type}
                      </h3>
                      <div className="flex flex-wrap gap-1.5 mt-2.5">
                        <Badge tone={DRAFT_TONE[selectedDraftItem.status] || 'grey'}>
                          {draftStatusText(selectedDraftItem.status)}
                        </Badge>
                        <Badge tone="outline">Action pipeline target</Badge>
                      </div>
                    </div>

                    <dl>
                      <Fact label="Target">
                        <span className="font-mono text-[13px] break-all">
                          {selectedDraftItem.input?.page || selectedDraftItem.input?.filePath || selectedDraftItem.input?.topic || selectedDraftItem.input?.market || selectedDraftItem.input?.city || 'Root Context'}
                        </span>
                      </Fact>
                      {selectedDraftItem.implemented_at && (
                        <Fact label="Went live">{new Date(selectedDraftItem.implemented_at).toLocaleString()}</Fact>
                      )}
                      {selectedDraftItem.pr_number && (
                        <Fact label="Pull request">
                          {selectedDraftItem.pr_url
                            ? <a href={selectedDraftItem.pr_url} target="_blank" rel="noreferrer" className="underline underline-offset-2">#{selectedDraftItem.pr_number}</a>
                            : <>#{selectedDraftItem.pr_number}</>}
                          {selectedDraftItem.pr_state ? <span className="text-faint"> · {selectedDraftItem.pr_state}</span> : null}
                        </Fact>
                      )}
                      {selectedDraftItem.branch_name && (
                        <Fact label="Branch"><span className="font-mono text-[13px] break-all">{selectedDraftItem.branch_name}</span></Fact>
                      )}
                    </dl>

                    <div className="px-4 py-3 border-b border-border">
                      <div className="text-[13px] text-faint mb-2">Progress to staging</div>
                      <DraftStepper status={selectedDraftItem.status} />
                    </div>

                    <div className="flex flex-wrap justify-end gap-2 px-4 py-3.5">
                      <Button variant={selectedDraftItem.status === 'implemented' ? 'light' : 'primary'} onClick={() => setActiveDraft(selectedDraftItem)}>
                        {selectedDraftItem.status === 'implemented' ? 'View draft' : 'Configure & deploy draft'}
                      </Button>
                    </div>
                  </>
                ) : (
                  <div className="text-sm text-faint text-center py-16">Select a draft to see its details.</div>
                )}
              </div>
            </Section>
          )}
        </div>
  );
  const draftModalEl = (
    activeDraft && (
        <DraftModal
          key={activeDraft.id}
          draft={activeDraft}
          siteId={siteId}
          onClose={() => setActiveDraft(null)}
          onSaved={(updated) => { setActiveDraft(updated); loadDrafts(); loadDraftCounts(); if (updated.rolled_back_at) loadRecs(); }}
          onDeleted={() => { setActiveDraft(null); loadDrafts(); loadDraftCounts(); loadRecs(); }}
        />
      )
  );

  // ───────────── The Action Center's own layout ─────────────
  // What is wrong with the site, not a board of things to approve: a page header, underline tabs, three
  // group cards (security first), and the details of whichever issue you click in a side drawer. The
  // Content page keeps the toolbar, summary strip and permanent details column below.
  if (!isContent) {
    const openIssue = (item) => { pickRecommendation(item); setDrawerOpen(true); };
    // A fix opens the same side panel as a piece of content: what it changes (or how the page will look), then Approve or Skip.
    const openDraftRow = (d) => setPanelItem(shapeDraft(d));
    const SEV = { high: STATUS.critical.color, medium: STATUS.warning.color, low: '#c9c9c9' };
    const SEV_LABEL = { high: 'Critical', medium: 'Important', low: 'Minor' };
    // Open issues exclude anything already being worked on: that issue is shown under "Being fixed" (as its
    // draft or pull request), so it is never listed twice.
    const openIssues = (recs?.items || []).filter((i) => i.lifecycle !== 'in_progress');
    const openCount = (p) => openIssues.filter((i) => i.priority === p).length;
    const fixedThisWeek = implementedDrafts.filter((d) => d.implemented_at && d.implemented_at >= daysAgo(7)).length;
    const STAGES = [
      { value: 'recommendations', label: 'Open', count: openIssues.length,
        note: openIssues.length ? `${openCount('high')} critical · waiting for the agent's next run` : 'Nothing waiting' },
      { value: 'drafts', label: 'Being fixed', count: nonImplementedDrafts?.length ?? 0,
        note: pendingApprovalCount > 0 ? `${pendingApprovalCount} waiting for your approval` : 'A fix is drafted or a pull request is open' },
      { value: 'implemented', label: 'Fixed', count: implementedDrafts.length,
        note: `${fixedThisWeek} in the last 7 days` },
    ];
    const chip = (on) => `h-7 px-2.5 rounded-full text-xs font-medium ${on ? 'bg-fg text-white' : 'bg-white text-text'}`;

    const groupCard = (k) => {
      const kind = KINDS[k];
      const Icon = kind.icon;
      const items = (grouped[k] || []).filter((i) => i.lifecycle !== 'in_progress').sort((a, b) => (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1));
      const count = (p) => items.filter((i) => i.priority === p).length;
      const crit = count('high'), imp = count('medium'), minor = items.length - crit - imp;
      const danger = Boolean(kind.danger) && items.length > 0;
      const seg = (n, color) => (n > 0 ? <span style={{ width: `${(n / items.length) * 100}%`, background: color }} /> : null);
      return (
        <section key={k} className="min-w-0 h-full">
          <div className="tray h-full"><div className="tray-card overflow-hidden h-full flex flex-col" style={danger ? { boxShadow: `inset 0 3px 0 ${STATUS.critical.color}, var(--ring)` } : undefined}>
            <div className="px-4 pt-4 pb-3 flex items-start gap-3">
              <span className="w-9 h-9 rounded-control grid place-items-center shrink-0"
                style={danger ? { background: '#fdecec', color: STATUS.critical.text } : { background: 'var(--muted)', color: 'var(--text)' }}><Icon size={17} /></span>
              <div className="min-w-0 flex-1">
                <h2 className="text-[15px] font-semibold text-fg">{kind.label}</h2>
                <p className="text-xs text-faint">{kind.blurb}</p>
              </div>
              <span className="text-[28px] leading-8 font-medium tracking-[-0.03em] text-fg tnum">{items.length}</span>
            </div>
            {items.length > 0 && (
              <div className="px-4 pb-3">
                <div className="flex h-1.5 rounded-full overflow-hidden bg-muted">
                  {seg(crit, SEV.high)}{seg(imp, SEV.medium)}{seg(minor, SEV.low)}
                </div>
                <p className="mt-1.5 text-xs text-faint">
                  {[crit && `${crit} critical`, imp && `${imp} important`, minor && `${minor} minor`].filter(Boolean).join(' · ')}
                </p>
              </div>
            )}
            {items.length === 0 ? (
              <div className="flex-1 px-4 py-8 text-center border-t border-border flex flex-col items-center justify-center">
                <span className="w-9 h-9 rounded-full grid place-items-center mx-auto" style={{ background: 'var(--green-tint)', color: 'var(--green)' }}><ShieldCheck size={17} /></span>
                <p className="mt-2 text-[13px] text-text">{k === 'security' ? 'No security issues found' : 'Nothing here right now'}</p>
              </div>
            ) : (
              // Fixed-height list that scrolls inside the card: the page never grows with the backlog and the three
              // cards in the row stay the same height (grid items-stretch + h-full). overscroll-contain keeps the
              // wheel from scrolling the page once the list hits its end.
              <div className="flex-1 min-h-0 max-h-[440px] overflow-y-auto overscroll-contain">
                {items.map((item) => {
                  const on = drawerOpen && selectedRecommendation?.id === item.id;
                  const itemUrl = item.url || item.params?.page;
                  const path = itemUrl ? pagePathFor(itemUrl) : null;
                  return (
                    <button key={item.id} type="button" onClick={() => openIssue(item)} aria-current={on ? 'true' : undefined}
                      className={`w-full text-left px-4 py-3 border-t border-border flex gap-2.5 hover:bg-[#fafafa] ${on ? 'bg-primary-tint' : ''}`}>
                      <span className="w-2 h-2 rounded-full mt-1.5 shrink-0" style={{ background: SEV[item.priority] || SEV.low }} title={SEV_LABEL[item.priority] || 'Minor'} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[13px] font-medium text-fg leading-[18px] line-clamp-2 [overflow-wrap:anywhere]" title={titleFor(item)}>{titleFor(item)}</span>
                        <span className="block text-xs text-text mt-0.5 line-clamp-2">{item.reason}</span>
                        {path && <span className="block text-[11px] text-faint mt-1 truncate">{path}</span>}
                      </span>
                      {stateBadge(item, false)}
                    </button>
                  );
                })}
              </div>
            )}
          </div></div>
        </section>
      );
    };

    const draftRows = (list, done) => (
      <div className="tray"><div className="tray-card">
        {!done && nonImplementedDrafts && nonImplementedDrafts.length > 0 && (
          <div className="px-4 py-2.5 border-b border-border overflow-x-auto no-scrollbar">
            <SegmentedTabs value={statusFilter} onChange={setStatusFilter}
              options={STATUS_FILTERS.map((f) => ({
                value: f.value,
                label: <>{f.label}<span className="text-faint ml-1">{f.value ? nonImplementedDrafts.filter((d) => d.status === f.value).length : nonImplementedDrafts.length}</span></>,
              }))} />
          </div>
        )}
        {drafts === null ? (
          <div className="py-10 text-center text-sm text-faint">Loading…</div>
        ) : list.length === 0 ? (
          <div className="py-12 text-center text-sm text-faint">{done ? 'Nothing fixed in this range yet.' : 'Nothing is being fixed right now.'}</div>
        ) : list.map((d) => {
          const meta = GENERATOR_META[d.action_type] || { label: d.action_type };
          return (
            <button key={d.id} type="button" onClick={() => openDraftRow(d)}
              className="w-full flex items-center gap-3 px-4 py-3 border-b border-border last:border-0 text-left hover:bg-[#fafafa]">
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-fg">{meta.label}</span>
                <span className="block font-mono text-xs text-faint truncate">{draftTarget(d)}</span>
              </span>
              <Badge tone={done ? 'green' : (DRAFT_TONE[d.status] || 'grey')} className="shrink-0">{done ? 'Fixed' : draftStatusText(d.status)}</Badge>
              {d.pr_number && <span className="hidden sm:inline text-xs text-faint shrink-0 tnum" title={d.branch_name || undefined}>PR #{d.pr_number}</span>}
              {done && d.implemented_at && <span className="hidden sm:inline text-xs text-faint shrink-0">{timeAgo(d.implemented_at)}</span>}
            </button>
          );
        })}
      </div></div>
    );

    return (
      <div className="max-w-[1360px] mx-auto px-4 md:px-6 pt-6 pb-12">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-[22px] leading-7 md:text-[26px] md:leading-8 font-semibold tracking-[-0.03em] text-fg">{introTitle}</h1>
            <p className="mt-1 text-sm text-text max-w-[640px]">
              {recs === null ? 'Looking at your site…' : 'Everything the agent has found on your site, where each issue stands, and what needs to change.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="light" onClick={refresh} disabled={refreshing}><RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />{refreshing ? 'Refreshing…' : 'Refresh'}</Button>
            {tab === 'recommendations' && recs && safeEligibleCount > 0 && (
              <Button variant="light" onClick={executeSafeFixes} disabled={executingSafeFixes}
                title={`Fix up to ${safeFixBatchLimit ?? safeEligibleCount} of ${safeEligibleCount} issues the agent can safely fix by itself, as one branch and one pull request`}>
                <Zap size={14} />{executingSafeFixes ? 'Fixing…' : `Fix ${Math.min(safeFixBatchLimit ?? safeEligibleCount, safeEligibleCount)} automatically`}
              </Button>
            )}
            {tab === 'drafts' && pendingApprovalCount > 0 && (
              <Button variant="light" onClick={bulkApproveAllPending} disabled={executingBulkApprove}>
                <Zap size={14} />{executingBulkApprove ? '…' : `Approve all ${pendingApprovalCount} waiting`}
              </Button>
            )}
          </div>
        </header>

        <div className="mt-5">{banners}</div>

        <nav className="mt-2 grid gap-2 md:grid-cols-[1fr_auto_1fr_auto_1fr] items-stretch" role="tablist" aria-label="Where each issue is">
          {STAGES.map((st, idx) => {
            const on = tab === st.value;
            return (
              <Fragment key={st.value}>
                {idx > 0 && <ChevronRight size={18} className="hidden md:block self-center text-faint" aria-hidden="true" />}
                <button type="button" role="tab" aria-selected={on} onClick={() => { setTab(st.value); setDrawerOpen(false); }}
                  className={`text-left rounded-card px-4 py-3 ${on ? 'bg-white' : 'bg-muted hover:bg-white'}`}
                  style={on ? { boxShadow: '0 0 0 1.5px var(--fg)' } : { boxShadow: 'inset 0 0 0 1px var(--border-2)' }}>
                  <span className="flex items-baseline justify-between gap-3">
                    <span className={`text-[13px] ${on ? 'font-semibold text-fg' : 'font-medium text-text'}`}>{st.label}</span>
                    <span className="text-[26px] leading-7 font-medium tracking-[-0.03em] text-fg tnum">{st.count}</span>
                  </span>
                  <span className="block mt-0.5 text-xs text-faint">{st.note}</span>
                </button>
              </Fragment>
            );
          })}
        </nav>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p className="text-xs text-faint max-w-[620px]">
            The agent finds issues and works through them in its daily run. Safe fixes ship by themselves; anything that needs a person waits under Being fixed.
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {tab === 'recommendations' && SOURCE_FILTERS.map((f) => (
              <button key={f.value} type="button" aria-pressed={sourceFilter === f.value} onClick={() => setSourceFilter(f.value)} className={chip(sourceFilter === f.value)}
                style={sourceFilter === f.value ? undefined : { boxShadow: 'inset 0 0 0 1px var(--input)' }}>{f.label}</button>
            ))}
          </div>
        </div>
        <div className="mt-5">
          {tab === 'recommendations' && <DesignChoices siteId={siteId} />}
          {tab === 'recommendations' && (
            recs === null ? (
              <div className="grid gap-3 lg:grid-cols-3">{[0, 1, 2].map((i) => <div key={i} className="h-56 rounded-card bg-muted animate-pulse" />)}</div>
            ) : (
              <>
                <div className="grid gap-3 lg:grid-cols-3 items-stretch">{KIND_ORDER.map(groupCard)}</div>
                <SignalBoxes items={openIssues} inProgress={(recs?.items || []).filter((i) => i.lifecycle === 'in_progress')} fixed={implementedDrafts} only={sourceFilter}
                  titleFor={titleFor} draftTitleFor={(d) => `${(GENERATOR_META[d.action_type] || { label: d.action_type }).label} · ${draftTarget(d)}`}
                  onOpen={openIssue} onOpenDraft={(d) => { setTab('implemented'); pickDraft(d); }} renderBadge={(item) => stateBadge(item, false)} />
              </>
            )
          )}
          {tab === 'drafts' && draftRows(visibleDrafts || [], false)}
          {tab === 'implemented' && draftRows(implementedDrafts, true)}
        </div>

        {drawerOpen && createPortal(
          <div className="fixed inset-0 z-50">
            <button type="button" aria-label="Close details" className="absolute inset-0 bg-black/30" onClick={() => setDrawerOpen(false)} />
            <aside className="absolute inset-y-0 right-0 w-full sm:w-[520px] bg-canvas overflow-y-auto" style={{ boxShadow: '-24px 0 60px -24px rgba(0,0,0,.28)' }}>
              <div className="sticky top-0 z-10 flex items-center justify-between px-4 py-3 bg-canvas border-b border-border">
                <span className="text-sm font-medium text-fg">{tab === 'recommendations' ? 'About this issue' : 'About this fix'}</span>
                <Button variant="ghost" size="sm" icon aria-label="Close" onClick={() => setDrawerOpen(false)}><X size={14} /></Button>
              </div>
              <div className="p-3">{detailsPanel}</div>
            </aside>
          </div>,
          document.body
        )}

        {draftModalEl}
        <DraftPanel item={panelItem} siteId={siteId} onClose={() => setPanelItem(null)} onChanged={loadDrafts} />
      </div>
    );
  }

  return (
    <div className="max-w-[1360px] mx-auto px-4 md:px-6 pt-6 pb-12">

      <PageIntro title={introTitle} subtitle={(tab === 'recommendations' ? recs !== null : drafts !== null) ? introSubtitle : null} />
      {workerStatus && (
        <p role="status" style={{ margin: '0 0 12px', fontSize: 13, color: workerStatus.state === 'waiting' ? 'var(--warning, #b45309)' : 'var(--text-muted, #6b7280)' }}>
          {workerStatus.message}
        </p>
      )}

      {banners}

      <KpiStrip items={kpis} loading={recs === null} />

      {/* The controls sit right above the list they filter, not in a strip at the top of the page. */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <SegmentedTabs options={tabOptions} value={tab} onChange={setTab} />
        {tab === 'recommendations' && recs && (
          // Source filter — purely a display filter over the same
          // recommendations feed; Generate Draft/Drafts/Approval/PR logic
          // below is untouched.
          <SegmentedTabs options={SOURCE_FILTERS} value={sourceFilter} onChange={setSourceFilter} />
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {/* Live "today" counters — distinct from the Run button's live
              eligible-count: that's "how many could ship right now," this is
              "how many actually did today," pulled from
              execution_job_recommendations (server/store/execution-jobs.js). */}
          {tab === 'recommendations' && recs && todayStats && (todayStats.shipped > 0 || todayStats.failed > 0) && (
            <span className="text-[13px] text-faint" title="Shipped / failed today, across all Execute Safe Fixes and Approve & Ship runs">
              {todayStats.shipped} shipped today
              {todayStats.failed > 0 && <span style={{ color: STATUS.critical.text }}> · {todayStats.failed} failed</span>}
            </span>
          )}
          <Button variant="light" onClick={refresh} disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh'}</Button>
          {tab === 'recommendations' && recs && !isContent && (
            <Button variant="primary" onClick={executeSafeFixes} disabled={executingSafeFixes || safeEligibleCount === 0}
              title={safeEligibleCount === 0
                ? 'No safe-tier recommendations open right now'
                : `Ship up to ${safeFixBatchLimit ?? safeEligibleCount} of ${safeEligibleCount} safe recommendations — one branch, one PR, no per-item clicks`}>
              <Zap size={14} />
              {executingSafeFixes ? 'Running…' : `Run ${Math.min(safeFixBatchLimit ?? safeEligibleCount, safeEligibleCount)} safe fixes`}
            </Button>
          )}
          {tab === 'drafts' && pendingApprovalCount > 0 && (
            <Button variant="primary" onClick={bulkApproveAllPending} disabled={executingBulkApprove}
              title={`Approve all ${pendingApprovalCount} pending draft(s) as one batch push/PR instead of one at a time`}>
              <Zap size={14} />
              {executingBulkApprove ? '…' : `Approve all pending (${pendingApprovalCount})`}
            </Button>
          )}
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-[1.3fr_1fr] items-stretch mt-3">
        {/* ============ LEFT: lists ============ */}
        {tab === 'recommendations' && (
          <Section tray className="min-w-0 h-full [&>.tray]:h-full [&>.tray>.tray-card]:h-full" title={isContent ? 'Recommendations' : 'Issues and fixes'}
            subtitle={isContent ? 'Grouped by kind · open a group to see its ideas' : 'Security issues first · open a group to see what is in it'}>
            <div className="border-t border-border">
              {recs === null ? (
                Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="px-4 py-3 border-b border-border last:border-0"><div className="h-4 bg-muted rounded-control animate-pulse" /></div>
                ))
              ) : Object.keys(grouped).length === 0 ? (
                <div className="text-sm text-faint text-center py-12">No recommendations in this range.</div>
              ) : (
                groupEntries.map(([category, items]) => {
                  const open = activeCategory === category;
                  // On the Action Center a group is Security issues / Fixes / Other, with an icon, and the
                  // critical ones counted in the header so the serious group is visible while it is closed.
                  const kind = isContent ? null : KINDS[category];
                  const KindIcon = kind?.icon;
                  const critical = items.filter((i) => i.priority === 'high').length;
                  return (
                    <div key={category}>
                      <button type="button" aria-expanded={open} onClick={() => setActiveCategory(category)}
                        className="w-full flex items-center gap-2.5 px-4 py-2 border-b border-border text-[13px] text-left"
                        style={kind?.danger && items.length ? { boxShadow: `inset 3px 0 0 ${STATUS.critical.color}` } : undefined}>
                        <ChevronRight size={12} className={`text-faint shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
                        {KindIcon && (
                          <span className="w-6 h-6 rounded-control grid place-items-center shrink-0"
                            style={kind.danger && items.length ? { background: '#fdecec', color: STATUS.critical.text } : { background: 'var(--muted)', color: 'var(--text)' }}>
                            <KindIcon size={13} />
                          </span>
                        )}
                        <span className="min-w-0 flex-1">
                          <span className={`block ${open ? 'font-medium text-fg' : 'text-text'}`}>{kind ? kind.label : category}</span>
                          {kind && <span className="block text-xs text-faint">{kind.blurb}</span>}
                        </span>
                        <span className="text-xs text-text px-[7px] py-px rounded-full shrink-0" style={{ boxShadow: 'inset 0 0 0 1px var(--border-2)' }}>{items.length}</span>
                        {!isContent && critical > 0 && <span className="text-xs font-medium whitespace-nowrap shrink-0" style={{ color: STATUS.critical.text }}>{critical} critical</span>}
                        {open && isContent && <span className="ml-auto text-xs text-faint">Priority</span>}
                      </button>
                      {open && (
                        <>
                          {/* Four rows, then "Show all" opens the rest in place: the page scrolls, never the list. */}
                          <div>
                            {(showAllRecommendations ? sortedItems : sortedItems.slice(0, 4)).map((item) => {
                              const selected = selectedRecommendation?.id === item.id;
                              const level = item.priority === 'high' ? 3 : item.priority === 'medium' ? 2 : 1;
                              const itemUrl = item.url || item.params?.page;
                              const path = itemUrl ? pagePathFor(itemUrl) : null;
                              return (
                                <button key={item.id} type="button" onClick={() => pickRecommendation(item)}
                                  aria-current={selected ? 'true' : undefined}
                                  className={`${rowCls(selected)} pl-10 pr-3 py-1.5`} style={rowRing(selected)}>
                                  <span className="flex items-end gap-[2px] shrink-0" aria-label={`${item.priority || 'low'} priority`} role="img">
                                    {[5, 8, 12].map((h, k) => (
                                      <i key={k} className="block w-[3px] rounded-[1px]" style={{ height: h, background: k < level ? 'var(--fg)' : '#d4d4d4' }} />
                                    ))}
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="block text-[13px] leading-[18px] font-medium text-fg truncate">{titleFor(item, { bare: isContent })}</span>
                                    <span className="block text-[11px] leading-[15px] text-faint truncate">{item.reason}</span>
                                  </span>
                                  {stateBadge(item, false)}
                                  {BUCKET_META[item.bucket] && <Badge tone="outline" className="shrink-0 !text-[11px] !h-5 !px-1.5">{BUCKET_META[item.bucket].label}</Badge>}
                                  {path && (
                                    <span className="hidden md:inline text-xs text-text px-2 py-0.5 rounded-[6px] max-w-[180px] truncate"
                                      style={{ boxShadow: 'inset 0 0 0 1px var(--border-2)' }}>{path}</span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                          {sortedItems.length > 4 && (
                            <div className="pl-10 py-1.5 border-b border-border">
                              <Button variant="ghost" size="sm" onClick={() => setShowAllRecommendations(!showAllRecommendations)}>
                                {showAllRecommendations ? 'Show fewer' : `Show all ${sortedItems.length}`}
                              </Button>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </Section>
        )}

        {tab === 'drafts' && (
          <Section tray className="min-w-0 h-full [&>.tray]:h-full [&>.tray>.tray-card]:h-full" title="Drafts" subtitle="Generated fixes moving towards your site">
            <div className="border-t border-border">
              {nonImplementedDrafts && nonImplementedDrafts.length > 0 && (
                <div className="px-4 py-2.5 border-b border-border overflow-x-auto no-scrollbar">
                  <SegmentedTabs value={statusFilter} onChange={setStatusFilter}
                    options={STATUS_FILTERS.map((f) => ({
                      value: f.value,
                      label: <>{f.label}<span className="text-faint ml-1">{f.value ? nonImplementedDrafts.filter((d) => d.status === f.value).length : nonImplementedDrafts.length}</span></>,
                    }))} />
                </div>
              )}
              {drafts === null ? (
                <div className="py-10 text-center text-sm text-faint">Loading list…</div>
              ) : visibleDrafts.length === 0 ? (
                <div className="py-10 text-center text-sm text-faint">No drafts matching status.</div>
              ) : (
                <>
                <div>
                  {(listExpanded.drafts ? visibleDrafts : visibleDrafts.slice(0, LIST_ROWS)).map((d) => {
                    const meta = GENERATOR_META[d.action_type] || { label: d.action_type };
                    const selected = selectedDraftItem?.id === d.id;
                    return (
                      <button key={d.id} type="button" onClick={() => pickDraft(d)} aria-current={selected ? 'true' : undefined}
                        className={`${rowCls(selected)} px-4 py-3`} style={rowRing(selected)}>
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-fg">{meta.label}</span>
                          <span className="block font-mono text-xs text-faint truncate">{draftTarget(d)}</span>
                        </span>
                        <Badge tone={DRAFT_TONE[d.status] || 'grey'} className="shrink-0">{draftStatusText(d.status)}</Badge>
                      </button>
                    );
                  })}
                </div>
                <ShowAllRow total={visibleDrafts.length} expanded={listExpanded.drafts} onToggle={() => toggleList('drafts')} />
                </>
              )}
            </div>
          </Section>
        )}

        {tab === 'implemented' && (
          <Section tray className="min-w-0 h-full [&>.tray]:h-full [&>.tray>.tray-card]:h-full" title="Shipped" subtitle="Newest first">
            <div className="border-t border-border">
              {drafts === null ? (
                <div className="py-10 text-center text-sm text-faint">Loading history…</div>
              ) : implementedDrafts.length === 0 ? (
                <div className="py-10 text-center text-sm text-faint">Nothing shipped in this range yet.</div>
              ) : (
                <>
                <div>
                  {(listExpanded.implemented ? implementedDrafts : implementedDrafts.slice(0, LIST_ROWS)).map((d) => {
                    const meta = GENERATOR_META[d.action_type] || { label: d.action_type };
                    const selected = selectedDraftItem?.id === d.id;
                    return (
                      <button key={d.id} type="button" onClick={() => pickDraft(d)} aria-current={selected ? 'true' : undefined}
                        className={`${rowCls(selected)} px-4 py-3`} style={rowRing(selected)}>
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-fg">{meta.label}</span>
                          <span className="block font-mono text-xs text-faint truncate">{draftTarget(d)}</span>
                        </span>
                        <Badge tone="green" className="shrink-0">Implemented</Badge>
                        {d.implemented_at && <span className="text-xs text-faint shrink-0">{timeAgo(d.implemented_at)}</span>}
                      </button>
                    );
                  })}
                </div>
                <ShowAllRow total={implementedDrafts.length} expanded={listExpanded.implemented} onToggle={() => toggleList('implemented')} />
                </>
              )}
            </div>
          </Section>
        )}

        {detailsPanel}
      </div>

      {draftModalEl}
      <DraftPanel item={panelItem} siteId={siteId} onClose={() => setPanelItem(null)} onChanged={loadDrafts} />
    </div>
  );
}
