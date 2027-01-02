import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { localFile, type Item } from './catalog.ts';
import { startHelper } from './child-limits.ts';
import { HttpError } from './http.ts';
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, stripExt, subtitleLanguage } from './parse.ts';

const mediaFormats = 'mov,matroska,webm,avi,asf,mpegts,mpeg,mpegvideo,flv,ogg,m4v';
const textFormats = 'srt,webvtt,ass,microdvd';
const textCodecs = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'microdvd', 'subviewer']);
const idleMs = 5 * 60_000;
const diskLimit = 4 * 1024 ** 3;
const sourceOptions = (formats = mediaFormats) => ['-protocol_whitelist', 'file', '-format_whitelist', formats];
const ffmpegOptions = ['-nostdin', '-hide_banner', '-loglevel', 'error'];

function binary(name: 'ffprobe' | 'ffmpeg') {
  const configured = process.env['RUBICON_' + name.toUpperCase()];
  if (configured) return configured;
  const bundled = fileURLToPath(new URL('../bin/' + name + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
  if (existsSync(bundled)) return bundled;
  if (process.platform === 'darwin' && existsSync('/opt/homebrew/bin/' + name)) return '/opt/homebrew/bin/' + name;
  return name;
}

async function capture(bin: string, args: string[], signal: AbortSignal, timeoutMs: number) {
  const child = await startHelper(bin, args, ['ignore', 'pipe', 'ignore'], { signal, maxMs: timeoutMs });
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  return new Promise<Buffer>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const stop = () => child.kill('SIGKILL');
    if (timeout.aborted) stop();
    else timeout.addEventListener('abort', stop, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 4 * 1024 ** 2) chunks.push(chunk);
      else stop();
    });
    child.once('error', reject);
    child.once('close', (code) => {
      timeout.removeEventListener('abort', stop);
      if (code === 0 && !timeout.aborted) resolve(Buffer.concat(chunks));
      else reject(new Error('Media tool did not finish.'));
    });
  });
}

type Stream = {
  index: number; codec_type: string; codec_name?: string; pix_fmt?: string; level?: number;
  color_transfer?: string; tags?: { title?: string; language?: string };
  disposition?: { attached_pic?: number; default?: number; forced?: number };
};
type Subtitle = { key: string; label: string; language: string; forced: boolean; stream?: number; file?: string };
type Media = { duration: number; video: Stream; audio: Stream[]; subtitles: Subtitle[]; mp4: boolean };

async function inspect(file: string, signal: AbortSignal): Promise<Media> {
  try {
    const data = await capture(binary('ffprobe'), [
      '-v', 'error', ...sourceOptions(), '-show_format', '-show_streams', '-of', 'json', '-i', file,
    ], signal, 20_000);
    const probe = JSON.parse(data.toString()) as { streams: Stream[]; format: { duration?: string; format_name?: string } };
    const video = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const duration = Number(probe.format.duration);
    if (!video || !Number.isFinite(duration) || duration <= 0) throw new Error();
    const audio = probe.streams.filter((s) => s.codec_type === 'audio');
    const subtitles = probe.streams.filter((s) => s.codec_type === 'subtitle' && textCodecs.has(s.codec_name ?? '')).map((s, i) => ({
      key: 'embedded-' + s.index, label: s.tags?.title || s.tags?.language || 'Subtitle ' + (i + 1),
      language: s.tags?.language || 'und', forced: Boolean(s.disposition?.forced), stream: s.index,
    }));
    return {
      duration, video, audio, subtitles: [...subtitles, ...await sidecars(file)],
      mp4: ['.mp4', '.m4v'].includes(path.extname(file).toLowerCase()) && Boolean(probe.format.format_name?.startsWith('mov,')),
    };
  } catch {
    throw new HttpError(422, 'This video could not be read. Check the file and the FFmpeg installation.', 'UNSUPPORTED_MEDIA');
  }
}

async function sidecars(file: string): Promise<Subtitle[]> {
  const dir = path.dirname(file);
  const base = stripExt(path.basename(file));
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((entry) => {
    const stem = stripExt(entry.name);
    return entry.isFile() && /\.(srt|vtt|ass|ssa|sub)$/i.test(entry.name)
      && (stem === base || (stem.startsWith(base) && /^[. _-]/.test(stem.slice(base.length))));
  }).sort((a, b) => a.name.localeCompare(b.name)).map((entry, i) => {
    const { lang, forced } = subtitleLanguage(base, entry.name);
    return {
      key: 'file-' + i, label: lang ? lang.toUpperCase() + (forced ? ' (forced)' : '') : 'External subtitle ' + (i + 1),
      language: lang || 'und', forced, file: path.join(dir, entry.name),
    };
  });
}

type PlayOptions = { start?: number; audio?: number; convert?: boolean };
type Mode = 'direct' | 'remux' | 'transcode';
type Session = {
  sid: string; item: Item; owner: string; mode: Mode; media: Media; offset: number; audio: number | null;
  dir: string; touched: number; error: string | null; child: ChildProcess | null; ended: Promise<void>;
  abort: AbortController; subtitles: Map<string, Promise<Buffer>>;
};

function compatibleVideo(video: Stream) {
  return video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' && (video.level ?? 99) <= 51;
}

export function playView(session: Session) {
  return {
    id: session.sid, mode: session.mode, duration: session.media.duration, offset: session.offset, selected: session.audio,
    audio: session.media.audio.map((s, i) => ({
      id: s.index, label: s.tags?.title || s.tags?.language || 'Audio ' + (i + 1),
    })),
    subtitles: session.media.subtitles.map(({ key, label, language, forced }) => ({ key, label, language, forced })),
  };
}

export class Playback {
  private root: string;
  private sessions = new Map<string, Session>();
  private probes = new Map<string, Promise<Media>>();
  private art = new Map<string, Promise<string>>();
  private starting = new Set<string>();
  private tasks = new Set<Promise<unknown>>();
  private ending = new Set<Promise<void>>();
  private abort = new AbortController();
  private reap: NodeJS.Timeout;
  private static readonly maxConversions = 2;

  static async create() {
    return new Playback(await mkdtemp(path.join(os.tmpdir(), 'rubicon-video-')));
  }

  private constructor(root: string) {
    this.root = root;
    this.reap = setInterval(() => { void this.sweep(); }, 10_000).unref();
  }

  private remember<T>(job: Promise<T>) {
    this.tasks.add(job);
    void job.then(() => this.tasks.delete(job), () => this.tasks.delete(job));
    return job;
  }

  async start(item: Item, owner: string, options: PlayOptions, allowed: () => void) {
    if (this.starting.has(owner)) throw new HttpError(409, 'A video is already opening on this device.');
    this.starting.add(owner);
    try {
      return await this.remember(this.prepare(item, owner, options, allowed));
    } finally {
      this.starting.delete(owner);
    }
  }

  private async prepare(item: Item, owner: string, options: PlayOptions, allowed: () => void) {
    const file = await localFile(item.file);
    const key = item.id + '-' + item.modified + '-' + item.size;
    let job = this.probes.get(key);
    if (!job) {
      if (this.probes.size >= 100) this.probes.delete(this.probes.keys().next().value!);
      job = inspect(file, this.abort.signal);
      this.probes.set(key, job);
      void job.catch(() => this.probes.delete(key));
    }
    const media = await job;
    const audio = options.audio === undefined ? media.audio.find((s) => s.disposition?.default) ?? media.audio[0]
      : media.audio.find((s) => s.index === options.audio);
    if (options.audio !== undefined && !audio) throw new HttpError(400, 'Choose an available audio track.');
    const audioCopy = !audio || audio.codec_name === 'aac';
    const videoCopy = compatibleVideo(media.video) && !options.convert;
    const start = Math.max(0, Math.min(options.start ?? 0, Math.max(0, media.duration - 0.1)));
    const direct = videoCopy && audioCopy && media.mp4 && media.audio.length <= 1;
    const mode: Mode = direct ? 'direct' : videoCopy && audioCopy && start === 0 ? 'remux' : 'transcode';
    const sid = randomBytes(18).toString('base64url');
    const dir = path.join(this.root, sid);
    if (mode !== 'direct') {
      const disk = await statfs(this.root);
      if (disk.bavail * disk.bsize < 512 * 1024 ** 2) throw new HttpError(507, 'Free some disk space to convert this video.', 'CACHE_FULL');
      await mkdir(dir);
    }
    try {
      this.abort.signal.throwIfAborted();
      allowed();
      const busy = [...this.sessions.values()].filter((s) => s.child && s.owner !== owner).length;
      if (mode !== 'direct' && busy >= Playback.maxConversions) {
        throw new HttpError(503, 'The server is already converting two videos. Try again shortly.', 'CAPACITY_BUSY');
      }
      this.stopOwner(owner);
      const session: Session = {
        sid, item, owner, mode, media, offset: mode === 'direct' ? 0 : start, audio: audio?.index ?? null,
        dir, touched: Date.now(), error: null, child: null, ended: Promise.resolve(), abort: new AbortController(), subtitles: new Map(),
      };
      if (mode !== 'direct') this.convert(session, file, videoCopy && start === 0, audioCopy);
      this.sessions.set(sid, session);
      return session;
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private convert(session: Session, file: string, copyVideo: boolean, copyAudio: boolean) {
    const { media, audio, offset, dir } = session;
    const hdr = ['smpte2084', 'arib-std-b67'].includes(media.video.color_transfer ?? '');
    const resize = 'scale=w=min(1920\\,iw):h=min(1080\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2';
    const filter = hdr
      ? 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,' + resize
      : resize;
    const args = [
      ...ffmpegOptions, ...sourceOptions(), '-readrate', copyVideo ? '4' : '2',
      ...(offset > 0 ? ['-ss', String(offset)] : []), '-i', file, '-map', '0:' + media.video.index, '-sn', '-dn',
      ...(copyVideo ? ['-c:v', 'copy'] : [
        '-vf', filter, '-filter_threads', '2', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast',
        '-pix_fmt', 'yuv420p', '-crf', '22', '-maxrate', '8M', '-bufsize', '16M',
        '-force_key_frames', 'expr:gte(t,n_forced*4)',
      ]),
      ...(audio === null ? ['-an'] : [
        '-map', '0:' + audio, ...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', '160k']),
      ]),
      '-map_metadata', '-1', '-map_chapters', '-1', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'event',
      '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_flags', 'temp_file',
      '-hls_segment_filename', 'seg%06d.m4s', 'index.m3u8',
    ];
    const child = spawn(binary('ffmpeg'), args, { cwd: dir, windowsHide: true, stdio: 'ignore' });
    session.child = child;
    session.ended = new Promise((resolve) => {
      child.once('error', () => { session.error = 'FFmpeg could not start.'; });
      child.once('close', (code) => {
        if (code !== 0 && !session.error && !session.abort.signal.aborted) session.error = 'FFmpeg could not convert this video.';
        session.child = null;
        resolve();
      });
    });
  }

  get(sid: string, owner?: string) {
    const session = this.sessions.get(sid);
    if (!session || (owner !== undefined && session.owner !== owner)) throw new HttpError(404, 'This playback session has ended.');
    session.touched = Date.now();
    return session;
  }

  async stream(session: Session, name: string) {
    if (session.mode === 'direct' && name === 'direct') return { file: await localFile(session.item.file), type: 'video/mp4' };
    if (session.mode === 'direct' || !/^(index\.m3u8|init\.mp4|seg\d{6}\.m4s)$/.test(name)) {
      throw new HttpError(404, 'This part of the video is unavailable.');
    }
    const file = path.join(session.dir, name);
    if (name === 'index.m3u8') {
      const deadline = Date.now() + 55_000;
      while (true) {
        const playlist = await readFile(file, 'utf8').catch(() => '');
        if (session.error) throw new HttpError(422, session.error);
        if (playlist.includes('#EXTINF:')) break;
        if (!session.child || Date.now() >= deadline) throw new HttpError(422, 'The video could not start.');
        await delay(150, undefined, { signal: session.abort.signal });
      }
    }
    const type = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4';
    return { file, type };
  }

  async subtitle(session: Session, key: string, visible: (file: string) => boolean) {
    const track = session.media.subtitles.find((s) => s.key === key);
    if (!track || (track.file && !visible(track.file))) throw new HttpError(404, 'This subtitle is unavailable.');
    let job = session.subtitles.get(key);
    if (!job) {
      job = this.remember(this.convertSubtitle(session, track));
      session.subtitles.set(key, job);
      void job.catch(() => session.subtitles.delete(key));
    }
    return job;
  }

  private async convertSubtitle(session: Session, track: Subtitle) {
    try {
      const file = await localFile(track.file ?? session.item.file);
      const vtt = await capture(binary('ffmpeg'), [
        ...ffmpegOptions, ...sourceOptions(track.file ? textFormats : mediaFormats), '-i', file,
        '-map', track.stream === undefined ? '0:s:0' : '0:' + track.stream, '-f', 'webvtt', 'pipe:1',
      ], session.abort.signal, 25_000);
      return session.offset ? Buffer.from(shiftVtt(vtt.toString(), session.offset)) : vtt;
    } catch {
      throw new HttpError(422, 'This subtitle could not be read.');
    }
  }

  async artwork(item: Item, visible: (file: string) => boolean, scope: 'item' | 'series' = 'item') {
    const dir = path.dirname(item.file);
    const base = stripExt(path.basename(item.file));
    const local = await findArtwork(item, dir, base, visible, scope);
    if (local) return local;
    const key = 'cover-' + item.id + '-' + item.modified + '-' + item.size;
    let job = this.art.get(key);
    if (!job) {
      if (this.art.size >= 400) {
        const oldest = this.art.keys().next().value!;
        const evicted = this.art.get(oldest)!;
        this.art.delete(oldest);
        void evicted.then((file) => rm(file, { force: true })).catch(() => {});
      }
      const target = path.join(this.root, key + '.jpg');
      job = this.remember(this.makeArtwork(item, target));
      this.art.set(key, job);
      void job.catch(() => this.art.delete(key));
    }
    return job;
  }

  private async makeArtwork(item: Item, target: string) {
    const file = await localFile(item.file);
    const grab = (seekSeconds: number) => capture(binary('ffmpeg'), [
      ...ffmpegOptions, ...sourceOptions(),
      ...(seekSeconds > 0 ? ['-noaccurate_seek', '-ss', String(seekSeconds)] : []),
      '-threads', '2', '-i', file, '-map', '0:V:0', '-frames:v', '1',
      '-filter_threads', '1', '-vf', 'scale=480:-2,format=yuvj420p', '-an', '-sn', '-dn',
      '-q:v', '4', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
    ], this.abort.signal, 20_000);
    try {
      let frame = await grab(15).catch(() => Buffer.alloc(0));
      if (!frame.length) frame = await grab(0);
      if (!frame.length) throw new Error('Empty thumbnail.');
      await writeFile(target, frame);
      return target;
    } catch {
      throw new HttpError(404, 'No artwork is available.');
    }
  }

  stop(sid: string) {
    const session = this.sessions.get(sid);
    if (!session) return;
    this.sessions.delete(sid);
    session.abort.abort();
    session.child?.kill('SIGKILL');
    const remove = session.ended.then(() => rm(session.dir, { recursive: true, force: true })).catch(() => {});
    this.ending.add(remove);
    void remove.then(() => this.ending.delete(remove));
  }

  stopOwner(owner: string) {
    for (const session of this.sessions.values()) if (session.owner === owner) this.stop(session.sid);
  }

  stopWhere(test: (item: Item) => boolean) {
    for (const session of this.sessions.values()) if (test(session.item)) this.stop(session.sid);
  }

  private async sweep() {
    for (const session of this.sessions.values()) {
      if (Date.now() - session.touched > idleMs) {
        this.stop(session.sid);
        continue;
      }
      if (!session.child) continue;
      try {
        const files = await readdir(session.dir);
        let bytes = 0;
        for (const name of files) bytes += (await stat(path.join(session.dir, name)).catch(() => null))?.size ?? 0;
        const disk = await statfs(session.dir);
        if (bytes > diskLimit || disk.bavail * disk.bsize < 256 * 1024 ** 2) {
          session.error = 'The temporary video reached its storage limit. Choose a later playback position to continue.';
          session.child?.kill('SIGKILL');
        }
      } catch {
        // The session ended during cleanup.
      }
    }
  }

  isIdle() {
    return !this.starting.size && !this.sessions.size;
  }

  async close() {
    clearInterval(this.reap);
    this.abort.abort();
    for (const sid of this.sessions.keys()) this.stop(sid);
    await Promise.allSettled([...this.tasks, ...this.ending]);
    await rm(this.root, { recursive: true, force: true });
  }
}

function itemStems(base: string) {
  return [
    base,
    base + '-poster',
    base + '-thumb',
    base + '-thumbnail',
    base + '.thumb',
    base + '-landscape',
    base + '-fanart',
    base + '-backdrop',
  ];
}

function folderStems(folder: string, kind: Item['kind'], season: number | null, includeSeason: boolean) {
  const seasonStems: string[] = [];
  if (includeSeason && kind === 'tv' && season !== null) {
    if (season === 0) {
      seasonStems.push('season-specials-poster', 'season00-poster', 'season-specials', 'season00');
    } else {
      const padded = String(season).padStart(2, '0');
      seasonStems.push(`season${padded}-poster`, `season${season}-poster`, `season${padded}`, `season${season}`);
    }
  }
  return [
    ...seasonStems,
    'poster',
    'folder',
    'cover',
    kind === 'movie' ? 'movie' : 'show',
    path.basename(folder),
    'thumb',
    'thumbnail',
    'landscape',
    'fanart',
    'backdrop',
  ];
}

type FolderMedia = { images: Map<string, string>; videos: number };

async function listFolderMedia(folder: string): Promise<FolderMedia> {
  const images = new Map<string, string>();
  let videos = 0;
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    const ext = path.extname(lower);
    if (IMAGE_EXTENSIONS.includes(ext)) images.set(lower, entry.name);
    else if (VIDEO_EXTENSIONS.has(ext)) videos++;
  }
  return { images, videos };
}

async function folderMedia(folder: string, cache: Map<string, FolderMedia>) {
  let media = cache.get(folder);
  if (!media) {
    media = await listFolderMedia(folder);
    cache.set(folder, media);
  }
  return media;
}

async function matchFolderImage(
  folder: string,
  stems: string[],
  visible: (file: string) => boolean,
  cache: Map<string, FolderMedia>,
) {
  const { images } = await folderMedia(folder, cache);
  for (const stem of stems) {
    for (const ext of IMAGE_EXTENSIONS) {
      const actual = images.get((stem + ext).toLowerCase());
      if (!actual) continue;
      const file = path.join(folder, actual);
      if (!visible(file)) continue;
      const art = await localFile(file).catch(() => null);
      if (art) return art;
    }
  }
  return null;
}

async function findArtwork(
  item: Item,
  dir: string,
  base: string,
  visible: (file: string) => boolean,
  scope: 'item' | 'series',
) {
  const cache = new Map<string, FolderMedia>();
  const dedicatedFolders: string[] = [];
  if (dir !== item.root) {
    if (item.kind === 'tv' || (await folderMedia(dir, cache)).videos <= 1) dedicatedFolders.push(dir);
    if (item.kind === 'tv') {
      for (let parent = path.dirname(dir); parent !== item.root && parent !== path.dirname(parent); parent = path.dirname(parent)) {
        dedicatedFolders.push(parent);
      }
    }
  }

  if (scope === 'series' && item.kind === 'tv') {
    for (const folder of [...dedicatedFolders].reverse()) {
      const hit = await matchFolderImage(folder, folderStems(folder, 'tv', null, false), visible, cache);
      if (hit) return hit;
    }
    return matchFolderImage(dir, itemStems(base), visible, cache);
  }

  const itemHit = await matchFolderImage(dir, itemStems(base), visible, cache);
  if (itemHit) return itemHit;
  for (let i = 0; i < dedicatedFolders.length; i++) {
    const folder = dedicatedFolders[i];
    const hit = await matchFolderImage(folder, folderStems(folder, item.kind, item.season, i > 0), visible, cache);
    if (hit) return hit;
  }
  return null;
}

function seconds(value: string) {
  return value.split(':').reduce((time, part) => time * 60 + Number(part), 0);
}

function timestamp(value: number) {
  const ms = Math.max(0, Math.round(value * 1000));
  return [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
    .map((part) => String(part).padStart(2, '0')).join(':') + '.' + String(ms % 1000).padStart(3, '0');
}

export function shiftVtt(vtt: string, offset: number) {
  return vtt.split(/\r?\n\r?\n/).flatMap((block) => {
    const cue = /^((?:\d{2,}:)?\d{2}:\d{2}\.\d{3}) --> ((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})/m.exec(block);
    if (!cue) return [block];
    const end = seconds(cue[2]) - offset;
    if (end <= 0) return [];
    const adjusted = timestamp(seconds(cue[1]) - offset) + ' --> ' + timestamp(end);
    return [block.slice(0, cue.index) + adjusted + block.slice(cue.index + cue[0].length)];
  }).join('\n\n');
}
