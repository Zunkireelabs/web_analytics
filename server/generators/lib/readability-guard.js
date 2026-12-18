// Readability of long-form English prose, reported by the Quality Gate and never blocking: a person decides at review. No model call.
const LONG_FORM_GENERATOR_IDS = new Set(['blog-outline', 'landing-page', 'direct-answer', 'expand-content', 'refresh-content']);
const MIN_WORDS = 120;
const MAX_AVG_SENTENCE_WORDS = 28;
const MAX_PARAGRAPH_WORDS = 180;

export function findReadabilityIssues(generatorId, content) {
  if (!LONG_FORM_GENERATOR_IDS.has(generatorId)) return [];
  const bodies = [...(content?.sections || []), ...(content?.supportingSections || [])].map((s) => String(s?.body || ''));
  // Lists, tables and markup are not sentences.
  const paragraphs = bodies.join('\n\n').split(/\n[ \t]*\n/).map((p) => p.trim())
    .filter((p) => p && !/^([-+*|#<]|\d+\.\s)/.test(p))
    .map((p) => p.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, ' '));
  const count = (t) => t.split(/\s+/).filter(Boolean).length;
  const words = paragraphs.reduce((n, p) => n + count(p), 0);
  if (words < MIN_WORDS) return [];
  const issues = [];
  const add = (patternId, detail) => issues.push({ path: 'content', patternId, snippet: '', detail, blocking: false });
  const sentences = paragraphs.flatMap((p) => p.split(/(?<=[.!?।。])\s+/)).filter((s) => s.trim()).length;
  const avg = Math.round(words / sentences);
  if (avg > MAX_AVG_SENTENCE_WORDS) add('readability-long-sentences', `Sentences average ${avg} words (aim for ${MAX_AVG_SENTENCE_WORDS} or fewer), which is hard to read.`);
  const longest = Math.max(...paragraphs.map(count));
  if (longest > MAX_PARAGRAPH_WORDS) add('readability-long-paragraph', `One paragraph runs to ${longest} words (aim for ${MAX_PARAGRAPH_WORDS} or fewer); split it.`);
  return issues;
}
