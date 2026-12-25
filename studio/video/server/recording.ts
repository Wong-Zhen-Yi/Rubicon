import type { Screenshot } from '../shared/photo.js';
import { setTimeout as wait } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  audioOnly,
  recordingActive,
  recordingSchema,
  type RecordingOptions,
  type RecordingState,
} from '../shared/recording.js';
import { ffmpeg, run, importFile, type JobQueue } from './process.js';
import { mediaDir, tempDir, type EditorStore } from './store.js';

export type DesktopRecording = {
  confirm: (options: RecordingOptions | Screenshot, audioInput?: string) => Promise<boolean>;
  windowId: () => number;
};

export function windowsMicrophone(list: string) {
  // Avoid silently choosing a loopback, virtual cable or unrelated capture device.
  return [...list.matchAll(/"([^"\r\n]+)"\s+\(audio\)/gi)]
    .map((match) => match[1])
    .find((name) => /\b(microphone|mic)\b/i.test(name));
}

function captureInput(
  options: RecordingOptions,
  windowId?: number,
  platform = process.platform,
  display = process.env.DISPLAY,
  audioInput?: string
) {
  const { fps, audio, source } = options;
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-n',
    '-progress',
    'pipe:1',
    '-stats_period',
    '0.25',
  ];
  if (!audioOnly(source)) {
    if (source === 'editor' && !windowId)
      throw Error('Open the desktop editor to record its window.');
    args.push('-f', platform === 'win32' ? 'gdigrab' : 'x11grab', '-framerate', String(fps));
    if (platform === 'win32') {
      args.push('-i', source === 'editor' ? 'hwnd=' + windowId : 'desktop');
    } else if (platform === 'linux' && display) {
      if (source === 'editor') args.push('-window_id', String(windowId));
      args.push('-i', display);
    } else throw Error('Screen recording requires Windows or an X11 display on Linux.');
  }
  if (audio || audioOnly(source)) {
    const mic = source === 'microphone';
    if (platform === 'win32') {
      if (!audioInput)
        throw Error(
          'Configure ' +
            (mic ? 'VIDEO_EDITOR_MICROPHONE_INPUT' : 'VIDEO_EDITOR_AUDIO_INPUT') +
            ' with a DirectShow audio device first.'
        );
      args.push('-f', 'dshow', '-i', 'audio=' + audioInput);
    } else if (platform === 'linux') {
      args.push('-f', 'pulse', '-i', audioInput || (mic ? 'default' : '@DEFAULT_MONITOR@'));
    } else throw Error('Audio recording requires Windows or Linux.');
  }
  return args;
}

export function captureArgs(
  options: RecordingOptions,
  output: string,
  windowId?: number,
  platform = process.platform,
  display = process.env.DISPLAY,
  audioInput = options.source === 'microphone'
    ? process.env.VIDEO_EDITOR_MICROPHONE_INPUT
    : process.env.VIDEO_EDITOR_AUDIO_INPUT
) {
  const args = captureInput(options, windowId, platform, display, audioInput);
  const { seconds, fps, audio } = options;
  if (audioOnly(options.source))
    return [
      ...args,
      '-t',
      String(seconds),
      '-vn',
      '-af',
      'asetpts=N/SR/TB',
      '-ar',
      '48000',
      '-ac',
      options.source === 'microphone' ? '1' : '2',
      '-c:a',
      'pcm_s16le',
      output,
    ];
  if (audio) args.push('-c:a', 'aac', '-b:a', '192k', '-af', 'aresample=async=1');
  return [
    ...args,
    '-t',
    String(seconds),
    '-vf',
    'pad=ceil(iw/2)*2:ceil(ih/2)*2',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-g',
    String(fps * 2),
    '-movflags',
    '+frag_keyframe+empty_moov+default_base_moof',
    output,
  ];
}

export class Recorder {
  private readonly capabilities;
  private stopCapture?: () => void;
  private finished?: Promise<void>;
  private closing = false;
  private readonly unattended = process.env.VIDEO_EDITOR_ALLOW_RECORDING === '1';

  private readonly unattendedMic = process.env.VIDEO_EDITOR_ALLOW_MICROPHONE === '1';
  private mic = process.env.VIDEO_EDITOR_MICROPHONE_INPUT;
  private playback = process.env.VIDEO_EDITOR_AUDIO_INPUT;

  constructor(
    private store: EditorStore,
    private queue: JobQueue,
    private desktop?: DesktopRecording
  ) {
    const supported =
      process.platform === 'win32' ||
      (process.platform === 'linux' &&
        process.env.DISPLAY &&
        process.env.XDG_SESSION_TYPE !== 'wayland');
    const permission =
      !desktop && !this.unattended
        ? 'Open the desktop app or start the server with VIDEO_EDITOR_ALLOW_RECORDING=1.'
        : undefined;
    const unsupported = !['win32', 'linux'].includes(process.platform)
      ? 'Audio recording requires Windows or Linux.'
      : undefined;
    this.capabilities = {
      editor: !!desktop,
      audioInput: this.playback || (process.platform === 'linux' ? 'System playback' : undefined),
      microphoneInput: this.mic || (process.platform === 'linux' ? 'Default input' : undefined),
      audioUnavailable: unsupported || permission,
      microphoneUnavailable:
        unsupported ||
        (!desktop && !this.unattendedMic
          ? 'Open the desktop app or start the server with VIDEO_EDITOR_ALLOW_MICROPHONE=1.'
          : undefined),
      unavailable: !supported
        ? 'Screen recording requires Windows or an X11 session on Linux.'
        : permission,
    };
    this.reset();
  }

  async detectMicrophone() {
    if (process.platform !== 'win32' || this.mic) return;
    let list = '';
    // Device enumeration ends with a non-zero exit code, even on success.
    await run(
      ffmpeg,
      ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
      AbortSignal.timeout(5000),
      undefined,
      {
        stderr: (chunk) => {
          list += chunk;
        },
      }
    ).catch(() => {});
    this.mic = windowsMicrophone(list);
    this.capabilities.microphoneInput = this.mic;
    this.reset();
  }

  get state() {
    return this.store.recording!;
  }
  get active() {
    return recordingActive(this.state);
  }
  reset() {
    this.store.recording = { ...this.capabilities, status: 'idle' };
  }
  private update(change: Partial<RecordingState>) {
    this.store.recording = { ...this.state, ...change };
    this.store.broadcast();
  }

  async screenshot(options: Screenshot, output: string, signal: AbortSignal) {
    if (this.state.unavailable) throw Error(this.state.unavailable);
    if (options.source === 'timeline') throw Error('Choose a screen source.');
    if (!this.unattended && !(await this.desktop!.confirm(options)))
      throw Error('Screenshot declined.');
    // Let the confirmation window disappear before sampling the display.
    await wait(options.delay * 1000 + 250, undefined, { signal });
    const windowId = options.source === 'editor' ? this.desktop?.windowId() : undefined;
    const args = captureInput(recordingSchema.parse({ source: options.source }), windowId);
    await run(ffmpeg, [...args, '-frames:v', '1', '-update', '1', output], signal);
  }

  async start(input: unknown) {
    const options = recordingSchema.parse(input);
    if (this.active || this.closing)
      throw Error('A recording is already in progress or the editor is closing.');
    const mic = options.source === 'microphone';
    const sound = audioOnly(options.source);
    if (sound) options.audio = true;
    const unavailable = mic
      ? this.state.microphoneUnavailable
      : sound
        ? this.state.audioUnavailable
        : this.state.unavailable;
    if (unavailable) throw Error(unavailable);
    if (!this.store.ffmpegAvailable) throw Error('Install FFmpeg and ffprobe to record.');
    const id = randomUUID();
    const extension = sound ? '.wav' : '.mp4';
    const output = path.join(tempDir, 'Recording-' + id + extension);
    this.reset();
    this.update({ status: 'confirming', id, options });
    try {
      const args = captureArgs(
        options,
        output,
        options.source === 'editor' ? this.desktop?.windowId() : undefined,
        process.platform,
        process.env.DISPLAY,
        mic ? this.mic : this.playback
      );
      if (
        !(mic ? this.unattendedMic : this.unattended) &&
        !(await this.desktop!.confirm(
          options,
          mic ? this.state.microphoneInput : this.state.audioInput
        ))
      )
        throw Error('Recording declined.');
      if (this.closing) throw Error('Editor is closing.');
      this.update({ status: 'starting' });
      const child = spawn(ffmpeg, args, { windowsHide: true });
      const startedAt = Date.now();
      let error = '';
      let force: NodeJS.Timeout | undefined;
      const stop = () => {
        if (force) return;
        this.update({ status: 'saving' });
        child.stdin.end('q\n');
        force = setTimeout(() => child.kill('SIGKILL'), 8000);
      };
      this.stopCapture = stop;
      // Bound wall time even if the input freezes and FFmpeg's media clock stalls.
      const limit = setTimeout(stop, (options.seconds + 2) * 1000);
      const startup = setTimeout(() => {
        error = sound
          ? 'No audio received. Check your input and recording permissions.'
          : 'No frames received. Check screen capture permissions and the selected audio input.';
        stop();
      }, 12000);
      child.stdin.on('error', () => {}); // FFmpeg may already have reached -t.
      child.stderr.on('data', (chunk) => {
        error = (error + chunk).slice(-1500);
      });
      child.on('error', (err) => {
        error = err.message;
      });
      const ready = new Promise<void>((resolve) => {
        let partial = '';
        child.stdout.on('data', (chunk) => {
          if (this.state.status !== 'starting') return;
          partial = (partial + chunk).slice(-4096);
          if ((sound ? /(?:^|\n)out_time_us=\s*[1-9]/ : /(?:^|\n)frame=\s*[1-9]/).test(partial)) {
            clearTimeout(startup);
            this.update({ status: 'recording', startedAt });
            resolve();
          }
        });
      });
      this.finished = new Promise<number | null>((resolve) => child.once('close', resolve))
        .then(async (code) => {
          clearTimeout(force);
          clearTimeout(limit);
          clearTimeout(startup);
          this.stopCapture = undefined;
          this.update({ status: 'saving' });
          if (code !== 0) throw Error(error.trim() || 'FFmpeg stopped unexpectedly.');
          const name =
            (sound ? (mic ? 'Microphone ' : 'Playback ') : 'Recording ') +
            new Date(startedAt).toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '-') +
            extension;
          const media = await importFile(output, name, undefined, undefined, undefined, {
            move: true,
            registerOnly: true,
          });
          this.store.addMedia(media, this.store.project.id);
          this.queue.prepare(media.id);
          this.update({
            status: 'saved',
            mediaId: media.id,
            file: path.join(mediaDir, media.file),
          });
        })
        .catch(async (err) => {
          const file = await fs.stat(output).catch(() => undefined);
          if (file?.size === 0) await fs.rm(output, { force: true }).catch(() => {});
          this.update({
            status: 'failed',
            error: err.message + (file?.size ? ' Partial recording: ' + output : ''),
          });
        });
      await Promise.race([ready, this.finished]);
    } catch (err) {
      this.update({ status: 'failed', error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    if (this.state.status === 'failed') throw Error(this.state.error);
    return this.state;
  }

  async stop(id?: string) {
    if (id && this.state.id !== id) throw Error('This recording is no longer active.');
    if (!this.stopCapture) throw Error('There is no active capture to stop.');
    this.stopCapture();
    await this.finished;
    if (this.state.status === 'failed') throw Error(this.state.error);
    return this.state;
  }
  async shutdown() {
    this.closing = true;
    this.stopCapture?.();
    await this.finished;
  }
}
