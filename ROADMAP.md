# Roadmap

`[ ]` todo, `[x]` done, `[?]` blocked, `[opus]`/`[haiku]` model tag

## Review fixes

- [x] `js/main.js:7161` (a13e330): `_storeActiveLayer()` now runs before the swap, so `_materialiseActiveLayer()` (7181) writes the old model's cylinder centre and radius over the new model's `e.cyl` (7172-7174). Switching A→B textures B around A's axis.
- [ ] `js/displacement.js:637` (ad1bb35): per-side crease pinning only covers crease vertices. Edge falloff and soft mask still use the old `isPinned`/`softMax`, which leaves a one-vertex dip beside the crease when falloff > 0.
- [ ] `js/stackView.js:259` (b58681a): `frameFor(p)` uses the shared `p.xy`, not the fitted `p.axis`, and "Find axes" (618) runs `layout()` without `buildMaterials()`. The stack preview textures around a different axis than the export (`personal.js:686`).
- [ ] Long comments break the one-line rule: `displacement.js:238-245`, `navCube.js:6-16`, `viewer.js:1055-1058`, `mapping.js:59-64` (`modularFits`), `profileV.js` (`sampleProfileSurface`, `surfIndex`), `personal.js:512-515` (`fitAxis`), `previewMaterial.js` (`setProfileAttr`).
- [ ] Add tests: `sampleProfileSurface`, `fitAxis`, and `modularFits` at non-zero quarter turns (`tests/modular.test.mjs` only covers rotation 0).
- [ ] [opus] Check `setProfileAttr` speed: it runs a nearest-triangle search per vertex on the main thread each time the profile changes, which may freeze large previews.

## Tasks
