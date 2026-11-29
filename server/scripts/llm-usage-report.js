// AI usage per project and provider since the start of this month (or --since YYYY-MM-DD). Read-only.
// Counts only calls recorded since migration 278 shipped: nothing earlier was measured per project.
//
//   node server/scripts/llm-usage-report.js [--since 2026-11-29]
import 'dotenv/config';
import { pool } from '../db.js';
import { usageSummary } from '../store/llm-usage.js';

const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : null; };
const n = (v) => Number(v || 0).toLocaleString('en-US');

try {
  const rows = await usageSummary({ since: arg('--since') });
  if (!rows.length) console.log('No usage recorded in this period yet.');
  for (const r of rows) {
    const cost = r.cost_usd == null ? 'cost unknown' : `$${Number(r.cost_usd).toFixed(4)}${r.calls_without_cost ? ` (+${r.calls_without_cost} call(s) without a price)` : ''}`;
    console.log(`${(r.project || '(no project)').padEnd(22)} ${r.provider.padEnd(14)} ${String(r.calls).padStart(6)} calls  in ${n(r.input_tokens).padStart(11)}  out ${n(r.output_tokens).padStart(10)}  ${cost}`);
  }
} finally { await pool.end(); }
