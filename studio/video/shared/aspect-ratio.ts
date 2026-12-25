import { z } from 'zod';

export const aspectRatioSchema = z.enum(['16:9', '9:16', '1:1', '21:9', '4:5', '2:3', '4:3']);
export type AspectRatio = z.infer<typeof aspectRatioSchema>;
export const aspectRatios: { key: AspectRatio; label: string; width: number; height: number }[] = [
  { key: '16:9', label: 'Widescreen', width: 16, height: 9 },
  { key: '9:16', label: 'Portrait', width: 9, height: 16 },
  { key: '1:1', label: 'Square', width: 1, height: 1 },
  { key: '21:9', label: 'Cinematic', width: 21, height: 9 },
  { key: '4:5', label: 'Social', width: 4, height: 5 },
  { key: '2:3', label: 'Vertical', width: 2, height: 3 },
  { key: '4:3', label: 'Classic', width: 4, height: 3 },
];

export function ratioForDimensions(width: number, height: number): AspectRatio | undefined {
  return aspectRatios.find((r) => Math.abs(width / height - r.width / r.height) < 0.00001)?.key;
}

export function nearestAspectRatio(width: number, height: number, tolerance = 0.3): AspectRatio {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    return '16:9';
  let best: AspectRatio = '16:9';
  let error = Infinity;
  for (const r of aspectRatios) {
    const candidate = Math.abs(1 - width / height / (r.width / r.height));
    if (candidate <= tolerance && candidate < error) {
      best = r.key;
      error = candidate;
    }
  }
  return best;
}

export function mediaDisplayDimensions(metadata: {
  width: number;
  height: number;
  sampleAspectRatio?: string;
  rotation?: number;
}) {
  let width = Number(metadata.width),
    height = Number(metadata.height);
  const [numerator, denominator] = (metadata.sampleAspectRatio ?? '').split(':').map(Number);
  if (
    Number.isFinite(numerator) &&
    Number.isFinite(denominator) &&
    numerator > 0 &&
    denominator > 0
  )
    width *= numerator / denominator;
  if (Number.isFinite(metadata.rotation)) {
    const angle = (metadata.rotation! * Math.PI) / 180;
    const cos = Math.abs(Math.cos(angle)),
      sin = Math.abs(Math.sin(angle));
    [width, height] = [width * cos + height * sin, width * sin + height * cos];
  }
  return { width, height };
}

/** Votes only over the supplied eligible visual assets; first asset breaks ties. */
export function matchMediaRatio(assets: { kind: string; width: number; height: number }[]) {
  const votes = new Map<AspectRatio, number>();
  for (const asset of assets) {
    if (
      !['video', 'image'].includes(asset.kind) ||
      !Number.isFinite(asset.width) ||
      !Number.isFinite(asset.height) ||
      asset.width <= 0 ||
      asset.height <= 0
    )
      continue;
    const ratio = nearestAspectRatio(asset.width, asset.height);
    votes.set(ratio, (votes.get(ratio) ?? 0) + 1);
  }
  return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
}

const evenFloor = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
export function ratioResolution(ratio: AspectRatio, standard: number) {
  if (!Number.isInteger(standard) || standard < 2 || standard % 2)
    throw Error('The standard dimension must be a positive even integer.');
  if (standard === 480 && ratio === '1:1') return { width: 540, height: 540 };
  if (standard === 480 && ratio === '9:16') return { width: 540, height: 960 };
  if (standard === 2160 && ratio === '21:9') return { width: 3840, height: 1644 };
  const r = aspectRatios.find((r) => r.key === ratio)!;
  return r.width >= r.height
    ? { width: evenFloor((r.width * standard) / r.height), height: standard }
    : { width: standard, height: evenFloor((r.height * standard) / r.width) };
}
