import assert from 'node:assert/strict';
import { test } from 'node:test';

// lib.js checks for browser popover support when it loads.
Object.assign(globalThis, { HTMLElement: class {} });
const { runtime } = await import('../web/lib.js');

test('short video runtimes display whole seconds', () => {
  for (const seconds of [5, 10, 18, 22, 28]) {
    assert.equal(runtime(seconds), `${seconds} sec`);
  }
  assert.equal(runtime(0.5), '1 sec');
  assert.equal(runtime(59.9), '59 sec');
});

test('video runtimes of at least a minute keep the existing format', () => {
  assert.equal(runtime(60), '1 min');
  assert.equal(runtime(90), '2 min');
  assert.equal(runtime(3600), '1 h');
  assert.equal(runtime(3660), '1 h 1 min');
});

test('unavailable video runtimes have no label', () => {
  for (const seconds of [null, undefined, 0, -1, NaN, Infinity]) {
    assert.equal(runtime(seconds), null);
  }
});
