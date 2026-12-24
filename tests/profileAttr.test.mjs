import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildProfile, fitProfileToJoints, sampleProfileSurface } from '../js/profileV.js';
import { setProfileAttr } from '../js/previewMaterial.js';

const cyl = (a, b) => new THREE.CylinderGeometry(20, 20, 40, a, b).rotateX(Math.PI / 2);
const center = new THREE.Vector3();

for (const [name, src] of [['coarse', cyl(64, 1)], ['long triangle', cyl(2048, 1)],['fine', cyl(512, 128)]]) {
  test(`setProfileAttr matches the exact lookup after a joint refit (${name} mesh)`, (t) => {
    const geo = cyl(350, 175).toNonIndexed(), pos = geo.attributes.position;
    const base = buildProfile(src, center);
    const timed = (label, prof) => {
      const t0 = performance.now();
      setProfileAttr(geo, prof, center);
      t.diagnostic(`${label}: ${pos.count} vertices in ${Math.round(performance.now() - t0)} ms`);
    };
    timed('first', base);
    for (const tile of [7, 9]) {
      const fit = fitProfileToJoints(base, -20, 20, tile, -3);
      assert.notEqual(fit, base);
      timed(`refit ${tile}`, fit);
      for (let i = 0; i < pos.count; i += 997) {
        const want = sampleProfileSurface(fit, pos.getX(i), pos.getY(i), pos.getZ(i));
        assert.ok(Math.abs(geo.attributes.profV.array[i] - want) < 1e-3, `vertex ${i}`);
      }
    }
    pos.setZ(0, 5); pos.needsUpdate = true;
    setProfileAttr(geo, base, center);
    const want = sampleProfileSurface(base, pos.getX(0), pos.getY(0), 5);
    assert.ok(Math.abs(geo.attributes.profV.array[0] - want) < 1e-3, 'moved vertex is looked up again');
  });
}
