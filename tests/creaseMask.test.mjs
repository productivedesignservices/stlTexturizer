// A textured face beside a masked one on a sharp edge must not leave the edge
// out of step with its neighbours (falloff, soft mask).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { applyDisplacement } from '../js/displacement.js';

// Heights along the top face from its masked edge x = 0, beside a masked side wall.
function heights(over, mask) {
  const pos = [], nrm = [], masked = [];
  const quad = (p, n, m) => {
    for (const i of [0, 1, 2, 0, 2, 3]) { pos.push(...p[i]); nrm.push(...n); masked.push(m); }
  };
  for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) {
    quad([[x, y, 0], [x + 1, y, 0], [x + 1, y + 1, 0], [x, y + 1, 0]], [0, 0, 1], 0);
    quad([[0, y, x - 8], [0, y, x - 7], [0, y + 1, x - 7], [0, y + 1, x - 8]], [-1, 0, 0], 1);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrm), 3));
  geo.setAttribute(mask, new THREE.BufferAttribute(new Float32Array(masked), 1));
  const out = applyDisplacement(geo, { data: new Uint8ClampedArray(16).fill(255) }, 2, 2,
    { mappingMode: 0, scaleU: 1, scaleV: 1, offsetU: 0, offsetV: 0, rotation: 0, amplitude: 1, ...over },
    { min: { x: 0, y: 0, z: -8 }, max: { x: 8, y: 8, z: 0 }, size: { x: 8, y: 8, z: 8 }, center: { x: 4, y: 4, z: -4 } })
    .attributes.position;
  const h = [];
  for (let i = 0; i < nrm.length; i += 3) {
    if (nrm[i + 2] === 1 && pos[i + 1] === 4) h[pos[i]] = out.getZ(i / 3);
  }
  return h;
}

test('falloff ramps from the crease without a dip', () => {
  const h = heights({ boundaryFalloff: 3 }, 'excludeWeight');
  assert.equal(h[0], 0);
  for (let x = 1; x <= 4; x++) assert.ok(h[x] >= h[x - 1], `dip at ${x}: ${h}`);
});

test('soft mask on the other face leaves the textured edge at full height', () => {
  const h = heights({}, 'softExclude');
  assert.ok(h[0] > 0.99, `edge ${h[0]}`);
});
