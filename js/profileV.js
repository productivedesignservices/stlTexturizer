/*
 * Copyright (c) 2026 CNCKitchen (Stefan Hermann) and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * profileV.js — profile arc length for Spherical (Adaptive).
 *
 * The mode maps U = angle around Z and V = distance travelled along the part's
 * profile (its outline in the radius/height plane). On a vertical wall that is
 * height, on a flat top or bottom it is radius, and on a curve it is the true
 * arc length, so the texture stays continuous where a wall flows into a cap
 * (no cross-fade of two different mappings, which ghosts the pattern).
 *
 * Arc length cannot be computed from one point, so it is measured once on the
 * mesh: every vertex gets its shortest profile distance (Dijkstra, edge cost =
 * height travelled, plus radius travelled on near-flat faces, so going around
 * the axis or sideways along a lobed wall is free) from the outermost of the lowest vertices of its connected piece. The
 * values are baked into a 2D grid over (radius, height) that the CPU mapping
 * and the preview shader both sample.
 *
 * Grid cells hold [V mm, weight, 0, 0]. Cells the mesh touches have weight 1;
 * empty cells are filled from their nearest touched cell with weight 1e-3, so a
 * weighted bilinear lookup near a surface ignores empty neighbours, and any
 * lookup still returns something.
 */

import { QuantizedPointMap } from './meshIndex.js';

const MAX_DIM = 1024;
const TARGET_CELLS = 768;       // cells along the longer of radius / height
const FILL_WEIGHT = 1e-3;
const FLAT_LO = 0.85;           // |normal.z| where radius starts to count
const FLAT_HI = 0.98;           // ...and counts fully
const BLUR_RADIUS = 2;          // cells, box blur per pass
const BLUR_PASSES = 2;

/** Separable box blur (zero outside the grid). */
function boxBlur(src, nx, ny, r) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  const inv = 1 / (2 * r + 1);
  for (let y = 0; y < ny; y++) {
    let acc = 0;
    for (let x = -r; x <= r; x++) if (x >= 0 && x < nx) acc += src[y * nx + x];
    for (let x = 0; x < nx; x++) {
      tmp[y * nx + x] = acc * inv;
      const add = x + r + 1, sub = x - r;
      if (add < nx) acc += src[y * nx + add];
      if (sub >= 0) acc -= src[y * nx + sub];
    }
  }
  for (let x = 0; x < nx; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) if (y >= 0 && y < ny) acc += tmp[y * nx + x];
    for (let y = 0; y < ny; y++) {
      out[y * nx + x] = acc * inv;
      const add = y + r + 1, sub = y - r;
      if (add < ny) acc += tmp[add * nx + x];
      if (sub >= 0) acc -= tmp[sub * nx + x];
    }
  }
  return out;
}

/**
 * @param {THREE.BufferGeometry} geometry  indexed or not; positions only
 * @param {{x:number,y:number,z:number}} center  projection axis passes through (x, y)
 * @returns {{ nr:number, nz:number, cell:number, zMin:number, data:Float32Array }|null}
 *   zMin is relative to center.z; data is RGBA per cell.
 */
export function buildProfile(geometry, center) {
  const pos = geometry.attributes.position;
  if (!pos) return null;
  const index = geometry.index ? geometry.index.array : null;
  const corners = index ? index.length : pos.count;
  const triCount = Math.floor(corners / 3);
  if (triCount === 0) return null;

  // Weld vertices and record (rho, z) per unique vertex.
  const map = new QuantizedPointMap(1e4, Math.min(corners, 1 << 22));
  const ids = new Int32Array(corners);
  let rhoArr = new Float32Array(Math.min(corners, 1 << 20));
  let zArr   = new Float32Array(rhoArr.length);
  let xArr   = new Float32Array(rhoArr.length);
  let yArr   = new Float32Array(rhoArr.length);
  let nv = 0;
  const grow = (a) => { const b = new Float32Array(a.length * 2); b.set(a); return b; };
  for (let c = 0; c < corners; c++) {
    const i = index ? index[c] : c;
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const id = map.getOrSet(x, y, z, nv);
    if (map.inserted) {
      if (nv >= rhoArr.length) { rhoArr = grow(rhoArr); zArr = grow(zArr); xArr = grow(xArr); yArr = grow(yArr); }
      xArr[nv] = x - center.x;
      yArr[nv] = y - center.y;
      rhoArr[nv] = Math.hypot(xArr[nv], yArr[nv]);
      zArr[nv]   = z - center.z;
      nv++;
    }
    ids[c] = id;
  }

  // CSR adjacency over triangle edges.
  const deg = new Int32Array(nv + 1);
  for (let t = 0; t < triCount; t++) {
    const a = ids[t * 3], b = ids[t * 3 + 1], c = ids[t * 3 + 2];
    deg[a] += 2; deg[b] += 2; deg[c] += 2;
  }
  const start = new Int32Array(nv + 1);
  for (let v = 0; v < nv; v++) start[v + 1] = start[v] + deg[v];
  const fillPos = start.slice(0, nv);
  const adj = new Int32Array(start[nv]);
  const cost = new Float32Array(start[nv]);
  // Edges of faces looking towards the axis (inner walls of a hollow part).
  // V is measured on the outside first without them: otherwise the shortest
  // way to the top of a tall outer wall can run up the inside, over the rim
  // and back down, and V would grow downwards there (the texture upside down).
  const inward = new Uint8Array(start[nv]);
  const triInward = new Uint8Array(triCount);
  const triN = new Float32Array(triCount * 3);     // unit face normals
  const triRadial = new Float32Array(triCount);    // how much each face looks away from the axis
  for (let t = 0; t < triCount; t++) {
    const a = ids[t * 3], b = ids[t * 3 + 1], c = ids[t * 3 + 2];
    // Cost = height travelled, plus radius travelled only on near-flat faces.
    // True arc length makes a lobe's slanted flank longer than the wall beside
    // it, so lines of constant V bend up over every lobe and a rotated texture
    // wiggles. Height alone keeps them level on walls and slants (a lobe's
    // sideways radius change is free); radius counts only where the face is
    // flat enough that height says nothing (brims, tops, bottoms), and the
    // fade between the two keeps V continuous where a wall flows into a cap.
    const e1x = xArr[b] - xArr[a], e1y = yArr[b] - yArr[a], e1z = zArr[b] - zArr[a];
    const e2x = xArr[c] - xArr[a], e2y = yArr[c] - yArr[a], e2z = zArr[c] - zArr[a];
    const nl = Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x) || 1;
    const nzv = (e1x * e2y - e1y * e2x) / nl;
    const cx = xArr[a] + xArr[b] + xArr[c], cy = yArr[a] + yArr[b] + yArr[c], cr = Math.hypot(cx, cy);
    const radial = cr > 1e-9 ? ((e1y * e2z - e1z * e2y) * cx + (e1z * e2x - e1x * e2z) * cy) / (nl * cr) : 0;
    const inw = radial < -0.3 ? 1 : 0;
    triInward[t] = inw;
    triRadial[t] = radial;
    triN[t * 3] = (e1y * e2z - e1z * e2y) / nl; triN[t * 3 + 1] = (e1z * e2x - e1x * e2z) / nl; triN[t * 3 + 2] = nzv;
    const hRaw = Math.min(1, Math.max(0, (Math.abs(nzv) - FLAT_LO) / (FLAT_HI - FLAT_LO)));
    const h = hRaw * hRaw * (3 - 2 * hRaw);
    const w = (p, q) => Math.abs(zArr[q] - zArr[p]) + h * Math.abs(rhoArr[q] - rhoArr[p]);
    let k;
    k = fillPos[a]++; adj[k] = b; cost[k] = w(a, b); inward[k] = inw;
    k = fillPos[a]++; adj[k] = c; cost[k] = w(a, c); inward[k] = inw;
    k = fillPos[b]++; adj[k] = a; cost[k] = w(b, a); inward[k] = inw;
    k = fillPos[b]++; adj[k] = c; cost[k] = w(b, c); inward[k] = inw;
    k = fillPos[c]++; adj[k] = a; cost[k] = w(c, a); inward[k] = inw;
    k = fillPos[c]++; adj[k] = b; cost[k] = w(c, b); inward[k] = inw;
  }

  let rhoMax = 1e-6, zMin = Infinity, zMax = -Infinity;
  for (let v = 0; v < nv; v++) {
    if (rhoArr[v] > rhoMax) rhoMax = rhoArr[v];
    if (zArr[v] < zMin) zMin = zArr[v];
    if (zArr[v] > zMax) zMax = zArr[v];
  }

  // Seeds: per connected piece, the OUTERMOST of its lowest vertices — the
  // visible bottom seam (a wall's outer bottom edge, a base plate's rim), so V
  // runs from there along the outside. (Starting nearest the axis begins on a
  // spigot or inside a skirt, and the outside then meets V that came up a
  // hidden wall; nearest the axis first could even start a part at its top.)
  const comp = new Int32Array(nv).fill(-1);
  const seeds = [];
  const stack = new Int32Array(nv);
  const zTol = Math.max(zMax - zMin, rhoMax) * 1e-3;
  for (let s = 0; s < nv; s++) {
    if (comp[s] !== -1) continue;
    let sp = 0, count = 0;
    let lowZ = Infinity;
    const members = [];
    stack[sp++] = s; comp[s] = s;
    while (sp) {
      const v = stack[--sp];
      members.push(v);
      if (zArr[v] < lowZ) lowZ = zArr[v];
      for (let e = start[v]; e < start[v + 1]; e++) {
        const w = adj[e];
        if (comp[w] === -1) { comp[w] = s; stack[sp++] = w; }
      }
      count++;
    }
    let best = -1;
    for (const v of members) {
      if (zArr[v] > lowZ + zTol) continue;
      if (best === -1 || rhoArr[v] > rhoArr[best]) best = v;
    }
    seeds.push(best);
  }

  // Multi-source Dijkstra; edge cost is the length in the (rho, z) plane.
  const dist = new Float32Array(nv).fill(Infinity);
  const heapV = new Int32Array(start[nv] + nv + 1);
  const heapD = new Float32Array(heapV.length);
  let hn = 0;
  const push = (v, d) => {
    let i = hn++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapD[p] <= d) break;
      heapD[i] = heapD[p]; heapV[i] = heapV[p]; i = p;
    }
    heapD[i] = d; heapV[i] = v;
  };
  const pop = () => {
    const v = heapV[0];
    const d = heapD[--hn];
    const lv = heapV[hn];
    let i = 0;
    for (;;) {
      let c = i * 2 + 1;
      if (c >= hn) break;
      if (c + 1 < hn && heapD[c + 1] < heapD[c]) c++;
      if (heapD[c] >= d) break;
      heapD[i] = heapD[c]; heapV[i] = heapV[c]; i = c;
    }
    heapD[i] = d; heapV[i] = lv;
    return v;
  };
  const run = (outsideOnly) => {
    while (hn) {
      const v = pop();
      const dv = dist[v];
      for (let e = start[v]; e < start[v + 1]; e++) {
        if (outsideOnly && inward[e]) continue;
        const w = adj[e];
        const nd = dv + cost[e];
        if (nd < dist[w]) { dist[w] = nd; if (hn < heapV.length) push(w, nd); }
      }
    }
  };
  for (const s of seeds) { dist[s] = 0; push(s, 0); }
  run(true);    // the outside (an edge counts when one of its faces does not look at the axis)
  for (let v = 0; v < nv; v++) if (dist[v] < Infinity) push(v, dist[v]);
  run(false);   // then the inner walls (only used when nothing faces outward, see the bake)

  // Bake into a (rho, z) grid by drawing every triangle edge with V interpolated
  // along it (vertices alone leave big flat faces empty). Only faces that don't
  // look at the axis are drawn: a thin wall's inside lands in the same cells as
  // its outside, and V measured down from the rim on the inside would mix with
  // the outside's into noise. The inner walls read the outside next to them.
  const span = Math.max(rhoMax, zMax - zMin, 1e-6);
  const cell = span / TARGET_CELLS;
  const nr = Math.min(MAX_DIM, Math.floor(rhoMax / cell) + 2);
  const nz = Math.min(MAX_DIM, Math.floor((zMax - zMin) / cell) + 2);
  const sum = new Float32Array(nr * nz);
  const cnt = new Uint16Array(nr * nz);
  const plot = (rho, z, d) => {
    const ix = Math.min(nr - 1, Math.max(0, Math.floor(rho / cell)));
    const iy = Math.min(nz - 1, Math.max(0, Math.floor((z - zMin) / cell)));
    const k = iy * nr + ix;
    sum[k] += d; if (cnt[k] < 65535) cnt[k]++;
  };
  const bake = (outsideOnly) => {
    let drawn = 0;
    for (let t = 0; t < triCount; t++) {
      if (outsideOnly && triInward[t]) continue;
      drawn++;
      for (let e = 0; e < 3; e++) {
        const a = ids[t * 3 + e], b = ids[t * 3 + (e + 1) % 3];
        const len = Math.hypot(rhoArr[b] - rhoArr[a], zArr[b] - zArr[a]);
        const steps = Math.max(1, Math.ceil(len / cell * 2));
        for (let s = 0; s <= steps; s++) {
          const f = s / steps;
          plot(rhoArr[a] + (rhoArr[b] - rhoArr[a]) * f,
               zArr[a]   + (zArr[b]   - zArr[a])   * f,
               dist[a]   + (dist[b]   - dist[a])   * f);
        }
      }
    }
    return drawn;
  };
  if (!bake(true)) bake(false);   // everything facing inwards (a mesh turned inside out): draw it all

  // Smooth the grid. Where the part is not a perfect solid of revolution,
  // different angles land in the same cell with slightly different V, so raw
  // cells disagree with their neighbours and the texture speckles. A small
  // weighted blur (V·coverage and coverage blurred together) makes V a
  // continuous function of (rho, z): the pattern stays connected, and the
  // angle-to-angle differences become a smooth, invisible distortion.
  let A = new Float32Array(nr * nz), B = new Float32Array(nr * nz);
  for (let k = 0; k < nr * nz; k++) if (cnt[k] > 0) { A[k] = sum[k] / cnt[k]; B[k] = 1; }
  for (let pass = 0; pass < BLUR_PASSES; pass++) {
    A = boxBlur(A, nr, nz, BLUR_RADIUS); B = boxBlur(B, nr, nz, BLUR_RADIUS);
  }

  const data = new Float32Array(nr * nz * 4);
  const queue = new Int32Array(nr * nz);
  let qh = 0, qt = 0;
  for (let k = 0; k < nr * nz; k++) {
    if (B[k] > 0.02) {
      data[k * 4] = A[k] / B[k]; data[k * 4 + 1] = Math.min(1, B[k]);
      queue[qt++] = k;
    }
  }
  while (qh < qt) { // nearest-touched-cell fill, breadth first
    const k = queue[qh++];
    const ix = k % nr, iy = (k - ix) / nr;
    const val = data[k * 4];
    const nb = [ix > 0 ? k - 1 : -1, ix < nr - 1 ? k + 1 : -1, iy > 0 ? k - nr : -1, iy < nz - 1 ? k + nr : -1];
    for (const n of nb) {
      if (n < 0 || data[n * 4 + 1] !== 0) continue;
      data[n * 4] = val; data[n * 4 + 1] = FILL_WEIGHT;
      queue[qt++] = n;
    }
  }
  // Outer joint edges: level sharp edges (> 30°, or open) beside a face that
  // looks away from the axis, as [rho, z] per vertex. Joints are found on these
  // (fitProfileToJoints): a wall's top, not a lip around it at the same height.
  const levelTol = span * 1e-4, cos30 = Math.cos(Math.PI / 6);
  const edgeTris = new Map();
  for (let t = 0; t < triCount; t++) {
    for (let e = 0; e < 3; e++) {
      const a = ids[t * 3 + e], b = ids[t * 3 + (e + 1) % 3];
      if (a === b || Math.abs(zArr[a] - zArr[b]) > levelTol) continue;
      const key = a < b ? a * nv + b : b * nv + a;
      const l = edgeTris.get(key);
      if (l) l.push(t); else edgeTris.set(key, [t]);
    }
  }
  const rimVerts = new Set();
  for (const [key, ts] of edgeTris) {
    let sharp = ts.length !== 2;
    if (!sharp) {
      const [p, q] = ts;
      sharp = triN[p * 3] * triN[q * 3] + triN[p * 3 + 1] * triN[q * 3 + 1] + triN[p * 3 + 2] * triN[q * 3 + 2] < cos30;
    }
    if (!sharp || !ts.some(t => triRadial[t] > 0.3)) continue;
    rimVerts.add(Math.floor(key / nv)); rimVerts.add(key % nv);
  }
  const rims = new Float32Array(rimVerts.size * 2);
  let ri = 0;
  for (const v of rimVerts) { rims[ri++] = rhoArr[v]; rims[ri++] = zArr[v]; }

  // Exact surface data for sampleProfileSurface: welded positions, per-vertex V
  // and the outward-facing triangles (all of them if nothing faces outward).
  let useAll = true;
  for (let t = 0; t < triCount && useAll; t++) if (!triInward[t]) useAll = false;
  const triList = [];
  for (let t = 0; t < triCount; t++) {
    const a = ids[t * 3], b = ids[t * 3 + 1], c = ids[t * 3 + 2];
    if (a === b || b === c || a === c || (!useAll && triInward[t])) continue;
    triList.push(a, b, c);
  }
  const sPos = new Float32Array(nv * 3);
  for (let v = 0; v < nv; v++) { sPos[v * 3] = xArr[v]; sPos[v * 3 + 1] = yArr[v]; sPos[v * 3 + 2] = zArr[v]; }
  const sDist = new Float32Array(nv);
  for (let v = 0; v < nv; v++) sDist[v] = dist[v] < Infinity ? dist[v] : 0;

  return { nr, nz, cell, zMin, data, rims, sPos, sDist, sTris: Int32Array.from(triList) };
}

/**
 * Refit a profile grid so two joint rings sit exactly on the texture's tile
 * seam: V at the seat ring becomes `seatV` and V at the top ring a whole number
 * of `tile` mm above it (the profile between them is stretched slightly, by at
 * most half a tile over the ring-to-ring length). Rings are given as heights
 * relative to the projection centre, like the grid's zMin. Returns the grid
 * unchanged when the rings can't be found. The preview shader and computeUV
 * both read this grid, so they stay in step.
 */
export function fitProfileToJoints(prof, seatZ, topZ, tile, seatV) {
  if (!prof || !(tile > 0)) return prof;
  const { nr, nz, cell, zMin, data } = prof;
  // V on the OUTERMOST surface at height z: the joint you see is the outer
  // edge, where the texture carries on to the next part. (Nearer the axis at
  // that height lie a flat bottom or rim top, whose width V also counts, and
  // the inner wall.)
  const ringV = (z) => {
    const iy0 = Math.min(nz - 1, Math.max(0, Math.round((z - zMin) / cell - 0.5)));
    for (let d = 0; d <= 3; d++) {
      let best = -1, v = 0;
      for (const iy of d ? [iy0 - d, iy0 + d] : [iy0]) {
        if (iy < 0 || iy >= nz) continue;
        for (let ix = nr - 1; ix > best; ix--) {
          const k = (iy * nr + ix) * 4;
          if (data[k + 1] > 0.5) { best = ix; v = data[k]; break; }
        }
      }
      if (best >= 0) return v;
    }
    return null;
  };
  // Prefer the real joint edges (outer level edges at that height), V read
  // just beside them on the wall. Bottom: the outermost — the visible bottom
  // seam, not a spigot or step under it. Top: the one the outside reaches most
  // directly (lowest V) — the wall's top, not a pocket rim or lip at the same
  // height, nor an inner ledge across the rim.
  const edgesAt = (z) => {
    const r = prof.rims, out = [];
    if (!r) return out;
    const tol = Math.max(0.06, cell * 0.5);
    for (let i = 0; i < r.length; i += 2) if (Math.abs(r[i + 1] - z) <= tol) out.push(r[i]);
    return out;
  };
  const seatEdges = edgesAt(seatZ), topEdges = edgesAt(topZ);
  const vSeat = seatEdges.length ? sampleProfile(prof, Math.max(...seatEdges), seatZ + cell) : ringV(seatZ);
  const vTop = topEdges.length ? Math.min(...topEdges.map(r => sampleProfile(prof, r, topZ - cell))) : ringV(topZ);
  if (vSeat == null) return prof;
  // The bottom seam always starts a row; the top joint is fitted to a whole
  // number of rows when there is one (the topmost part has none: just shifted).
  const L = vTop == null ? 0 : vTop - vSeat;
  const k = L > tile * 0.25 ? Math.max(1, Math.round(L / tile)) * tile / L : 1;
  const out = new Float32Array(data);
  for (let i = 0; i < out.length; i += 4) out[i] = seatV + (data[i] - vSeat) * k;
  let sDist = prof.sDist;
  if (sDist) { sDist = new Float32Array(sDist); for (let i = 0; i < sDist.length; i++) sDist[i] = seatV + (sDist[i] - vSeat) * k; }
  return { ...prof, data: out, sDist, vScale: k, vShift: seatV - vSeat * k };
}

// Keyed by the shared sTris array: joint-fitted copies reuse the index, a worker's cloned profile rebuilds it.
const _surfIndex = new WeakMap();
function surfIndex(p) {
  let ix = _surfIndex.get(p.sTris);
  if (ix) return ix;
  const { sPos: P, sTris: T } = p;
  const nt = T.length / 3;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < P.length; i += 3) {
    if (P[i] < x0) x0 = P[i]; if (P[i] > x1) x1 = P[i];
    if (P[i + 1] < y0) y0 = P[i + 1]; if (P[i + 1] > y1) y1 = P[i + 1];
    if (P[i + 2] < z0) z0 = P[i + 2]; if (P[i + 2] > z1) z1 = P[i + 2];
  }
  const ext = [x1 - x0, y1 - y0, z1 - z0];
  const diag = Math.max(Math.hypot(...ext), 1e-6);
  let ext3 = 0;
  for (let t = 0; t < nt; t++) {
    const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
    let m = 0;
    for (let k = 0; k < 3; k++) m = Math.max(m, Math.abs(P[a + k] - P[b + k]), Math.abs(P[a + k] - P[c + k]));
    ext3 += m;
  }
  const hMean = Math.max(1.5 * ext3 / Math.max(nt, 1), diag / 256, 1e-6);
  // Long triangles would make hMean one huge cell holding them all; use finer cells while the lists stay small.
  let h = Math.min(hMean, Math.max(diag / 48, 1e-6));
  const dimsFor = (s) => ext.map(e => Math.max(1, Math.floor(e / s) + 1));
  const lo = [x0, y0, z0];
  const entries = (s) => {
    let n = 0;
    for (let t = 0; t < nt; t++) {
      const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
      let m = 1;
      for (let k = 0; k < 3; k++) {
        m *= Math.floor((Math.max(P[a + k], P[b + k], P[c + k]) - lo[k]) / s) - Math.floor((Math.min(P[a + k], P[b + k], P[c + k]) - lo[k]) / s) + 1;
      }
      n += m;
    }
    return n;
  };
  let dims = dimsFor(h);
  while (dims[0] * dims[1] * dims[2] > 4e6 || (h < hMean && entries(h) > 4e6)) { h *= 1.25; dims = dimsFor(h); }
  const [nx, ny, nzc] = dims;
  const cellsN = nx * ny * nzc;
  const ci = (v, lo, n) => Math.min(n - 1, Math.max(0, Math.floor((v - lo) / h)));
  const cnt = new Int32Array(cellsN + 1);
  const each = (fn) => {
    for (let t = 0; t < nt; t++) {
      const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
      const ax = ci(Math.min(P[a], P[b], P[c]), x0, nx), bx = ci(Math.max(P[a], P[b], P[c]), x0, nx);
      const ay = ci(Math.min(P[a + 1], P[b + 1], P[c + 1]), y0, ny), by = ci(Math.max(P[a + 1], P[b + 1], P[c + 1]), y0, ny);
      const az = ci(Math.min(P[a + 2], P[b + 2], P[c + 2]), z0, nzc), bz = ci(Math.max(P[a + 2], P[b + 2], P[c + 2]), z0, nzc);
      for (let z = az; z <= bz; z++) for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) fn((z * ny + y) * nx + x, t);
    }
  };
  each((k) => { cnt[k + 1]++; });
  for (let k = 0; k < cellsN; k++) cnt[k + 1] += cnt[k];
  const fill = cnt.slice(0, cellsN), list = new Int32Array(cnt[cellsN]);
  each((k, t) => { list[fill[k]++] = t; });
  ix = { x0, y0, z0, h, nx, ny, nz: nzc, start: cnt, list };
  _surfIndex.set(p.sTris, ix);
  return ix;
}

/** V at the nearest surface point (x, y, z from the projection centre); unlike the grid, never mixes surfaces sharing a cell. */
export function sampleProfileSurface(p, x, y, z) {
  if (!p.sTris || !p.sTris.length || !p.sDist) return sampleProfile(p, Math.hypot(x, y), z);
  const ix = surfIndex(p);
  const { sPos: P, sTris: T, sDist: D } = p;
  const { h, nx, ny, nz, start, list } = ix;
  const cx = Math.min(nx - 1, Math.max(0, Math.floor((x - ix.x0) / h)));
  const cy = Math.min(ny - 1, Math.max(0, Math.floor((y - ix.y0) / h)));
  const cz = Math.min(nz - 1, Math.max(0, Math.floor((z - ix.z0) / h)));
  // Distance to the nearest side of the point's own cell that has cells beyond it.
  const side = (d, c, n) => Math.min(c > 0 ? d - c * h : Infinity, c < n - 1 ? (c + 1) * h - d : Infinity);
  const gap = Math.max(0, Math.min(side(x - ix.x0, cx, nx), side(y - ix.y0, cy, ny), side(z - ix.z0, cz, nz)));
  const rMax = Math.max(nx, ny, nz);
  let best = Infinity, bt = -1, bu = 0, bv = 0;
  for (let r = 0; r <= rMax; r++) {
    if (bt >= 0 && Math.sqrt(best) <= (r - 1) * h + gap) break;   // ring r lies at least this far away
    const zlo = Math.max(0, cz - r), zhi = Math.min(nz - 1, cz + r);
    const ylo = Math.max(0, cy - r), yhi = Math.min(ny - 1, cy + r);
    const xlo = Math.max(0, cx - r), xhi = Math.min(nx - 1, cx + r);
    for (let kz = zlo; kz <= zhi; kz++) for (let ky = ylo; ky <= yhi; ky++) {
      const shell = r === 0 || Math.abs(kz - cz) === r || Math.abs(ky - cy) === r;
      for (let kx = xlo; kx <= xhi; kx++) {
        if (!shell && kx !== cx - r && kx !== cx + r) { kx = cx + r - 1; continue; }   // only the shell's x ends
        const cell = (kz * ny + ky) * nx + kx;
        for (let q = start[cell]; q < start[cell + 1]; q++) {
          const t = list[q];
          const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
          // Closest point on triangle (Ericson, Real-Time Collision Detection 5.1.5).
          const abx = P[b] - P[a], aby = P[b + 1] - P[a + 1], abz = P[b + 2] - P[a + 2];
          const acx = P[c] - P[a], acy = P[c + 1] - P[a + 1], acz = P[c + 2] - P[a + 2];
          const apx = x - P[a], apy = y - P[a + 1], apz = z - P[a + 2];
          const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
          let u, v;   // weights of b and c; a gets 1 - u - v
          if (d1 <= 0 && d2 <= 0) { u = 0; v = 0; }
          else {
            const bpx = x - P[b], bpy = y - P[b + 1], bpz = z - P[b + 2];
            const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
            const cpx = x - P[c], cpy = y - P[c + 1], cpz = z - P[c + 2];
            const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
            const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
            if (d3 >= 0 && d4 <= d3) { u = 1; v = 0; }
            else if (vc <= 0 && d1 >= 0 && d3 <= 0) { u = d1 / (d1 - d3); v = 0; }
            else if (d6 >= 0 && d5 <= d6) { u = 0; v = 1; }
            else if (vb <= 0 && d2 >= 0 && d6 <= 0) { u = 0; v = d2 / (d2 - d6); }
            else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { v = (d4 - d3) / ((d4 - d3) + (d5 - d6)); u = 1 - v; }
            else { const den = 1 / (va + vb + vc); u = vb * den; v = vc * den; }
          }
          const w = 1 - u - v;
          const dx = x - (P[a] * w + P[b] * u + P[c] * v);
          const dy = y - (P[a + 1] * w + P[b + 1] * u + P[c + 1] * v);
          const dz = z - (P[a + 2] * w + P[b + 2] * u + P[c + 2] * v);
          const d = dx * dx + dy * dy + dz * dz;
          if (d < best) { best = d; bt = t; bu = u; bv = v; }
        }
      }
    }
  }
  if (bt < 0) return sampleProfile(p, Math.hypot(x, y), z);
  const a = T[bt * 3], b = T[bt * 3 + 1], c = T[bt * 3 + 2];
  return D[a] * (1 - bu - bv) + D[b] * bu + D[c] * bv;
}

/** Weighted bilinear lookup; mirrors the GLSL `profileV`. rho and z (relative to the centre) in mm. */
export function sampleProfile(p, rho, z) {
  const { nr, nz, cell, zMin, data } = p;
  const fx = Math.min(nr - 1, Math.max(0, rho / cell - 0.5));
  const fy = Math.min(nz - 1, Math.max(0, (z - zMin) / cell - 0.5));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(nr - 1, x0 + 1), y1 = Math.min(nz - 1, y0 + 1);
  const tx = fx - x0, ty = fy - y0;
  let sv = 0, sw = 0;
  const tap = (x, y, w) => {
    const k = (y * nr + x) * 4;
    const ww = w * data[k + 1];
    sv += data[k] * ww; sw += ww;
  };
  tap(x0, y0, (1 - tx) * (1 - ty));
  tap(x1, y0, tx * (1 - ty));
  tap(x0, y1, (1 - tx) * ty);
  tap(x1, y1, tx * ty);
  return sw > 0 ? sv / sw : 0;
}
