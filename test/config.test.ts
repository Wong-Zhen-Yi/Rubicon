import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigStore, HW_ACCELS, UPSCALE_PRESETS, UPSCALE_TARGETS, adoptLegacyDataDir, defaultHwAccel, hwAccelOptions } from '../src/config.ts';

function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-config-'));
}

test('moves the Open Video Stream data folder to the new name', () => {
  const root = scratch();
  const legacy = path.join(root, 'OpenVideoStream');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'config.json'), '{}');
  const dir = path.join(root, 'Rubicon');
  assert.equal(adoptLegacyDataDir(dir, legacy), dir);
  assert.ok(fs.existsSync(path.join(dir, 'config.json')));
  assert.ok(!fs.existsSync(legacy));
});

test('leaves an existing Rubicon folder alone', () => {
  const root = scratch();
  const legacy = path.join(root, 'OpenVideoStream');
  const dir = path.join(root, 'Rubicon');
  fs.mkdirSync(legacy);
  fs.mkdirSync(dir);
  assert.equal(adoptLegacyDataDir(dir, legacy), dir);
  assert.ok(fs.existsSync(legacy));
});

test('uses the new name when there is no old folder', () => {
  const root = scratch();
  const dir = path.join(root, 'Rubicon');
  assert.equal(adoptLegacyDataDir(dir, path.join(root, 'OpenVideoStream')), dir);
  assert.ok(!fs.existsSync(dir));
});

test('new installs prefer VideoToolbox on macOS and NVIDIA elsewhere', () => {
  assert.equal(defaultHwAccel('darwin'), 'videotoolbox');
  assert.equal(hwAccelOptions('darwin')[0], 'videotoolbox');
  assert.equal(defaultHwAccel('linux'), 'nvenc');
  assert.equal(defaultHwAccel('win32'), 'nvenc');
  assert.equal(hwAccelOptions('linux')[0], 'nvenc');
  const expected = process.platform === 'darwin' ? 'videotoolbox' : 'nvenc';
  assert.equal(new ConfigStore(scratch()).config.hwAccel, expected);
  assert.equal(HW_ACCELS[0], expected);
});

test('upscaling starts off and only accepts booleans', () => {
  const store = new ConfigStore(scratch());
  assert.equal(store.config.upscale, false);
  store.update({ upscale: 'yes' as any });
  assert.equal(store.config.upscale, false);
  store.update({ upscale: true });
  assert.equal(store.config.upscale, true);
});

test('upscalePreset and upscaleTarget sanitize invalid values and create cache/placebo', () => {
  const dir = scratch();
  const store = new ConfigStore(dir);
  assert.ok(fs.existsSync(path.join(dir, 'cache', 'placebo')));
  assert.equal(store.config.upscalePreset, 'balanced');
  assert.equal(store.config.upscaleTarget, 1080);

  for (const preset of UPSCALE_PRESETS) {
    store.update({ upscalePreset: preset });
    assert.equal(store.config.upscalePreset, preset);
  }
  store.update({ upscalePreset: 'ultra' as any });
  assert.equal(store.config.upscalePreset, 'balanced');

  for (const target of UPSCALE_TARGETS) {
    store.update({ upscaleTarget: target });
    assert.equal(store.config.upscaleTarget, target);
  }
  store.update({ upscaleTarget: 720 as any });
  assert.equal(store.config.upscaleTarget, 1080);
  store.update({ upscaleTarget: '4k' as any });
  assert.equal(store.config.upscaleTarget, 1080);
});

test('local translation defaults target Hermes llama-server and Gemma GGUF', () => {
  const store = new ConfigStore(scratch());
  assert.equal(store.config.ollamaUrl, 'http://127.0.0.1:18434/v1');
  assert.equal(store.config.translateModel, 'gemma-4-E4B-it-Q4_K_M');
});

test('a saved Ollama address and model move to the Hermes defaults; a custom address stays', () => {
  const load = (saved: object) => {
    const dir = scratch();
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(saved));
    const { ollamaUrl, translateModel } = new ConfigStore(dir).config;
    return { ollamaUrl, translateModel };
  };
  const hermes = { ollamaUrl: 'http://127.0.0.1:18434/v1', translateModel: 'gemma-4-E4B-it-Q4_K_M' };
  assert.deepEqual(load({ ollamaUrl: 'http://127.0.0.1:11434', translateModel: 'qwen3:4b-instruct' }), hermes);
  const custom = { ollamaUrl: 'http://127.0.0.1:9000/v1', translateModel: 'my-model' };
  assert.deepEqual(load(custom), custom);
});
