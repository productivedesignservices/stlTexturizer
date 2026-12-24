/*
 * Copyright (c) 2026 CNCKitchen (Stefan Hermann) and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as THREE from 'three';
import { scaleMmToRelative } from './mapping.js';
import { sampleProfileSurface } from './profileV.js';
import { QuantizedPointMap } from './meshIndex.js';

// Preview colours (linear 0..1 RGB), changeable at runtime (setPreviewColors).
const _previewColors = {
  textured:   [0.22, 0.68, 0.68],  // teal
  untextured: [0.85, 0.40, 0.15],  // orange
  texturedLow: null,               // Personal: colour of the texture's low parts (null = one colour)
};

/**
 * Set the preview colours; each is '#rrggbb' or an [r,g,b] 0..1 array. Takes effect on the next updateMaterial.
 * Personal: texturedLow (optional) colours the texture's low parts, textured
 * then its high parts, mixed by the relief's height (null = one colour).
 */
export function setPreviewColors(textured, untextured, texturedLow = null) {
  const parse = (c) => Array.isArray(c) ? c
    : [1, 3, 5].map(i => parseInt(String(c).slice(i, i + 2), 16) / 255);
  if (textured)   _previewColors.textured   = parse(textured);
  if (untextured) _previewColors.untextured = parse(untextured);
  _previewColors.texturedLow = texturedLow ? parse(texturedLow) : null;
}

// Mapping mode constants (must match index.html <option value="…">)
export const MODE_PLANAR_XY   = 0;
export const MODE_PLANAR_XZ   = 1;
export const MODE_PLANAR_YZ   = 2;
export const MODE_CYLINDRICAL = 3;
export const MODE_SPHERICAL   = 4;
export const MODE_TRIPLANAR   = 5;
export const MODE_CUBIC       = 6;
export const MODE_SPHERICAL_FLAT = 7;

/** Texture layers the preview can composite at once (one vec4 attribute channel each). */
export const MAX_LAYERS = 4;

// ── GLSL source ──────────────────────────────────────────────────────────────
//
// Preview strategy, two modes:
//   1. Bump-only (default):  UV projection & bump mapping in the fragment shader.
//      The underlying geometry is never modified; amplitude scales bump intensity.
//   2. Displacement preview: The vertex shader samples the same displacement
//      textures and physically moves each vertex along its smooth normal.
//      Fragment shader adds reduced bump mapping for sub-vertex detail.
//
// Texture layers: up to MAX_LAYERS height maps, each with its own projection
// settings (uniform arrays indexed by layer) and its own per-vertex mask and
// boundary falloff (one channel of the layerMask / layerFalloff vec4
// attributes). Heights are composited in layer order the same way
// displacement.js does it: a layer covers the ones below where its weight
// lets it through ("over"), or adds to them (layerAdd). With one layer this
// is the plain single-texture preview.
//
// The shared GLSL block below is included in BOTH shaders so UV math,
// projection modes, and texture sampling stay identical.

const sharedGLSL = /* glsl */`
  #define MAX_LAYERS 4

  uniform sampler2D map0;
  uniform sampler2D map1;
  uniform sampler2D map2;
  uniform sampler2D map3;
  uniform int       layerCount;
  uniform int       activeLayer;
  uniform int       layerMode[MAX_LAYERS];
  uniform vec2      layerScale[MAX_LAYERS];
  uniform float     layerAmp[MAX_LAYERS];
  uniform vec2      layerOffset[MAX_LAYERS];
  uniform float     layerRot[MAX_LAYERS];
  uniform vec2      layerCylCenter[MAX_LAYERS];
  uniform float     layerCylRadius[MAX_LAYERS];
  uniform float     layerBlend[MAX_LAYERS];
  uniform float     layerSeamBand[MAX_LAYERS];
  uniform float     layerCapAngle[MAX_LAYERS];
  uniform int       layerSymmetric[MAX_LAYERS];
  uniform vec2      layerAspect[MAX_LAYERS];
  uniform int       layerAdd[MAX_LAYERS];
  uniform vec3      boundsMin;
  uniform vec3      boundsSize;
  uniform vec3      boundsCenter;
  uniform float     bottomAngleLimit;
  uniform float     topAngleLimit;
  uniform int       noDownwardZ;
  uniform int       useDisplacement;
  uniform float     printZScale;     // Z heights = printZScale × X/Y heights (1 = off)

  // Spherical (Adaptive) profile grid (profileV.js): RGBA per cell = [V mm, weight].
  uniform sampler2D profileTex;
  uniform float     profileOn;
  uniform vec4      profileDims;     // nr, nz, cell (mm), zMin (mm, relative to centre)

  uniform float     profileAttrOn;   // 1 = V comes from the per-vertex profV attribute (exact surface lookup)
  float gProfV = 0.0;                // this vertex's / fragment's profV

  // Weighted bilinear lookup; mirrors sampleProfile in profileV.js.
  float profileV(float rho, float z) {
    float fx = clamp(rho / profileDims.z - 0.5, 0.0, profileDims.x - 1.0);
    float fy = clamp((z - profileDims.w) / profileDims.z - 0.5, 0.0, profileDims.y - 1.0);
    float x0 = floor(fx), y0 = floor(fy);
    float x1 = min(profileDims.x - 1.0, x0 + 1.0), y1 = min(profileDims.y - 1.0, y0 + 1.0);
    float tx = fx - x0, ty = fy - y0;
    vec2 inv = 1.0 / profileDims.xy;
    vec2 a = texture2D(profileTex, (vec2(x0, y0) + 0.5) * inv).rg;
    vec2 b = texture2D(profileTex, (vec2(x1, y0) + 0.5) * inv).rg;
    vec2 c = texture2D(profileTex, (vec2(x0, y1) + 0.5) * inv).rg;
    vec2 d = texture2D(profileTex, (vec2(x1, y1) + 0.5) * inv).rg;
    float wa = (1.0 - tx) * (1.0 - ty) * a.g, wb = tx * (1.0 - ty) * b.g;
    float wc = (1.0 - tx) * ty * c.g,         wd = tx * ty * d.g;
    float sw = wa + wb + wc + wd;
    return sw > 0.0 ? (a.r * wa + b.r * wb + c.r * wc + d.r * wd) / sw : 0.0;
  }

  // Height scale on a surface with normal n — must match printZFactor in
  // displacement.js: 1 on a vertical wall, printZScale on a flat top/bottom.
  float printZFactor(vec3 n) {
    float len2 = dot(n, n);
    if (len2 < 1e-20) return 1.0;
    float z2 = n.z * n.z / len2;
    return sqrt((1.0 - z2) + printZScale * printZScale * z2);
  }

  const float PI     = 3.14159265358979;
  const float TWO_PI = 6.28318530717959;
  const float CUBIC_AXIS_EPSILON = 1e-4;

  int dominantCubicAxis(vec3 n) {
    vec3 absN = abs(n);
    if (absN.x >= absN.y - CUBIC_AXIS_EPSILON && absN.x >= absN.z - CUBIC_AXIS_EPSILON) return 0;
    if (absN.y >= absN.z - CUBIC_AXIS_EPSILON) return 1;
    return 2;
  }

  vec3 cubicBlendWeights(vec3 n, float mappingBlend, float seamBandWidth) {
    vec3 absN = abs(n);
    int axis = dominantCubicAxis(n);
    float primary = axis == 0 ? absN.x : axis == 1 ? absN.y : absN.z;
    float secondary = axis == 0 ? max(absN.y, absN.z)
                    : axis == 1 ? max(absN.x, absN.z)
                                : max(absN.x, absN.y);

    // blend=0: hard one-hot for sharp seams. Do NOT also short-circuit at
    // primary≈secondary when blend>0 — the smooth branch produces 0.5/0.5
    // there, and short-circuiting to one-hot creates a single-fragment spike
    // wherever a fillet's smooth normal lands exactly on the 45° tie.
    if (mappingBlend < 0.001) {
      if (axis == 0) return vec3(1.0, 0.0, 0.0);
      if (axis == 1) return vec3(0.0, 1.0, 0.0);
      return vec3(0.0, 0.0, 1.0);
    }

    vec3 oneHot = axis == 0 ? vec3(1.0, 0.0, 0.0)
                : axis == 1 ? vec3(0.0, 1.0, 0.0)
                            : vec3(0.0, 0.0, 1.0);

    float seamWidth = max(seamBandWidth, CUBIC_AXIS_EPSILON * 2.0);
    float seamMixRaw = 1.0 - clamp((primary - secondary) / seamWidth, 0.0, 1.0);
    float seamMix = mappingBlend * seamMixRaw * seamMixRaw * (3.0 - 2.0 * seamMixRaw);
    if (seamMix <= 0.001) return oneHot;

    float power = 1.0 + (1.0 - seamMix) * 11.0;
    vec3 softWeights = pow(absN, vec3(power));
    softWeights /= dot(softWeights, vec3(1.0)) + 1e-6;

    vec3 blendedWeights = mix(oneHot, softWeights, seamMix);
    return blendedWeights / (dot(blendedWeights, vec3(1.0)) + 1e-6);
  }

  // Sample layer l after applying scale + tiling (aspect-corrected)
  float sampleMap(int l, vec2 rawUV) {
    vec2 uv = (rawUV * layerAspect[l]) / layerScale[l] + layerOffset[l];
    float c = cos(layerRot[l]); float s = sin(layerRot[l]);
    uv -= 0.5;
    uv  = vec2(c * uv.x - s * uv.y, s * uv.x + c * uv.y);
    uv += 0.5;
    float h = 0.0;
    if      (l == 0) h = texture2D(map0, uv).r;
    else if (l == 1) h = texture2D(map1, uv).r;
    else if (l == 2) h = texture2D(map2, uv).r;
    else             h = texture2D(map3, uv).r;
    return h;
  }

  // Compute layer l's raw height (0..1 grey) at a world-space point.
  // projN  = face-stable projection normal (for axis selection)
  // blendN = smooth / interpolated normal  (for blend weights)
  float computeHeightAtPoint(int l, vec3 pos, vec3 projN, vec3 blendN) {
    int mappingMode = layerMode[l];
    float mappingBlend = layerBlend[l];
    float seamBandWidth = layerSeamBand[l];
    vec3 rel = pos - boundsCenter;
    float maxDim = max(boundsSize.x, max(boundsSize.y, boundsSize.z));
    float md = max(maxDim, 1e-4);

    if (mappingMode == 0) {
      return sampleMap(l, vec2((pos.x - boundsMin.x) / md, (pos.y - boundsMin.y) / md));

    } else if (mappingMode == 1) {
      return sampleMap(l, vec2((pos.x - boundsMin.x) / md, (pos.z - boundsMin.z) / md));

    } else if (mappingMode == 2) {
      return sampleMap(l, vec2((pos.y - boundsMin.y) / md, (pos.z - boundsMin.z) / md));

    } else if (mappingMode == 3) {
      // Cylinder axis is +Z. Center XY and radius are user-controllable so
      // pie-slice / off-center parts can be projected without distortion.
      vec2 cylRel2 = pos.xy - layerCylCenter[l];
      float r = max(layerCylRadius[l], 1e-4);
      float C = TWO_PI * r;
      float u_cyl = atan(cylRel2.y, cylRel2.x) / TWO_PI + 0.5;
      float v_cyl = (pos.z - boundsMin.z) / C;

      // Seam smoothing: cross-fade between left-side and right-side texture
      // continuations at the atan2 wrap point. Each side samples the texture
      // with a smoothly varying UV (no discontinuity), preserving full detail.
      float seamBand = seamBandWidth * 0.1;
      float seamDist = min(u_cyl, 1.0 - u_cyl);
      float hSide;
      if (seamBand > 0.001 && seamDist < seamBand) {
        float d = u_cyl < 0.5 ? u_cyl : u_cyl - 1.0;
        float t = smoothstep(0.0, 1.0, (d + seamBand) / (2.0 * seamBand));
        float hLeft  = sampleMap(l, vec2(1.0 + d, v_cyl));
        float hRight = sampleMap(l, vec2(d, v_cyl));
        hSide = mix(hLeft, hRight, t);
      } else {
        hSide = sampleMap(l, vec2(u_cyl, v_cyl));
      }

      if (mappingBlend < 0.001) return hSide;
      float capThreshold = cos(radians(layerCapAngle[l]));
      float blendHalf = seamBandWidth * 0.5;
      float capW = smoothstep(capThreshold - blendHalf, capThreshold + blendHalf, abs(blendN.z));
      float hCap  = sampleMap(l, vec2(cylRel2.x / C + 0.5, cylRel2.y / C + 0.5));
      return mix(hSide, hCap, capW);

    } else if (mappingMode == 4) {
      float r     = length(rel);
      float phi   = acos(clamp(rel.z / max(r, 1e-4), -1.0, 1.0));
      float u_sph = atan(rel.y, rel.x) / TWO_PI + 0.5;
      float v_sph = phi / PI;

      // Seam smoothing: cross-fade at the atan2 wrap
      float seamBand = seamBandWidth * 0.1;
      float seamDist = min(u_sph, 1.0 - u_sph);
      if (seamBand > 0.001 && seamDist < seamBand) {
        float d = u_sph < 0.5 ? u_sph : u_sph - 1.0;
        float t = smoothstep(0.0, 1.0, (d + seamBand) / (2.0 * seamBand));
        float hLeft  = sampleMap(l, vec2(1.0 + d, v_sph));
        float hRight = sampleMap(l, vec2(d, v_sph));
        return mix(hLeft, hRight, t);
      }
      return sampleMap(l, vec2(u_sph, v_sph));

    } else if (mappingMode == 7) {
      // U = angle, V = distance along the part's profile (mirror of
      // MODE_SPHERICAL_FLAT in mapping.js; profile grid built in profileV.js).
      float refV = PI * 0.5 * md;
      float u_sph = atan(rel.y, rel.x) / TWO_PI + 0.5;
      float v_sph = rel.z / refV + 0.5;
      if (profileOn > 0.5) {
        float pv = profileAttrOn > 0.5 ? gProfV : profileV(length(rel.xy), rel.z);
        v_sph = (pv - 0.5 * boundsSize.z) / refV + 0.5;
      }

      float seamBand = seamBandWidth * 0.1;
      float seamDist = min(u_sph, 1.0 - u_sph);
      if (seamBand > 0.001 && seamDist < seamBand) {
        float d = u_sph < 0.5 ? u_sph : u_sph - 1.0;
        float t = smoothstep(0.0, 1.0, (d + seamBand) / (2.0 * seamBand));
        return mix(sampleMap(l, vec2(1.0 + d, v_sph)), sampleMap(l, vec2(d, v_sph)), t);
      }
      return sampleMap(l, vec2(u_sph, v_sph));

    } else if (mappingMode == 5) {
      vec3 blend = abs(projN);
      blend = pow(blend, vec3(4.0));
      blend /= dot(blend, vec3(1.0)) + 1e-4;
      // Flip U based on normal sign so opposite faces show correct (non-mirrored) text.
      float yzU = (pos.y - boundsMin.y) / md;
      if (projN.x < 0.0) yzU = -yzU;
      float xzU = (pos.x - boundsMin.x) / md;
      if (projN.y > 0.0) xzU = -xzU;
      float xyU = (pos.x - boundsMin.x) / md;
      if (projN.z < 0.0) xyU = -xyU;
      float hXY = sampleMap(l, vec2(xyU, (pos.y - boundsMin.y) / md));
      float hXZ = sampleMap(l, vec2(xzU, (pos.z - boundsMin.z) / md));
      float hYZ = sampleMap(l, vec2(yzU, (pos.z - boundsMin.z) / md));
      return hXY * blend.z + hXZ * blend.y + hYZ * blend.x;

    } else {
      // Flip U based on normal sign so opposite faces show correct (non-mirrored) text.
      float yzU = (pos.y - boundsMin.y) / md;
      if (projN.x < 0.0) yzU = -yzU;
      float xzU = (pos.x - boundsMin.x) / md;
      if (projN.y > 0.0) xzU = -xzU;
      float xyU = (pos.x - boundsMin.x) / md;
      if (projN.z < 0.0) xyU = -xyU;
      float hYZ = sampleMap(l, vec2(yzU, (pos.z - boundsMin.z) / md));
      float hXZ = sampleMap(l, vec2(xzU, (pos.z - boundsMin.z) / md));
      float hXY = sampleMap(l, vec2(xyU, (pos.y - boundsMin.y) / md));
      vec3 bN = blendN;
      vec3 absFaceN = abs(projN);
      float facePrimary = max(absFaceN.x, max(absFaceN.y, absFaceN.z));
      float faceSecondary = absFaceN.x + absFaceN.y + absFaceN.z - facePrimary
                          - min(absFaceN.x, min(absFaceN.y, absFaceN.z));
      if (facePrimary - faceSecondary <= CUBIC_AXIS_EPSILON) bN = projN;
      vec3 wts = cubicBlendWeights(bN, mappingBlend, seamBandWidth);
      return hYZ * wts.x + hXZ * wts.y + hXY * wts.z;
    }
  }

  // Layer l's signed height in mm at a point (grey, centred if symmetric,
  // times the layer's amplitude) — before any mask weight.
  float layerHeightMm(int l, vec3 pos, vec3 projN, vec3 blendN) {
    float h = computeHeightAtPoint(l, pos, projN, blendN);
    if (layerSymmetric[l] == 1) h = h - 0.5;
    return h * layerAmp[l];
  }

  // Composite the layers' heights with per-layer weights w (mask × falloff ×
  // angle mask): later layers cover the ones below, or add to them.
  float compositeHeight(vec3 pos, vec3 projN, vec3 blendN, vec4 w) {
    float H = 0.0;
    for (int l = 0; l < MAX_LAYERS; l++) {
      if (l >= layerCount) break;
      float wl = w[l];
      float hl = layerHeightMm(l, pos, projN, blendN) * wl;
      if (layerAdd[l] == 1) H += hl;
      else H = H * (1.0 - wl) + hl;
    }
    return H;
  }
`;

const vertexShader = /* glsl */`
  precision highp float;
  ${sharedGLSL}

  attribute vec3  smoothNormal;
  attribute vec3  faceNormal;
  attribute vec4  layerMask;      // per-layer user mask (0 = excluded, 1 = textured, between = soft brush)
  attribute vec4  layerFalloff;   // per-layer boundary falloff (0 at a mask edge → 1 beyond the falloff distance)
  attribute float boundaryMaskTypeAttr;
  attribute float profV;          // Spherical (Adaptive): V from the exact surface lookup (profileV.js)
  varying float vProfV;

  varying vec3  vModelPos;    // ORIGINAL model-space position → UV computation in fragment
  varying vec3  vModelNormal; // model-space face normal       → stable UV blending
  varying vec3  vViewPos;     // view-space position (possibly displaced) → TBN & specular
  varying vec3  vNormal;      // view-space normal → lighting
  varying vec3  vSmoothNormal; // view-space smooth normal → smooth shading on masked faces
  varying vec4  vLayerMask;
  varying vec4  vLayerFalloff;
  varying float vAngleMask;   // angle mask (hard per-face)
  varying float vMaskType;    // boundary mask type (0 = user mask, 1 = angle mask)

  #include <clipping_planes_pars_vertex>

  void main() {
    vec3 safeN = length(normal) > 1e-6 ? normalize(normal) : vec3(0.0, 0.0, 1.0);
    // Use the true geometric face normal for angle masking so that
    // smooth/interpolated normals from subdivision don't cause mask bleeding.
    vec3 fN = length(faceNormal) > 1e-6 ? normalize(faceNormal) : safeN;
    vec3 pos = position;

    // Surface angle masking — hard per-face cutoff using flat face normal
    float surfaceAngle = degrees(acos(clamp(abs(fN.z), 0.0, 1.0)));
    float angleMask = 1.0;
    if (fN.z <  0.0 && bottomAngleLimit >= 1.0)
      angleMask = min(angleMask, surfaceAngle > bottomAngleLimit ? 1.0 : 0.0);
    if (fN.z >= 0.0 && topAngleLimit >= 1.0)
      angleMask = min(angleMask, surfaceAngle > topAngleLimit ? 1.0 : 0.0);
    vLayerMask    = layerMask;
    vLayerFalloff = layerFalloff;
    vAngleMask    = angleMask;
    vMaskType     = boundaryMaskTypeAttr;
    gProfV = profV;
    vProfV = profV;

    if (useDisplacement == 1) {
      float h = compositeHeight(position, safeN, safeN, layerMask * layerFalloff * angleMask);

      // Displace along smooth normal so all copies of the same position
      // arrive at the same point (watertight, no cracks).
      vec3 sN = length(smoothNormal) > 1e-6 ? normalize(smoothNormal) : safeN;
      pos = position + sN * (h * printZFactor(sN));
      // Overhang protection: never move a vertex below its original Z.
      if (noDownwardZ == 1 && pos.z < position.z) pos.z = position.z;
    }

    // Always pass the ORIGINAL position for UV computation in the fragment shader.
    vModelPos    = position;
    vModelNormal = fN;
    // Clipped (section view) on the displaced position, so the cut follows the preview surface.
    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    #include <clipping_planes_vertex>
    vViewPos     = mvPosition.xyz;
    vNormal      = normalize(normalMatrix * fN);
    vec3 sN = length(smoothNormal) > 1e-6 ? normalize(smoothNormal) : safeN;
    vSmoothNormal = normalize(normalMatrix * sN);
    gl_Position  = projectionMatrix * mvPosition;
  }
`;

const fragmentShader = /* glsl */`
  precision highp float;
  ${sharedGLSL}

  uniform sampler2D boundaryEdgeTex;
  uniform int       boundaryEdgeCount;
  uniform float     boundaryEdgeTexWidth;
  uniform float     boundaryFalloffDist;
  uniform int       boundaryFalloffCurve; // 0 = linear, 1 = s-curve, 2 = ease-in
  uniform vec3      texturedColor;        // preview colour of textured surfaces
  uniform vec3      untexturedColor;      // ...and of untextured ones (angle-masked: darker)
  uniform vec3      texturedColorLow;     // Personal: colour of the relief's low parts ...
  uniform int       heightTint;           // ... when 1 (texturedColor = the high parts)
  uniform int       layeredTint;          // 1 = several layers: surfaces the active layer leaves alone are neutral grey

  varying vec3  vModelPos;
  varying vec3  vModelNormal;
  varying vec3  vViewPos;
  varying vec3  vNormal;
  varying vec3  vSmoothNormal;
  varying vec4  vLayerMask;
  varying vec4  vLayerFalloff;
  varying float vAngleMask;
  varying float vMaskType;
  varying float vProfV;

  #include <clipping_planes_pars_fragment>

  // Fold layer l's screen-space height gradient (scaled by its amplitude and
  // weighted by wl) into the running bump sums with the over/add recurrence.
  // Personal: hSum composites the height the same way (0 = low, 1 = high;
  // a negative amplitude pushes in, so its high parts are the low ones).
  void bumpLayer(int l, vec3 PN, float wl, inout float dhx, inout float dhy, inout float coverSum, inout float hSum) {
    float hRaw = computeHeightAtPoint(l, vModelPos, PN, vModelNormal);
    float gx = dFdx(hRaw) * layerAmp[l];
    float gy = dFdy(hRaw) * layerAmp[l];
    float hv = layerAmp[l] < 0.0 ? 1.0 - hRaw : hRaw;
    if (layerAdd[l] == 1) {
      dhx += gx * wl; dhy += gy * wl; coverSum += wl;
      hSum += (hv - 0.5) * wl;
    } else {
      dhx = dhx * (1.0 - wl) + gx * wl;
      dhy = dhy * (1.0 - wl) + gy * wl;
      coverSum = coverSum * (1.0 - wl) + wl;
      hSum = hSum * (1.0 - wl) + hv * wl;
    }
  }

  void main() {
    gProfV = vProfV;
    // Flip normal for back faces so flipped-winding geometry still lights correctly.
    vec3 N = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);

    // Face-stable projection normal via dFdx, shared by every layer.
    vec3 _dpx = dFdx(vModelPos);
    vec3 _dpy = dFdy(vModelPos);
    vec3 _fN  = cross(_dpx, _dpy);
    vec3 PN   = length(_fN) > 1e-10 ? normalize(_fN) : vModelNormal;

    // Per-layer weights: user mask × boundary falloff × angle mask.
    vec4 w = vLayerMask * vLayerFalloff * vAngleMask;

    // Per-fragment boundary falloff for bump-only mode, on the active layer.
    // On coarse meshes the vertex attribute cannot produce a gradient (too
    // few vertices), so we compute the distance from each pixel to the
    // nearest boundary edge.
    if (useDisplacement == 0 && boundaryFalloffDist > 0.001 && boundaryEdgeCount > 0) {
      float minDist = boundaryFalloffDist;
      for (int i = 0; i < 64; i++) {
        if (i >= boundaryEdgeCount) break;
        float uA = (float(i * 2) + 0.5) / boundaryEdgeTexWidth;
        float uB = (float(i * 2 + 1) + 0.5) / boundaryEdgeTexWidth;
        vec3 ea = texture2D(boundaryEdgeTex, vec2(uA, 0.5)).xyz;
        vec3 eb = texture2D(boundaryEdgeTex, vec2(uB, 0.5)).xyz;
        vec3 ab = eb - ea;
        float abLen2 = dot(ab, ab);
        float t = clamp(dot(vModelPos - ea, ab) / max(abLen2, 1e-10), 0.0, 1.0);
        float d = length(vModelPos - (ea + t * ab));
        if (d < minDist) { minDist = d; if (d < 1e-4) break; }
      }
      float bf = clamp(minDist / boundaryFalloffDist, 0.0, 1.0);
      // Transition curve — must match applyFalloffCurve in main.js and the
      // export ramp in displacement.js.
      if      (boundaryFalloffCurve == 1) bf = bf * bf * (3.0 - 2.0 * bf);
      else if (boundaryFalloffCurve == 2) bf = bf * bf;
      if      (activeLayer == 0) w.x *= bf;
      else if (activeLayer == 1) w.y *= bf;
      else if (activeLayer == 2) w.z *= bf;
      else                       w.w *= bf;
    }

    // ── Bump mapping via screen-space height derivatives ──────────────────
    // Derivatives are taken on each layer's RAW height and weighted
    // afterwards, so 2×2 pixel quads spanning mask boundaries don't produce
    // large derivative spikes that bleed bump artifacts across the edge.
    // The weighted sums follow the same over/add recurrence as the height,
    // so the bump matches the composited relief. coverSum tracks how much of
    // the fragment any layer textures (shading blends to the smooth normal
    // where nothing does).
    //
    // One straight-line block per layer, NOT a loop: ANGLE's Direct3D
    // backend (Chrome/Edge on Windows) turns dFdx/dFdy inside a loop that
    // breaks on a uniform into code that silently yields zero, which made the
    // preview surface look flat while the silhouette still displaced.
    float dhx = 0.0, dhy = 0.0, coverSum = 0.0, hSum = 0.5;
    bumpLayer(0, PN, w.x, dhx, dhy, coverSum, hSum);
    if (layerCount > 1) bumpLayer(1, PN, w.y, dhx, dhy, coverSum, hSum);
    if (layerCount > 2) bumpLayer(2, PN, w.z, dhx, dhy, coverSum, hSum);
    if (layerCount > 3) bumpLayer(3, PN, w.w, dhx, dhy, coverSum, hSum);
    coverSum = clamp(coverSum, 0.0, 1.0);
    float zf = printZFactor(PN);
    dhx *= zf; dhy *= zf;

    vec3 dp1 = dFdx(vViewPos);
    vec3 dp2 = dFdy(vViewPos);

    vec3 T = dp1 - dot(dp1, N) * N;
    vec3 B = dp2 - dot(dp2, N) * N;
    float lenT = length(T);
    float lenB = length(B);
    T = lenT > 1e-5 ? T / lenT : vec3(1.0, 0.0, 0.0);
    B = lenB > 1e-5 ? B / lenB : vec3(0.0, 1.0, 0.0);

    // When vertex displacement is active, reduce bump strength: the macro shape
    // is already physical; bump only adds sub-vertex fine detail.
    float posScale = max(length(dp1) + length(dp2), 1e-6);
    float bumpStr  = useDisplacement == 1
      ? 2.0 / posScale
      : 6.0 / posScale;

    vec3 bumpVec = N - bumpStr * (dhx * T + dhy * B);
    vec3 bumpN = length(bumpVec) > 1e-6 ? normalize(bumpVec) : N;

    // On fully masked faces the bump derivatives are zero, so bumpN falls
    // back to the flat face normal → faceted/static look.  Blend toward
    // the smooth interpolated normal so masked areas get smooth shading.
    vec3 smoothN = normalize(vSmoothNormal) * (gl_FrontFacing ? 1.0 : -1.0);
    bumpN = mix(smoothN, bumpN, coverSum);

    // ── Shading ───────────────────────────────────────────────────────────
    // Compute lighting identically for ALL surfaces using the teal base so
    // that specular highlights, diffuse response, and view-dependent shading
    // are perfectly consistent everywhere.  Mask tinting is applied AFTER
    // lighting as a colour blend so masked areas keep the same glossy look.
    vec3 tealBase      = texturedColor;
    // Personal: material colours - low parts in one colour, high in the other.
    if (heightTint == 1) tealBase = mix(texturedColorLow, texturedColor, smoothstep(0.15, 0.85, clamp(hSum, 0.0, 1.0)));
    // Single layer: the familiar orange (painted out) and dark grey (angle
    // mask). Several layers: everything the active layer does not cover is a
    // plain neutral grey, so "teal = active layer" reads at a glance and the
    // other layers' relief still shows through the shading.
    vec3 inactiveGrey  = vec3(0.55, 0.57, 0.59);
    vec3 userMaskColor = layeredTint == 1 ? inactiveGrey : untexturedColor;
    vec3 angleMaskColor = layeredTint == 1 ? inactiveGrey : untexturedColor * 0.6;

    vec3 L1 = normalize(vec3( 0.5,  0.8,  1.0));
    vec3 L2 = normalize(vec3(-0.5, -0.2, -0.6));
    vec3 V  = normalize(-vViewPos);

    float diff1 = max(dot(bumpN, L1), 0.0);
    float diff2 = max(dot(bumpN, L2), 0.0) * 0.35;

    vec3 H1   = normalize(L1 + V);
    float spec = pow(max(dot(bumpN, H1), 0.0), 64.0) * 0.60;

    // Lit teal (identical for textured and masked surfaces)
    vec3 litTeal = tealBase * 0.55
                 + tealBase * diff1 * vec3(1.00, 0.96, 0.88) * 0.55
                 + tealBase * diff2 * vec3(0.80, 0.60, 0.50) * 0.15
                 + vec3(spec);

    // Mask tint shows the ACTIVE layer's mask: pick colour by mask type,
    // compute the same lighting with that base.
    float userMask   = activeLayer == 0 ? vLayerMask.x : activeLayer == 1 ? vLayerMask.y : activeLayer == 2 ? vLayerMask.z : vLayerMask.w;
    float activeMask = activeLayer == 0 ? w.x : activeLayer == 1 ? w.y : activeLayer == 2 ? w.z : w.w;
    float maskEffect = 1.0 - activeMask; // 0 = fully textured, 1 = fully masked
    // Any user-mask coverage (hard 0 or soft-brush fractions) tints in the
    // user colour; only fully unmasked pixels defer to the boundary type.
    float effectiveMaskType = mix(vMaskType, 0.0, step(0.001, 1.0 - userMask));
    vec3 maskBase = mix(userMaskColor, angleMaskColor, effectiveMaskType);
    vec3 litMask = maskBase * 0.55
                 + maskBase * diff1 * vec3(1.00, 0.96, 0.88) * 0.55
                 + maskBase * diff2 * vec3(0.80, 0.60, 0.50) * 0.15
                 + vec3(spec);

    // Blend: 100% mask colour at the boundary, fading to 0% at falloff distance
    vec3 color = mix(litTeal, litMask, maskEffect);

    // Section view: discard last, so every dFdx/dFdy above ran in uniform control flow.
    #include <clipping_planes_fragment>
    gl_FragColor = vec4(color, 1.0);
  }
`;

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Create a ShaderMaterial for the displacement preview.
 * @param {Array<object>} layers  see updateMaterial
 * @param {object} settings       global settings, see updateMaterial
 */
export function createPreviewMaterial(layers, settings) {
  const mat = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: buildUniforms(),
    side: THREE.DoubleSide,
    clipping: true, // section view (viewer.js sets clippingPlanes)
  });
  updateMaterial(mat, layers, settings);
  return mat;
}

/**
 * Update existing ShaderMaterial uniforms in-place (no recreate).
 *
 * @param {THREE.ShaderMaterial} material
 * @param {Array<object>} layers  visible texture layers in composition order
 *   (at most MAX_LAYERS), each: { texture, mappingMode, scaleU, scaleV,
 *   offsetU, offsetV, rotation, amplitude, symmetricDisplacement,
 *   mappingBlend, seamBandWidth, capAngle, cylinderCenterX, cylinderCenterY,
 *   cylinderRadius, textureAspectU, textureAspectV, blendAdd }
 * @param {object} settings  { bounds, bottomAngleLimit, topAngleLimit,
 *   noDownwardZ, useDisplacement, printZScale (Z height multiplier, 1 = off),
 *   activeLayer (index into `layers`),
 *   boundaryFalloff, boundaryFalloffCurve (the active layer's, for the
 *   per-fragment edge falloff), layeredTint (grey instead of orange for
 *   surfaces outside the active layer) }
 */
export function updateMaterial(material, layers, settings) {
  const u = material.uniforms;
  const b = settings.bounds || {
    min:    new THREE.Vector3(),
    size:   new THREE.Vector3(1, 1, 1),
    center: new THREE.Vector3(),
  };
  const n = Math.min(layers.length, MAX_LAYERS);
  u.layerCount.value  = n;
  u.activeLayer.value = Math.max(0, Math.min(n - 1, settings.activeLayer ?? 0));
  for (let l = 0; l < MAX_LAYERS; l++) {
    const L = l < n ? layers[l] : null;
    const mapU = u['map' + l];
    const tex = L && L.texture ? L.texture : _fallbackTexture();
    if (mapU.value !== tex) mapU.value = tex;
    const mode = L ? (L.mappingMode ?? MODE_TRIPLANAR) : MODE_TRIPLANAR;
    u.layerMode.value[l] = mode;
    // scaleU/scaleV are absolute mm; the shader works in normalized UV
    // space, so convert to the mode's relative factors on the CPU.
    const rel = L ? scaleMmToRelative(mode, L, b) : { u: 1, v: 1 };
    u.layerScale.value[l * 2]     = rel.u;
    u.layerScale.value[l * 2 + 1] = rel.v;
    u.layerAmp.value[l]           = L ? (L.amplitude ?? 0) : 0;
    u.layerOffset.value[l * 2]     = L ? (L.offsetU ?? 0) : 0;
    u.layerOffset.value[l * 2 + 1] = L ? (L.offsetV ?? 0) : 0;
    u.layerRot.value[l]            = L ? (L.rotation ?? 0) * Math.PI / 180 : 0;
    u.layerCylCenter.value[l * 2]     = L ? (L.cylinderCenterX ?? b.center.x) : 0;
    u.layerCylCenter.value[l * 2 + 1] = L ? (L.cylinderCenterY ?? b.center.y) : 0;
    u.layerCylRadius.value[l]  = L ? (L.cylinderRadius ?? Math.max(b.size.x, b.size.y) * 0.5) : 1;
    u.layerBlend.value[l]      = L ? (L.mappingBlend ?? 0) : 0;
    u.layerSeamBand.value[l]   = L ? (L.seamBandWidth ?? 0.35) : 0.35;
    u.layerCapAngle.value[l]   = L ? (L.capAngle ?? 20) : 20;
    u.layerSymmetric.value[l]  = L && L.symmetricDisplacement ? 1 : 0;
    u.layerAspect.value[l * 2]     = L ? (L.textureAspectU ?? 1) : 1;
    u.layerAspect.value[l * 2 + 1] = L ? (L.textureAspectV ?? 1) : 1;
    u.layerAdd.value[l]        = L && L.blendAdd ? 1 : 0;
  }
  u.boundsMin.value.copy(b.min);
  u.boundsSize.value.copy(b.size);
  u.boundsCenter.value.copy(b.center);
  u.bottomAngleLimit.value = settings.bottomAngleLimit ?? 5.0;
  u.topAngleLimit.value    = settings.topAngleLimit    ?? 0.0;
  u.noDownwardZ.value      = settings.noDownwardZ      ? 1 : 0;
  u.useDisplacement.value  = settings.useDisplacement  ? 1 : 0;
  u.printZScale.value      = settings.printZScale      ?? 1;
  const prof = b.profile || null;
  u.profileOn.value = prof ? 1 : 0;
  u.profileAttrOn.value = prof && prof.sDist ? 1 : 0;
  if (prof) {
    u.profileTex.value = _profileTexture(prof);
    u.profileDims.value.set(prof.nr, prof.nz, prof.cell, prof.zMin);
  }
  u.boundaryFalloffDist.value  = settings.boundaryFalloff ?? 0.0;
  u.boundaryFalloffCurve.value = FALLOFF_CURVE_INDEX[settings.boundaryFalloffCurve] ?? 0;
  u.layeredTint.value = settings.layeredTint ? 1 : 0;
  u.texturedColor.value.set(..._previewColors.textured);
  u.untexturedColor.value.set(..._previewColors.untextured);
  u.heightTint.value = _previewColors.texturedLow ? 1 : 0;
  if (_previewColors.texturedLow) u.texturedColorLow.value.set(..._previewColors.texturedLow);
}

// ── Internal ──────────────────────────────────────────────────────────────────

function buildUniforms() {
  return {
    map0: { value: _fallbackTexture() },
    map1: { value: _fallbackTexture() },
    map2: { value: _fallbackTexture() },
    map3: { value: _fallbackTexture() },
    layerCount:     { value: 0 },
    activeLayer:    { value: 0 },
    layerMode:      { value: new Int32Array(MAX_LAYERS) },
    layerScale:     { value: new Float32Array(MAX_LAYERS * 2) },
    layerAmp:       { value: new Float32Array(MAX_LAYERS) },
    layerOffset:    { value: new Float32Array(MAX_LAYERS * 2) },
    layerRot:       { value: new Float32Array(MAX_LAYERS) },
    layerCylCenter: { value: new Float32Array(MAX_LAYERS * 2) },
    layerCylRadius: { value: new Float32Array(MAX_LAYERS) },
    layerBlend:     { value: new Float32Array(MAX_LAYERS) },
    layerSeamBand:  { value: new Float32Array(MAX_LAYERS) },
    layerCapAngle:  { value: new Float32Array(MAX_LAYERS) },
    layerSymmetric: { value: new Int32Array(MAX_LAYERS) },
    layerAspect:    { value: new Float32Array(MAX_LAYERS * 2) },
    layerAdd:       { value: new Int32Array(MAX_LAYERS) },
    boundsMin:        { value: new THREE.Vector3() },
    boundsSize:       { value: new THREE.Vector3(1, 1, 1) },
    boundsCenter:     { value: new THREE.Vector3() },
    bottomAngleLimit: { value: 5.0 },
    topAngleLimit:    { value: 0.0 },
    noDownwardZ:      { value: 0 },
    useDisplacement:  { value: 0 },
    printZScale:      { value: 1 },
    profileTex:       { value: createFallbackDataTexture() },
    profileOn:        { value: 0 },
    profileAttrOn:    { value: 0 },
    profileDims:      { value: new THREE.Vector4(1, 1, 1, 0) },
    boundaryEdgeTex:      { value: createFallbackDataTexture() },
    boundaryEdgeCount:    { value: 0 },
    boundaryEdgeTexWidth: { value: 1.0 },
    boundaryFalloffDist:  { value: 0.0 },
    boundaryFalloffCurve: { value: 0 },
    layeredTint:          { value: 0 },
    texturedColor:        { value: new THREE.Vector3(..._previewColors.textured) },
    untexturedColor:      { value: new THREE.Vector3(..._previewColors.untextured) },
    texturedColorLow:     { value: new THREE.Vector3(..._previewColors.texturedLow ?? _previewColors.textured) },
    heightTint:           { value: _previewColors.texturedLow ? 1 : 0 },
  };
}

// Maps settings.boundaryFalloffCurve to the shader's integer uniform.
const FALLOFF_CURVE_INDEX = { linear: 0, scurve: 1, ease: 2 };

// One shared mid-grey texture for unused layer slots (never displaces).
let _fallback = null;
function _fallbackTexture() {
  if (_fallback) return _fallback;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 4;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, 4, 4);
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  _fallback = t;
  return t;
}

const _profAttrCache = new WeakMap();   // geometry → { prof, center, version, count } the attribute was built for, and `raw`: V before any joint fit
/** Set the shader's per-vertex `profV` (exact profile V); no-op when current. */
export function setProfileAttr(geometry, prof, center) {
  const pos = geometry && geometry.attributes.position;
  if (!pos || !prof || !prof.sDist) return;
  const c = _profAttrCache.get(geometry);
  const same = c && c.prof.sTris === prof.sTris && c.cx === center.x && c.cy === center.y && c.cz === center.z
      && c.version === pos.version && c.count === pos.count;
  if (same && c.prof === prof && geometry.attributes.profV) return;
  let attr = geometry.getAttribute('profV');
  if (!attr || attr.array.length !== pos.count) {
    attr = new THREE.BufferAttribute(new Float32Array(pos.count), 1);
    geometry.setAttribute('profV', attr);
  }
  const a = attr.array;
  // A joint fit only scales and shifts V, so a refit reuses the slow surface lookup.
  const k = prof.vScale ?? 1, shift = prof.vShift ?? 0;
  const raw = same ? c.raw : new Float32Array(pos.count);
  // Preview meshes repeat each point about six times: look it up once.
  const first = same ? null : new QuantizedPointMap(1e4, Math.min(Math.ceil(pos.count / 4), 1 << 22));
  if (!same) for (let i = 0; i < pos.count; i++) {
    const j = first.getOrSet(pos.getX(i), pos.getY(i), pos.getZ(i), i);
    if (j !== i) { raw[i] = raw[j]; continue; }
    raw[i] = (sampleProfileSurface(prof, pos.getX(i) - center.x, pos.getY(i) - center.y, pos.getZ(i) - center.z) - shift) / k;
  }
  for (let i = 0; i < pos.count; i++) a[i] = raw[i] * k + shift;
  attr.needsUpdate = true;
  _profAttrCache.set(geometry, { prof, raw, cx: center.x, cy: center.y, cz: center.z, version: pos.version, count: pos.count });
}

// One float texture per profile grid (profileV.js), made on first use.
const _profileTextures = new WeakMap();
function _profileTexture(prof) {
  let t = _profileTextures.get(prof);
  if (!t) {
    t = new THREE.DataTexture(prof.data, prof.nr, prof.nz, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = THREE.NearestFilter;
    t.magFilter = THREE.NearestFilter;
    t.needsUpdate = true;
    _profileTextures.set(prof, t);
  }
  return t;
}

function createFallbackDataTexture() {
  const data = new Float32Array(4);
  const t = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat, THREE.FloatType);
  t.minFilter = THREE.NearestFilter;
  t.magFilter = THREE.NearestFilter;
  t.needsUpdate = true;
  return t;
}
