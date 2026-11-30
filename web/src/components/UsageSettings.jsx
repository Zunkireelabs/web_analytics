import { useEffect, useMemo, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { api } from '../api.js';
import Modal from './Modal.jsx';
import Button from './Button.jsx';
import Badge from './Badge.jsx';
import Ring from './UsageRing.jsx';
import { statePill, ringOf, cardRows, formatTokens, monthLabel, emptyNote, parseAllowanceInput, orderProjects, resetNote } from '../lib/usage-view.js';

// Every project's AI usage in one place, for platform admins: pick a project, see how it has used, set its cap, start a fresh count. Writes go through the admin-only
// routes (/platform/usage/...), which audit each change.
const ACTIONS = [
  { value: 'warn', label: 'Warn only (default)', live: true },
  { value: 'pause-blogs', label: 'Pause blogs', live: true },
  { value: 'pause-all', label: 'Pause all AI work', live: true },
];

function Row({ label, value }) {
  return <div className="flex justify-between gap-3 text-[13px]"><span className="text-faint">{label}</span><b className="font-medium text-fg-strong tnum">{value}</b></div>;
}

export default function UsageSettings({ isOpen, onClose, data, startSiteId, onChanged, inline = false }) {
  const projects = useMemo(() => orderProjects(data?.projects), [data]);
  const [selected, setSelected] = useState(null); // a project's key: its id, or 'none' for platform-level calls (a null id would read as "nothing selected")
  const [cap, setCap] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);

  const keyOf = (p) => p.siteId ?? 'none';
  const current = projects.find((p) => keyOf(p) === selected) || null;
  useEffect(() => { if (isOpen && selected == null && projects.length) setSelected(keyOf(projects.find((p) => p.siteId === startSiteId) || projects[0])); }, [isOpen, projects, selected, startSiteId]);
  useEffect(() => { setCap(current?.allowance == null ? '' : Number(current.allowance).toLocaleString('en-US')); setError(''); setNote(''); setConfirmReset(false); }, [current?.siteId, current?.allowance]);

  if (!isOpen && !inline) return null;
  const real = current && current.siteId != null; // "No project" has no allowance to set

  const run = async (fn, done) => {
    setBusy(true); setError(''); setNote('');
    try { await fn(); await onChanged?.(); setNote(done); } catch (e) { setError(e.message || 'That did not save. Try again.'); } finally { setBusy(false); }
  };
  const save = () => {
    const parsed = parseAllowanceInput(cap);
    if (parsed.error) { setError(parsed.error); return; }
    run(() => api.platform.saveUsageLimit(current.siteId, { monthlyTokens: parsed.value, atLimit: 'warn' }), parsed.value == null ? 'Limit removed.' : 'Cap saved.');
  };
  const reset = () => run(() => api.platform.resetUsage(current.siteId), 'Count reset. Earlier usage is kept in the history.').finally(() => setConfirmReset(false));

  const pill = statePill(current);
  const body = (
    <>
      {emptyNote(projects) && <p className="rounded-control bg-primary-tint px-3 py-2 text-[13px] text-text">{emptyNote(projects)}</p>}
      <div className="grid md:grid-cols-[200px_minmax(0,1fr)] gap-4">
        <div role="list" aria-label="Projects" className="space-y-0.5 md:border-r md:border-border-canvas md:pr-3 max-h-[320px] md:max-h-[560px] overflow-y-auto custom-scrollbar">
          {projects.map((p) => {
            const rg = ringOf(p);
            return (
              <button key={keyOf(p)} type="button" aria-current={keyOf(p) === selected} onClick={() => setSelected(keyOf(p))}
                className={`w-full text-left rounded-control px-2.5 py-2 ${keyOf(p) === selected ? 'bg-primary-tint' : 'hover:bg-muted'}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-fg-strong truncate">{p.name}</span>
                  <span className="text-[12px] font-medium tnum" style={{ color: rg.text ? rg.color : 'var(--faint)' }}>{rg.text || (p.siteId == null ? formatTokens(p.used) : 'no limit')}</span>
                </div>
                <div className="relative h-[5px] rounded-full bg-[#ebeae8] mt-1.5">
                  <i className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${rg.percent}%`, background: rg.color }} />
                  {p.expectedPercent != null && <b className="absolute -top-0.5 -bottom-0.5 w-0.5 bg-fg-strong" style={{ left: `${p.expectedPercent}%` }} />}
                </div>
              </button>
            );
          })}
          <p className="px-2.5 pt-2 text-[11.5px] text-faint">Dark tick: where usage should be by today.</p>
        </div>

        {current && (
          <div className="space-y-4 min-w-0">
            <div className="flex items-center gap-2.5">
              <Ring {...ringOf(current)} size={36} />
              <span className="text-[16px] font-semibold text-fg-strong">{current.name}</span>
              {real && <Badge tone={pill.tone}>{pill.label}</Badge>}
            </div>
            <div className="space-y-2">{cardRows(current).map((r) => <Row key={r.label} {...r} />)}
              {current.resetAt && <Row label="Counting since reset" value={`${formatTokens(current.used)} of ${formatTokens(current.monthTotal)} this month`} />}
            </div>

            {current.generators.length > 0 && (
              <div>
                <div className="text-[11px] uppercase tracking-[.06em] text-faint font-semibold mb-1.5">Where it goes</div>
                {current.generators.slice(0, 5).map((g) => (
                  <div key={g.generator} className="grid grid-cols-[110px_1fr_48px] gap-2.5 items-center text-[12.5px] py-0.5">
                    <span className="truncate">{g.generator}</span>
                    <span className="h-[5px] rounded-full bg-[#ebeae8] overflow-hidden"><i className="block h-full rounded-full bg-primary" style={{ width: `${Math.round((g.tokens / current.generators[0].tokens) * 100)}%` }} /></span>
                    <span className="text-right text-faint tnum">{formatTokens(g.tokens)}</span>
                  </div>
                ))}
              </div>
            )}

            {current.providers.length > 0 && (
              <table className="w-full text-[12px] tnum">
                <thead><tr className="text-faint text-[10px] uppercase tracking-[.05em]"><th className="text-left font-semibold pb-1">Provider</th><th className="text-right font-semibold pb-1">Calls</th><th className="text-right font-semibold pb-1">Input</th><th className="text-right font-semibold pb-1">Output</th></tr></thead>
                <tbody>{current.providers.map((p) => (
                  <tr key={p.provider} className="border-t border-border-canvas"><td className="py-1 font-medium">{p.provider}</td><td className="text-right">{p.calls.toLocaleString('en-US')}</td><td className="text-right">{formatTokens(p.input)}</td><td className="text-right">{formatTokens(p.output)}</td></tr>
                ))}</tbody>
              </table>
            )}

            {real ? (
              <>
                <hr className="border-border-canvas" />
                <div className="space-y-1.5">
                  <label htmlFor="usage-cap" className="block text-[13px] font-medium text-fg-strong">Cap (monthly allowance, tokens)</label>
                  <div className="flex gap-2">
                    <input id="usage-cap" value={cap} onChange={(e) => setCap(e.target.value)} disabled={busy} inputMode="numeric" placeholder="No limit"
                      className="flex-1 min-w-0 h-8 rounded-control border border-input bg-white px-2.5 text-[13px]" />
                    <Button variant="primary" write disabled={busy} onClick={save}>Save cap</Button>
                  </div>
                  <span className="block text-[12px] text-faint">Whole tokens, input plus output. Leave empty for no limit. Type 2m for 2,000,000.</span>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="usage-act" className="block text-[13px] font-medium text-fg-strong">When it reaches the cap</label>
                  <select id="usage-act" value="warn" onChange={() => {}} className="block h-8 rounded-control border border-input bg-white px-2 text-[13px]">
                    {ACTIONS.map((a) => <option key={a.value} value={a.value} disabled={!a.live}>{a.label}</option>)}
                  </select>
                  <span className="block text-[12px] text-faint">Warn only just shows the state here and in the sidebar. Pause blogs stops blog work for this project, and Pause all stops every AI call for it, once its usage reaches the cap. Reset the count to resume.</span>
                </div>
                <div className="rounded-control bg-muted px-3.5 py-3 space-y-2">
                  <div className="text-[13px] font-medium text-fg-strong">Reset</div>
                  <p className="text-[12.5px] text-text">{resetNote}</p>
                  {!confirmReset
                    ? <Button write disabled={busy} onClick={() => setConfirmReset(true)} className="!text-[#b42318]">Reset count for {current.name}</Button>
                    : <div className="flex flex-wrap items-center gap-2"><span className="text-[12.5px] text-text">Start a fresh count for {current.name} now?</span>
                        <Button variant="primary" write disabled={busy} onClick={reset}>Yes, reset</Button><Button disabled={busy} onClick={() => setConfirmReset(false)}>Cancel</Button></div>}
                </div>
                {current.updatedBy && <p className="text-[12px] text-faint">Last changed by {current.updatedBy}{current.updatedAt ? ` on ${new Date(current.updatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : ''}.</p>}
              </>
            ) : <p className="text-[12.5px] text-faint">These are platform-level calls that belong to no client, so they have no allowance. They are shown so nothing is hidden.</p>}

            <div aria-live="polite" className="min-h-[18px]">
              {error && <p className="text-[13px] text-[#b42318]">{error}</p>}
              {!error && note && <p className="text-[13px] text-[#1a7f4b]">{note}</p>}
            </div>
          </div>
        )}
      </div>
    </>
  );
  if (inline) return <div className="space-y-4 p-5">{body}</div>;
  return (
    <Modal isOpen onClose={onClose} title="Usage settings" subtitle={`${monthLabel(data?.month)} · counted in Nepal time · admins only`} icon={SlidersHorizontal} maxWidth="max-w-3xl">
      {body}
    </Modal>
  );
}
