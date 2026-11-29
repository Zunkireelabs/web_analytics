import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { SlidersHorizontal, ChevronRight, ChevronUp } from 'lucide-react';
import { api } from '../api.js';
import Ring from './UsageRing.jsx';
import { ringOf, formatTokens, monthLabel, orderProjects, usageByProvider } from '../lib/usage-view.js';

// AI usage at the foot of the sidebar (platform admins only; the server answers 404 to anyone else). One slim row; clicking it opens a card above it with every project's
// usage this month and a "Usage settings" row, which goes into Settings > Platform > Usage, where each project's cap is set and reset.
export default function UsageCard({ siteId }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  const load = useCallback(async () => {
    try { setData(await api.platform.usage()); setError(''); } catch (e) { setError(e.message || 'Could not load usage.'); }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!open) return undefined;
    load();
    const away = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open, load]);

  const mine = data?.projects?.find((p) => p.siteId === Number(siteId)) || null;
  const projects = orderProjects(data?.projects).filter((p) => p.used > 0);
  const byAi = usageByProvider(data?.projects);
  const ring = ringOf(mine);
  const card = { boxShadow: '0 0 0 1px var(--border-canvas)' };

  return (
    <div className="relative pb-2" ref={ref}>
      {open && (
        <div role="dialog" aria-label="AI usage" className="absolute left-0 right-0 bottom-full mb-1.5 z-50 bg-white rounded-card p-2 space-y-2"
          style={{ boxShadow: '0 0 0 1px rgba(0,0,0,.06), 0 20px 40px -12px rgba(0,0,0,.18)' }}>
          <div className="rounded-card bg-white p-3.5 space-y-3" style={card}>
            <div className="flex items-center gap-2.5">
              <span className="text-[14px] font-medium text-fg-strong">AI usage</span>
              <span className="text-[12px] text-faint">{data ? monthLabel(data.month) : ''}</span>
            </div>
            {!data ? <p className="text-[13px] text-faint">{error || 'Loading…'}</p> : (
              <>
                <div>
                  <div className="text-[11px] uppercase tracking-[.08em] text-faint-2 font-medium mb-1.5">By AI</div>
                  {byAi.length ? byAi.map((a) => (
                    <div key={a.provider} className="flex justify-between gap-3 text-[13px] py-0.5">
                      <span className="text-fg-strong">{a.label}</span>
                      <span className="text-faint tnum">{formatTokens(a.tokens)} tokens · {a.calls.toLocaleString('en-US')} calls</span>
                    </div>
                  )) : <p className="text-[13px] text-faint">No usage recorded yet.</p>}
                </div>
                <div className="border-t border-border-canvas pt-3">
                  <div className="text-[11px] uppercase tracking-[.08em] text-faint-2 font-medium mb-1.5">By project</div>
                  {projects.length ? (
                    <div className="space-y-2.5 max-h-[220px] overflow-y-auto custom-scrollbar">
                      {projects.map((p) => {
                        const rg = ringOf(p);
                        return (
                          <div key={p.siteId ?? 'none'}>
                            <div className="flex items-center justify-between gap-2 text-[13px]">
                              <span className="font-medium text-fg-strong truncate">{p.name}</span>
                              <span className="text-faint tnum shrink-0">{formatTokens(p.used)}{p.allowance != null ? ` / ${formatTokens(p.allowance)}` : ''}</span>
                            </div>
                            <div className="h-[5px] rounded-full bg-[#ebeae8] mt-1 overflow-hidden"><i className="block h-full rounded-full" style={{ width: `${rg.percent}%`, background: rg.color }} /></div>
                          </div>
                        );
                      })}
                    </div>
                  ) : <p className="text-[13px] text-faint">No project has used AI yet.</p>}
                </div>
              </>
            )}
          </div>
          <Link to="/account?scope=platform&tab=usage" onClick={() => setOpen(false)}
            className="flex items-center gap-3 px-3 py-2 rounded-control text-[13px] font-medium text-fg hover:bg-muted">
            <SlidersHorizontal size={16} className="text-text" aria-hidden />
            Usage settings
            <ChevronRight size={14} className="ml-auto text-faint-2" aria-hidden />
          </Link>
        </div>
      )}
      <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-control bg-white text-left hover:bg-[#fafafa]" style={card}>
        <Ring {...ring} size={26} />
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium text-fg-strong leading-tight">AI usage</span>
          <span className="block text-[11px] text-faint leading-tight truncate">
            {mine ? `${formatTokens(mine.used)} tokens this month` : (error || (data ? 'Nothing recorded yet' : 'Loading…'))}
          </span>
        </span>
        <ChevronUp size={14} className={`text-faint-2 shrink-0 transition-transform ${open ? '' : 'rotate-180'}`} aria-hidden />
      </button>
    </div>
  );
}
