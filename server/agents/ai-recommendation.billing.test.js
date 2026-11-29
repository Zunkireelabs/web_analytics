import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBillingError } from './ai-recommendation.js';

test('payment and spend-limit refusals are billing errors', () => {
  for (const m of ['AI citation probe failed on chatgpt: 40200 Payment Required.', 'AI citation probe failed on gemini: HTTP 402',
    '429 Your project has reached its configured enforced spend limit.', 'insufficient_quota', 'Your credit balance is too low']) assert.ok(isBillingError(m), m);
});
test('transient errors are not', () => {
  for (const m of ['HTTP 500', 'ETIMEDOUT', '429 Rate limit reached for requests', '', null]) assert.ok(!isBillingError(m), String(m));
});
