import Badge from '../Badge.jsx';
import Card from './Card.jsx';

const STAGE_BADGE = {
  fixed: <Badge tone="green">Fixed</Badge>,
  fixing: <Badge tone="amber">Fix in progress</Badge>,
  'needs-ok': <Badge tone="red">Waiting for your OK</Badge>,
  'not-fixed': <Badge tone="red">Not fixed</Badge>,
  found: <Badge tone="amber">Waiting its turn</Badge>,
};

export default function FoundCard({ found, loading }) {
  const fixed = (found || []).filter((f) => f.stage === 'fixed').length;
  return (
    <Card
      title="Found by the Analyst" subtitle={found?.length ? `${fixed} of ${found.length} fixed` : 'What it found, and what happened to each'}
      loading={loading} empty={!loading && !found?.length ? 'Nothing found yet.' : null} maxHeight={420}
    >
      {(found || []).map((f) => (
        <div key={f.id} className="px-4 py-3 border-t border-border first:border-t-0 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-fg">{f.title}</div>
            <div className="text-xs text-faint mt-0.5 break-words">{f.where}</div>
            {f.reason && <div className="text-xs text-text mt-1">{f.reason}</div>}
          </div>
          <div className="shrink-0 text-right">
            {STAGE_BADGE[f.stage]}
            <div className="text-[11px] text-faint mt-0.5">{new Date(f.at).toLocaleDateString()}</div>
          </div>
        </div>
      ))}
    </Card>
  );
}
