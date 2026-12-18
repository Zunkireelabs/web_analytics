// One place that decides what a stored report recipient may look like. nodemailer accepts anything (a comma list, stray spaces, "Name <x>"),
// so a typo used to be stored as typed and only failed at send time. Accepts one or more plain addresses separated by commas or semicolons;
// stores them trimmed, lower-cased and joined by ", ". Empty / null clears the recipient (null), which falls back to the global address.
const ADDRESS = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

export function parseRecipients(value) {
  if (value == null) return { ok: true, value: null };
  const parts = String(value).split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return { ok: true, value: null };
  const bad = parts.find((p) => !ADDRESS.test(p));
  if (bad) return { ok: false, error: `"${bad}" is not a valid email address.` };
  return { ok: true, value: [...new Set(parts.map((p) => p.toLowerCase()))].join(', ') };
}
