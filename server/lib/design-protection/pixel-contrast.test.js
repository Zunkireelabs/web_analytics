import { test } from 'node:test';
import assert from 'node:assert/strict';
import { worstContrast } from './pixel-contrast.js';

const px = (...rgb) => rgb.flatMap((c) => [...c, 255]);
test('worstContrast: white text over a dark gradient is readable, over a light patch it is not, and the WORST pixel decides', () => {
  assert.ok(worstContrast([255, 255, 255], px([20, 24, 60], [10, 20, 70])) > 10);
  assert.ok(worstContrast([255, 255, 255], px([240, 240, 240])) < 1.5);
  assert.ok(worstContrast([255, 255, 255], px([20, 24, 60], [240, 240, 240])) < 1.5, 'one light pixel is enough');
  assert.equal(worstContrast([255, 255, 255], []), null);
  assert.equal(worstContrast([255, 255, 255], [1, 2, 3, 0]), null, 'fully transparent pixels carry no information');
});
test('worstContrast: a translucent text colour is composited over each pixel', () => {
  assert.ok(worstContrast([255, 255, 255, 0.1], px([0, 0, 0])) < 1.5);
  assert.ok(worstContrast([255, 255, 255, 1], px([0, 0, 0])) > 20);
});
