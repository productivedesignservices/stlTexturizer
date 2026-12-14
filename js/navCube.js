/*
 * Copyright (c) 2026 CNCKitchen (Stefan Hermann) and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * navCube.js — Personal: how the standard views are offered (Settings > 3D
 * view > View buttons), set on <html data-view-nav>:
 *  - words: the bar at the top of the view with Front, Back, ... (default)
 *  - icons: the same bar with a little cube per view, the face it looks at filled
 *  - cube:  a navigation cube that turns with the view; a click on a face,
 *           edge or corner turns the view to look at it, the house button goes
 *           to the iso view. Settings > Cube position picks its corner of the
 *           view (html data-nav-cube-corner, bottom left by default).
 * Every view change centres the model (viewer.js setViewDirection).
 */

import * as THREE from 'three';
import { getCamera, onAfterRender, requestRender, setViewDirection } from './viewer.js';

export const VIEW_NAV_MODES = ['words', 'icons', 'cube'];
export const CUBE_CORNERS = ['bottom-left', 'top-left', 'top-right', 'bottom-right'];
const CLEAR = 8;       // px kept between the cube and the panels it steps past

// ── Icons for the bar ───────────────────────────────────────────────────────
// An oblique cube: the front square, the back one up and to the right.
const FACES = {
  front:  '4,9 15,9 15,20 4,20',
  back:   '9,4 20,4 20,15 9,15',
  top:    '4,9 9,4 20,4 15,9',
  bottom: '4,20 9,15 20,15 15,20',
  right:  '15,9 20,4 20,15 15,20',
  left:   '4,9 9,4 9,15 4,20',
};
function viewIcon(view) {
  const fill = (name, op = 1) => `<polygon class="vs-ico-face" points="${FACES[name]}" fill-opacity="${op}" stroke="none"/>`;
  const filled = view === 'iso' ? fill('front', 0.55) + fill('top') + fill('right', 0.75) : fill(view);
  return `<svg class="vs-ico" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true">${filled}`
    + '<path d="M9 15V4M9 15h11M9 15l-5 5" stroke-dasharray="1.6 1.6" stroke-opacity="0.6"/>'
    + '<path d="M4 9h11v11H4zM4 9l5-5h11l-5 5M20 4v11l-5 5"/></svg>';
}
function addIcons() {
  for (const b of document.querySelectorAll('#view-snap .vs-btn[data-view]')) {
    if (b.querySelector('.vs-ico')) continue;
    b.innerHTML = `${viewIcon(b.dataset.view)}<span class="vs-word">${b.textContent.trim()}</span>`;
  }
}

// ── The cube ────────────────────────────────────────────────────────────────
// Z up, front = -Y (viewer.js _VIEW_DIRS). Each face: outward normal, the
// direction that reads as up on it, its label.
const CUBE_FACES = [
  { n: [1, 0, 0],  up: [0, 0, 1],  label: 'Right' },
  { n: [-1, 0, 0], up: [0, 0, 1],  label: 'Left' },
  { n: [0, 1, 0],  up: [0, 0, 1],  label: 'Back' },
  { n: [0, -1, 0], up: [0, 0, 1],  label: 'Front' },
  { n: [0, 0, 1],  up: [0, 1, 0],  label: 'Top' },
  { n: [0, 0, -1], up: [0, -1, 0], label: 'Bottom' },
];
const INNER = 0.6;     // past this (of the half size 1) a point counts as edge / corner
const SIZE = 128;      // CSS px

let _cube = null;      // { el, renderer, scene, camera, faces, hover, ... } once built

// A CSS colour (custom properties, color-mix, ...) as the browser resolves it.
function cssColor(name, fallback) {
  const probe = document.createElement('span');
  probe.style.cssText = `display:none;color:var(${name}, ${fallback})`;
  document.body.append(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();
  return c || fallback;
}

function paintFace(ctx, label) {
  const s = ctx.canvas.width;
  ctx.clearRect(0, 0, s, s);
  ctx.fillStyle = cssColor('--viewport-bg', '#181817');   // opaque under a see-through surface
  ctx.fillRect(0, 0, s, s);
  ctx.fillStyle = cssColor('--surface', '#2a2926');
  ctx.fillRect(0, 0, s, s);
  ctx.strokeStyle = cssColor('--border', '#3a3935');
  ctx.lineWidth = s * 0.05;
  ctx.strokeRect(0, 0, s, s);
  ctx.fillStyle = cssColor('--text', '#f2f1ec');
  ctx.font = `600 ${Math.round(s * (label.length > 5 ? 0.19 : 0.22))}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, s / 2, s / 2 + s * 0.01);
}

function repaint() {
  if (!_cube) return;
  for (const f of _cube.faces) {
    paintFace(f.ctx, f.label);
    f.mesh.material.map.needsUpdate = true;
  }
  _cube.hover.material.color.set(cssColor('--accent', '#4a84c4'));
  drawCube();
}

// The region a point on the cube is in: each axis -1, 0 or 1.
function regionAt(p) {
  return [p.x, p.y, p.z].map(c => (Math.abs(c) > INNER ? Math.sign(c) : 0));
}
function regionName(r) {
  const parts = [];
  if (r[2]) parts.push(r[2] > 0 ? 'Top' : 'Bottom');
  if (r[1]) parts.push(r[1] > 0 ? 'Back' : 'Front');
  if (r[0]) parts.push(r[0] > 0 ? 'Right' : 'Left');
  return parts.join(' ');
}

function showHover(r) {
  const h = _cube.hover;
  _cube.region = r;
  h.visible = !!r;
  if (r) {
    const OUT = 1.03;
    h.position.set(...r.map(d => (d ? d * (INNER + OUT) / 2 : 0)));
    h.scale.set(...r.map(d => (d ? OUT - INNER : 2 * INNER)));
  }
  _cube.canvas.title = r ? regionName(r) : '';
  _cube.canvas.style.cursor = r ? 'pointer' : '';
  drawCube();
}

function drawCube(cam = getCamera()) {
  if (!_cube || !cam || document.documentElement.dataset.viewNav !== 'cube') return;
  const c = _cube.camera;
  c.quaternion.copy(cam.quaternion);
  c.position.set(0, 0, 5).applyQuaternion(cam.quaternion);
  c.updateMatrixWorld();
  _cube.renderer.render(_cube.scene, c);
}

// The floating boxes over the view (toolbar, options, bottom bar, part stats,
// ...): visible and smaller than a quarter of the view, so the side panels
// and full-view overlays don't count.
function floatingBoxes() {
  const view = document.getElementById('viewport-section')?.getBoundingClientRect();
  if (!view) return [];
  const out = [];
  for (const e of document.querySelectorAll('main > *, #viewport-section > *')) {
    if (e === _cube.el || e.id === 'viewport-section' || e.tagName === 'CANVAS') continue;
    const pos = getComputedStyle(e).position;
    if (pos !== 'absolute' && pos !== 'fixed') continue;
    const r = e.getBoundingClientRect();
    if (r.width && r.height && r.width * r.height < view.width * view.height / 4) out.push(r);
  }
  return out;
}

// In its corner, then up or down past whatever floating box it would cover.
function placeCube() {
  if (!_cube || document.documentElement.dataset.viewNav !== 'cube') return;
  const el = _cube.el;
  const corner = document.documentElement.dataset.navCubeCorner || 'bottom-left';
  const top = corner.startsWith('top');
  const box = el.parentElement.getBoundingClientRect();
  const set = (px) => {
    const v = px == null ? 'var(--gap)' : `${Math.round(px)}px`;
    if (el.style[top ? 'top' : 'bottom'] !== v) el.style[top ? 'top' : 'bottom'] = v;
    if (el.style[top ? 'bottom' : 'top'] !== 'auto') el.style[top ? 'bottom' : 'top'] = 'auto';
  };
  set(null);
  const boxes = floatingBoxes();
  for (let i = 0; i < 8; i++) {
    const c = el.getBoundingClientRect();
    const hit = boxes.filter(r => r.left < c.right + CLEAR && r.right > c.left - CLEAR
                               && r.top < c.bottom + CLEAR && r.bottom > c.top - CLEAR);
    if (!hit.length) break;
    set(top ? Math.max(...hit.map(r => r.bottom)) - box.top + CLEAR
            : box.bottom - Math.min(...hit.map(r => r.top)) + CLEAR);
  }
}

function buildCube() {
  const el = document.createElement('div');
  el.id = 'nav-cube';
  el.className = 'nav-cube';
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-label', 'Navigation cube: click a face, edge or corner to look at it');
  const home = document.createElement('button');
  home.type = 'button';
  home.className = 'nav-cube-home';
  home.title = 'Isometric view';
  home.setAttribute('aria-label', 'Isometric view');
  home.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11 12 3l9 8"/><path d="M5 9.5V21h14V9.5"/></svg>';
  home.addEventListener('click', () => setViewDirection('iso'));
  el.append(canvas, home);
  document.getElementById('view-snap').after(el);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(SIZE, SIZE);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const R = 1.8;
  const camera = new THREE.OrthographicCamera(-R, R, R, -R, 0.1, 20);

  const faces = CUBE_FACES.map(({ n, up, label }) => {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map: tex }));
    const N = new THREE.Vector3(...n), U = new THREE.Vector3(...up);
    mesh.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(U.clone().cross(N), U, N));
    mesh.position.copy(N);
    scene.add(mesh);
    return { mesh, ctx: c.getContext('2d'), label };
  });

  const hover = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.55, depthWrite: false }),
  );
  hover.visible = false;
  scene.add(hover);

  _cube = { el, canvas, renderer, scene, camera, faces, hover, region: null };

  const ray = new THREE.Raycaster();
  const pick = (e) => {
    const rect = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      ((e.clientY - rect.top) / rect.height) * -2 + 1,
    ), camera);
    const hit = ray.intersectObjects(faces.map(f => f.mesh))[0];
    return hit ? regionAt(hit.point) : null;
  };
  canvas.addEventListener('pointermove', (e) => {
    const r = pick(e);
    if (String(r) !== String(_cube.region)) showHover(r);
  });
  canvas.addEventListener('pointerleave', () => showHover(null));
  canvas.addEventListener('click', (e) => {
    const r = pick(e);
    if (r) setViewDirection(r);
  });

  onAfterRender(drawCube);
  // Re-placed when anything in the view shows, hides or changes size (once a frame).
  let queued = false;
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; placeCube(); });
  };
  const ro = new ResizeObserver(queue);
  for (const e of document.querySelectorAll('main > *, #viewport-section > *')) if (e !== el) ro.observe(e);
  window.addEventListener('resize', queue);
  new MutationObserver((recs) => { if (recs.some(m => !el.contains(m.target))) queue(); })
    .observe(document.querySelector('main'), { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'style'] });
  new MutationObserver(queue).observe(document.documentElement,
    { attributes: true, attributeFilter: ['data-hide-options', 'data-hide-stats', 'data-hide-hint'] });
  // Follow the theme: Dark / Light, style and theme colour all land on <html>.
  new MutationObserver(repaint).observe(document.documentElement,
    { attributes: true, attributeFilter: ['data-theme', 'data-style', 'style'] });
  repaint();
}

/** Show the standard views as words, icons or the cube (VIEW_NAV_MODES). */
export function setViewNavMode(mode) {
  if (!VIEW_NAV_MODES.includes(mode)) mode = 'words';
  document.documentElement.dataset.viewNav = mode;
  if (mode === 'icons') addIcons();
  if (mode === 'cube') {
    if (!_cube) buildCube();
    else drawCube();
    placeCube();
    requestRender();
  }
}

/** Put the cube in a corner of the view (CUBE_CORNERS). */
export function setNavCubeCorner(corner) {
  if (!CUBE_CORNERS.includes(corner)) corner = 'bottom-left';
  document.documentElement.dataset.navCubeCorner = corner;
  placeCube();
}
