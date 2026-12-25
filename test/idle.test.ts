// Tests for PC idle detection, Rubicon activity contingencies, and idle-gated automatic scans.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { ConfigStore } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import {
  cpuBusyFraction,
  isExternalToolActive,
  markExternalToolActive,
  parseGdbusIdle,
  parseLoginctlIdle,
  parseMacHidIdle,
  parseMillisIdle,
  PcIdleMonitor,
} from '../src/idle.ts';
import { Scanner } from '../src/scanner.ts';
import { cleanupStack } from './cleanup.ts';

function fakeCpus(user: number, idle: number): os.CpuInfo[] {
  return [{
    model: 'fake',
    speed: 2000,
    times: { user, nice: 0, sys: 0, idle, irq: 0 },
  }];
}

async function waitFor(fn: () => boolean, timeoutMs = 3000, stepMs = 15): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail('Condition did not become true within timeout');
}

test('OS idle output parsers and CPU fraction calculation', () => {
  assert.equal(parseMacHidIdle('"HIDIdleTime" = 42500000000'), 42.5);
  assert.equal(parseMacHidIdle('no match here'), null);

  assert.equal(parseGdbusIdle('(uint64 125000,)\n'), 125);
  assert.equal(parseGdbusIdle(''), null);

  assert.equal(parseMillisIdle('300000\n'), 300);
  assert.equal(parseMillisIdle('-1'), null);
  assert.equal(parseMillisIdle('abc'), null);

  assert.equal(parseLoginctlIdle('IdleHint=no\nIdleSinceHintMonotonic=0\n', 1000), 0);
  assert.equal(parseLoginctlIdle('IdleHint=yes\nIdleSinceHintMonotonic=700000000\n', 1000), 300);
  assert.equal(parseLoginctlIdle('IdleHint=yes\nIdleSinceHintMonotonic=0\n', 1000), null);

  assert.equal(cpuBusyFraction({ idle: 100, total: 200 }, { idle: 200, total: 300 }), 0);
  assert.equal(cpuBusyFraction({ idle: 100, total: 200 }, { idle: 175, total: 300 }), 0.25);
  assert.equal(cpuBusyFraction({ idle: 100, total: 200 }, { idle: 100, total: 300 }), 1);
  assert.equal(cpuBusyFraction({ idle: 100, total: 200 }, { idle: 100, total: 200 }), 0);
});

test('external tool activity lease file tracks active 3D tools without storing private data', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-idle-lease-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const leaseFile = path.join(tmp, 'tool-activity.json');

  assert.equal(await isExternalToolActive(leaseFile), false);

  const before = Date.now();
  await markExternalToolActive(10_000, leaseFile);
  const raw = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
  assert.deepEqual(Object.keys(raw).sort(), ['pid', 'until']);
  assert.equal(raw.pid, process.pid);
  assert.ok(raw.until >= before + 9_000);

  assert.equal(await isExternalToolActive(leaseFile, before + 5_000), true);
  assert.equal(await isExternalToolActive(leaseFile, raw.until + 1), false);
});

test('PcIdleMonitor combines input idle, CPU usage, playback, Rubicon API activity, and external 3D tools', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-idle-mon-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const leaseFile = path.join(tmp, 'tool-activity.json');

  let clock = 100_000;
  let inputIdle: number | null = 60;
  let cpuUser = 0;
  let cpuIdle = 0;
  let playbackBusy = false;
  let rubiconActive = false;

  const advanceCpu = (busyDelta: number, idleDelta: number) => {
    cpuUser += busyDelta;
    cpuIdle += idleDelta;
  };

  let cpuStepBusy = 5;
  let cpuStepIdle = 95;
  const monitor = new PcIdleMonitor({
    thresholdSeconds: () => 300,
    maxCpuUsage: 0.25,
    isPlaybackBusy: () => playbackBusy,
    isRubiconActive: () => rubiconActive,
    toolActivityFile: leaseFile,
    readInputIdle: async () => inputIdle,
    readCpus: () => {
      advanceCpu(cpuStepBusy, cpuStepIdle);
      return fakeCpus(cpuUser, cpuIdle);
    },
    now: () => clock,
    sampleWindowMs: 0,
  });

  // 1. User recently active (60s < 300s).
  let snap = await monitor.check();
  assert.equal(snap.idle, false);
  assert.equal(snap.reason, 'userActive');
  assert.equal(snap.source, 'input');

  // 2. User idle >= 300s, CPU low (5%), Rubicon quiet -> idle.
  clock += 5_000;
  inputIdle = 360;
  snap = await monitor.check();
  assert.equal(snap.idle, true);
  assert.equal(snap.reason, null);

  // 3. CPU spikes to 60% (e.g. Blender / AI render) -> busy even though keyboard/mouse is idle.
  clock += 5_000;
  cpuStepBusy = 60;
  cpuStepIdle = 40;
  snap = await monitor.check();
  assert.equal(snap.idle, false);
  assert.equal(snap.reason, 'cpuBusy');
  cpuStepBusy = 5;
  cpuStepIdle = 95;

  // 4. Playback active -> busy.
  clock += 5_000;
  playbackBusy = true;
  snap = await monitor.check();
  assert.equal(snap.idle, false);
  assert.equal(snap.reason, 'playbackActive');
  playbackBusy = false;

  // 5. Rubicon HTTP/CLI/UI activity -> busy.
  clock += 5_000;
  rubiconActive = true;
  snap = await monitor.check();
  assert.equal(snap.idle, false);
  assert.equal(snap.reason, 'rubiconActive');
  rubiconActive = false;

  // 6. External 3D MCP/CLI tool marks activity -> busy until lease expires.
  await markExternalToolActive(60_000, leaseFile);
  clock = Date.now() + 1_000;
  snap = await monitor.check();
  assert.equal(snap.idle, false);
  assert.equal(snap.reason, 'rubiconActive');

  // Advance past lease expiry -> idle again.
  clock += 120_000;
  snap = await monitor.check();
  assert.equal(snap.idle, true);
  assert.equal(snap.reason, null);
});

test('PcIdleMonitor headless fallback requires sustained low CPU and quiet Rubicon activity', async () => {
  let clock = 1_000_000;
  let cpuUser = 0;
  let cpuIdle = 0;
  let cpuStepBusy = 5;
  let cpuStepIdle = 95;
  let rubiconActive = false;

  const monitor = new PcIdleMonitor({
    thresholdSeconds: () => 300,
    isRubiconActive: () => rubiconActive,
    toolActivityFile: null,
    readInputIdle: async () => null,
    readCpus: () => {
      cpuUser += cpuStepBusy;
      cpuIdle += cpuStepIdle;
      return fakeCpus(cpuUser, cpuIdle);
    },
    now: () => clock,
    sampleWindowMs: 0,
  });

  // Starts quiet at t = 1_000_000 -> not yet 300s.
  let snap = await monitor.check();
  assert.equal(snap.source, 'cpu');
  assert.equal(snap.idle, false);
  assert.equal(snap.reason, 'userActive');

  // After 200s quiet -> still waiting.
  clock += 200_000;
  snap = await monitor.check();
  assert.equal(snap.idle, false);
  assert.equal(snap.idleSeconds, 200);

  // Activity resets the quiet window.
  clock += 10_000;
  rubiconActive = true;
  snap = await monitor.check();
  assert.equal(snap.idle, false);
  assert.equal(snap.reason, 'rubiconActive');
  rubiconActive = false;

  // Starts fresh quiet window, then reaches 300s -> idle.
  clock += 10_000;
  snap = await monitor.check();
  assert.equal(snap.idle, false);
  assert.equal(snap.idleSeconds, 0);

  clock += 300_000;
  snap = await monitor.check();
  assert.equal(snap.idle, true);
  assert.equal(snap.reason, null);
  assert.equal(snap.idleSeconds, 300);
});

test('Scanner defers automatic scans until idle, yields immediately on Rubicon activity, and still runs manual scans right away', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-idle-scan-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mediaDir = path.join(tmp, 'Movies');
  fs.mkdirSync(mediaDir, { recursive: true });
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(path.join(mediaDir, `Test Movie ${i} (2020).mkv`), 'fake');
  }

  const db = openDb(path.join(tmp, 'library.db'));
  cleanup.defer(() => db.close());
  const catalog = new Catalog(db);
  const lib = catalog.createLibrary('Movies', 'movies', [mediaDir]);

  let pcIdle = false;
  let idleEnabled = true;
  let probeCalls = 0;
  let onProbe: (() => void) | null = null;

  const fakeFf = {
    async probe() {
      probeCalls++;
      onProbe?.();
      await new Promise((r) => setTimeout(r, 15));
      return {
        format: { format_name: 'matroska', duration: '120', size: '4', bit_rate: '1000' },
        streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, pix_fmt: 'yuv420p' }],
      };
    },
  };

  const scanner = new Scanner(catalog, fakeFf, () => false, {
    idle: {
      enabled: () => idleEnabled,
      check: async () => pcIdle,
      pollMs: 25,
      yieldCheckMs: 10_000,
    },
  });
  cleanup.defer(() => scanner.stop());

  // 1. Automatic scan queues and waits while PC is busy.
  scanner.enqueueAll({ automatic: true });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(scanner.status.running, false);
  assert.equal(scanner.status.waitingForIdle, true);
  assert.equal(probeCalls, 0);

  // 2. PC becomes idle -> automatic scan starts; after first probe, simulate Rubicon activity -> pauses mid-scan!
  let preempted = false;
  onProbe = () => {
    if (!preempted) {
      preempted = true;
      pcIdle = false;
      scanner.notifyActivity();
    }
  };
  pcIdle = true;
  await waitFor(() => preempted && scanner.status.waitingForIdle === true);
  const probesWhenPaused = probeCalls;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(probeCalls, probesWhenPaused, 'paused automatic scan must not probe more files while busy');
  assert.ok(probesWhenPaused < 6, `expected mid-scan pause before all 6 files (probed ${probesWhenPaused})`);

  // 3. PC becomes idle again -> paused automatic scan resumes and finishes all 6 files.
  onProbe = null;
  pcIdle = true;
  await waitFor(() => !scanner.status.running && !scanner.status.waitingForIdle);
  assert.equal(catalog.listLibraryFiles(lib.id).size, 6);

  // 4. Manual scan runs immediately even while PC is busy.
  fs.writeFileSync(path.join(mediaDir, 'Test Movie 7 (2021).mkv'), 'fake');
  pcIdle = false;
  scanner.enqueue([lib.id]);
  await waitFor(() => !scanner.status.running && catalog.listLibraryFiles(lib.id).size === 7);

  // 5. Turning off scanOnlyWhenIdle immediately runs queued automatic scans even when PC is busy.
  fs.writeFileSync(path.join(mediaDir, 'Test Movie 8 (2022).mkv'), 'fake');
  scanner.enqueueAll({ automatic: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(scanner.status.waitingForIdle, true);
  idleEnabled = false;
  scanner.onIdlePolicyChange();
  await waitFor(() => !scanner.status.running && catalog.listLibraryFiles(lib.id).size === 8);
});

test('ConfigStore defaults and clamps scanOnlyWhenIdle and scanIdleMinutes', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-idle-cfg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new ConfigStore(tmp);
  assert.equal(store.config.scanOnlyWhenIdle, true);
  assert.equal(store.config.scanIdleMinutes, 5);

  store.update({ scanOnlyWhenIdle: false, scanIdleMinutes: 0 });
  assert.equal(store.config.scanOnlyWhenIdle, false);
  assert.equal(store.config.scanIdleMinutes, 1);

  store.update({ scanIdleMinutes: 999 });
  assert.equal(store.config.scanIdleMinutes, 240);

  store.update({ scanOnlyWhenIdle: true, scanIdleMinutes: 15 });
  assert.equal(store.config.scanOnlyWhenIdle, true);
  assert.equal(store.config.scanIdleMinutes, 15);
});
