import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// main.js needs a DOM, so run just the swap functions against stubs.
const src = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const part = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
const code = part('function _resetCylinderAxes', '/** Copy the live sidebar state')
  + part('function _captureActiveModel', '/** handleModelFile loaded')
  + part('async function _swapModel', 'async function _removeModel');

test('swapping models keeps each model\'s own cylinder axis, per layer', async () => {
  const axis = (x, y, r) => ({ cylinderCenterX: x, cylinderCenterY: y, cylinderRadius: r });
  const settings = axis(1, 2, 3);   // model A is loaded, layer 10 active
  const layers = [{ id: 10, settings: axis(0, 0, 1) }, { id: 11, settings: axis(7, 8, 9) }];
  const nop = () => {};
  const ctx = vm.createContext({
    settings, layers, activeLayer: 0,
    _models: { activeId: 1, items: [{ id: 1, stl: 'a' }, { id: 2, stl: 'b', cyl: { 10: { x: 4, y: 5, r: 6 } } }] },
    _modelSwapping: false, _modelSwapHooks: [], paintTree: null,
    currentGeometry: {}, currentStlName: 'm', currentPoseRot: { toArray: () => [0, 0, 0, 1] }, _geometryToBinarySTL: () => 'stl',
    _storeActiveLayer: () => { layers[0].settings = { ...settings }; },
    _materialiseActiveLayer: () => Object.assign(settings, layers[0].settings),
    handleModelFile: async () => { ctx._resetCylinderAxes(); return true; },
    File: class {}, THREE: { Quaternion: class { fromArray() { return this; } normalize() { return { w: 1 }; } } },
    updateCylinderUIVisibility: nop, _renderLayerStrip: nop, refreshExclusionOverlay: nop, updatePreview: nop,
    _clearUndoStacks: nop, _scheduleSessionSave: nop, _renderModelBar: nop,
  });
  vm.runInContext(code, ctx);
  const plain = o => ({ ...o });

  assert.equal(await ctx._swapModel(2), true);
  assert.deepEqual(plain(settings), axis(4, 5, 6));
  assert.deepEqual(plain(layers[1].settings), axis(null, null, null));   // B never had one

  assert.equal(await ctx._swapModel(1), true);
  assert.deepEqual(plain(settings), axis(1, 2, 3));
  assert.deepEqual(plain(layers[1].settings), axis(7, 8, 9));
});
