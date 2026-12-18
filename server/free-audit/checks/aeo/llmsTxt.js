import { assessLlmsTxtQuality } from '../llmsTxtQuality.js';

export default function llmsTxt({ llmsTxt }) {
  if (llmsTxt.present === null) {
    return {
      id: 'llms-txt',
      title: 'llms.txt',
      category: 'aeo',
      passed: null,
      score: 0,
      maxScore: 0,
      message: 'Could not verify llms.txt.',
      recommendation: 'No action needed.',
    };
  }

  const content = (llmsTxt.content || '').trim();
  const present = llmsTxt.present === true && content.length > 0;

  if (!present) {
    return {
      id: 'llms-txt',
      title: 'llms.txt',
      category: 'aeo',
      passed: null,
      score: 0,
      maxScore: 0,
      message: 'No llms.txt file found.',
      recommendation: 'Optional, not scored: no major AI engine documents reading llms.txt. You can add one as a site guide for tools that do.',
    };
  }

  // Informational only (maxScore 0): no major AI engine documents reading llms.txt.
  const { missing, pass } = assessLlmsTxtQuality(content);

  return {
    id: 'llms-txt',
    title: 'llms.txt',
    category: 'aeo',
    passed: pass,
    score: 0,
    maxScore: 0,
    message: pass
      ? 'llms.txt file found and follows the recommended format (H1 title, sufficient content, includes links).'
      : `llms.txt file found, but is missing: ${missing.join(', ')}.`,
    recommendation: pass
      ? 'No action needed.'
      : 'Follow the llms.txt convention: start with a "# Site Name" H1, a short description, and markdown links to key pages so AI models can efficiently navigate your site.',
  };
};
