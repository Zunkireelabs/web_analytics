// Deterministic quality checks on a translation draft, run by the Quality Gate. Blocking, each with a correction. No model call.
import { canonNumbers } from './claim-grounding-guard.js';
import { splitFrontMatter } from './translate-post.js';

const COMPACT_SCRIPT_RE = /^(ja|jp|zh|ko)\b|japanese|chinese|korean|mandarin|cantonese/i;
const numbersIn = (text) => new Set((canonNumbers(text).match(/\d{2,}/g) || []));
const urlsIn = (text) => new Set([
  ...(String(text).match(/https?:\/\/[^\s)"'<>\]]+/g) || []).map((u) => u.replace(/[.,;:!?]+$/, '')),
  ...[...String(text).matchAll(/\]\(([^)\s]+)[^)]*\)/g)].map((m) => m[1]),
]);
const flat = (text) => String(text || '').replace(/\s+/g, ' ').trim();

export function findTranslationIssues(content) {
  const issues = [];
  const add = (patternId, detail, correction) => issues.push({ path: 'content', patternId, snippet: '', detail, correction, blocking: true });
  // A whole post is compared with its source file. An older whole-post draft kept only a 2,000-character extract, so only emptiness can be judged.
  const source = content?.wholePost ? splitFrontMatter(content.groundingContext).body : String(content?.sourceContent || '');
  const out = String(content?.translatedContent || '');
  const lang = String(content?.targetLanguage || '');
  if (!out.trim()) {
    if (flat(source || content?.sourceContent)) add('translation-empty', 'The translation came back empty.', `Translate the whole text into ${lang}. Do not return an empty result.`);
    return issues;
  }
  if (!flat(source)) return issues;
  if (flat(source).length >= 80 && flat(source).toLowerCase() === flat(out).toLowerCase() && !/^en\b|english/i.test(lang)) {
    add('translation-untranslated', `The "translation" is the source text unchanged; it was never put into ${lang}.`, `Translate the text into ${lang}. Do not return the source text.`);
    return issues;
  }
  const outUrls = urlsIn(out);
  const lostLinks = [...urlsIn(source)].filter((u) => !outUrls.has(u));
  if (lostLinks.length) add('translation-lost-links', `The translation lost ${lostLinks.length} link(s): ${lostLinks.slice(0, 3).join(', ')}`, `Keep every link from the source, with its URL unchanged: ${lostLinks.slice(0, 10).join(', ')}`);
  // shortcut: single digits are not compared (they are routinely written as words); a lost "5" passes.
  const outNumbers = numbersIn(out);
  const lostNumbers = [...numbersIn(source)].filter((n) => !outNumbers.has(n));
  if (lostNumbers.length) add('translation-lost-numbers', `The translation lost or changed ${lostNumbers.length} number(s): ${lostNumbers.slice(0, 5).join(', ')}`, `Keep every number from the source, written in digits and unchanged: ${lostNumbers.slice(0, 10).join(', ')}`);
  if (flat(source).length >= 300) {
    const ratio = flat(out).length / flat(source).length;
    if (ratio < (COMPACT_SCRIPT_RE.test(lang) ? 0.2 : 0.5) || ratio > 2.5) {
      add('translation-length-mismatch', `The translation is ${Math.round(ratio * 100)}% of the length of its source, so text was dropped or added.`, 'Translate the text completely: do not summarise, shorten or add anything.');
    }
  }
  return issues;
}
