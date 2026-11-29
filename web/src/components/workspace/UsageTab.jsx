import { useCallback, useEffect, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { api } from '../../api.js';
import SettingsCard from '../settings/SettingsCard.jsx';
import UsageSettings from '../UsageSettings.jsx';
import { monthLabel } from '../../lib/usage-view.js';

// Settings > Platform > Usage: every project's AI usage, the cap and the reset (platform admins only; the server answers 404 to anyone else).
export default function UsageTab({ siteId }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setData(await api.platform.usage()); setError(''); } catch (e) { setError(e.message || 'Could not load usage.'); }
  }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <SettingsCard icon={SlidersHorizontal} title="AI usage" description={data ? `${monthLabel(data.month)} · counted in Nepal time · admins only` : 'Every project\'s AI usage, its cap and the reset.'}>
      {error && <div className="px-5 py-4 text-[13px]" style={{ color: '#b42318' }} role="alert">{error}</div>}
      {!error && !data && <div className="px-5 py-8"><div className="h-5 bg-muted rounded-control animate-pulse" /></div>}
      {data && <UsageSettings inline isOpen data={data} startSiteId={Number(siteId)} onChanged={load} />}
    </SettingsCard>
  );
}
