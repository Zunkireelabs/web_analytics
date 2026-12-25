// Does a post state facts from outside the client's own business (a fee, a rate, a date, a test score, a visa rule, a big statistic)? Those need an official source;
// general advice and the client's own services do not. Doubtful cases count as facts. Pure.
// KEEP IN STEP with the same function in admizz-web-dev/scripts/validate-content.mjs: that build refuses what this lets through if the two differ.
const MONTH = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
const COUNT = '(?:\\d+(?:\\.\\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|eighteen)';
const FACTS = [
  /[£$€₹]\s?\d|\b(?:NPR|INR|USD|GBP|AUD|CAD|NZD|EUR|CHF|Rs\.?)\s?\d/i,
  /\d\s?(?:%|percent\b|per cent\b)/i,
  new RegExp(`\\b${MONTH} \\d{1,4}\\b|\\b\\d{1,2} ${MONTH}\\b`),
  new RegExp(`\\b${COUNT}(?:[ -]?(?:to|or|-|–) ?${COUNT})?[ -](?:hours?|days?|weeks?|months?|years?|bands?|points?)\\b`, 'i'),
  /\b(?:IELTS|TOEFL|PTE|GRE|GMAT|SAT|TOPIK|GPA)\b[^.]{0,25}\d/,
  /\brank(?:s|ed|ing|ings)?\b[^.]{0,40}\d/i,
];
const RULE_TOPIC = /\b(?:visas?|permits?|NOC|No Objection|immigration|embassy|work rules|sponsorship)\b/i;
const RULE_WORD = /\b(?:must|requires?|required|needs?|needed|eligible|eligibility|allowed|mandatory|refus\w+|issue[sd]?)\b/i;
const BIG_NUMBER = /\b\d{1,3}(?:,\d{3})+\b/;

export function statesOutsideFacts(text, brand = '') {
  const plain = String(text || '').replace(/\]\([^)]*\)/g, ']').replace(/https?:\/\/\S+/g, '').replace(/[*_[\]]/g, '');
  const own = new RegExp(`\\b(?:we|our${brand ? `|${brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` : ''})\\b`, 'i');
  return plain.split(/(?<=[.!?])\s+|\n+/).some((s) => FACTS.some((re) => re.test(s)) || (RULE_TOPIC.test(s) && RULE_WORD.test(s)) || (BIG_NUMBER.test(s) && !own.test(s)));
}

/** The text a reader sees of a generated post. */
export const postText = (c) => [c?.quickAnswer, ...(c?.sections || []).map((s) => s?.body), ...(c?.faqItems || []).map((f) => f?.answer)].filter(Boolean).join('\n');
