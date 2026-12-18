import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import { aeoChecks, geoChecks, agenticChecks } from './checks/index.js';
import { scoreAll } from './scoring.js';
import structuredDataRich from './checks/aeo/structuredDataRich.js';
import aiCrawlerAccess from './checks/aeo/aiCrawlerAccess.js';

const page = (html, extra = {}) => ({
  $: cheerio.load(html), html, finalUrl: 'https://example.com/',
  robotsTxt: { present: true, content: 'User-agent: *\nAllow: /' },
  llmsTxt: { present: false }, ...extra,
});
const run = (checks, data) => checks.map((c) => c(data));
const robots = (content) => ({ robotsTxt: { present: true, content } });

test('boilerplate alone earns no GEO points', () => {
  const weak = page(`<head><meta name="author" content="admin"></head>
    <header><a href="https://partner-one.test/">p</a></header>
    <div class="operating-hours">9-5</div>
    <p>We will help you. Our company and team offer a service. How to reach us: call.</p>
    <footer><a href="https://facebook.com/x">f</a><a href="https://instagram.com/x">i</a><a href="https://vendor.test/">v</a></footer>`);
  assert.equal(scoreAll(run(geoChecks, weak)).geo.score, 0);
});

test('real evidence still scores', () => {
  const strong = page(`<script type="application/ld+json">{"@type":"Organization","name":"Acme","author":{"name":"Ann"},"dateModified":"2026-01-01"}</script>
    <h2>What is it?</h2><h2>How does it work?</h2><h2>Why is it useful?</h2>
    <p>Our company service, per <a href="https://a.test/">a</a>, <a href="https://b.test/">b</a> and <a href="https://c.test/">c</a>.</p>`);
  const by = Object.fromEntries(run(geoChecks, strong).map((c) => [c.id, c.score]));
  assert.equal(by['external-citations'], 10);
  assert.equal(by['qa-content'], 10);
  assert.equal(by['entity-mentions'], 10);
});

test('llms.txt never moves a score, present or absent', () => {
  for (const llmsTxt of [{ present: false }, { present: true, content: '# Site\n\nA long enough description of this site and what it does.\n\n- [Home](https://example.com/)' }]) {
    const checks = run([...aeoChecks, ...geoChecks, ...agenticChecks], page('<p>x</p>', { llmsTxt, render: null }))
      .filter((c) => c.id.startsWith('llms-txt'));
    assert.equal(checks.length, 3);
    assert.ok(checks.every((c) => c.maxScore === 0));
  }
});

test('FAQPage / HowTo schema is informational', () => {
  const faq = structuredDataRich(page('<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Q","acceptedAnswer":{"@type":"Answer","text":"A"}}]}</script>'));
  assert.equal(faq.maxScore, 0);
  assert.match(faq.message, /Not scored/);
});

test('crawler access: blocking training-only bots is not flagged, blocking OAI-SearchBot is', () => {
  const training = aiCrawlerAccess(robots(['GPTBot', 'CCBot', 'Bytespider'].map((b) => `User-agent: ${b}\nDisallow: /`).join('\n\n')));
  assert.equal(training.passed, true);
  assert.equal(training.maxScore, 0);
  const search = aiCrawlerAccess(robots('User-agent: OAI-SearchBot\nDisallow: /'));
  assert.equal(search.passed, false);
  assert.equal(search.maxScore, 5);
  assert.equal(search.score, 0);
});
