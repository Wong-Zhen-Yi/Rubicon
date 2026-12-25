import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { amplitudeToDb, formatDb, meterPercent, type MeterFrame } from '../shared/decibels.js';

test('dBFS uses logarithmic amplitude, preserves over-range readings, and maps silence to an empty meter', () => {
  assert.equal(amplitudeToDb(1), 0);
  assert(Math.abs(amplitudeToDb(0.5) + 6.0206) < 0.0001);
  assert(Math.abs(amplitudeToDb(2) - 6.0206) < 0.0001);
  assert.equal(amplitudeToDb(0), -Infinity);
  assert.equal(formatDb(0), '−∞');
  assert.equal(formatDb(2), '+6.0');
  assert.equal(meterPercent(0), 0);
  assert.equal(meterPercent(0.001), 0);
  assert.equal(meterPercent(10 ** (-30 / 20)), 50);
  assert.equal(meterPercent(2), 100);
});

test('render-block measurement retains brief clipping, independent stereo channels and peak history until reset', async () => {
  const messages: MeterFrame[] = [];
  class ProcessorBase {
    port = {
      onmessage: (_event: { data: string }) => {},
      postMessage: (frame: MeterFrame) => messages.push(frame),
    };
  }
  let Processor:
    (new () => ProcessorBase & { process(inputs: Float32Array[][]): boolean }) | undefined;
  vm.runInNewContext(
    await fs.readFile(new URL('../public/audio-meter-worklet.js', import.meta.url), 'utf8'),
    {
      AudioWorkletProcessor: ProcessorBase,
      sampleRate: 48000,
      registerProcessor: (name: string, implementation: typeof Processor) => {
        assert.equal(name, 'timeline-meter');
        Processor = implementation;
      },
    }
  );
  const meter = new Processor!();
  const left = new Float32Array(2400).fill(0.5);
  const right = new Float32Array(2400).fill(-0.25);
  assert.equal(meter.process([[left, right]]), true);
  assert.equal(messages.at(-1)!.channels[0].peak, 0.5);
  assert.equal(messages.at(-1)!.channels[0].rms, 0.5);
  assert.equal(messages.at(-1)!.channels[1].peak, 0.25);
  assert.equal(messages.at(-1)!.channels[1].rms, 0.25);
  left.fill(0);
  right.fill(0);
  right[3] = 1.25;
  meter.process([[left, right]]);
  assert.equal(messages.at(-1)!.channels[0].clipped, false);
  assert.equal(messages.at(-1)!.channels[1].clipped, true);
  assert.equal(messages.at(-1)!.channels[1].maxPeak, 1.25);
  assert(Math.abs(messages.at(-1)!.channels[1].rms - 1.25 / Math.sqrt(2400)) < 0.0001);
  right.fill(0);
  meter.process([[left, right]]);
  assert.equal(messages.at(-1)!.channels[1].peak, 0);
  assert.equal(messages.at(-1)!.channels[1].maxPeak, 1.25);
  assert.equal(messages.at(-1)!.channels[1].clipped, true);
  meter.port.onmessage({ data: 'reset' });
  assert.equal(messages.at(-1)!.channels[1].maxPeak, 0);
  assert.equal(messages.at(-1)!.channels[1].clipped, false);
  assert.equal(messages.at(-1)!.channels[1].rms, 0);
});
