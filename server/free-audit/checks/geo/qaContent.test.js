import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import qaContent from './qaContent.js';

const run = (html) => qaContent({ $: cheerio.load(html) });

test('a page with question headings scores above 0 (the patterns once held a literal backspace byte instead of \\b)', () => {
  const r = run('<h2>What is local SEO?</h2><h2>How does it work?</h2><p>Why is it useful? When is it needed?</p>');
  assert.ok(r.score > 0 && r.passed);
});

test('a page with no questions scores 0', () => {
  assert.equal(run('<h1>Our services</h1><p>Contact us today.</p>').score, 0);
});
