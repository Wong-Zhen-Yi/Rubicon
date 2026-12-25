import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { projectDuration } from '../shared/model.js';
import {
  photoSchema,
  screenshotSchema,
  type PhotoOptions,
  type PhotoPreview,
} from '../shared/photo.js';
import { renderVisualProject } from './compositor.js';
import { importFile, type JobQueue } from './process.js';
import type { Recorder } from './recording.js';
import { mediaDir, tempDir, type EditorStore } from './store.js';

const maxPixels = 64_000_000;

export async function renderPhoto(file: string, options: PhotoOptions, preview = false) {
  const image = sharp(file, { limitInputPixels: maxPixels }).autoOrient();
  const { width: sourceWidth, height: sourceHeight } = (await image.metadata()).autoOrient;
  const { crop, rotate, flipX, flipY, contrast, brightness, saturation, format } = options;
  if (crop) {
    if (crop.left + crop.width > sourceWidth || crop.top + crop.height > sourceHeight)
      throw Error('The crop extends outside this photo.');
    image.extract(crop);
  }
  const w = crop?.width ?? sourceWidth,
    h = crop?.height ?? sourceHeight;
  const sideways = rotate === 90 || rotate === 270;
  const width = options.width ?? (sideways ? h : w);
  const height = Math.max(1, Math.round(width * (sideways ? w / h : h / w)));
  if (height > 16384 || width > 16384 || width * height > maxPixels)
    throw Error('Reduce the output size to at most 16,384 pixels per side and 64 megapixels.');
  const scale = preview ? Math.min(1, 1280 / Math.max(width, height)) : 1;
  // Decode only the requested crop and resize before rotating. Keeping these stages
  // separate makes the crop coordinates independent of EXIF and output rotation.
  const { data, info } = await image
    .resize({
      width: Math.max(1, Math.round((sideways ? height : width) * scale)),
      height: Math.max(1, Math.round((sideways ? width : height) * scale)),
      fit: 'fill',
    })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const result = sharp(data, { raw: info }).flip(flipY).flop(flipX).rotate(rotate);
  if (saturation) result.modulate({ saturation: 1 + saturation / 100 });
  if (contrast || brightness) result.linear(1 + contrast / 100, (brightness - contrast) * 1.275);
  if (format === 'jpeg') result.flatten({ background: '#ffffff' }).jpeg({ quality: 94 });
  else if (format === 'webp') result.webp({ quality: 94 });
  else result.png();
  return { result, sourceWidth, sourceHeight, width, height };
}

export class Photos {
  private saving?: Promise<unknown>;
  private shutdownController = new AbortController();
  constructor(
    private store: EditorStore,
    private queue: JobQueue,
    private recorder: Recorder
  ) {}
  async shutdown() {
    this.shutdownController.abort();
    await this.saving?.catch(() => {});
  }
  private async source(id: string) {
    const media = this.store.project.media.find((m) => m.id === id && m.kind === 'image');
    if (!media) throw Error('Choose a still image in the active project.');
    const dir = await fs.realpath(mediaDir);
    const file = await fs.realpath(path.join(dir, media.proxy ?? media.file));
    if (path.dirname(file) !== dir) throw Error('The photo must be in the project media folder.');
    return { file, name: media.name };
  }

  async preview(input: unknown): Promise<PhotoPreview> {
    const options = photoSchema.parse(input);
    const { file } = await this.source(options.mediaId);
    const { result, ...size } = await renderPhoto(file, options, true);
    const bytes = await result.toBuffer();
    return { ...size, url: 'data:image/' + options.format + ';base64,' + bytes.toString('base64') };
  }

  edit(input: unknown) {
    const options = photoSchema.parse(input);
    return this.save(options.format === 'jpeg' ? 'jpg' : options.format, async (output) => {
      const { file, name } = await this.source(options.mediaId);
      const { result } = await renderPhoto(file, options);
      await result.toFile(output);
      return path.parse(name).name.slice(0, 170) + ' · Edited';
    });
  }

  screenshot(input: unknown) {
    const options = screenshotSchema.parse(input);
    const project = this.store.project;
    return this.save('png', async (output, signal) => {
      if (options.source === 'timeline') {
        if (options.delay) throw Error('Delay only applies to screen capture.');
        const duration = projectDuration(project);
        const time = options.time ?? 0;
        if (!duration || time > duration) throw Error('Choose a time within the timeline.');
        const fps = Number(project.settings.fps);
        await renderVisualProject(
          project,
          project.settings,
          fps,
          output,
          signal,
          () => {},
          time === duration ? Math.max(0, time - 1 / fps) : time
        );
      } else {
        if (options.time !== undefined) throw Error('Time only applies to the timeline.');
        await this.recorder.screenshot(options, output, signal);
      }
      return (
        (options.source === 'timeline' ? 'Frame ' : 'Screenshot ') +
        new Date().toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '-')
      );
    });
  }

  private async save(ext: string, write: (output: string, signal: AbortSignal) => Promise<string>) {
    if (this.store.savingPhoto) throw Error('Wait for the current photo to finish saving.');
    if (!this.store.ffmpegAvailable) throw Error('Install FFmpeg and ffprobe to save images.');
    const project = this.store.project.id;
    const directory = mediaDir;
    const output = path.join(tempDir, randomUUID() + '.' + ext);
    const signal = AbortSignal.any([this.shutdownController.signal, AbortSignal.timeout(60000)]);
    const task = async () => {
      const name = await write(output, signal);
      signal.throwIfAborted();
      if (this.store.project.id !== project || mediaDir !== directory)
        throw Error('The project changed.');
      const media = await importFile(output, name + '.' + ext, signal, undefined, undefined, {
        move: true,
        registerOnly: true,
      });
      this.store.addMedia(media, project);
      this.queue.prepare(media.id);
      return { mediaId: media.id, file: path.join(directory, media.file), media };
    };
    try {
      this.store.savingPhoto = true;
      const pending = task();
      this.saving = pending;
      return await pending;
    } finally {
      this.saving = undefined;
      this.store.savingPhoto = false;
      await fs.rm(output, { force: true });
    }
  }
}
