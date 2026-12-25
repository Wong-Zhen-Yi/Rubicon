import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stepPlayback } from '../src/playback.js';

test('stepPlayback keeps playing from time 0 even when the first rAF timestamp precedes previous', () => {
  const first = stepPlayback({
    time: 0,
    now: 996,
    previous: 1000,
    shuttleRate: 1,
    duration: 10,
  });
  assert.deepEqual(first, { time: 0, playing: true });

  const second = stepPlayback({
    time: first.time,
    now: 1012.6,
    previous: 996,
    shuttleRate: 1,
    duration: 10,
  });
  assert.equal(second.playing, true);
  assert.ok(Math.abs(second.time - 0.0166) < 1e-6);
});

test('stepPlayback stops at end of timeline or loops when in/out range is set', () => {
  assert.deepEqual(
    stepPlayback({
      time: 9.99,
      now: 1020,
      previous: 1000,
      shuttleRate: 1,
      duration: 10,
    }),
    { time: 10, playing: false }
  );

  assert.deepEqual(
    stepPlayback({
      time: 4.99,
      now: 1020,
      previous: 1000,
      shuttleRate: 1,
      duration: 10,
      inPoint: 1.5,
      outPoint: 5,
    }),
    { time: 1.5, playing: true }
  );
});

test('stepPlayback stops at 0 only during reverse shuttle', () => {
  assert.deepEqual(
    stepPlayback({
      time: 0.01,
      now: 1020,
      previous: 1000,
      shuttleRate: -1,
      duration: 10,
    }),
    { time: 0, playing: false }
  );

  assert.deepEqual(
    stepPlayback({
      time: 0,
      now: 1000,
      previous: 1000,
      shuttleRate: -1,
      duration: 10,
    }),
    { time: 0, playing: false }
  );
});
