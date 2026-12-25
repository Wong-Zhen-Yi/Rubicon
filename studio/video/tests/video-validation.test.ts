import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareValidationFrames, frameBytes } from '../scripts/lib/video-validation.js';

test('consecutive-frame validation detects isolated corruption, repetition, and reordering', () => {
  const frames = [0, 80, 160, 240].map((value) => Buffer.alloc(frameBytes, value));
  const reference = Buffer.concat(frames);
  assert.equal(compareValidationFrames(reference, reference).framesCompared, 4);
  for (const indices of [
    [0, 0, 2, 3],
    [0, 2, 1, 3],
    [0, 1, 0, 3],
  ]) {
    assert.throws(
      () => compareValidationFrames(Buffer.concat(indices.map((i) => frames[i])), reference),
      /frames differ/
    );
  }
  assert.throws(
    () => compareValidationFrames(reference.subarray(frameBytes), reference),
    /counts must match/
  );
  assert.throws(
    () => compareValidationFrames(Buffer.alloc(0), Buffer.alloc(0)),
    /Invalid reference/
  );
});
