import { test } from 'node:test';
import assert from 'node:assert/strict';
import { _test } from '../js/personal.js';

const ring = (cx, cy, r, z, n) => Array.from({ length: n }, (_, i) => {
  const th = i / n * 2 * Math.PI;
  return [cx + r * Math.cos(th), cy + r * Math.sin(th), z];
}).flat();

test('fitAxis finds the rim centre despite a tab', () => {
  const tab = Array.from({ length: 6 }, (_, i) => [40 + i * 2, i, 0]).flat();
  const pos = new Float32Array([...ring(3, -2, 20, 0, 180), ...ring(3, -2, 25, 10, 180), ...tab]);
  const c = _test.fitAxis(pos, 0, 10);
  assert.ok(Math.hypot(c.x - 3, c.y + 2) < 1e-3, JSON.stringify(c));
});

test('fitAxis gives up on too few rim points', () => {
  assert.equal(_test.fitAxis(new Float32Array(ring(0, 0, 20, 0, 12)), 0, 10), null);
});
