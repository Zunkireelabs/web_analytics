export default function qaContent({ $ }) {
  const headingsText = $('h1, h2, h3, h4').map((i, el) => $(el).text().toLowerCase()).get().join(' | ');

  const questionPatterns = [
    /\bwhat is\b/i,
    /\bhow (does|do|can|to)\b/i,
    /\bwhy (does|do|is|would)\b/i,
    /\bwhen (does|do|is|was)\b/i,
    /\bwhere (does|do|is|was)\b/i,
    /\bwho (is|are|does|do)\b/i,
    /\bwhich (is|are|does|do)\b/i,
    /\bcan (you|I|we)\b/i,
    /\bshould (you|I|we)\b/i,
    /\b(will|would|could|might|shall)\b.*\b(you|I|we|it)\b/i,
  ];

  // Headings only: ordinary body copy ("we will help you", "how to reach us") matches these patterns on any site.
  const totalMatches = questionPatterns.filter((re) => re.test(headingsText)).length;
  const found = totalMatches >= 2;

  let score;
  if (totalMatches >= 3) score = 10;
  else if (totalMatches >= 2) score = 7;
  else if (totalMatches >= 1) score = 3;
  else score = 0;

  return {
    id: 'qa-content',
    title: 'Q&A / Question-Style Content',
    category: 'geo',
    passed: found,
    score,
    maxScore: 10,
    message: totalMatches >= 2
      ? 'Found ' + totalMatches + ' question-style heading patterns — generative engines use these for direct answers.'
      : totalMatches === 1
      ? 'Only 1 question-style heading pattern found — add more Q&A headings.'
      : 'No question-style headings found — generative engines cannot extract direct answers from this page.',
    recommendation: totalMatches >= 2
      ? 'No action needed.'
      : 'Add question-style subheadings (e.g. "What is...", "How does...") and answer them in body content for direct-answer extraction by AI engines.',
  };
};
