import { z } from 'zod';

const time = z.number().finite().min(0).max(86400);
export const audioEditSchema = z
  .object({
    mediaId: z.string().min(1).max(100),
    start: time.default(0),
    end: time.optional(),
    gainDb: z.number().min(-60).max(24).default(0),
    fadeIn: time.default(0),
    fadeOut: time.default(0),
    speed: z.number().min(0.25).max(4).default(1),
    pan: z.number().min(-1).max(1).default(0),
    noiseReduction: z.boolean().default(false),
    format: z.enum(['wav', 'mp3', 'flac']).default('wav'),
  })
  .strict();
export type AudioEdit = z.infer<typeof audioEditSchema>;
export const audioPreviewSeconds = 30;

export function audioRegion(edit: AudioEdit, length: number) {
  const end = edit.end ?? length;
  const sourceDuration = end - edit.start;
  const duration = sourceDuration / edit.speed;
  if (sourceDuration <= 0 || end > length)
    throw Error('Choose a range within the recording with the end after the start.');
  if (duration > 86400) throw Error('The edited sound must fit within 24 hours.');
  if (edit.fadeIn + edit.fadeOut > duration + 1e-6)
    throw Error('The fades together must fit within the edited duration.');
  return { sourceDuration, duration };
}
