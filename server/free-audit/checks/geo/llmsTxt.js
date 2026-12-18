export default function llmsTxt({ llmsTxt, robotsTxt }) {
  const hasLlmsTxt = llmsTxt?.present === true && (llmsTxt.content || "").trim().length > 0;
  const robotsAllowsAi = robotsTxt?.present !== true || robotsTxt?.blocksAll !== true;

  const hasBoth = hasLlmsTxt && robotsAllowsAi;

  return {
    id: "llms-txt",
    title: "llms.txt & AI Crawler Access",
    category: "geo",
    // Informational: no major AI engine documents reading llms.txt, and "robots.txt does not block" is the default state.
    passed: null,
    score: 0,
    maxScore: 0,
    message: hasBoth
      ? "llms.txt present and robots.txt allows AI crawlers — generative engines can discover and cite your content."
      : hasLlmsTxt
      ? "llms.txt found but robots.txt may block AI crawlers — check your robots.txt disallow rules."
      : robotsAllowsAi
      ? "robots.txt allows AI crawlers but no llms.txt found (optional, not scored)."
      : "No llms.txt found and robots.txt may block AI crawlers.",
    recommendation: hasBoth
      ? "No action needed."
      : "Optional: add an llms.txt file, and ensure robots.txt does not disallow AI crawlers (OAI-SearchBot, Claude-SearchBot, PerplexityBot).",
  };
};
