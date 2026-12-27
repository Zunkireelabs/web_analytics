// The task sheet saved on a draft (input.taskBrief, keys from server/agents/lib/task-brief.js buildTaskBrief).
const LABELS = {
  rootCause: 'Why', implementation: 'Required change', outcome: 'Expected outcome', acceptance: 'Acceptance criteria',
  validation: 'How it is validated', page: 'Affected page', files: 'Relevant files', evidence: 'Evidence', priority: 'Priority',
  client: 'Client', repo: 'Repository',
};

export default function TaskDetails({ brief }) {
  if (!brief) return null;
  return (
    <details className="rounded-control border border-border bg-white">
      <summary className="px-4 py-3 text-sm font-medium text-fg cursor-pointer">Task details</summary>
      <dl className="px-4 pb-4 text-[13px] space-y-2">
        {Object.entries(LABELS).filter(([k]) => brief[k]).map(([k, label]) => (
          <div key={k}>
            <dt className="font-medium text-fg">{label}</dt>
            <dd className="text-text break-words">{brief[k]}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
