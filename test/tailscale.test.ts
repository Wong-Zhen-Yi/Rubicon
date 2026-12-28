// Tests for Tailscale integration, multi-system drive sync across live Rubicon instances, and locked-folder privacy.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { cleanupStack } from './cleanup.ts';

test('Tailscale drive sync discovers mounts from connected peer systems and hides PIN-locked folders', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-tailscale-sync-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const peerDrive = path.join(tmp, 'peer-drive');
  const publicDir = path.join(peerDrive, 'PublicMovies');
  const secretDir = path.join(peerDrive, 'SecretVault');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'sample.txt'), 'ok');
  fs.writeFileSync(path.join(secretDir, 'private.txt'), 'hidden');

  const mainApp = await startServer({ dataDir: path.join(tmp, 'data-main'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => mainApp.close());
  const peerApp = await startServer({ dataDir: path.join(tmp, 'data-peer'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => peerApp.close());

  const mainBase = `http://127.0.0.1:${mainApp.port}`;
  const peerBase = `http://127.0.0.1:${peerApp.port}`;
  const hdrs = { 'Content-Type': 'application/json', 'X-Requested-With': 'test' };

  // Mount peerDrive on peerApp and PIN-lock SecretVault on peerApp
  const mRes = await fetch(`${peerBase}/api/fs/mounts`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ path: peerDrive }),
  });
  assert.equal(mRes.status, 200);

  const lockRes = await fetch(`${peerBase}/api/lock/folders`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ path: secretDir, pin: '842099' }),
  });
  assert.equal(lockRes.status, 200);

  // Add peerApp as a connected Tailscale peer on mainApp and sync drives
  const addRes = await fetch(`${mainBase}/api/tailscale/peers`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ name: 'Peer-NAS', address: '127.0.0.1', port: peerApp.port }),
  });
  assert.equal(addRes.status, 200);
  const added = await addRes.json() as any;
  assert.equal(added.ok, true);

  const syncedDrive = added.status.syncedDrives.find((d: any) => d.path === peerDrive);
  assert.ok(syncedDrive, 'peer mounted drive should appear in syncedDrives');
  assert.equal(syncedDrive.online, true);

  // Browse the synced peer drive from mainApp: PublicMovies is visible, SecretVault is strictly hidden!
  const browseRes = await fetch(
    `${mainBase}/api/tailscale/peers/${encodeURIComponent(syncedDrive.peerId)}/fs?path=${encodeURIComponent(peerDrive)}&files=1`,
  );
  assert.equal(browseRes.status, 200);
  const listing = await browseRes.json() as any;
  const dirNames = listing.dirs.map((d: any) => d.name);
  assert.ok(dirNames.includes('PublicMovies'));
  assert.equal(dirNames.includes('SecretVault'), false, 'PIN-locked folder must never appear in remote drive browse');

  // Direct attempt to browse the locked folder on the peer fails
  const directLocked = await fetch(
    `${mainBase}/api/tailscale/peers/${encodeURIComponent(syncedDrive.peerId)}/fs?path=${encodeURIComponent(secretDir)}&files=1`,
  );
  assert.equal(directLocked.status, 502);

  // One-switch enabled toggle turns on both Tailnet trust and drive sync & triggers sync
  const setRes = await fetch(`${mainBase}/api/tailscale/settings`, {
    method: 'PUT',
    headers: hdrs,
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(setRes.status, 200);
  const updated = await setRes.json() as any;
  assert.equal(updated.enabled, true);
  assert.equal(updated.trustTailnetSaved, true);
  assert.equal(updated.syncDrives, true);
  assert.equal(updated.localOnly, true);

  // Turning the single switch off pauses sync and disables Tailnet trust
  const offRes = await fetch(`${mainBase}/api/tailscale/settings`, {
    method: 'PUT',
    headers: hdrs,
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(offRes.status, 200);
  const disabled = await offRes.json() as any;
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.trustTailnetSaved, false);
  assert.equal(disabled.syncDrives, false);
});
