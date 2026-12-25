import type { Clip } from './model.js';

// Each screen column covers a source-time interval, including partially covered bins.
export function waveformColumns(
  values: Uint8Array,
  samplesPerSecond: number,
  clip: Pick<Clip, 'in' | 'speed'>,
  zoom: number,
  left: number,
  width: number
): number[] {
  const secondsPerPixel = (clip.speed ?? 1) / zoom;
  const sourceStart = clip.in + left * secondsPerPixel;
  return Array.from({ length: Math.ceil(width) }, (_, x) => {
    const first = Math.max(
      0,
      Math.floor((sourceStart + x * secondsPerPixel) * samplesPerSecond + 1e-8)
    );
    const end = Math.min(
      values.length,
      Math.ceil((sourceStart + Math.min(x + 1, width) * secondsPerPixel) * samplesPerSecond - 1e-8)
    );
    let peak = 0;
    for (let i = first; i < end; i++) peak = Math.max(peak, values[i]);
    return peak / 255;
  });
}

export function waveformPath(columns: number[], height: number) {
  const middle = height / 2;
  return columns
    .map((peak, x) =>
      peak > 0
        ? `M${x + 0.5} ${(middle - peak * (middle - 1)).toFixed(2)}V${(middle + peak * (middle - 1)).toFixed(2)}`
        : ''
    )
    .join('');
}
