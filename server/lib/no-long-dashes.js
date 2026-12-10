// Text SuperRank writes onto a client's site never carries long dashes (the em dash and the en dash): they read as machine-written. The model is told not to use them,
// and any that still come back are replaced here, so no generator has to remember it. Applied to the raw model reply (a long dash only ever appears inside a JSON
// string, never as JSON syntax, so the reply stays valid).
// shortcut: " — " becomes a comma, which reads right for the usual aside ("a tool — the SaaS model — hands you" -> "a tool, the SaaS model, hands you"); a dash that
// stood for a colon or a full stop comes out as a comma too. Upgrade only if a client wants cleverer rewriting.

export const NO_LONG_DASHES_RULE = 'Never use the long dash characters (the em dash "—" or the en dash "–") anywhere in the text you write. Use a comma, a colon, a full stop or brackets instead, and a plain hyphen for ranges and compound words.'
  + ' Write like a person who knows the subject, not like a machine. Plain, specific sentences; vary their length, with some short ones. Say the concrete thing (a number, a name, a real example) instead of a general claim.'
  + ' Do not use stock AI phrases or openings: "in today\'s fast-paced world", "in the ever-evolving landscape", "it\'s important to note", "delve", "unlock", "unleash", "elevate", "seamless", "robust", "game-changer", "navigate the complexities", "look no further", "in conclusion", "whether you are X or Y".'
  + ' Do not use the "it is not just X, it is Y" pattern, do not open or close with a summary of what you just said, do not stack three-item lists in every paragraph, and do not put a bold label before every bullet. Use contractions where a person would. Do not add exclamation marks.';

export function stripLongDashes(text) {
  if (typeof text !== 'string' || !/[–—]/.test(text)) return text;
  return text
    .replace(/\s*[–—]\s*(?=[–—])/g, '')                     // a run of dashes is one
    .replace(/(\d)\s*[–—]\s*(?=\d)/g, '$1-')                           // 2020–2024, 3 – 5
    .replace(/(?<=[\w)"'”])[ \t]*[–—][ \t]*(?=[\w("'“])/g, ', ') // word — word, word—word
    .replace(/[ \t]*[–—][ \t]*/g, ' ');                                // any left (start or end of a line, before punctuation)
}
