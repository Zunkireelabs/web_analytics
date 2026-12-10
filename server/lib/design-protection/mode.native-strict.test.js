import { test } from 'node:test';
import assert from 'node:assert/strict';
import { designNativeStrict } from './mode.js';

test('off by default, for every site', () => { assert.equal(designNativeStrict({}), false); assert.equal(designNativeStrict({}, 8864), false); });
test('the all-sites switch turns it on everywhere, with or without a site', () => {
  for (const v of ['on', '1', 'true', 'TRUE']) { assert.equal(designNativeStrict({ DESIGN_NATIVE_STRICT: v }), true); assert.equal(designNativeStrict({ DESIGN_NATIVE_STRICT: v }, 1), true); }
});
test('the site list turns it on for those sites only, and a call with no site never gets it', () => {
  const env = { DESIGN_NATIVE_STRICT_SITES: '8864, 8862' };
  assert.equal(designNativeStrict(env, 8864), true); assert.equal(designNativeStrict(env, '8862'), true);
  assert.equal(designNativeStrict(env, 8874), false); assert.equal(designNativeStrict(env, 1), false);
  assert.equal(designNativeStrict(env), false); assert.equal(designNativeStrict(env, null), false);
});
test('an empty or junk list changes nothing', () => { assert.equal(designNativeStrict({ DESIGN_NATIVE_STRICT_SITES: '' }, 1), false); assert.equal(designNativeStrict({ DESIGN_NATIVE_STRICT_SITES: ' , ,' }, 1), false); });
