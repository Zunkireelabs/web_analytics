import { detectSoft404 } from '../../../agents/lib/soft-404-detect.js';

// Informational only (maxScore 0, so no score changes): shows up in the report ONLY when the audited page looks like a "not found" page that still
// answers 200. A page that looks fine, or that cannot be judged, adds nothing.
export default function soft404({ $, finalUrl }) {
  const { soft404: flagged, signals } = detectSoft404({ html: $.html(), url: finalUrl });
  if (flagged !== true) return [];
  return [{
    id: 'soft-404',
    title: 'Soft 404',
    category: 'seo',
    passed: false,
    score: 0,
    maxScore: 0,
    message: `This page answers 200 but looks like a "not found" page (${signals.join(', ')}).`,
    recommendation: 'Return a real 404 (or 410) status for pages that do not exist, or put real content on this page.',
  }];
}
