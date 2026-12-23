import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildProfile, sampleProfileSurface } from '../js/profileV.js';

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
