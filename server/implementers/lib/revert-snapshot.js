import { getFileContent, getBranchSha, createBranch, commitFilesAtomic } from '../../github/client.js';
import { baseBranch } from './github-ops.js';
import { validateWriteScope } from './write-scope-gate.js';
import { safeMessage } from '../../lib/errors.js';

// The inverse of one draft's change to one file, given the file as it is now. { content } to write (null = delete the file),
// { unchanged } when it is already reverted, { conflict } when later edits make a clean inverse impossible.
export function invertFile(current, { before, after }) {
  if (current === before) return { unchanged: true };
  if (current === after) return { content: before };
  if (current == null || before == null || after == null) return { conflict: true };

  // The file moved on since the draft (usually another draft in the same batch). Undo only the lines this draft changed,
  // and only if they are still there, exactly once, with their neighbouring lines.
  // shortcut: one contiguous region per file, a draft with several separated edits is refused once the file has moved on; use a real 3-way merge if that is common.
  const b = before.split('\n'), a = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const from = Math.max(0, head - 1), ctxTail = Math.min(tail, 1);
  const find = `\n${a.slice(from, a.length - tail + ctxTail).join('\n')}\n`;
  const put = `\n${b.slice(from, b.length - tail + ctxTail).join('\n')}\n`;
  const hay = `\n${current}\n`;
  const at = hay.indexOf(find);
  if (at === -1 || hay.indexOf(find, at + 1) !== -1) return { conflict: true };
  return { content: (hay.slice(0, at) + put + hay.slice(at + find.length)).slice(1, -1) };
}

// Pushes the inverse of a draft's recorded change to its own branch, for a person to review as a PR. All files or none.
// Deliberately not through pushDraftBranch: its section-preservation and design gates exist to stop content disappearing,
// and removing what the draft added is exactly what a revert is.
export async function pushRevertBranch(site, draft, gh = { getFileContent, getBranchSha, createBranch, commitFilesAtomic }) {
  const base = draft.pr_base_branch || baseBranch(site);
  const branchName = `action-center/${draft.action_type}-${draft.id}-rollback`;
  try {
    const baseSha = await gh.getBranchSha(site, base);
    const files = [], conflicts = [];
    for (const snap of draft.rollback_snapshot.files) {
      const current = (await gh.getFileContent(site, snap.path, base))?.content ?? null;
      const inv = invertFile(current, snap);
      if (inv.conflict) conflicts.push(snap.path);
      else if (!inv.unchanged) files.push(inv.content == null ? { path: snap.path, delete: true } : { path: snap.path, content: inv.content });
    }
    if (conflicts.length) {
      return { ok: false, reason: 'revert-conflict', error: `These files were changed again after this draft, so its change cannot be undone cleanly: ${conflicts.join(', ')}. Nothing was pushed; revert it by hand.` };
    }
    if (!files.length) return { ok: false, reason: 'nothing-to-revert', error: `This draft's change is not on ${base}, so there is nothing to revert.` };
    const scope = validateWriteScope(site, files);
    if (!scope.ok) return scope;
    await gh.createBranch(site, branchName, baseSha);
    await gh.commitFilesAtomic(site, branchName, files, `Action Center: revert ${draft.action_type} draft #${draft.id}`);
    return { ok: true, branchName, base };
  } catch (err) {
    const { message, id } = safeMessage('revert-snapshot.pushRevertBranch', err, 'This revert could not be prepared right now — our team has been notified.');
    return { ok: false, reason: 'github-error', error: `${message} (ref: ${id})` };
  }
}
