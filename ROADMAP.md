# Roadmap

`[ ]` todo, `[x]` done, `[?]` blocked, `[opus]`/`[haiku]` model tag

## Review fixes

- [x] `js/main.js:7161` (a13e330): `_storeActiveLayer()` now runs before the swap, so `_materialiseActiveLayer()` (7181) writes the old model's cylinder centre and radius over the new model's `e.cyl` (7172-7174). Switching A→B textures B around A's axis.
- [x] `js/displacement.js:637` (ad1bb35): per-side crease pinning only covers crease vertices. Edge falloff and soft mask still use the old `isPinned`/`softMax`, which leaves a one-vertex dip beside the crease when falloff > 0.
- [x] `js/stackView.js:259` (b58681a): `frameFor(p)` uses the shared `p.xy`, not the fitted `p.axis`, and "Find axes" (618) runs `layout()` without `buildMaterials()`. The stack preview textures around a different axis than the export (`personal.js:686`).
- [x] Long comments break the one-line rule: `displacement.js:238-245`, `navCube.js:6-16`, `viewer.js:1055-1058`, `mapping.js:59-64` (`modularFits`), `profileV.js` (`sampleProfileSurface`, `surfIndex`), `personal.js:512-515` (`fitAxis`), `previewMaterial.js` (`setProfileAttr`).
- [x] Add tests: `sampleProfileSurface`, `fitAxis`, and `modularFits` at non-zero quarter turns (`tests/modular.test.mjs` only covers rotation 0).
- [x] [opus] Check `setProfileAttr` speed: it runs a nearest-triangle search per vertex on the main thread each time the profile changes, which may freeze large previews.
- [x] `js/main.js:7178` (2f3cd97): the swap fix restores the cylinder axis only for the active layer. Other layers keep the old model's `cylinderCenterX/Y` and `cylinderRadius` in `L.settings`, and `_previewLayers()` (2821) uses them. With two cylindrical layers and a set axis, switching A→B textures B's inactive layer around A's axis, and activating that layer loads A's axis into the sidebar. `e.cyl` (7129) also saves only the active layer's axis. Extend `tests/modelSwap.test.mjs` to a second layer.

## Tasks
