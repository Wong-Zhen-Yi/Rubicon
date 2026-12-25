import { z } from 'zod';

export const screenshotSchema = z
  .object({
    source: z.enum(['desktop', 'editor', 'timeline']),
    time: z.number().finite().min(0).max(86400).optional(),
    delay: z.number().int().min(0).max(10).default(0),
  })
  .strict();
export type Screenshot = z.infer<typeof screenshotSchema>;

const pixel = z.number().int().min(0).max(100000);
export const photoSchema = z
  .object({
    mediaId: z.string().min(1).max(100),
    crop: z
      .object({ left: pixel, top: pixel, width: pixel.min(1), height: pixel.min(1) })
      .strict()
      .optional(),
    rotate: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
    flipX: z.boolean().default(false),
    flipY: z.boolean().default(false),
    width: z.number().int().min(1).max(16384).optional(),
    brightness: z.number().min(-100).max(100).default(0),
    contrast: z.number().min(-100).max(100).default(0),
    saturation: z.number().min(-100).max(100).default(0),
    format: z.enum(['png', 'jpeg', 'webp']).default('png'),
  })
  .strict();

export type PhotoOptions = z.infer<typeof photoSchema>;
export type PhotoPreview = {
  url: string;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
};
