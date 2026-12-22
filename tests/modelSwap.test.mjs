import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// main.js needs a DOM, so run just _swapModel against stubs.
const src = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const swap = src.slice(src.indexOf('async function _swapModel'), src.indexOf('async function _removeModel'));

test('swapping models keeps each model\'s own cylinder axis', async () => {
  const settings = { cylinderCenterX: 1, cylinderCenterY: 2, cylinderRadius: 3 };   // model A is loaded
  let layer;
  const nop = () => {};
  const ctx = vm.createContext({
    settings,
    _models: { activeId: 1, items: [{ id: 2, stl: 'x', cyl: { x: 4, y: 5, r: 6 } }] },
    _modelSwapping: false, _modelSwapHooks: [], paintTree: null,
    _captureActiveModel: nop,
    _storeActiveLayer: () => { layer = { ...settings }; },
    _materialiseActiveLayer: () => Object.assign(settings, layer),
    handleModelFile: async () => Object.assign(settings, { cylinderCenterX: null, cylinderCenterY: null, cylinderRadius: null }),
    File: class {}, THREE: { Quaternion: class { fromArray() { return this; } normalize() { return { w: 1 }; } } },
    updateCylinderUIVisibility: nop, _renderLayerStrip: nop, refreshExclusionOverlay: nop, updatePreview: nop,
    _clearUndoStacks: nop, _scheduleSessionSave: nop, _renderModelBar: nop,
  });
  vm.runInContext(swap, ctx);
  assert.equal(await ctx._swapModel(2), true);
  assert.deepEqual({ ...settings }, { cylinderCenterX: 4, cylinderCenterY: 5, cylinderRadius: 6 });
});
