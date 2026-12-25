import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { needsCompositor, renderVisualProject } from './compositor.js';
import { checkExportEncoding, exportEncodingArgs } from './encoding.js';
import { mediaDisplayDimensions } from '../shared/aspect-ratio.js';
import { clipAudioFilters, clipAudioSignature, suggestedAudioVolume } from '../shared/audio.js';
import {
  acceleration,
  deviceArgs,
  decodeArgs,
  encoderArgs,
  withAcceleration,
  decodeEligible,
  type ReportProcessing,
} from './acceleration.js';
import {
  uid,
  projectDuration,
  validateProject,
  clipFadeDurations,
  clipSpeed,
  clipSourceDuration,
  defaults,
  isTrackAudioAudible,
  isTrackVisualVisible,
  type Project,
  type Job,
  type Media,
} from '../shared/model.js';
import {
  exportSchema,
  exportPresets,
  exportSettings,
  type ExportOptions,
} from '../shared/export.js';
export type { ExportOptions } from '../shared/export.js';
import { mediaDir, tempDir, exportDir, type EditorStore } from './store.js';
import { WaveformAccumulator, hasWaveformCache, pcmRate, publishWaveform } from './waveform.js';

export const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
export const ffprobe = process.env.FFPROBE_PATH ?? 'ffprobe';
export function run(
  binary: string,
  args: string[],
  signal?: AbortSignal,
  onProgress?: (line: string) => void,
  options: {
    watchdogMs?: number;
    binary?: (chunk: Buffer) => void;
    stallStage?: 'decode' | 'filters' | 'encode';
    stderr?: (chunk: string) => void;
  } = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Error('Cancelled'));
      return;
    }
    const gpu = args.some((arg) => /cuda|nvenc/.test(arg));
    if (gpu && !args.includes('-progress')) args = ['-progress', 'pipe:1', ...args];
    const child: ChildProcess = spawn(binary, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '',
      error = '',
      settled = false;
    let lastAdvance = Date.now(),
      lastValue = -1,
      progressBuffer = '',
      stalled = false;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      child.kill();
      forceKill ??= setTimeout(() => child.kill('SIGKILL'), 1000);
    };
    const watchdog =
      gpu || options.watchdogMs
        ? setInterval(
            () => {
              if (Date.now() - lastAdvance > (options.watchdogMs ?? 30000)) {
                stalled = true;
                abort();
              }
            },
            Math.min(1000, options.watchdogMs ?? 1000)
          )
        : undefined;
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (b) => {
      if (options.binary) {
        options.binary(b);
        return;
      }
      const s = String(b);
      output = (output + s).slice(-2000000);
      progressBuffer += s;
      const lines = progressBuffer.split(/\r?\n/);
      progressBuffer = lines.pop()!.slice(-2000);
      for (const line of lines) {
        const match = /^(?:out_time_us|frame)=(\d+)/.exec(line);
        if (match && Number(match[1]) > lastValue) {
          lastValue = Number(match[1]);
          lastAdvance = Date.now();
        }
      }
      onProgress?.(s);
    });
    child.stderr?.on('data', (b) => {
      error = (error + String(b)).slice(-6000);
      options.stderr?.(String(b));
    });
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      clearTimeout(forceKill);
      signal?.removeEventListener('abort', abort);
      if (err) reject(err);
      else resolve(output);
    };
    child.on('error', (err) =>
      finish(
        Error(
          `Cannot run ${binary}: ${err.message}. Install FFmpeg or configure FFMPEG_PATH and FFPROBE_PATH.`
        )
      )
    );
    child.on('close', (code) =>
      finish(
        signal?.aborted
          ? Error('Cancelled')
          : stalled
            ? Error(
                `GPU output stalled for ${(options.watchdogMs ?? 30000) / 1000} seconds (${options.stallStage ?? 'decode'})`
              )
            : code === 0
              ? undefined
              : Error(error || `${binary} exited with ${code}`)
      )
    );
  });
}
export async function probe(file: string, signal?: AbortSignal): Promise<any> {
  return JSON.parse(
    await run(
      ffprobe,
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file],
      signal
    )
  );
}
const extensions = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.m4v',
  '.mp3',
  '.wav',
  '.aac',
  '.flac',
  '.ogg',
  '.m4a',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.ts',
  '.mts',
  '.m2ts',
  '.mxf',
  '.mpeg',
  '.mpg',
  '.wmv',
  '.ogv',
  '.bmp',
  '.tif',
  '.tiff',
]);
const imageExtensions = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
]);
export async function importFile(
  file: string,
  name: string,
  signal?: AbortSignal,
  progress?: (p: number) => void,
  report?: ReportProcessing,
  options: { move?: boolean; registerOnly?: boolean } = {}
): Promise<Media> {
  report?.({ decoding: 'cpu', filtering: 'cpu', encoding: 'cpu', fallback: [] });
  const ext = path.extname(name).toLowerCase();
  if (!extensions.has(ext))
    throw Error(
      'Unsupported format. Import MP4, MOV, WebM, common audio, PNG, JPEG, WebP, or GIF.'
    );
  const id = uid(),
    filename = `${id}${ext}`,
    dest = path.join(mediaDir, filename);
  const cleanup = [
    dest,
    path.join(mediaDir, `${id}-thumb.jpg`),
    path.join(mediaDir, `${id}-proxy.mp4`),
  ];
  try {
    if (signal?.aborted) throw Error('Cancelled');
    if (options.move) await fs.promises.rename(file, dest);
    else await fs.promises.copyFile(file, dest);
    progress?.(10);
    const info = await probe(dest, signal);
    if (signal?.aborted) throw Error('Cancelled');
    const video = info.streams?.find(
      (s: any) => s.codec_type === 'video' && !s.disposition?.attached_pic
    );
    const audio = info.streams?.find((s: any) => s.codec_type === 'audio');
    const animatedGif =
      ext === '.gif' &&
      video &&
      (Number(video.nb_frames ?? 0) > 1 || Number(info.format?.duration ?? 0) > 0.15);
    const kind =
      imageExtensions.has(ext) && !animatedGif ? 'image' : video ? 'video' : audio ? 'audio' : null;
    if (!kind) throw Error('No usable video, audio, or image stream found.');
    const duration =
      kind === 'image' ? 10 : Number(info.format?.duration ?? video?.duration ?? audio?.duration);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 86400)
      throw Error('Cannot read the duration, or the file exceeds 24 hours.');
    const media: Media = {
      id,
      name: name.slice(0, 200),
      kind,
      file: filename,
      duration,
      ...mediaDisplayDimensions({
        width: Number(video?.width ?? 0),
        height: Number(video?.height ?? 0),
        sampleAspectRatio: video?.sample_aspect_ratio,
        rotation: Number(
          video?.side_data_list?.find((data: any) => data.rotation !== undefined)?.rotation ??
            video?.tags?.rotate ??
            0
        ),
      }),
      size: fs.statSync(dest).size,
      hasAudio: !!audio,
      codec: video?.codec_name ?? audio?.codec_name,
      pixelFormat: video?.pix_fmt,
      container: info.format?.format_name,
      previewRequired:
        kind === 'video'
          ? !['.mp4', '.m4v', '.mov'].includes(ext) ||
            video.codec_name !== 'h264' ||
            video.pix_fmt !== 'yuv420p' ||
            (!!audio && audio.codec_name !== 'aac')
          : kind === 'audio'
            ? !['.mp3', '.wav', '.ogg', '.m4a'].includes(ext) ||
              !['mp3', 'pcm_s16le', 'vorbis', 'opus', 'aac'].includes(audio?.codec_name)
            : ['.bmp', '.tif', '.tiff'].includes(ext),
      preparation: 'queued',
    };
    if (options.registerOnly) return media;
    try {
      return await prepareMedia(media, signal, progress, report);
    } catch (error) {
      // Optional caches never invalidate a successfully registered original.
      return {
        ...media,
        preparation: signal?.aborted ? 'cancelled' : 'failed',
        preparationError: String(error),
      };
    }
  } catch (err) {
    // Restore a moved source on probe failure. Recordings have no other original.
    if (options.move && fs.existsSync(dest) && !fs.existsSync(file))
      await fs.promises.rename(dest, file);
    for (const f of cleanup) fs.rmSync(f, { force: true });
    throw err;
  }
}

export async function canDecode(file: string, stream: any, signal?: AbortSignal) {
  if (!acceleration.decoding || !decodeEligible(stream)) return false;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(abort, 8000);
  try {
    await run(
      ffmpeg,
      [
        '-v',
        'error',
        ...deviceArgs,
        ...decodeArgs,
        '-i',
        file,
        '-frames:v',
        '2',
        '-an',
        '-vf',
        'hwdownload,format=' + (stream.pix_fmt?.includes('10') ? 'p010le' : 'nv12'),
        '-f',
        'null',
        '-',
      ],
      controller.signal
    );
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function prepareWaveform(
  original: Media,
  signal?: AbortSignal,
  channels?: number
): Promise<Media> {
  const directory = mediaDir;
  const source = path.join(directory, original.file);
  if (!channels) {
    const info = await probe(source, signal);
    channels = Number(info.streams?.find((stream: any) => stream.codec_type === 'audio')?.channels);
  }
  if (!channels || !Number.isInteger(channels) || channels < 1)
    throw Error('No usable audio stream found.');
  const accumulator = new WaveformAccumulator(original.duration, channels);
  await run(
    ffmpeg,
    [
      '-v',
      'error',
      '-i',
      source,
      '-map',
      '0:a:0',
      '-vn',
      '-ac',
      String(channels),
      '-ar',
      String(pcmRate),
      '-af',
      `aresample=${pcmRate}:first_pts=0`,
      '-c:a',
      'pcm_s16le',
      '-f',
      's16le',
      'pipe:1',
    ],
    signal,
    undefined,
    { binary: (chunk) => accumulator.push(chunk) }
  );
  return publishWaveform(accumulator, original, directory, signal);
}

export async function prepareMedia(
  original: Media,
  signal?: AbortSignal,
  progress?: (p: number) => void,
  report?: ReportProcessing
): Promise<Media> {
  const media = structuredClone(original),
    { id, kind, duration } = media;
  const dest = path.join(mediaDir, media.file);
  const info = await probe(dest, signal);
  const video = info.streams?.find((s: any) => s.codec_type === 'video');
  const decode = kind === 'video' && (await canDecode(dest, video, signal));
  const localReport: ReportProcessing = (status) =>
    report?.({
      ...status,
      fallback:
        !decode && kind === 'video' && acceleration.decoding
          ? [...status.fallback, 'decoding: source uses CPU decoding']
          : status.fallback,
    });
  const caches = [id + '-thumb.jpg', id + '-proxy.mp4', id + '-proxy.m4a', id + '-proxy.png'];
  try {
    progress?.(25);
    if (kind !== 'audio') {
      media.thumbnail = `${id}-thumb.jpg`;
      const thumbnail = path.join(mediaDir, media.thumbnail);
      await withAcceleration(
        async (plan) => {
          const gpu = plan.filters && kind === 'video' && acceleration.thumbnails;
          await run(
            ffmpeg,
            [
              '-y',
              ...(gpu || plan.decode ? deviceArgs : []),
              ...(plan.decode && kind === 'video' ? decodeArgs : ['-threads', '2']),
              '-i',
              dest,
              '-vf',
              gpu
                ? (plan.decode ? '' : 'format=yuv420p,hwupload,') +
                  'thumbnail_cuda,scale_cuda=480:-2:format=yuv420p,hwdownload,format=yuv420p'
                : (plan.decode && kind === 'video' ? 'hwdownload,format=nv12,' : '') +
                  'thumbnail,scale=480:-2',
              '-frames:v',
              '1',
              thumbnail,
            ],
            signal
          );
        },
        signal,
        localReport,
        () => fs.rmSync(thumbnail, { force: true }),
        {
          encode: false,
          decode: decode,
          filters: kind === 'video' && acceleration.filtering && acceleration.thumbnails,
        }
      );
    }
    if (media.hasAudio) {
      if (!hasWaveformCache(media, mediaDir)) {
        Object.assign(
          media,
          await prepareWaveform(
            media,
            signal,
            Number(info.streams?.find((stream: any) => stream.codec_type === 'audio')?.channels)
          )
        );
        caches.push(media.waveformDetail!.file);
      }
      media.waveformPreparation = 'ready';
    }
    progress?.(50);
    if (kind === 'video' && (Math.max(media.width, media.height) > 1280 || media.previewRequired)) {
      media.proxy = `${id}-proxy.mp4`;
      const proxy = path.join(mediaDir, media.proxy);
      await withAcceleration(
        async (plan) => {
          const hardware = plan.decode || plan.filters;
          const chain = plan.filters
            ? (plan.decode ? '' : 'format=yuv420p,hwupload,') +
              "scale_cuda=w='min(960,iw)':h=-2:format=yuv420p" +
              (plan.encode ? '' : ',hwdownload,format=yuv420p')
            : (plan.decode ? 'hwdownload,format=nv12,' : '') + "scale='min(960,iw)':-2";
          await run(
            ffmpeg,
            [
              '-y',
              ...(hardware ? deviceArgs : []),
              ...(plan.decode ? decodeArgs : []),
              '-i',
              dest,
              '-vf',
              chain,
              ...encoderArgs('small', plan.encode, true),
              ...(plan.filters && plan.encode ? [] : ['-pix_fmt', 'yuv420p']),
              '-c:a',
              'aac',
              '-movflags',
              '+faststart',
              proxy,
            ],
            signal
          );
        },
        signal,
        localReport,
        () => fs.rmSync(proxy, { force: true }),
        { decode }
      );
    }
    if (kind === 'audio' && media.previewRequired) {
      media.proxy = id + '-proxy.m4a';
      await run(
        ffmpeg,
        ['-y', '-i', dest, '-vn', '-c:a', 'aac', path.join(mediaDir, media.proxy)],
        signal
      );
    }
    if (kind === 'image' && media.previewRequired) {
      media.proxy = id + '-proxy.png';
      await run(
        ffmpeg,
        ['-y', '-i', dest, '-frames:v', '1', path.join(mediaDir, media.proxy)],
        signal
      );
    }
    if (signal?.aborted) throw Error('Cancelled');
    media.preparation = 'ready';
    delete media.preparationError;
    progress?.(100);
    return media;
  } catch (error) {
    for (const cache of caches) fs.rmSync(path.join(mediaDir, cache), { force: true });
    throw error;
  }
}

const xml = (s: string) =>
  s.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!
  );
export async function exportProject(
  project: Project,
  options: ExportOptions,
  signal: AbortSignal,
  progress: (p: number) => void,
  report?: ReportProcessing
): Promise<string> {
  project = structuredClone(project);
  options = exportSchema.parse(options);
  const preset = exportPresets[options.preset ?? 'mp4'];
  const audioOnly = options.preset === 'wav';
  validateProject(project);
  const fullDuration = projectDuration(project);
  if (!fullDuration) throw Error('Add clips to the timeline before exporting.');
  const rangeStart = Math.max(0, Math.min(fullDuration, options.startTime ?? 0));
  const rangeEnd = Math.max(rangeStart, Math.min(fullDuration, options.endTime ?? fullDuration));
  const duration = rangeEnd - rangeStart;
  if (duration < 1 / 60) throw Error('Export range must be at least one frame long.');
  const settings = exportSettings(project.settings, options);
  const { width: w, height: h } = settings;
  const file = options.name
    ? `${options.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)}.${preset.extension}`
    : `${project.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50)}-${Date.now()}.${preset.extension}`;
  const target = path.join(exportDir, file);
  if (fs.existsSync(target) && !options.overwriteConfirmed)
    throw Error('That export exists. Explicitly confirm overwrite or use a new name.');
  const jobId = uid(),
    staging = path.join(tempDir, `${jobId}.${preset.extension}`),
    temporary: string[] = [];
  let lastStatus: Parameters<ReportProcessing>[0] = {
    decoding: 'cpu',
    filtering: 'cpu',
    encoding: 'cpu',
    fallback: [],
  };
  const stage = (value: 'preflight' | 'rendering' | 'validation') =>
    report?.({ ...lastStatus, stage: value });
  const sourceColors = new Map<string, { space?: string; range?: string }>();
  const composited = !audioOnly && needsCompositor(project);
  let visualProject: Project | undefined;
  try {
    const hasVideo = project.clips.some(
      (clip) =>
        clip.kind === 'video' && !project.tracks.find((track) => track.id === clip.trackId)?.muted
    );
    let decode = acceleration.decoding && !audioOnly && !composited && hasVideo;
    const checkDecode = decode;
    const checked = new Set<string>();
    for (const clip of project.clips) {
      if (clip.kind === 'text' || project.tracks.find((t) => t.id === clip.trackId)?.muted)
        continue;
      const media = project.media.find((m) => m.id === clip.mediaId);
      if (!media) throw Error('Missing media for ' + clip.name);
      const file = path.join(mediaDir, media.file);
      await fs.promises.access(file, fs.constants.R_OK);
      if (clip.kind === 'video' && decode && !checked.has(file)) {
        checked.add(file);
        const info = await probe(file, signal);
        decode = await canDecode(
          file,
          info.streams.find((s: any) => s.codec_type === 'video'),
          signal
        );
      }
    }
    await withAcceleration(
      async (plan) => {
        stage('preflight');
        await checkExportEncoding(run, ffmpeg, tempDir, options, settings, plan.encode, signal);
        stage('rendering');
        if (composited && !visualProject) {
          const flatName = `${jobId}-composite.mkv`;
          const flatPath = path.join(mediaDir, flatName);
          temporary.push(flatPath);
          await renderVisualProject(project, settings, settings.fps, flatPath, signal, (p) =>
            progress(p * 0.7)
          );
          const trackId = uid();
          const mediaId = uid();
          visualProject = {
            ...project,
            transitions: [],
            media: [
              ...project.media,
              {
                id: mediaId,
                name: 'Composited video',
                kind: 'video',
                file: flatName,
                duration,
                width: w,
                height: h,
                size: fs.statSync(flatPath).size,
                hasAudio: false,
              },
            ],
            tracks: [
              ...project.tracks,
              { id: trackId, kind: 'video', name: 'Composited video', locked: false, muted: false },
            ],
            clips: [
              ...project.clips
                .filter(
                  (c) =>
                    (c.kind === 'audio' || c.kind === 'video') &&
                    project.media.find((m) => m.id === c.mediaId)?.hasAudio
                )
                .map((c) => ({ ...c, kind: 'audio' as const, keyframes: undefined })),
              {
                ...defaults(),
                id: uid(),
                kind: 'video',
                mediaId,
                trackId,
                name: 'Composited video',
                in: 0,
                start: 0,
                duration,
              },
            ],
          };
        }
        const renderProject = visualProject ?? project;
        const args = [
          '-y',
          ...(plan.decode || plan.filters ? deviceArgs : []),
          ...(audioOnly
            ? []
            : ['-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}:r=${options.fps}:d=${duration}`]),
        ];
        const filters: string[] = audioOnly
          ? []
          : [
              plan.filters
                ? '[0:v]format=yuv420p,setparams=range=limited:colorspace=bt709,hwupload[base]'
                : '[0:v]format=yuv420p[base]',
            ];
        const audioLabels: string[] = [];
        let input = audioOnly ? 0 : 1,
          composed = 'base',
          n = 0;
        // Bottom tracks render first; higher tracks and later overlapping clips render above.
        const visible = renderProject.clips
          .filter((c) =>
            c.kind === 'audio'
              ? isTrackAudioAudible(renderProject, c.trackId)
              : isTrackVisualVisible(renderProject, c.trackId)
          )
          .sort(
            (a, b) =>
              renderProject.tracks.findIndex((t) => t.id === b.trackId) -
                renderProject.tracks.findIndex((t) => t.id === a.trackId) || a.start - b.start
          );
        for (const c of visible) {
          const m = renderProject.media.find((m) => m.id === c.mediaId);
          const isVisual = !audioOnly && c.kind !== 'audio';
          if (audioOnly && (!m?.hasAudio || c.muted || c.kind === 'image')) continue;
          let source = m ? path.join(mediaDir, m.file) : '';
          if (c.kind === 'text') {
            source = path.join(tempDir, `${jobId}-${n}.png`);
            temporary.push(source);
            const fontSize = (c.fontSize * h) / project.settings.height;
            const lines = c.text.split('\n');
            const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><text x="${w / 2}" y="${h / 2}" dominant-baseline="middle" text-anchor="middle" font-family="${xml(c.font === 'Inter' ? 'Arial' : c.font)}" font-weight="${c.font === 'Georgia' ? 400 : 600}" font-size="${fontSize}" fill="${c.color}">${lines.map((l, i) => `<tspan x="${w / 2}" dy="${i === 0 ? -(lines.length - 1) * fontSize * 0.6 : fontSize * 1.2}">${xml(l)}</tspan>`).join('')}</text></svg>`;
            await sharp(Buffer.from(svg)).png().toFile(source);
          }
          if (!source) continue;
          if (c.kind === 'image' || c.kind === 'text')
            args.push('-loop', '1', '-framerate', options.fps);
          args.push(...(c.kind === 'video' && plan.decode && !c.freezeFrame ? decodeArgs : ['-threads', '2']));
          // Seek before decoding each cut so each input skips the recording's prefix.
          if (c.kind === 'video' || c.kind === 'audio') args.push('-ss', String(c.in));
          const sourceDuration = c.freezeFrame ? 1 : clipSourceDuration(c),
            speed = clipSpeed(c);
          args.push('-t', String(sourceDuration), '-i', source);
          const current = input++;
          if (isVisual) {
            const label = `v${n}`,
              output = `o${n}`;
            const { fi, fo } = clipFadeDurations(c);
            const effectiveBrightness = c.brightness + (c.exposure ?? 0) * 0.5;
            const hasExtraEffects =
              (c.opacity !== undefined && c.opacity < 1) ||
              !!c.exposure ||
              !!c.temperature ||
              !!c.vignette ||
              !!c.blur ||
              !!c.chromaKey?.enabled ||
              !!c.reversed ||
              !!c.freezeFrame;
            const chain = [
              ...(c.kind === 'video' && plan.decode && !c.freezeFrame
                ? ['hwdownload', 'format=nv12']
                : []),
              ...(c.freezeFrame
                ? [
                    'trim=start_frame=0:end_frame=1',
                    `loop=loop=-1:size=1:start=0`,
                    `trim=duration=${c.duration}`,
                    'setpts=PTS-STARTPTS',
                    `fps=${options.fps}`,
                  ]
                : [
                    `trim=start=0:duration=${sourceDuration}`,
                    ...(c.reversed && c.kind === 'video' ? ['reverse'] : []),
                    `setpts=(PTS-STARTPTS)/${speed}`,
                    `fps=${options.fps}`,
                  ]),
            ];
            if (c.kind !== 'text')
              chain.push(
                `crop=iw*${1 - (c.cropLeft + c.cropRight) / 100}:ih*${1 - (c.cropTop + c.cropBottom) / 100}:iw*${c.cropLeft / 100}:ih*${c.cropTop / 100}`,
                ...(plan.filters && c.kind === 'video' && !hasExtraEffects
                  ? [
                      'format=yuv420p',
                      'hwupload',
                      `scale_cuda=${w}:${h}:force_original_aspect_ratio=decrease`,
                      `pad_cuda=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`,
                      `scale_cuda=trunc(iw*${c.scale / 100}/2)*2:trunc(ih*${c.scale / 100}/2)*2`,
                      'hwdownload',
                      'format=yuv420p',
                    ]
                  : [
                      `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
                      ...(c.kind === 'image' || c.chromaKey?.enabled
                        ? []
                        : [`pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`]),
                    ]),
                `eq=brightness=${effectiveBrightness}:contrast=${c.contrast}:saturation=${c.saturation}`,
                ...(c.temperature
                  ? [`colorbalance=rm=${(c.temperature * 0.35).toFixed(3)}:bm=${(-c.temperature * 0.35).toFixed(3)}`]
                  : []),
                ...(c.blur && c.blur > 0 ? [`gblur=sigma=${c.blur}`] : []),
                ...(c.vignette && c.vignette > 0
                  ? [`vignette=angle=${(Math.PI / 5 + (c.vignette * Math.PI) / 4).toFixed(3)}`]
                  : [])
              );
            chain.push(
              ...(plan.filters && c.kind === 'video' && !hasExtraEffects
                ? []
                : [`scale=trunc(iw*${c.scale / 100}/2)*2:trunc(ih*${c.scale / 100}/2)*2`]),
              'format=rgba',
              ...(c.chromaKey?.enabled
                ? [
                    `colorkey=${c.chromaKey.color.replace('#', '0x')}:${c.chromaKey.similarity}:${c.chromaKey.blend}`,
                  ]
                : []),
              ...(c.opacity !== undefined && c.opacity < 1
                ? [`colorchannelmixer=aa=${c.opacity.toFixed(3)}`]
                : [])
            );
            if (c.rotation)
              chain.push(
                `rotate=${c.rotation}*PI/180:ow=rotw(${c.rotation}*PI/180):oh=roth(${c.rotation}*PI/180):c=none`
              );
            if (fi) chain.push(`fade=t=in:st=0:d=${fi}:alpha=1`);
            if (fo) chain.push(`fade=t=out:st=${Math.max(0, c.duration - fo)}:d=${fo}:alpha=1`);
            chain.push(`setpts=PTS+${c.start}/TB`);
            if (plan.filters)
              chain.push(
                'scale=out_color_matrix=bt709:out_range=tv',
                'format=yuva420p',
                'setparams=range=limited:colorspace=bt709',
                'hwupload'
              );
            let direct =
              plan.filters &&
              c.kind === 'video' &&
              !hasExtraEffects &&
              !c.cropLeft &&
              !c.cropRight &&
              !c.cropTop &&
              !c.cropBottom &&
              c.brightness === 0 &&
              c.contrast === 1 &&
              c.saturation === 1 &&
              !c.rotation &&
              !fi &&
              !fo;
            if (direct) {
              if (!sourceColors.has(source)) {
                const info = await probe(source);
                const stream = info.streams.find((stream: any) => stream.codec_type === 'video');
                sourceColors.set(source, {
                  space: stream?.color_space,
                  range: stream?.color_range,
                });
              }
              const color = sourceColors.get(source)!;
              // CUDA overlay cannot insert software color conversion between GPU
              // inputs. Other matrices/ranges pass through the RGB effects island.
              direct = color.space === 'bt709' && color.range === 'tv';
            }
            if (direct) {
              // Materialize trimmed decoder frames before retiming: keeping the
              // decoder's surfaces through trim/fps can advance visible content
              // under sustained NVDEC load. Subsequent GPU stages stay resident.
              const residentTiming = plan.decode && c.in === 0;
              chain.splice(
                0,
                chain.length,
                ...(plan.decode && !residentTiming ? ['hwdownload', 'format=nv12'] : []),
                `trim=start=0:duration=${sourceDuration}`,
                `setpts=(PTS-STARTPTS)/${speed}`,
                `fps=${options.fps}`,
                ...(residentTiming ? [] : ['format=yuv420p', 'hwupload']),
                `scale_cuda=${w}:${h}:format=yuv420p:force_original_aspect_ratio=decrease`,
                `pad_cuda=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`,
                `scale_cuda=trunc(iw*${c.scale / 100}/2)*2:trunc(ih*${c.scale / 100}/2)*2:passthrough=0`,
                `setpts=PTS+${c.start}/TB`,
                'setparams=range=limited:colorspace=bt709'
              );
            }
            filters.push(
              `[${current}:v]${chain.join(',')}[${label}]`,
              `[${composed}][${label}]${plan.filters ? 'overlay_cuda' : 'overlay'}=x=W*${c.x / 100}-w/2:y=H*${c.y / 100}-h/2:eof_action=pass:enable='gte(t,${c.start})*lt(t,${c.start + c.duration})'[${output}]`
            );
            composed = output;
          }
          if (
            m?.hasAudio &&
            !c.muted &&
            !c.freezeFrame &&
            isTrackAudioAudible(renderProject, c.trackId) &&
            (c.kind === 'audio' || c.kind === 'video')
          ) {
            const label = `a${n}`;
            const chain = clipAudioFilters(c);
            filters.push(`[${current}:a]${chain.join(',')}[${label}]`);
            audioLabels.push(`[${label}]`);
          }
          n++;
        }
        if (audioLabels.length)
          filters.push(
            `${audioLabels.join('')}amix=inputs=${audioLabels.length}:normalize=0,alimiter=limit=0.95:level=0,apad,atrim=start=${rangeStart}:end=${rangeEnd},asetpts=PTS-STARTPTS[audio]`
          );
        if (!audioOnly && (rangeStart > 0 || rangeEnd < fullDuration)) {
          if (plan.filters) {
            filters.push(`[${composed}]hwdownload,format=yuv420p,trim=start=${rangeStart}:end=${rangeEnd},setpts=PTS-STARTPTS[trimmed]`);
            composed = 'trimmed';
            if (plan.encode && preset.gpu) {
              filters.push('[trimmed]hwupload[trimmed_gpu]');
              composed = 'trimmed_gpu';
            }
          } else {
            filters.push(`[${composed}]trim=start=${rangeStart}:end=${rangeEnd},setpts=PTS-STARTPTS[trimmed]`);
            composed = 'trimmed';
          }
        } else if (plan.filters && (!plan.encode || !preset.gpu)) {
          filters.push(`[${composed}]hwdownload,format=yuv420p[software]`);
          composed = 'software';
        }
        if (audioOnly && !audioLabels.length)
          filters.push('anullsrc=r=48000:cl=stereo,atrim=duration=' + duration + '[audio]');
        args.push('-filter_complex_threads', '2', '-filter_complex', filters.join(';'));
        if (!audioOnly) args.push('-map', '[' + composed + ']');
        if (audioLabels.length || audioOnly) args.push('-map', '[audio]');
        const outputArgs = exportEncodingArgs(
          options,
          settings,
          plan.encode,
          plan.filters && plan.encode
        );
        args.push(...outputArgs, '-t', String(duration), '-progress', 'pipe:1', staging);
        await run(ffmpeg, args, signal, (s) => {
          const matches = [...s.matchAll(/out_time_us=(\d+)/g)];
          if (matches.length) {
            const percent = Math.min(99, (Number(matches.at(-1)![1]) / 1000000 / duration) * 100);
            progress(composited ? 70 + percent * 0.3 : percent);
          }
        });
      },
      signal,
      (status) => {
        lastStatus = {
          ...status,
          fallback:
            checkDecode && !decode
              ? [...status.fallback, 'decoding: source uses CPU decoding']
              : status.fallback,
        };
      },
      () => {
        fs.rmSync(staging, { force: true });
        progress(visualProject ? 70 : 0);
      },
      {
        decode,
        filters: !audioOnly && !composited && acceleration.filtering,
        encode:
          options.preset === 'hevc'
            ? !!acceleration.hevcEncoding
            : !!preset.gpu && acceleration.encoding,
      }
    );
    if (signal.aborted) throw Error('Cancelled');
    stage('validation');
    const completed = await probe(staging, signal);
    const video = completed.streams.find((s: any) => s.codec_type === 'video');
    const audio = completed.streams.find((s: any) => s.codec_type === 'audio');
    const expectedVideo = { mp4: 'h264', hevc: 'hevc', webm: 'vp9', mov: 'prores', wav: '' }[
      options.preset ?? 'mp4'
    ];
    if (
      (!audioOnly &&
        (!video ||
          video.width !== w ||
          video.height !== h ||
          video.codec_name !== expectedVideo)) ||
      (audioOnly && (!audio || video)) ||
      (audio &&
        audio.codec_name !==
          { aac: 'aac', libopus: 'opus', pcm_s16le: 'pcm_s16le' }[preset.audio]) ||
      Math.abs(Number(completed.format.duration) - duration) >
        Math.max(0.15, 2 / Number(options.fps))
    )
      throw Error('Completed export failed stream, dimension, or duration validation.');
    await run(ffmpeg, ['-v', 'error', '-xerror', '-i', staging, '-f', 'null', '-'], signal);
    if (signal.aborted) throw Error('Cancelled');
    // Write to a separate file first; cancelled/failed jobs never damage an existing export.
    if (fs.existsSync(target) && !options.overwriteConfirmed)
      throw Error(
        'An export with that name was created while this job was running. Choose a new name.'
      );
    fs.renameSync(staging, target);
    progress(100);
    return file;
  } finally {
    for (const f of [staging, ...temporary]) fs.rmSync(f, { force: true });
  }
}

type JobWork = (
  signal: AbortSignal,
  progress: (p: number) => void,
  report: ReportProcessing
) => Promise<string | void>;
type QueuedWork = {
  job: Job;
  work: JobWork;
  cleanup?: () => void;
  controller: AbortController;
  preempted?: boolean;
};
export class JobQueue {
  private items = new Map<string, QueuedWork>();
  private pending: QueuedWork[] = [];
  private ingestion: Promise<void> = Promise.resolve();
  private heavy?: QueuedWork;
  private heavyTask?: Promise<void>;
  private stopping = false;
  constructor(private store: EditorStore) {}
  matchAudio(jobId: string, clipId: string, target: number) {
    if (!Number.isFinite(target) || target < -36 || target > -5)
      throw Error('Choose a loudness target between -36 and -5 LUFS.');
    const analysis = this.store.jobs.find(
      (job) => job.id === jobId && job.status === 'done'
    )?.audioAnalysis;
    const clip = this.store.project.clips.find((clip) => clip.id === clipId);
    const measurement = analysis?.clips.find((measurement) => measurement.clipId === clipId);
    if (
      !clip ||
      !measurement ||
      analysis?.projectId !== this.store.project.id ||
      measurement.signature !== clipAudioSignature(this.store.project, clip)
    )
      throw Error('This clip changed. Analyze the timeline again before matching.');
    const suggestion = suggestedAudioVolume(clip.volume, measurement, target);
    if (!suggestion) throw Error('This clip is silent or too short to match.');
    return this.store.operate({
      type: 'updateClip',
      clipId,
      patch: { volume: Math.min(2, suggestion.volume) },
    });
  }
  analyzeAudio() {
    const active = this.store.jobs.find(
      (job) => job.kind === 'analysis' && ['queued', 'running'].includes(job.status)
    );
    if (active) return active;
    const snapshot = structuredClone(this.store.project);
    const job = this.enqueue('analysis', 'Timeline audio levels', async (signal, progress) => {
      const { analyzeProjectAudio } = await import('./audio-analysis.js');
      job.audioAnalysis = await analyzeProjectAudio(snapshot, signal, progress);
    });
    return job;
  }
  enqueue(kind: Job['kind'], name: string, work: JobWork, cleanup?: () => void) {
    if (this.stopping) throw Error('Editor is shutting down.');
    const job: Job = {
      id: uid(),
      kind,
      name,
      status: 'queued',
      progress: 0,
      stage: kind === 'import' ? 'ingestion' : kind === 'prepare' ? 'preview' : 'preflight',
      createdAt: new Date().toISOString(),
    };
    const item: QueuedWork = { job, work, cleanup, controller: new AbortController() };
    this.items.set(job.id, item);
    this.store.jobs.push(job);
    this.store.jobs = this.store.jobs.filter(
      (j) =>
        ['queued', 'running'].includes(j.status) ||
        this.store.jobs.indexOf(j) >= this.store.jobs.length - 100
    );
    this.store.jobChanged();
    if (kind === 'import') this.ingestion = this.ingestion.then(() => this.execute(item));
    else {
      if (
        kind === 'export' &&
        this.heavy?.job.kind === 'prepare' &&
        !this.heavy.controller.signal.aborted
      ) {
        this.heavy.preempted = true;
        this.heavy.controller.abort();
      }
      this.pending.push(item);
      this.pump();
    }
    return job;
  }
  private pump() {
    if (this.heavy || !this.pending.length) return;
    const index = this.pending.findIndex((i) => i.job.kind === 'export');
    const item = this.pending.splice(index < 0 ? 0 : index, 1)[0];
    this.heavy = item;
    this.heavyTask = this.execute(item).finally(() => {
      this.heavy = undefined;
      this.pump();
    });
  }
  private async execute(item: QueuedWork) {
    if (!this.items.has(item.job.id)) return;
    const { job, controller } = item;
    try {
      if (controller.signal.aborted) throw Error('Cancelled');
      job.status = 'running';
      delete job.error;
      this.store.jobChanged();
      job.result =
        (await item.work(
          controller.signal,
          (p) => {
            job.progress = p;
            this.store.jobChanged(job, true);
          },
          (status) => {
            job.stage = status.stage ?? job.stage;
            job.processing = {
              ...status,
              fallback: [...new Set([...(job.processing?.fallback ?? []), ...status.fallback])],
            };
            this.store.jobChanged();
          }
        )) ?? undefined;
      if (controller.signal.aborted) throw Error('Cancelled');
      job.status = 'done';
      job.progress = 100;
    } catch (error) {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed';
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (item.preempted && !this.stopping) {
        item.preempted = false;
        item.controller = new AbortController();
        job.status = 'queued';
        job.progress = 0;
        delete job.error;
        this.pending.push(item);
        if (job.mediaId) {
          const media = this.store.catalog.find((m) => m.id === job.mediaId);
          if (media)
            this.store.updateMedia({
              ...media,
              preparation: media.preparation === 'running' ? 'queued' : media.preparation,
              waveformPreparation: media.hasAudio ? 'queued' : media.waveformPreparation,
              preparationError: undefined,
            });
        }
      } else {
        this.items.delete(job.id);
        item.cleanup?.();
      }
      this.store.jobChanged();
    }
  }
  import(file: string, name: string, move = false, registered?: (media: Media) => void) {
    const projectId = this.store.project.id;
    return this.enqueue(
      'import',
      name,
      async (signal, progress) => {
        const media = await importFile(file, name, signal, progress, undefined, {
          move,
          registerOnly: true,
        });
        this.store.addMedia(media, projectId);
        this.prepare(media.id);
        registered?.(media);
        return media.id;
      },
      move ? () => fs.rmSync(file, { force: true }) : undefined
    );
  }
  prepare(mediaId: string, waveformOnly?: boolean) {
    if (
      this.store.jobs.some(
        (j) =>
          j.kind === 'prepare' && j.mediaId === mediaId && ['queued', 'running'].includes(j.status)
      )
    )
      throw Error('Preview preparation is already queued.');
    const original = this.store.catalog.find((m) => m.id === mediaId);
    if (!original) throw Error('Media not found.');
    waveformOnly ??=
      (!original.preparation || original.preparation === 'ready') &&
      ['failed', 'cancelled'].includes(original.waveformPreparation ?? '');
    this.store.updateMedia({
      ...original,
      preparation: waveformOnly ? original.preparation : 'queued',
      waveformPreparation: original.hasAudio ? 'queued' : original.waveformPreparation,
      preparationError: undefined,
    });
    const job = this.enqueue('prepare', original.name, async (signal, progress, report) => {
      const current = this.store.catalog.find((m) => m.id === mediaId)!;
      this.store.updateMedia({
        ...current,
        preparation: waveformOnly ? current.preparation : 'running',
        waveformPreparation: current.hasAudio ? 'running' : current.waveformPreparation,
        preparationError: undefined,
      });
      try {
        const prepared = waveformOnly
          ? await prepareWaveform(current, signal)
          : await prepareMedia(current, signal, progress, report);
        this.store.updateMedia(prepared);
        return mediaId;
      } catch (error) {
        this.store.updateMedia({
          ...current,
          proxy: waveformOnly ? current.proxy : undefined,
          thumbnail: waveformOnly ? current.thumbnail : undefined,
          preparation: waveformOnly ? current.preparation : signal.aborted ? 'cancelled' : 'failed',
          waveformPreparation: current.hasAudio
            ? signal.aborted
              ? 'cancelled'
              : 'failed'
            : undefined,
          preparationError: String(error),
        });
        throw error;
      }
    });
    job.mediaId = mediaId;
    this.store.jobChanged();
    return job;
  }
  recover() {
    for (const media of this.store.project.media) {
      if (
        this.store.jobs.some(
          (job) => job.mediaId === media.id && ['queued', 'running'].includes(job.status)
        )
      )
        continue;
      if (media.preparation === 'queued' || media.preparation === 'running')
        this.prepare(media.id, false);
      else if (
        media.hasAudio &&
        !['failed', 'cancelled'].includes(media.preparation ?? '') &&
        (['queued', 'running'].includes(media.waveformPreparation ?? '') ||
          (!hasWaveformCache(media, mediaDir) &&
            !['failed', 'cancelled'].includes(media.waveformPreparation ?? '')))
      )
        this.prepare(media.id, true);
    }
  }
  cancel(id: string) {
    const item = this.items.get(id);
    if (!item) throw Error('Job is no longer active.');
    item.preempted = false;
    item.controller.abort();
    // Running jobs remain active until every child closes and cleanup completes.
    // Workspace switches must not redirect a still-running job's cache writes.
    const queued = item.job.status === 'queued';
    if (queued) {
      item.job.status = 'cancelled';
      this.pending = this.pending.filter((pending) => pending !== item);
      this.items.delete(id);
      item.cleanup?.();
    }
    if (queued && item.job.kind === 'prepare' && item.job.mediaId) {
      const media = this.store.catalog.find((m) => m.id === item.job.mediaId);
      if (media)
        this.store.updateMedia({
          ...media,
          preparation: media.preparation === 'queued' ? 'cancelled' : media.preparation,
          waveformPreparation: media.hasAudio ? 'cancelled' : media.waveformPreparation,
        });
    }
    this.store.jobChanged();
  }
  cancelAll() {
    for (const id of this.items.keys()) this.cancel(id);
  }
  async shutdown() {
    this.stopping = true;
    this.cancelAll();
    await this.ingestion;
    while (this.heavyTask) {
      const task = this.heavyTask;
      await task;
      if (task === this.heavyTask) break;
    }
  }
}
