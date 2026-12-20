import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GitHub refuses a workflow whose `script: |` holds ${{ }} expressions and is too long ("Exceeded max expression length 21000"); the deploy then fails in 0s (2026-12-20).
// It failed at ~19.7k raw chars, so keep a margin. Trim comments in the .env heredoc first.
for (const f of ['deploy.yml', 'deploy-staging.yml']) {
  test(`${f} ssh script stays under the expression limit`, () => {
    const lines = readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), 'utf8').split('\n');
    const i = lines.findIndex((l) => l.trim() === 'script: |');
    if (i < 0) return;
    const ind = lines[i + 1].length - lines[i + 1].trimStart().length;
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].length - lines[j].trimStart().length >= ind)) j++;
    const size = lines.slice(i + 1, j).map((l) => l.slice(ind)).join('\n').length;
    assert.ok(size < 19000, `${f} script is ${size} chars; limit is about 19500`);
  });
}
