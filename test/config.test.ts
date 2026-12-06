import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigStore, HW_ACCELS, adoptLegacyDataDir } from '../src/config.ts';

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

test('new installs convert with NVIDIA graphics first, and list it first', () => {
  assert.equal(new ConfigStore(scratch()).config.hwAccel, 'nvenc');
  assert.equal(HW_ACCELS[0], 'nvenc');
});

test('upscaling starts off and only accepts booleans', () => {
  const store = new ConfigStore(scratch());
  assert.equal(store.config.upscale, false);
  store.update({ upscale: 'yes' as any });
  assert.equal(store.config.upscale, false);
  store.update({ upscale: true });
  assert.equal(store.config.upscale, true);
});
