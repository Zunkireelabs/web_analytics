// A ratchet, not a cleanup: url_file_map may be written by the code paths below and no new ones. A new writer must use db.js writeUrlFileMapAudited
// (row-locked, says who and why, every revision kept per migration 287). Moving an old writer onto it is welcome: delete it from this list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = join(fileURLToPath(new URL('..', import.meta.url)));
const KNOWN = ['db.js', 'design-agent/lib/design-review-db.js', 'design-agent/lib/design-review-store.js', 'lib/self-repair/auto-remedies.js'];
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? (f === 'node_modules' || f === 'scripts' ? [] : walk(p)) : [p]; });

test('no new direct writer of sites.url_file_map', () => {
  const found = walk(SERVER)
    .filter((p) => p.endsWith('.js') && !/\.test\.js$/.test(p))
    .filter((p) => /UPDATE\s+sites\s+SET[^;]*?url_file_map\s*=/i.test(readFileSync(p, 'utf8')))
    .map((p) => relative(SERVER, p)).sort();
  assert.deepEqual(found, KNOWN, 'url_file_map has a new direct writer: use writeUrlFileMapAudited (server/db.js) instead');
});
