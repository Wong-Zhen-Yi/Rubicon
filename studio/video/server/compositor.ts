import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { animatedClip, renderText } from '../shared/text.js';
import { blendTransition } from '../shared/transitions.js';
import {
  clipOpacity,
  clipSpeed,
  isTrackVisualVisible,
  projectDuration,
  type Clip,
  type Project,
} from '../shared/model.js';
import { mediaDir } from './store.js';
import { systemFonts } from './fonts.js';

/** A bounded streaming decoder: no clip-sized raw buffers or frame sequences on disk. */
class Decoder {
  child: ChildProcessWithoutNullStreams;
  iterator: AsyncIterator<Buffer>;
  pending: Buffer = Buffer.alloc(0);
  error = '';
  completion: Promise<void>;
  abort: () => void;
  constructor(
    args: string[],
    readonly bytes: number,
    readonly signal: AbortSignal
  ) {
    this.child = spawn(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', ...args],
      { windowsHide: true, stdio: 'pipe' }
    );
    this.child.stdin.end();
    this.child.stderr.on('data', (b) => {
      this.error = (this.error + String(b)).slice(-6000);
    });
    this.completion = new Promise((resolve, reject) => {
      this.child.once('error', reject);
      this.child.once('close', (code) =>
        code === 0 || signal.aborted
          ? resolve()
          : reject(Error(this.error || `Frame decoder exited with ${code}.`))
      );
    });
    // Defer reporting to read()/close(), while still handling early process failures.
    void this.completion.catch(() => {});
    this.iterator = this.child.stdout[Symbol.asyncIterator]();
    this.abort = () => {
      this.child.kill();
    };
    signal.addEventListener('abort', this.abort, { once: true });
    if (signal.aborted) this.abort();
  }
  async read(): Promise<Buffer> {
    const output = Buffer.allocUnsafe(this.bytes);
    let offset = 0;
    while (offset < this.bytes) {
      if (this.signal.aborted) throw Error('Cancelled');
      if (!this.pending.length) {
        const next = await this.iterator.next();
        if (next.done) {
          await this.completion;
          throw Error('The source ended before its timeline clip.');
        }
        this.pending = next.value;
      }
      const count = Math.min(this.pending.length, this.bytes - offset);
      this.pending.copy(output, offset, 0, count);
      this.pending = this.pending.subarray(count);
      offset += count;
    }
    return output;
  }
  async close() {
    this.signal.removeEventListener('abort', this.abort);
    this.child.kill();
    // An async iterator can retain unread pipe buffers after Windows terminates
    // the process. Destroy the pipe so ChildProcess emits its final close event.
    this.child.stdout.destroy();
    await this.completion.catch(() => {});
  }
}

async function place(
  source: Buffer,
  sw: number,
  sh: number,
  clip: Clip & { keyOpacity: number },
  time: number,
  width: number,
  height: number,
  project: Project,
  text: boolean
): Promise<Uint8Array> {
  const factor = text ? height / project.settings.height : 1;
  const scale = Math.max(0.01, Math.min(3, clip.scale / 100));
  const resized = await sharp(source, { raw: { width: sw, height: sh, channels: 4 } })
    .resize(
      Math.max(1, Math.round(sw * factor * scale)),
      Math.max(1, Math.round(sh * factor * scale))
    )
    .rotate(clip.rotation, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const rw = resized.info.width,
    rh = resized.info.height;
  const left = Math.round((width * clip.x) / 100 - rw / 2),
    top = Math.round((height * clip.y) / 100 - rh / 2);
  const opacity = clipOpacity(clip, time) * clip.keyOpacity;
  const output = new Uint8Array(width * height * 4);
  const x0 = Math.max(0, left),
    x1 = Math.min(width, left + rw),
    y0 = Math.max(0, top),
    y1 = Math.min(height, top + rh);
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const dst = (y * width + x) * 4,
        src = ((y - top) * rw + x - left) * 4;
      output[dst] = resized.data[src];
      output[dst + 1] = resized.data[src + 1];
      output[dst + 2] = resized.data[src + 2];
      output[dst + 3] = Math.round(resized.data[src + 3] * opacity);
    }
  return output;
}

export function needsCompositor(project: Project) {
  return (
    !!project.transitions?.length ||
    project.clips.some(
      (c) =>
        c.fontId ||
        c.textStyle ||
        c.textAnimation ||
        c.textRuns?.length ||
        c.wordTimings?.length ||
        c.keyframes?.length ||
        (c.blendMode && c.blendMode !== 'normal')
    )
  );
}

/** Flatten advanced visuals with the same text SVGs and transition kernel as the editor.
 * Encoding and audio mixing remain in the existing export pipeline. */
export async function renderVisualProject(
  project: Project,
  settings: { width: number; height: number },
  fps: number,
  target: string,
  signal: AbortSignal,
  progress: (p: number) => void,
  stillTime?: number
) {
  const { width, height } = settings,
    bytes = width * height * 4;
  const encoder = spawn(
    process.env.FFMPEG_PATH ?? 'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-s',
      `${width}x${height}`,
      '-r',
      String(fps),
      '-i',
      'pipe:0',
      '-an',
      ...(stillTime === undefined
        ? ['-c:v', 'ffv1', '-threads', '2', '-pix_fmt', 'bgra']
        : ['-frames:v', '1', '-c:v', 'png', '-update', '1']),
      target,
    ],
    { windowsHide: true, stdio: 'pipe' }
  );
  let encoderError = '';
  encoder.stderr.on('data', (b) => {
    encoderError = (encoderError + String(b)).slice(-6000);
  });
  encoder.stdout.resume();
  const encoderDone = new Promise<void>((resolve, reject) => {
    encoder.once('error', reject);
    encoder.once('close', (code) =>
      code === 0
        ? resolve()
        : reject(
            Error(signal.aborted ? 'Cancelled' : encoderError || `Compositor exited with ${code}.`)
          )
    );
  });
  void encoderDone.catch(() => {});
  let stdinError: Error | undefined;
  encoder.stdin.on('error', (error) => {
    stdinError = error;
  });
  const abort = () => {
    encoder.kill();
  };
  signal.addEventListener('abort', abort, { once: true });
  const decoders = new Map<string, Decoder>(),
    stills = new Map<string, Buffer>();
  const titleCache = new Map<string, { svg: string; frame: Uint8Array }>();
  const images: Record<string, string> = {};
  const fonts = [
    ...(project.fonts ?? []),
    ...systemFonts(project.clips.filter((c) => c.kind === 'text' && !c.fontId).map((c) => c.font)),
  ];
  const visible = project.clips
    .filter((c) => c.kind !== 'audio' && isTrackVisualVisible(project, c.trackId))
    .sort(
      (a, b) =>
        project.tracks.findIndex((t) => t.id === b.trackId) -
          project.tracks.findIndex((t) => t.id === a.trackId) || a.start - b.start
    );
  const frames = stillTime === undefined ? Math.ceil(projectDuration(project) * fps) : 1;
  try {
    for (const id of new Set(
      visible
        .flatMap((c) => [c.textStyle?.patternMediaId, c.textStyle?.maskMediaId])
        .filter(Boolean)
    )) {
      if (signal.aborted) throw Error('Cancelled');
      const media = project.media.find((m) => m.id === id);
      if (media)
        images[id!] =
          `data:image/png;base64,${(await sharp(path.join(mediaDir, media.file)).png().toBuffer()).toString('base64')}`;
    }
    for (let frame = 0; frame < frames; frame++) {
      if (signal.aborted) throw Error('Cancelled');
      const time = stillTime ?? frame / fps,
        active = visible.filter((c) => time >= c.start && time < c.start + c.duration);
      const edges = (project.transitions ?? []).filter(
        (e) => active.some((c) => c.id === e.fromId) && active.some((c) => c.id === e.toId)
      );
      const layers = new Map<string, Uint8Array>();
      for (const original of active) {
        const c = animatedClip(original, time);
        let source: Buffer,
          sw = width,
          sh = height;
        if (c.kind === 'text') {
          const title = renderText(c, time, project.settings.width, fonts, images);
          // Rasterize into the output viewport, so large/offscreen titles never
          // allocate a bitmap the size of their unbounded glyph box.
          const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><g opacity="${clipOpacity(c, time) * c.keyOpacity}" transform="translate(${(width * c.x) / 100} ${(height * c.y) / 100}) rotate(${c.rotation}) scale(${(width / project.settings.width) * Math.max(0.01, Math.min(3, c.scale / 100))} ${(height / project.settings.height) * Math.max(0.01, Math.min(3, c.scale / 100))}) translate(${-title.width / 2} ${-title.height / 2})">${title.svg}</g></svg>`;
          let cached = titleCache.get(c.id);
          if (cached?.svg !== svg) {
            cached = { svg, frame: await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer() };
            titleCache.set(c.id, cached);
          }
          layers.set(c.id, cached.frame);
          continue;
        } else {
          const media = project.media.find((m) => m.id === c.mediaId)!;
          if (!decoders.has(c.id) && !stills.has(c.id)) {
            const isStill = c.kind === 'image' || !!c.freezeFrame;
            const elapsed =
              stillTime !== undefined && c.reversed
                ? c.duration - (time - c.start) - 1 / fps
                : time - c.start;
            const offset = isStill ? 0 : Math.max(0, elapsed * clipSpeed(c));
            const extraVf: string[] = [];
            if (stillTime === undefined && c.reversed && c.kind === 'video' && !c.freezeFrame)
              extraVf.push('reverse');
            if (c.chromaKey?.enabled) {
              const hex = c.chromaKey.color.replace('#', '0x');
              extraVf.push(`colorkey=${hex}:${c.chromaKey.similarity}:${c.chromaKey.blend}`);
            }
            if (c.blur && c.blur > 0) extraVf.push(`gblur=sigma=${c.blur}`);
            if (c.vignette && c.vignette > 0)
              extraVf.push(
                `vignette=angle=${(Math.PI / 5 + (c.vignette * Math.PI) / 4).toFixed(3)}`
              );
            if (c.temperature && c.temperature !== 0) {
              const t = c.temperature * 0.35;
              extraVf.push(`colorbalance=rm=${t.toFixed(3)}:bm=${(-t).toFixed(3)}`);
            }
            const args = [
              '-threads',
              '2',
              ...(c.kind === 'image'
                ? ['-loop', '1', '-framerate', String(fps)]
                : ['-ss', String(c.in + offset)]),
              ...(stillTime === undefined && c.reversed && c.kind === 'video' && !c.freezeFrame
                ? ['-t', String(c.duration * clipSpeed(c))]
                : []),
              '-i',
              path.join(mediaDir, media.file),
              '-an',
              '-vf',
              [
                `setpts=(PTS-STARTPTS)/${clipSpeed(c)}`,
                ...(stillTime === undefined ? [`fps=${fps}`] : []),
                'format=rgba',
                `crop=iw*${1 - (c.cropLeft + c.cropRight) / 100}:ih*${1 - (c.cropTop + c.cropBottom) / 100}:iw*${c.cropLeft / 100}:ih*${c.cropTop / 100}`,
                ...extraVf,
                `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
                `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
                'tpad=stop_mode=clone:stop_duration=1',
              ].join(','),
              '-threads',
              '2',
              '-f',
              'rawvideo',
              '-pix_fmt',
              'rgba',
              'pipe:1',
            ];
            decoders.set(c.id, new Decoder(args, bytes, signal));
          }
          source = stills.get(c.id) ?? (await decoders.get(c.id)!.read());
          if ((c.kind === 'image' || c.freezeFrame) && !stills.has(c.id)) {
            stills.set(c.id, source);
            await decoders.get(c.id)!.close();
            decoders.delete(c.id);
          }
          const effectiveBrightness = c.brightness + (c.exposure ?? 0) * 0.5;
          if (effectiveBrightness || c.contrast !== 1 || c.saturation !== 1) {
            source = Buffer.from(source);
            for (let i = 0; i < source.length; i += 4) {
              const l = source[i] * 0.2126 + source[i + 1] * 0.7152 + source[i + 2] * 0.0722;
              for (let channel = 0; channel < 3; channel++)
                source[i + channel] = Math.max(
                  0,
                  Math.min(
                    255,
                    (l + (source[i + channel] - l) * c.saturation) * c.contrast +
                      (0.5 - 0.5 * c.contrast + effectiveBrightness) * 255
                  )
                );
            }
          }
        }
        layers.set(c.id, await place(source, sw, sh, c, time, width, height, project, false));
      }
      for (const edge of edges) {
        const a = project.clips.find((c) => c.id === edge.fromId)!,
          start = a.start + a.duration - edge.duration;
        let mask: Buffer | undefined;
        if (edge.effect === 'mask') {
          const key = `mask-${edge.id}`,
            media = project.media.find((m) => m.id === edge.maskMediaId)!;
          if (!decoders.has(key))
            decoders.set(
              key,
              new Decoder(
                [
                  '-threads',
                  '2',
                  '-ss',
                  String(((time - start) * media.duration) / edge.duration),
                  '-i',
                  path.join(mediaDir, media.file),
                  '-an',
                  '-vf',
                  `setpts=(PTS-STARTPTS)*${edge.duration / media.duration},fps=${fps},scale=${width}:${height},format=rgba,tpad=stop_mode=clone:stop_duration=1`,
                  '-threads',
                  '2',
                  '-f',
                  'rawvideo',
                  '-pix_fmt',
                  'rgba',
                  'pipe:1',
                ],
                bytes,
                signal
              )
            );
          mask = await decoders.get(key)!.read();
        }
        layers.set(
          edge.toId,
          blendTransition(
            layers.get(edge.fromId)!,
            layers.get(edge.toId)!,
            width,
            height,
            (time - start) / edge.duration,
            edge.effect,
            mask
          )
        );
        layers.delete(edge.fromId);
      }
      const overlays = active
        .filter((c) => layers.has(c.id))
        .map((c) => ({
          input: Buffer.from(layers.get(c.id)!),
          raw: { width, height, channels: 4 as const },
          left: 0,
          top: 0,
          blend:
            c.blendMode && c.blendMode !== 'normal'
              ? (c.blendMode as 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten')
              : ('over' as const),
        }));
      const output = await sharp({ create: { width, height, channels: 4, background: '#000000' } })
        .composite(overlays)
        .raw()
        .toBuffer();
      if (stdinError || encoder.stdin.destroyed || encoder.exitCode !== null) {
        await encoderDone;
        throw stdinError ?? Error('Compositor closed early.');
      }
      if (!encoder.stdin.write(output))
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            encoder.stdin.off('drain', drained);
            encoder.stdin.off('error', failed);
            encoder.off('exit', closed);
          };
          const drained = () => {
            cleanup();
            resolve();
          };
          const failed = (error: Error) => {
            cleanup();
            reject(error);
          };
          const closed = () => {
            cleanup();
            reject(
              Error(signal.aborted ? 'Cancelled' : encoderError || 'Compositor closed early.')
            );
          };
          encoder.stdin.once('drain', drained);
          encoder.stdin.once('error', failed);
          encoder.once('exit', closed);
        });
      for (const [id, decoder] of decoders) {
        if (!active.some((c) => c.id === id) && !edges.some((e) => id === `mask-${e.id}`)) {
          await decoder.close();
          decoders.delete(id);
        }
      }
      progress(((frame + 1) / frames) * 100);
    }
    encoder.stdin.end();
    await encoderDone;
  } catch (error) {
    encoder.kill();
    await encoderDone.catch(() => {});
    fs.rmSync(target, { force: true });
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    await Promise.all([...decoders.values()].map((decoder) => decoder.close()));
  }
}
