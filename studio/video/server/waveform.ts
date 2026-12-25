import fs from 'node:fs';
import path from 'node:path';
import { uid, type Media } from '../shared/model.js';

export const waveformRate = 100;
export const pcmRate = 16000;

// Consume complete interleaved PCM frames, retaining at most one partial frame.
export class WaveformAccumulator {
  readonly peaks: Buffer;
  readonly overview = Array<number>(100).fill(0);
  private leftover: Buffer = Buffer.alloc(0);
  private frame = 0;

  constructor(
    private duration: number,
    private channels: number
  ) {
    this.peaks = Buffer.alloc(Math.ceil(duration * waveformRate));
  }

  push(chunk: Buffer) {
    const pcm = this.leftover.length ? Buffer.concat([this.leftover, chunk]) : chunk;
    const frameBytes = this.channels * 2;
    const count = Math.floor(pcm.length / frameBytes);
    for (let i = 0; i < count; i++, this.frame++) {
      let peak = 0;
      for (let channel = 0; channel < this.channels; channel++)
        peak = Math.max(peak, Math.abs(pcm.readInt16LE(i * frameBytes + channel * 2)) / 32768);
      const index = Math.min(
        this.peaks.length - 1,
        Math.floor(this.frame / (pcmRate / waveformRate))
      );
      this.peaks[index] = Math.max(this.peaks[index], Math.round(peak * 255));
      const overviewIndex = Math.min(
        99,
        Math.floor((this.frame / (this.duration * pcmRate)) * 100)
      );
      this.overview[overviewIndex] = Math.max(this.overview[overviewIndex], peak);
    }
    this.leftover = Buffer.from(pcm.subarray(count * frameBytes));
  }
}

export function hasWaveformCache(media: Media, directory: string) {
  if (
    !media.waveformDetail ||
    media.waveformDetail.version !== 1 ||
    media.waveformDetail.samples !== Math.ceil(media.duration * waveformRate)
  )
    return false;
  try {
    return (
      fs.statSync(path.join(directory, media.waveformDetail.file)).size ===
      media.waveformDetail.samples
    );
  } catch {
    return false;
  }
}

export async function publishWaveform(
  accumulator: WaveformAccumulator,
  media: Media,
  directory: string,
  signal?: AbortSignal
): Promise<Media> {
  const file = `${media.id}-waveform-v1-${uid()}.bin`;
  const target = path.join(directory, file);
  const temporary = target + '.tmp';
  try {
    if (signal?.aborted) throw Error('Cancelled');
    await fs.promises.writeFile(temporary, accumulator.peaks, { signal });
    if (signal?.aborted) throw Error('Cancelled');
    await fs.promises.rename(temporary, target);
    if (signal?.aborted) throw Error('Cancelled');
    return {
      ...media,
      waveform: accumulator.overview,
      waveformDetail: {
        file,
        version: 1,
        samples: accumulator.peaks.length,
        samplesPerSecond: waveformRate,
      },
      waveformPreparation: 'ready',
    };
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    await fs.promises.rm(target, { force: true });
    throw error;
  }
}
