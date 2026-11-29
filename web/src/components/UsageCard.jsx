import { useCallback, useEffect, useState } from 'react';
import { SlidersHorizontal, ChevronRight } from 'lucide-react';
import { api } from '../api.js';
import Badge from './Badge.jsx';
import UsageSettings from './UsageSettings.jsx';
import Ring from './UsageRing.jsx';
import { statePill, ringOf, cardRows } from '../lib/usage-view.js';

// The quiet AI-usage card at the foot of the sidebar (platform admins only; the parent renders it only for them, and the server answers 404 to anyone else).
// Two soft cards and one real button: this project's usage, the project, and "Usage settings", which opens every project's usage with the cap and reset.
export default function UsageCard({ siteId, siteName }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try { setData(await api.platform.usage()); setError(''); } catch (e) { setError(e.message || 'Could not load usage.'); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const mine = data?.projects?.find((p) => p.siteId === Number(siteId)) || null;
  const pill = statePill(mine);
  const ring = ringOf(mine);

  return (
    <div className="space-y-2 pb-2">
      <div className="rounded-card bg-white p-3.5 space-y-2.5" style={{ boxShadow: '0 0 0 1px var(--border-canvas)' }}>
        <div className="flex items-center gap-2.5">
          <Ring {...ring} />
          <span className="text-[14px] font-medium text-fg-strong">AI usage</span>
          {mine && <Badge tone={pill.tone}>{pill.label}</Badge>}
        </div>
        {mine ? cardRows(mine).map((r) => (
          <div key={r.label} className="flex justify-between gap-3 text-[13px]">
            <span className="text-faint">{r.label}</span><b className="font-medium text-fg-strong tnum">{r.value}</b>
          </div>
        )) : <p className="text-[13px] text-faint">{error || (data ? 'No usage recorded for this project yet.' : 'Loading…')}</p>}
      </div>

      <div className="rounded-card bg-white p-3.5" style={{ boxShadow: '0 0 0 1px var(--border-canvas)' }}>
        <div className="text-[11px] uppercase tracking-[.08em] text-faint-2 font-medium">Project</div>
        <div className="text-[15px] font-medium text-fg-strong">{siteName || 'Project'}</div>
        <div className="text-[13px] text-faint">Allowance set by admin</div>
      </div>

      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}
        className="w-full flex items-center gap-3 px-3 py-2 rounded-control bg-white text-[13px] font-medium text-fg hover:bg-[#fafafa]"
        style={{ boxShadow: '0 0 0 1px rgba(0,0,0,.06), 0 1px 2px rgba(0,0,0,.04)' }}>
        <SlidersHorizontal size={16} className="text-text" aria-hidden />
        Usage settings
        <ChevronRight size={14} className="ml-auto text-faint-2" aria-hidden />
      </button>

      <UsageSettings isOpen={open} onClose={() => setOpen(false)} data={data} startSiteId={Number(siteId)} onChanged={load} />
    </div>
  );
}
