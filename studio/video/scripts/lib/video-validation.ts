import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export const frameBytes = 160 * 90 * 3;

// Decode consecutive frames without an fps filter or output frame duplication:
// sampling screenshots hides intermittent corruption and dropped/repeated frames.
export async function decodeValidationFrames(binary: string, file: string, expected: number) {
  assert.ok(Number.isInteger(expected) && expected > 0, 'Expected a positive frame count');
  const { stdout } = await execute(
    binary,
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      file,
      '-map',
      '0:v:0',
      '-vf',
      'scale=160:90',
      '-pix_fmt',
      'rgb24',
      '-fps_mode',
      'passthrough',
      '-frames:v',
      String(expected + 1),
      '-f',
      'rawvideo',
      '-',
    ],
    { encoding: 'buffer', maxBuffer: (expected + 2) * frameBytes, windowsHide: true }
  );
  assert.equal(stdout.length, expected * frameBytes, `${file}: unexpected decoded frame count`);
  return stdout;
}

export function compareValidationFrames(actual: Buffer, reference: Buffer, threshold = 12) {
  assert.ok(
    reference.length > 0 && reference.length % frameBytes === 0,
    'Invalid reference frames'
  );
  assert.equal(actual.length, reference.length, 'Decoded frame counts must match');
  const errors: number[] = [];
  for (let offset = 0; offset < actual.length; offset += frameBytes) {
    let sum = 0;
    for (let i = offset; i < offset + frameBytes; i++) sum += Math.abs(actual[i] - reference[i]);
    errors.push(sum / frameBytes);
  }
  const failed = errors.flatMap((error, frame) => (error >= threshold ? [{ frame, error }] : []));
  assert.equal(
    failed.length,
    0,
    `${failed.length}/${errors.length} frames differ; first failures: ${JSON.stringify(failed.slice(0, 10))}`
  );
  return { framesCompared: errors.length, maxPixelMeanAbsoluteError: Math.max(...errors) };
}

export async function validateFrameTiming(
  binary: string,
  file: string,
  expected: number,
  fps: number
) {
  const { stdout } = await execute(
    binary,
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'frame=best_effort_timestamp_time',
      '-of',
      'json',
      file,
    ],
    { maxBuffer: 16 * 1024 * 1024, windowsHide: true }
  );
  const frames = JSON.parse(stdout).frames as { best_effort_timestamp_time?: string }[];
  assert.equal(frames.length, expected, `${file}: unexpected timestamp count`);
  frames.forEach((frame, i) => {
    assert.ok(
      Math.abs(Number(frame.best_effort_timestamp_time) - i / fps) < 0.0001,
      `${file}: irregular timestamp at frame ${i}: ${frame.best_effort_timestamp_time}`
    );
  });
}
