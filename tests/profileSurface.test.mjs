import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildProfile, sampleProfileSurface } from '../js/profileV.js';

test('sampleProfileSurface finds the same nearest point as a full search', () => {
  const prof = buildProfile(new THREE.TorusGeometry(20, 6, 24, 48), new THREE.Vector3());
  const { sPos, sTris, sDist } = prof;
  const at = (i) => new THREE.Vector3().fromArray(sPos, i * 3);
  let seed = 1;
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647 - 0.5;
  const p = new THREE.Vector3(), q = new THREE.Vector3(), w = new THREE.Vector3(), tri = new THREE.Triangle();
  for (let n = 0; n < 400; n++) {
    p.set(rnd() * 70, rnd() * 70, rnd() * 30);
    let best = Infinity, want = 0;
    for (let t = 0; t < sTris.length; t += 3) {
      const [a, b, c] = sTris.subarray(t, t + 3);
      tri.set(at(a), at(b), at(c)).closestPointToPoint(p, q);
      const d = q.distanceToSquared(p);
      if (d < best) { best = d; tri.getBarycoord(q, w); want = sDist[a] * w.x + sDist[b] * w.y + sDist[c] * w.z; }
    }
    const got = sampleProfileSurface(prof, p.x, p.y, p.z);
    assert.ok(Math.abs(got - want) < 1e-3, `${p.toArray()}: ${got} != ${want}`);
  }
});

test('sampleProfileSurface gives the height up an open cylinder wall', () => {
  const geo = new THREE.CylinderGeometry(20, 20, 40, 64, 8, true).rotateX(Math.PI / 2);
  const prof = buildProfile(geo, new THREE.Vector3());
  for (const [r, z, v] of [[20, -20, 0], [20, -7.3, 12.7], [20, 11, 31], [23, 3, 23], [17, 3, 23], [20, 26, 40]]) {
    for (const th of [0, 1, 4]) {
      const got = sampleProfileSurface(prof, r * Math.cos(th), r * Math.sin(th), z);
      assert.ok(Math.abs(got - v) < 1e-3, `r ${r} z ${z}: ${got} != ${v}`);
    }
  }
});
